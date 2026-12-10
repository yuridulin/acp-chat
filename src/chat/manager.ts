// Owns chats, ACP processes, streaming updates and persistence.

import * as vscode from "vscode";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";

import { AcpClient } from "../acp/client";
import { cidFilePath, stopContainer } from "../acp/containers";
import {
  cursorStoreExists,
  readCursorContext,
  readCursorProjectPaths,
  readCursorSessionFromContainer,
  readCursorSessionTranscript,
} from "../acp/cursorStore";
import {
  expandVars,
  isInsideWorkspace,
  mapAgentToLocal,
  mapLocalToAgent,
} from "../acp/paths";
import { canonicalCwd, projectPathsFit, sessionsForOpenFolder, sharedAgentCwds } from "../acp/sessionList";
import type { ProjectFit, SessionListScope } from "../acp/sessionList";
import { mapAgentPathsInText, type PathMapEntry } from "../acp/paths";
import type { PermissionMode } from "../acp/permissions";
import { AcpSession, isAuthError } from "../acp/session";
import type { PendingPermission, PendingQuestion, PermissionDecision } from "../acp/session";
import { ChildProcessTransport } from "../acp/transport";
import type { Transport } from "../acp/transport";
import type {
  AcpMcpServer,
  AuthMethod,
  AvailableCommand,
  ConfigOption,
  ContentBlock,
  PlanEntry,
  PromptUsage,
  SessionModels,
  SessionModes,
  SessionUpdate,
  ToolCallContent,
  ToolKind,
  ToolStatus,
} from "../acp/types";
import { HostBashMcpServer, type RegisteredRoute } from "../host/hostBashMcp";
import { logger } from "../log";
import type {
  AgentProfileView,
  ChatItem,
  ChatStatus,
  ContextItem,
  HostMessage,
  Question,
  QuestionAnswer,
  SendMode,
  TabInfo,
  ToolContent,
  UsageView,
  WebviewState,
} from "../webview/protocol";
import { configToView, modesToView, modelsToView } from "../webview/protocol";
import type { CommandView } from "../webview/protocol";
import {
  isActivePromptError,
  isRetriableStreamError,
  isUnsupportedMethodError,
  MAX_STREAM_RETRIES,
  STREAM_CONTINUE_TEXT,
} from "./prompt";
import { buildAssistantTurnStats } from "./turnStats";
import { ChatStore } from "./store";
import type { StoredChat } from "./store";
import { titleFromText } from "./titles";

const LAST_MODELS_KEY = "acpChat.lastModels";
const WORKSPACE_SESSIONS_KEY = "acpChat.workspaceSessions";

function commandsToView(commands: AvailableCommand[] | undefined): CommandView[] {
  return (commands ?? [])
    .filter((command) => typeof command?.name === "string" && command.name !== "")
    .map((command) => ({
      name: command.name,
      description: command.description,
      hint: command.input?.hint ?? undefined,
    }));
}

export interface AgentProfile {
  id: string;
  name: string;
  command: string;
  args: string[];
  cwd: string;
  agentCwd: string;
  env: Record<string, string>;
  pathMap: PathMapEntry[];
  hostBash?: boolean;
}

export interface HostBashSettings {
  enabled: boolean;
  bashPath: string;
  hostAddress: string;
  defaultTimeoutMs: number;
}

export interface ManagerSettings {
  agents: AgentProfile[];
  defaultAgent: string;
  command: string;
  args: string[];
  cwd: string;
  agentCwd: string;
  env: Record<string, string>;
  pathMap: PathMapEntry[];
  hostBash?: HostBashSettings;
  idleTimeoutMinutes: number;
  maxActiveProcesses: number;
  permissionMode: PermissionMode;
  logProtocol: boolean;
}

export interface ManagerOptions {
  context: vscode.ExtensionContext;
  store: ChatStore;
  settings: () => ManagerSettings;
  workspaceFolders: () => string[];
  broadcast: (msg: HostMessage) => void;
  openExternal: (url: string) => void;
}

interface TabsState {
  ids: string[];
  activeId: string | null;
}

interface ChatRuntime {
  transport?: Transport;
  client?: AcpClient;
  session?: AcpSession;
  status: ChatStatus;
  error?: string;
  ready?: boolean;
  /** A send is waiting for the agent to connect; later sends queue behind it. */
  connecting?: boolean;
  /** Monotonic prompt generation; a response settles the turn only if it still owns it. */
  promptSeq?: number;
  /** Concurrent prompt requests still outstanding (soft steers). */
  activePrompts?: number;
  /** The agent refused a concurrent prompt/steering; later sends go straight to the queue. */
  steerUnsupported?: boolean;
  /** Tool calls currently in flight; their completion is the next agent step boundary. */
  activeToolCalls?: Set<string>;
  /** A soft steer is waiting for the current tool step to finish. */
  steerDispatchTimer?: ReturnType<typeof setTimeout>;
  /** Feed tool item id -> prompt generation that created it; settled with that turn. */
  toolTurns?: Map<string, number>;
  idleTimer?: ReturnType<typeof setTimeout>;
  cancelTimer?: ReturnType<typeof setTimeout>;
  saveTimer?: ReturnType<typeof setTimeout>;
  currentAssistantId?: string | null;
  currentThoughtId?: string | null;
  planItemId?: string | null;
  pendingQuestions: Map<string, (answer: QuestionAnswer) => void>;
  pendingPermissions: Map<string, (decision: PermissionDecision) => void>;
  configOptions?: ConfigOption[] | null;
  models?: SessionModels | null;
  currentModelId?: string | null;
  modes?: SessionModes | null;
  commands?: AvailableCommand[];
  /** Docker cidfile for a hostBash (containerized Cursor) profile. */
  cidFile?: string;
  starting?: Promise<void>;
  lastSpawn?: number;
  replaying?: boolean;
  stderrTail?: string[];
  spawnError?: Error;
  exitCode?: number | null;
  /** Queued messages; `steer` items wait for the next agent step instead of the turn end. */
  queue: { id: string; text: string; context: ContextItem[]; steer?: boolean }[];
  /** The agent reports usage itself, so the Cursor CLI store is not consulted. */
  agentUsage?: boolean;
  usageTimer?: ReturnType<typeof setTimeout>;
  /** ACP compactionId -> feed item id. */
  compactionItems?: Map<string, string>;
  /** Compaction item waiting for the next usage_update to learn the context size after it. */
  compactionAwaitingSize?: string;
  /** Registered host-bash HTTP MCP route for this chat process. */
  hostBashRoute?: RegisteredRoute;
  /** Captured outputs from host_bash calls (Cursor CLI only sends {success:true} in ACP updates). */
  hostBashOutputs?: { command: string; output: string }[];
  /** Wall clock when the current prompt turn started. */
  turnStartedAt?: number;
  /** Show Reconnect until the agent process is started (explicit or after a drop). */
  awaitingAgent?: boolean;
}

interface ChatEntry {
  chat: StoredChat;
  runtime: ChatRuntime;
}

interface LocalSessionHistory {
  partial: boolean;
  title?: string;
  items: ChatItem[];
  usage?: UsageView;
}

interface ToolCallUpdate {
  toolCallId?: string;
  title?: string;
  kind?: ToolKind;
  status?: ToolStatus;
  content?: ToolCallContent[];
  locations?: { path: string; line?: number | null }[];
  rawInput?: unknown;
  rawOutput?: unknown;
}

type AssistantItem = Extract<ChatItem, { kind: "assistant" }>;
type UserItem = Extract<ChatItem, { kind: "user" }>;
type ThoughtItem = Extract<ChatItem, { kind: "thought" }>;
type ToolItem = Extract<ChatItem, { kind: "tool" }>;
type PlanItem = Extract<ChatItem, { kind: "plan" }>;
type QuestionItem = Extract<ChatItem, { kind: "question" }>;
type CompactionItem = Extract<ChatItem, { kind: "compaction" }>;

const TABS_KEY = "acpChat.tabs";
const MAX_CHUNK = 30000;
const TRUNCATION_SUFFIX = "...[truncated]";
const SAVE_DEBOUNCE_MS = 500;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isSettledToolStatus(status: string | undefined): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function stringifyValue(value: unknown): string {
  if (typeof value === "string") return value;
  return stringifyJson(value);
}

function stringifyJson(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
}

function truncate(text: string): string {
  return text.length > MAX_CHUNK ? text.slice(0, MAX_CHUNK) + TRUNCATION_SUFFIX : text;
}

function contentText(content: unknown): string | null {
  if (content === null || typeof content !== "object") return null;
  const block = content as { type?: unknown; text?: unknown };
  if (block.type === "text" && typeof block.text === "string") return block.text;
  return null;
}

function normalizePlanStatus(status: unknown): PlanEntry["status"] {
  return status === "in_progress" || status === "completed" ? status : "pending";
}

export class ChatManager {
  private readonly entries = new Map<string, ChatEntry>();
  private readonly hostBashMcp = new HostBashMcpServer();
  private activeId: string | null = null;
  private workspaceSessions?: Set<string>;

  constructor(private readonly opts: ManagerOptions) {}

  async init(): Promise<void> {
    const saved = this.opts.context.workspaceState.get<TabsState>(TABS_KEY);
    for (const id of saved?.ids ?? []) {
      const chat = await this.opts.store.load(id);
      if (chat) this.entries.set(id, this.createEntry(chat));
    }
    if (this.entries.size === 0) {
      await this.createChat();
    } else {
      this.activeId =
        saved?.activeId && this.entries.has(saved.activeId)
          ? saved.activeId
          : ([...this.entries.keys()][0] ?? null);
      await this.persistTabs();
      this.broadcastTabs();
    }
    this.opts.broadcast({ type: "state", state: this.getState() });
    if (this.activeId) this.warmup(this.activeId);
  }

  getState(): WebviewState {
    const agentViews = this.agentViews();
    const entry = this.activeId ? this.entries.get(this.activeId) : undefined;
    if (!entry) {
      return {
        tabs: this.getTabs(),
        activeId: null,
        items: [],
        draft: "",
        context: [],
        status: "idle",
        agents: agentViews,
        currentAgentId: agentViews[0]?.id ?? null,
        configOptions: [],
        models: [],
        currentModelId: null,
        permissionMode: this.opts.settings().permissionMode,
        queue: [],
        commands: [],
        modes: [],
        currentModeId: null,
        usage: null,
        sessionId: null,
        historySessionId: null,
        agentConnected: false,
        steerSupported: false,
        awaitingAgent: false,
        workspaceRoots: this.workspaceRoots(),
      };
    }
    const { chat, runtime } = entry;
    const resolved = this.resolveAgent(chat);
    return {
      tabs: this.getTabs(),
      activeId: chat.id,
      items: chat.items,
      draft: chat.draft,
      context: chat.context,
      status: runtime.status,
      error: runtime.error,
      agents: agentViews,
      currentAgentId: resolved.id,
      configOptions: configToView(runtime.configOptions),
      models: modelsToView(runtime.models),
      currentModelId: runtime.currentModelId ?? chat.model ?? null,
      permissionMode: this.opts.settings().permissionMode,
      queue: runtime.queue.map((q) => ({ id: q.id, text: q.text, context: q.context, steer: q.steer })),
      commands: commandsToView(runtime.commands),
      modes: modeOptions(runtime),
      currentModeId: runtime.modes?.currentModeId ?? null,
      usage: chat.usage ?? null,
      sessionId: chat.sessionId ?? null,
      historySessionId: chat.historySessionId ?? null,
      agentConnected: this.agentConnected(runtime),
      steerSupported: this.steeringSupported(runtime),
      awaitingAgent: runtime.awaitingAgent === true,
      workspaceRoots: this.workspaceRoots(),
    };
  }

  private agentConnected(runtime: ChatRuntime): boolean {
    return !!(
      runtime.ready &&
      runtime.session &&
      runtime.client &&
      !runtime.client.closed &&
      runtime.transport?.alive
    );
  }

  private steeringSupported(runtime: ChatRuntime): boolean {
    // The extension steers natively; other connected agents get a concurrent
    // prompt at the next step boundary until one explicitly refuses.
    return runtime.steerUnsupported !== true && this.agentConnected(runtime);
  }

  private workspaceRoots(): string[] {
    return this.opts.workspaceFolders().map((folder) => folder.replace(/\\/g, "/").replace(/\/+$/, ""));
  }

  async createChat(agentId?: string, opts?: { connect?: boolean }): Promise<string> {
    const now = Date.now();
    const activeAgentId = this.activeId ? this.entries.get(this.activeId)?.chat.agentId : undefined;
    const defaultId = agentId ?? activeAgentId ?? this.defaultAgentId();
    const chat: StoredChat = {
      id: randomUUID(),
      title: "New chat",
      agentId: defaultId,
      createdAt: now,
      updatedAt: now,
      items: [],
      draft: "",
      context: [],
      model: this.rememberedModel(defaultId),
      config: {},
    };
    this.entries.set(chat.id, this.createEntry(chat));
    this.activeId = chat.id;
    try {
      await this.opts.store.save(chat);
    } catch (err) {
      logger.error("Failed to save new chat", err);
    }
    await this.persistTabs();
    this.broadcastTabs();
    this.opts.broadcast({ type: "state", state: this.getState() });
    if (opts?.connect !== false) this.warmup(chat.id);
    return chat.id;
  }

  async closeChat(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (entry.runtime.status === "running") {
      const choice = await vscode.window.showWarningMessage(
        "Chat is running. Close and stop it?",
        { modal: true },
        "Close",
      );
      if (choice !== "Close") return;
    }
    if (entry.runtime.session) {
      try {
        await entry.runtime.session.cancel();
      } catch (err) {
        logger.info("Cancel before close failed: " + errorMessage(err));
      }
    }
    await this.flushSave(entry);
    const ids = [...this.entries.keys()];
    const index = ids.indexOf(id);
    this.entries.delete(id);
    await this.killRuntime(entry);
    try {
      await this.opts.store.delete(id);
    } catch (err) {
      logger.error("Failed to delete chat file", err);
    }
    if (this.activeId === id) {
      const remaining = [...this.entries.keys()];
      this.activeId = remaining[index] ?? remaining[index - 1] ?? null;
    }
    await this.persistTabs();
    this.broadcastTabs();
    this.opts.broadcast({ type: "state", state: this.getState() });
  }

  selectChat(id: string): void {
    if (!this.entries.has(id)) return;
    this.activeId = id;
    this.persistTabsSoon();
    this.broadcastTabs();
    this.opts.broadcast({ type: "state", state: this.getState() });
    this.warmup(id);
  }

  warmupActive(): void {
    if (this.activeId) this.warmup(this.activeId);
  }

  // Connect lazily-but-eagerly for fresh chats; tabs linked to a saved sessionId reconnect explicitly.
  private warmup(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.runtime.ready || entry.runtime.starting) return;
    if (entry.chat.sessionId) return;
    // A transcript without a bound session is a read-only view; connect on send, not on open.
    if (entry.chat.historySessionId) return;
    if (entry.chat.items.some((item) => item.kind !== "notice")) return;
    void this.ensureRuntime(entry).catch(() => {
      if (this.entries.get(id) !== entry) return;
      if (!entry.runtime.ready && entry.runtime.status === "starting") {
        entry.runtime.status = "idle";
        entry.runtime.error = undefined;
        this.broadcastStatus(id);
      }
    });
  }

  async renameChat(id: string, title?: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    let nextTitle = title?.trim();
    if (nextTitle === undefined) {
      const input = await vscode.window.showInputBox({
        prompt: "Chat title",
        value: entry.chat.title,
      });
      if (input === undefined) return;
      nextTitle = input.trim();
    }
    if (!nextTitle) return;
    entry.chat.title = nextTitle;
    entry.chat.updatedAt = Date.now();
    this.scheduleSave(entry);
    this.broadcastTabs();
  }

  /**
   * Sends a user message. While a turn is already running, `steer` messages
   * wait for the current agent step to finish. Agents with `_session/steering`
   * take them through that extension; the rest get a concurrent prompt at the
   * next step boundary (Cursor soft steer). `queue` messages wait for the whole
   * turn to end. `immediate` is the explicit "Сейчас" action.
   */
  async send(
    id: string,
    text: string,
    context: ContextItem[],
    opts: { mode?: SendMode; frozenContext?: boolean; immediate?: boolean; force?: boolean } = {},
  ): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || !text.trim()) return;
    const { chat, runtime } = entry;
    if (chat.historySessionId) {
      // Sending starts a new session; the old one is no longer resumable from this tab.
      chat.historySessionId = undefined;
      this.broadcastStatus(id);
    }
    const mode = opts.mode ?? "steer";
    const running = runtime.status === "running" && !runtime.connecting;
    const noCards = runtime.pendingQuestions.size === 0 && runtime.pendingPermissions.size === 0;
    const extensionSteer =
      running && mode === "steer" && runtime.steerUnsupported !== true &&
      this.agentConnected(runtime) && runtime.session?.steeringSupported === true && noCards;
    // Cursor has no steering extension: a concurrent prompt is its soft steer.
    // Send it only on an explicit action or a step boundary, never mid-step.
    const softSteer =
      running && mode === "steer" && opts.immediate === true && !extensionSteer &&
      runtime.steerUnsupported !== true && this.agentConnected(runtime) && noCards;
    if (runtime.connecting || (running && !extensionSteer && !softSteer)) {
      // Queue: still connecting, a card is open, a sequential message, or the
      // message waits for the next step boundary (steer) / turn end (queue).
      const queuedContext = opts.frozenContext || context.length > 0 ? context : chat.context;
      runtime.queue.push({
        id: randomUUID(),
        text,
        context: queuedContext.map((c) => ({ ...c })),
        steer: mode === "steer" && runtime.steerUnsupported !== true,
      });
      chat.context = [];
      this.broadcastQueue(id);
      this.opts.broadcast({ type: "context", chatId: id, context: [] });
      this.scheduleSave(entry);
      return;
    }
    if (runtime.idleTimer) {
      clearTimeout(runtime.idleTimer);
      runtime.idleTimer = undefined;
    }
    if (runtime.cancelTimer) {
      clearTimeout(runtime.cancelTimer);
      runtime.cancelTimer = undefined;
    }

    // Echo the message right away; connecting a cold agent can take seconds.
    const usedContext = opts.frozenContext || context.length > 0 ? context : chat.context;
    const userItem: UserItem = {
      kind: "user",
      id: randomUUID(),
      text,
      context: usedContext.map((item) => ({ ...item })),
    };
    chat.items.push(userItem);
    this.opts.broadcast({ type: "itemAdded", chatId: id, item: userItem });
    chat.context = [];
    this.opts.broadcast({ type: "context", chatId: id, context: [] });

    const ready =
      runtime.ready === true &&
      runtime.session !== undefined &&
      runtime.client !== undefined &&
      !runtime.client.closed &&
      runtime.transport?.alive === true;
    let session = runtime.session;
    if (!ready) {
      runtime.connecting = true;
      try {
        await this.ensureRuntime(entry);
        session = runtime.session;
        if (!session) throw new Error("no session");
      } catch {
        runtime.connecting = false;
        if (this.entries.get(id) !== entry) return;
        chat.items = chat.items.filter((item) => item !== userItem);
        this.opts.broadcast({ type: "itemRemoved", chatId: id, id: userItem.id });
        chat.context = usedContext;
        this.opts.broadcast({ type: "context", chatId: id, context: chat.context });
        chat.draft = text;
        this.opts.broadcast({ type: "draft", chatId: id, draft: text });
        return;
      }
      runtime.connecting = false;
      if (this.entries.get(id) !== entry) return;
    }
    if (!session) return;

    if (chat.title === "New chat") {
      const nextTitle = titleFromText(text);
      if (nextTitle !== chat.title) {
        chat.title = nextTitle;
        this.broadcastTabs();
      }
    }

    if (extensionSteer && session) {
      // The live prompt keeps ownership of the turn; this message is injected
      // into it without a second session/prompt that agents treat as a cancel.
      runtime.currentAssistantId = null;
      runtime.currentThoughtId = null;
      runtime.planItemId = null;
      this.scheduleSave(entry);
      const steerBlocks = this.buildPrompt(chat, text, usedContext);
      try {
        const result = await session.steer(steerBlocks);
        if (this.entries.get(id) !== entry) return;
        if (result.outcome === "promptRequired" || result.outcome === "failed") {
          this.requeueSteer(entry, userItem, usedContext, result.outcome);
        }
      } catch (err) {
        if (this.entries.get(id) !== entry) return;
        const unsupported = isUnsupportedMethodError(err);
        if (unsupported) {
          runtime.steerUnsupported = true;
          this.broadcastStatus(id);
        }
        logger.info("Steering failed, queueing the message: " + errorMessage(err));
        this.requeueSteer(entry, userItem, usedContext, unsupported ? "unsupported" : "error");
      }
      return;
    }

    const wasRunning = runtime.status === "running";
    const previousSeq = runtime.promptSeq ?? 0;
    const turn = (runtime.promptSeq = previousSeq + 1);
    if (!wasRunning) runtime.turnStartedAt = Date.now();
    if (softSteer) runtime.activePrompts = (runtime.activePrompts ?? 0) + 1;
    if (!wasRunning) {
      runtime.status = "running";
      runtime.error = undefined;
      this.broadcastStatus(id);
    } else {
      runtime.error = undefined;
    }

    runtime.currentAssistantId = null;
    runtime.currentThoughtId = null;
    runtime.planItemId = null;
    this.scheduleSave(entry);

    const settlePrompt = (): void => {
      if (!softSteer) return;
      runtime.activePrompts = Math.max(0, (runtime.activePrompts ?? 1) - 1);
    };
    const blocks = this.buildPrompt(chat, text, usedContext);
    const continueBlocks: ContentBlock[] = [{ type: "text", text: STREAM_CONTINUE_TEXT }];
    let streamRetries = 0;
    let promptBlocks = blocks;
    try {
      let response: Awaited<ReturnType<typeof session.prompt>> | undefined;
      for (;;) {
        let failed: unknown;
        try {
          response = await session.prompt(promptBlocks);
        } catch (err) {
          failed = err;
        }
        if (this.entries.get(id) !== entry || runtime.promptSeq !== turn) break;
        const dropped =
          failed !== undefined
            ? isRetriableStreamError(failed)
            : isRetriableStreamError(this.assistantTail(entry));
        if (runtime.cancelTimer || !dropped || streamRetries >= MAX_STREAM_RETRIES) {
          if (failed !== undefined) throw failed;
          break;
        }
        streamRetries++;
        this.failTurnTools(entry, turn);
        runtime.currentAssistantId = null;
        runtime.currentThoughtId = null;
        this.addNotice(entry.chat, "Связь с моделью прервалась, продолжаю…", "info");
        logger.info("Retriable stream error; continuing the turn");
        promptBlocks = continueBlocks;
      }
      settlePrompt();
      if (this.entries.get(id) !== entry) return;
      // A newer steer owns the merged turn; a reconnect/kill settles this one.
      if (runtime.promptSeq !== turn) {
        this.failTurnTools(entry, turn);
        return;
      }
      this.failTurnTools(entry, turn);
      runtime.activeToolCalls?.clear();
      this.addSpent(entry, response?.usage);
      this.attachTurnStats(entry, response?.usage);
      this.refreshCursorUsage(entry);
      runtime.status = "idle";
      runtime.error = undefined;
      this.broadcastStatus(id);
      await this.flushSave(entry);
      this.resetIdleTimer(entry);
      this.processQueue(id);
    } catch (err) {
      settlePrompt();
      if (this.entries.get(id) !== entry) return;
      if (runtime.promptSeq !== turn) {
        this.failTurnTools(entry, turn);
        return;
      }
      this.failTurnTools(entry, turn);
      if (softSteer && !isAuthError(err)) {
        // A concurrent prompt is an optimistic soft steer: any refusal gets the
        // message back to the queue without touching the still-running turn or
        // marking the session itself as broken.
        runtime.steerUnsupported = true;
        runtime.promptSeq = previousSeq;
        chat.items = chat.items.filter((item) => item.id !== userItem.id);
        this.opts.broadcast({ type: "itemRemoved", chatId: id, id: userItem.id });
        runtime.queue.unshift({
          id: randomUUID(),
          text,
          context: usedContext.map((c) => ({ ...c })),
          steer: false,
        });
        for (const queued of runtime.queue) queued.steer = false;
        this.broadcastQueue(id);
        this.addNotice(
          chat,
          isActivePromptError(err)
            ? "Агент не принимает сообщение в текущий шаг — оно отправится после завершения хода."
            : "Не удалось передать сообщение в текущий шаг — оно отправится после завершения хода.",
          "info",
        );
        this.broadcastStatus(id);
        if (opts.force) {
          // "Сейчас" stays a force action even when the agent refuses a
          // concurrent prompt: stop the turn and send the queued message next.
          void this.cancel(id, { restoreDraft: false });
        }
        if ((runtime.activePrompts ?? 0) === 0) {
          runtime.status = "idle";
          runtime.error = undefined;
          this.broadcastStatus(id);
          await this.flushSave(entry);
          this.resetIdleTimer(entry);
          this.processQueue(id);
        }
        return;
      }
      runtime.activeToolCalls?.clear();
      if (isAuthError(err)) {
        runtime.status = "idle";
        runtime.error = undefined;
        this.broadcastStatus(id);
        await this.startAuthFlow(entry, session.authMethods);
      } else {
        this.setError(entry, errorMessage(err));
      }
    } finally {
      if (runtime.promptSeq === turn && runtime.cancelTimer) {
        clearTimeout(runtime.cancelTimer);
        runtime.cancelTimer = undefined;
      }
    }
  }

  /**
   * A steer the agent did not take goes back to the head of the queue. The
   * echoed user item is removed so it is not shown twice when it is sent later.
   */
  private requeueSteer(
    entry: ChatEntry,
    userItem: UserItem,
    context: ContextItem[],
    reason: "promptRequired" | "failed" | "unsupported" | "error",
  ): void {
    const { chat, runtime } = entry;
    chat.items = chat.items.filter((item) => item.id !== userItem.id);
    this.opts.broadcast({ type: "itemRemoved", chatId: chat.id, id: userItem.id });
    runtime.queue.unshift({
      id: randomUUID(),
      text: userItem.text,
      context: context.map((c) => ({ ...c })),
      steer: false,
    });
    if (reason === "unsupported") {
      for (const queued of runtime.queue) queued.steer = false;
    }
    this.broadcastQueue(chat.id);
    this.addNotice(
      chat,
      reason === "promptRequired"
        ? "Текущий ход уже завершается — сообщение отправится следующим."
        : reason === "unsupported"
          ? "Агент не поддерживает steering — сообщение встанет в очередь и отправится после текущего хода."
          : "Не удалось передать сообщение в текущий ход — оно встанет в очередь и отправится после текущего хода.",
      "info",
    );
    this.scheduleSave(entry);
    if (runtime.status !== "running") this.processQueue(chat.id);
  }

  async cancel(id: string, opts: { restoreDraft?: boolean } = {}): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    const { runtime } = entry;
    const session = runtime.session;
    if (!session) return;
    try {
      await session.cancel();
    } catch (err) {
      logger.error("Failed to cancel session", err);
    }
    // Return the cancelled prompt to the input so it can be edited and resent.
    const lastUser = opts.restoreDraft === false ? undefined : [...entry.chat.items].reverse().find((it) => it.kind === "user");
    if (lastUser && lastUser.kind === "user" && lastUser.text.trim() !== "") {
      entry.chat.draft = lastUser.text;
      this.opts.broadcast({ type: "draft", chatId: id, draft: lastUser.text });
      this.scheduleSave(entry);
    }
    if (runtime.cancelTimer) clearTimeout(runtime.cancelTimer);
    runtime.cancelTimer = setTimeout(() => {
      runtime.cancelTimer = undefined;
      if (this.entries.get(id) !== entry) return;
      if (runtime.status !== "running") return;
      logger.info("Cancel timed out; stopping the agent process");
      void this.killRuntime(entry).then(() => {
        if (this.entries.get(id) !== entry) return;
        // The agent never acknowledged the cancel: settle the turn here so the
        // queue is not stuck behind a dead prompt.
        runtime.status = "idle";
        runtime.error = undefined;
        this.broadcastStatus(id);
        this.processQueue(id);
      });
    }, 2000);
  }

  async reconnect(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (entry.chat.historySessionId) {
      // Reconnect on a read-only history tab means "resume this session".
      entry.chat.sessionId = entry.chat.historySessionId;
      entry.chat.historySessionId = undefined;
      this.rememberSession(entry.chat.sessionId);
    }
    await this.killRuntime(entry);
    this.clearOnlyNoticeItems(entry);
    entry.runtime.status = "idle";
    entry.runtime.error = undefined;
    this.opts.broadcast({ type: "state", state: this.getState() });
    try {
      await this.ensureRuntime(entry);
    } catch {
      return;
    }
    this.addNotice(entry.chat, "Подключено: " + this.resolveAgent(entry.chat).name, "info");
    this.processQueue(id);
  }

  async setAgent(id: string, agentId: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (entry.runtime.status === "running") {
      this.addNotice(entry.chat, "Остановите текущий прогон перед сменой агента.", "info");
      return;
    }
    const target = this.allAgents().find((a) => a.id === agentId);
    if (!target) return;
    const changed = entry.chat.agentId !== target.id;
    entry.chat.agentId = target.id;
    if (changed) {
      entry.chat.sessionId = undefined;
      entry.chat.historySessionId = undefined;
      entry.chat.usage = undefined;
      entry.runtime.agentUsage = false;
      entry.chat.model = this.rememberedModel(target.id);
      entry.chat.config = {};
      entry.runtime.configOptions = null;
      entry.runtime.models = null;
      entry.runtime.currentModelId = null;
    }
    await this.killRuntime(entry);
    this.clearOnlyNoticeItems(entry);
    entry.runtime.status = "idle";
    entry.runtime.error = undefined;
    this.scheduleSave(entry);
    this.opts.broadcast({ type: "state", state: this.getState() });
    this.warmup(id);
  }

  onSettingsChanged(): void {
    const active = this.activeId ? this.entries.get(this.activeId) : undefined;
    if (active && active.runtime.status === "error") {
      this.clearOnlyNoticeItems(active);
      active.runtime.status = "idle";
      active.runtime.error = undefined;
      this.opts.broadcast({ type: "state", state: this.getState() });
      this.warmup(active.chat.id);
      return;
    }
    this.opts.broadcast({ type: "state", state: this.getState() });
  }

  addContext(id: string, item: ContextItem): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.chat.context.push(item);
    entry.chat.updatedAt = Date.now();
    this.opts.broadcast({ type: "context", chatId: id, context: entry.chat.context });
    this.scheduleSave(entry);
  }

  removeContext(id: string, index: number): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (index < 0 || index >= entry.chat.context.length) return;
    entry.chat.context.splice(index, 1);
    entry.chat.updatedAt = Date.now();
    this.opts.broadcast({ type: "context", chatId: id, context: entry.chat.context });
    this.scheduleSave(entry);
  }

  setDraft(id: string, text: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.chat.draft = text;
    this.scheduleSave(entry);
  }

  answerQuestion(id: string, questionId: string, answer: QuestionAnswer): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    const { chat, runtime } = entry;
    const resolver = runtime.pendingQuestions.get(questionId);
    runtime.pendingQuestions.delete(questionId);
    const item = chat.items.find(
      (candidate): candidate is QuestionItem =>
        candidate.kind === "question" && candidate.question.questionId === questionId,
    );
    if (item) {
      item.question.resolved = true;
      this.opts.broadcast({
        type: "itemPatched",
        chatId: id,
        id: item.id,
        patch: { question: { ...item.question } },
      });
    }
    this.scheduleSave(entry);
    if (resolver) resolver(answer);
  }

  async setModel(id: string, modelId: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    try {
      await this.ensureRuntime(entry);
    } catch {
      return;
    }
    const session = entry.runtime.session;
    if (!session) return;
    try {
      const modelConfig = entry.runtime.configOptions?.find((c) => c.category === "model" || c.id === "model");
      const updated = await session.setModel(modelId, modelConfig?.id);
      if (updated) {
        entry.runtime.configOptions = updated;
        const modelOpt = updated.find((c) => c.category === "model" || c.id === "model");
        const nextId = modelOpt?.currentValue ?? modelId;
        entry.chat.model = nextId;
        entry.runtime.currentModelId = nextId;
        if (entry.runtime.models) entry.runtime.models.currentModelId = nextId;
        this.rememberModel(this.resolveAgent(entry.chat).id, nextId);
      } else {
        entry.chat.model = modelId;
        entry.runtime.currentModelId = modelId;
        this.rememberModel(this.resolveAgent(entry.chat).id, modelId);
        if (entry.runtime.models) entry.runtime.models.currentModelId = modelId;
        if (modelConfig) modelConfig.currentValue = modelId;
      }
      this.scheduleSave(entry);
      this.broadcastConfig(entry.chat);
    } catch (err) {
      this.addNotice(entry.chat, "Failed to set model: " + errorMessage(err), "error");
    }
  }

  async setConfig(id: string, configId: string, value: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    try {
      await this.ensureRuntime(entry);
    } catch {
      return;
    }
    const session = entry.runtime.session;
    if (!session) return;
    try {
      const updated = await session.setConfigOption(configId, value);
      entry.chat.config[configId] = value;
      if (updated) {
        entry.runtime.configOptions = updated;
        const modelOpt = updated.find((c) => c.category === "model" || c.id === "model");
        if (modelOpt) {
          entry.chat.model = modelOpt.currentValue;
          entry.runtime.currentModelId = modelOpt.currentValue;
          if (entry.runtime.models) entry.runtime.models.currentModelId = modelOpt.currentValue;
          this.rememberModel(this.resolveAgent(entry.chat).id, modelOpt.currentValue);
        }
      } else {
        const option = entry.runtime.configOptions?.find((candidate) => candidate.id === configId);
        if (option) option.currentValue = value;
        if (option && (option.category === "model" || option.id === "model")) {
          entry.chat.model = value;
          entry.runtime.currentModelId = value;
          if (entry.runtime.models) entry.runtime.models.currentModelId = value;
          this.rememberModel(this.resolveAgent(entry.chat).id, value);
        }
      }
      this.scheduleSave(entry);
      this.broadcastConfig(entry.chat);
    } catch (err) {
      this.addNotice(entry.chat, "Failed to set " + configId + ": " + errorMessage(err), "error");
    }
  }

  clearQueue(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.runtime.queue = [];
    this.broadcastQueue(id);
    this.scheduleSave(entry);
  }

  private broadcastQueue(chatId: string): void {
    const entry = this.entries.get(chatId);
    if (!entry) return;
    this.opts.broadcast({
      type: "queue",
      chatId,
      queue: entry.runtime.queue.map((q) => ({ id: q.id, text: q.text, context: q.context, steer: q.steer })),
    });
  }

  removeQueueItem(id: string, queueId: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.runtime.queue = entry.runtime.queue.filter((item) => item.id !== queueId);
    this.broadcastQueue(id);
  }

  /** "Сейчас": deliver a queued message now (steer if the agent is running). */
  steerQueueItem(id: string, queueId: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    const { runtime } = entry;
    const index = runtime.queue.findIndex((item) => item.id === queueId);
    if (index < 0) return;
    const [item] = runtime.queue.splice(index, 1);
    const running = runtime.status === "running" && !runtime.connecting;
    if (runtime.connecting || (running && (runtime.pendingQuestions.size > 0 || runtime.pendingPermissions.size > 0))) {
      // Still connecting or blocked on a card: keep it at the head.
      runtime.queue.unshift(item);
      this.broadcastQueue(id);
      return;
    }
    if (running && runtime.steerUnsupported === true) {
      // This agent cannot take a concurrent prompt: the only way "now" is to
      // stop the live turn and let the queue send this message next.
      item.steer = false;
      for (const queued of runtime.queue) queued.steer = false;
      runtime.queue.unshift(item);
      this.broadcastQueue(id);
      this.addNotice(entry.chat, "Останавливаю текущий ход, чтобы отправить сообщение.", "info");
      void this.cancel(id, { restoreDraft: false });
      return;
    }
    this.broadcastQueue(id);
    void this.send(id, item.text, item.context, {
      mode: running ? "steer" : "queue",
      immediate: true,
      force: true,
      frozenContext: true,
    });
  }

  editQueueItem(id: string, queueId: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    const item = entry.runtime.queue.find((candidate) => candidate.id === queueId);
    if (!item) return;
    entry.runtime.queue = entry.runtime.queue.filter((candidate) => candidate.id !== queueId);
    entry.chat.draft = item.text;
    entry.chat.context = item.context.map((c) => ({ ...c }));
    this.broadcastQueue(id);
    this.opts.broadcast({ type: "draft", chatId: id, draft: entry.chat.draft });
    this.opts.broadcast({ type: "context", chatId: id, context: entry.chat.context });
    this.scheduleSave(entry);
  }

  restoreComposer(id: string, text: string, context: ContextItem[]): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.chat.draft = text;
    entry.chat.context = (context ?? []).map((c) => ({ ...c }));
    this.opts.broadcast({ type: "draft", chatId: id, draft: text });
    this.opts.broadcast({ type: "context", chatId: id, context: entry.chat.context });
    this.scheduleSave(entry);
  }

  private processQueue(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.runtime.status === "running") return;
    const next = entry.runtime.queue.shift();
    this.broadcastQueue(id);
    if (next) void this.send(id, next.text, next.context, { frozenContext: true });
  }

  /**
   * A tool call settled: this is the point where the agent's next step starts.
   * Steer messages waiting in the queue are injected into that boundary (one
   * per step) instead of waiting for the whole turn to end.
   */
  private scheduleSteerAfterStep(entry: ChatEntry): void {
    const { runtime } = entry;
    if (runtime.status !== "running" || runtime.connecting) return;
    if ((runtime.activeToolCalls?.size ?? 0) > 0) return;
    if (runtime.steerUnsupported === true) return;
    if (!runtime.queue.some((item) => item.steer === true)) return;
    if (runtime.pendingQuestions.size > 0 || runtime.pendingPermissions.size > 0) return;
    if (runtime.steerDispatchTimer) return;
    runtime.steerDispatchTimer = setTimeout(() => {
      runtime.steerDispatchTimer = undefined;
      if (this.entries.get(entry.chat.id) !== entry) return;
      if (runtime.status !== "running" || runtime.connecting) return;
      if ((runtime.activeToolCalls?.size ?? 0) > 0) return;
      if (runtime.steerUnsupported === true) return;
      const index = runtime.queue.findIndex((item) => item.steer === true);
      if (index < 0) return;
      const [item] = runtime.queue.splice(index, 1);
      this.broadcastQueue(entry.chat.id);
      void this.send(entry.chat.id, item.text, item.context, {
        mode: "steer",
        immediate: true,
        frozenContext: true,
      });
    }, 0);
  }

  async openFile(rawPath: string, line?: number): Promise<void> {
    // Paths from tool inputs are agent-side (e.g. /workspace/... in Docker) or relative.
    const activeChat = this.activeId ? this.entries.get(this.activeId)?.chat : undefined;
    let filePath = mapAgentToLocal(rawPath, this.pathMap(activeChat));
    const root = this.opts.workspaceFolders()[0];
    if (root !== undefined && !path.isAbsolute(filePath)) filePath = path.join(root, filePath);
    if (!isInsideWorkspace(filePath, this.opts.workspaceFolders())) {
      this.noticeActive("Path outside workspace: " + filePath, "error");
      return;
    }
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(filePath));
    } catch {
      this.noticeActive("File not found: " + filePath, "error");
      return;
    }
    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
      const editor = await vscode.window.showTextDocument(document);
      if (line !== undefined) {
        const position = new vscode.Position(Math.max(0, line - 1), 0);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position));
      }
    } catch (err) {
      logger.error("Failed to open file " + filePath, err);
      this.noticeActive("Could not open " + filePath + ": " + errorMessage(err), "error");
    }
  }

  async openDiff(filePath: string, oldText: string, newText: string): Promise<void> {
    try {
      const dir = path.join(this.opts.context.globalStorageUri.fsPath, "tmp");
      await fs.mkdir(dir, { recursive: true });
      const base = path.basename(filePath);
      const hash = createHash("sha1")
        .update(filePath)
        .update(String(Date.now()))
        .update(String(Math.random()))
        .digest("hex")
        .slice(0, 8);
      const oldPath = path.join(dir, hash + "-" + base);
      await fs.writeFile(oldPath, oldText, "utf8");
      let newPath = filePath;
      try {
        await fs.access(filePath);
      } catch {
        newPath = path.join(dir, hash + "-new-" + base);
        await fs.writeFile(newPath, newText, "utf8");
      }
      await vscode.commands.executeCommand(
        "vscode.diff",
        vscode.Uri.file(oldPath),
        vscode.Uri.file(newPath),
        "ACP diff: " + base,
      );
    } catch (err) {
      logger.error("Failed to open diff for " + filePath, err);
      this.noticeActive("Could not open diff for " + filePath + ": " + errorMessage(err), "error");
    }
  }

  async dispose(): Promise<void> {
    for (const entry of [...this.entries.values()]) {
      this.clearTimers(entry.runtime);
      if (entry.runtime.saveTimer) {
        clearTimeout(entry.runtime.saveTimer);
        entry.runtime.saveTimer = undefined;
      }
      try {
        await this.opts.store.save(entry.chat);
      } catch (err) {
        logger.error("Failed to flush chat on dispose", err);
      }
      try {
        await this.killRuntime(entry);
      } catch (err) {
        logger.error("Failed to stop agent process on dispose", err);
      }
    }
    try {
      await this.hostBashMcp.close();
    } catch (err) {
      logger.error("Failed to stop host-bash MCP server on dispose", err);
    }
  }

  // ---- runtime ----

  private createEntry(chat: StoredChat): ChatEntry {
    this.failStaleTools(chat);
    return {
      chat,
      runtime: {
        status: "idle",
        promptSeq: 0,
        activePrompts: 0,
        activeToolCalls: new Set(),
        toolTurns: new Map(),
        pendingQuestions: new Map(),
        pendingPermissions: new Map(),
        currentModelId: chat.model ?? null,
        queue: [],
        awaitingAgent: !!chat.sessionId,
      },
    };
  }

  private failStaleTools(chat: StoredChat): void {
    // A persisted in-progress tool cannot survive an extension reload.
    for (const item of chat.items) {
      if (item.kind === "tool" && (item.status === "pending" || item.status === "in_progress")) {
        item.status = "failed";
      }
    }
  }

  private failTurnTools(entry: ChatEntry, turn: number): void {
    const map = entry.runtime.toolTurns;
    if (!map || map.size === 0) return;
    let changed = false;
    for (const item of entry.chat.items) {
      if (item.kind !== "tool" || map.get(item.id) !== turn) continue;
      map.delete(item.id);
      if (item.status !== "pending" && item.status !== "in_progress") continue;
      item.status = "failed";
      changed = true;
      this.opts.broadcast({ type: "itemPatched", chatId: entry.chat.id, id: item.id, patch: { status: "failed" } });
    }
    if (changed) this.scheduleSave(entry);
  }

  private failAllRunningTools(entry: ChatEntry): void {
    entry.runtime.toolTurns?.clear();
    entry.runtime.activeToolCalls?.clear();
    let changed = false;
    for (const item of entry.chat.items) {
      if (item.kind !== "tool" || (item.status !== "pending" && item.status !== "in_progress")) continue;
      item.status = "failed";
      changed = true;
      this.opts.broadcast({ type: "itemPatched", chatId: entry.chat.id, id: item.id, patch: { status: "failed" } });
    }
    if (changed) this.scheduleSave(entry);
  }

  private allAgents(): AgentProfile[] {
    const settings = this.opts.settings();
    if (settings.agents.length > 0) return settings.agents;
    const cmd = settings.command.trim() || "agent";
    return [
      {
        id: "default",
        name: path.basename(cmd).replace(/\.(cmd|bat|exe|sh)$/i, "") || "Agent",
        command: cmd,
        args: settings.args,
        cwd: settings.cwd,
        agentCwd: settings.agentCwd,
        env: settings.env,
        pathMap: settings.pathMap,
        hostBash: settings.hostBash?.enabled ?? false,
      },
    ];
  }

  private defaultAgentId(): string {
    const settings = this.opts.settings();
    const list = this.allAgents();
    if (settings.defaultAgent) {
      const found = list.find((a) => a.id === settings.defaultAgent);
      if (found) return found.id;
    }
    return list[0].id;
  }

  private resolveAgent(chat: StoredChat): AgentProfile {
    const list = this.allAgents();
    if (chat.agentId) {
      const found = list.find((a) => a.id === chat.agentId);
      if (found) return found;
    }
    const defId = this.defaultAgentId();
    return list.find((a) => a.id === defId) ?? list[0];
  }

  private agentViews(): AgentProfileView[] {
    return this.allAgents().map((a) => ({ id: a.id, name: a.name, command: a.command }));
  }

  private consumeHostBashOutput(runtime: ChatRuntime, rawInput: string | undefined): string | undefined {
    const list = runtime.hostBashOutputs;
    if (!list || list.length === 0) return undefined;
    let cmd = "";
    if (rawInput) {
      try {
        const parsed = JSON.parse(rawInput) as Record<string, unknown>;
        if (typeof parsed.command === "string") cmd = parsed.command;
        else if (parsed.args && typeof parsed.args === "object" && !Array.isArray(parsed.args)) {
          const nested = parsed.args as Record<string, unknown>;
          if (typeof nested.command === "string") cmd = nested.command;
        }
      } catch {
        // ignore
      }
    }
    const idx = cmd ? list.findIndex((item) => item.command === cmd) : 0;
    const match = idx >= 0 ? list.splice(idx, 1)[0] : list.shift();
    return match?.output;
  }

  private clearOnlyNoticeItems(entry: ChatEntry): void {
    const hasConversation = entry.chat.items.some((it) => it.kind !== "notice");
    if (!hasConversation && entry.chat.items.length > 0) {
      entry.chat.items = [];
    }
  }

  private pathMap(chat?: StoredChat): PathMapEntry[] {
    const vars = { workspaceFolder: this.opts.workspaceFolders()[0] ?? process.cwd() };
    const entries = chat ? this.resolveAgent(chat).pathMap : this.opts.settings().pathMap;
    return entries.map((entry) => ({
      from: expandVars(entry.from, vars),
      to: expandVars(entry.to, vars),
    }));
  }

  private formatStartError(agent: AgentProfile, runtime: ChatRuntime, err: unknown): string {
    const spawnErr = runtime.spawnError as (NodeJS.ErrnoException & { message: string }) | undefined;
    if (spawnErr?.code === "ENOENT") {
      return `Команда «${agent.command}» не найдена. Выберите другого агента внизу или настройте acpChat.agents.`;
    }
    if (spawnErr) {
      return `Не удалось запустить «${agent.name}» (${agent.command}): ${spawnErr.message}`;
    }
    const tail = (runtime.stderrTail ?? []).filter((l) => l.trim() !== "");
    const codePart = runtime.exitCode !== undefined && runtime.exitCode !== null ? ` (код ${runtime.exitCode})` : "";
    if (tail.length > 0) {
      return `Агент «${agent.name}» завершился${codePart}:\n${tail.join("\n")}`;
    }
    return `Не удалось подключиться к «${agent.name}»${codePart}: ${errorMessage(err)}`;
  }

  private async ensureRuntime(entry: ChatEntry): Promise<void> {
    const runtime = entry.runtime;
    if (runtime.ready && runtime.session && runtime.client && !runtime.client.closed && runtime.transport?.alive) {
      return;
    }
    if (runtime.starting) {
      await runtime.starting;
      return;
    }
    const task = this.spawnRuntime(entry).finally(() => {
      if (runtime.starting === task) runtime.starting = undefined;
    });
    runtime.starting = task;
    await task;
  }

  private async spawnRuntime(entry: ChatEntry): Promise<void> {
    const { chat, runtime } = entry;
    const settings = this.opts.settings();
    const agent = this.resolveAgent(chat);
    chat.agentId = agent.id;
    const vars = { workspaceFolder: this.opts.workspaceFolders()[0] ?? process.cwd() };
    const cwd = expandVars(agent.cwd, vars);
    if (!path.isAbsolute(cwd)) {
      const message = "ACP cwd is not absolute: " + cwd;
      this.setError(entry, message);
      throw new Error(message);
    }
    const agentCwd = agent.agentCwd ? expandVars(agent.agentCwd, vars) : cwd;

    if (runtime.transport) await this.killRuntime(entry);
    await this.enforceProcessLimit(entry);

    runtime.ready = false;
    runtime.status = "starting";
    runtime.error = undefined;
    runtime.steerUnsupported = false;
    runtime.activePrompts = 0;
    runtime.activeToolCalls = new Set();
    runtime.stderrTail = [];
    runtime.spawnError = undefined;
    runtime.exitCode = undefined;
    runtime.lastSpawn = Date.now();
    this.broadcastStatus(chat.id);

    let cidFile: string | undefined;
    if (agent.hostBash) {
      cidFile = cidFilePath(chat.id);
      await fs.rm(cidFile, { force: true }).catch(() => undefined);
      runtime.cidFile = cidFile;
    } else {
      runtime.cidFile = undefined;
    }

    const transport = new ChildProcessTransport({
      command: agent.command,
      args: agent.args,
      cwd,
      env: cidFile ? { ...agent.env, ACP_CHAT_CIDFILE: cidFile } : agent.env,
      onStderr: (line) => {
        logger.info("[stderr] " + line);
        if (runtime.stderrTail) {
          runtime.stderrTail.push(line);
          if (runtime.stderrTail.length > 6) runtime.stderrTail.shift();
        }
      },
      onSpawnError: (err) => {
        logger.error("Spawn failed for " + agent.command, err);
        runtime.spawnError = err;
      },
    });
    const client = new AcpClient(transport, {
      onProtocol: (dir, line) => {
        if (this.opts.settings().logProtocol) logger.protocol(dir, line);
      },
      onNotification: (method) => {
        if (method !== "session/update") logger.info("[notification] " + method);
      },
      onClose: (code) => {
        if (runtime.client === client && this.entries.get(chat.id) === entry) {
          runtime.exitCode = code;
          this.handleProcessClose(entry, code);
        }
      },
    });
    const mcpServers: AcpMcpServer[] = [];
    if (agent.hostBash) {
      try {
        const port = await this.hostBashMcp.ensureStarted();
        const route = this.hostBashMcp.registerRoute({
          workspaceRoot: cwd,
          pathMap: this.pathMap(chat),
          permissionMode: () => this.opts.settings().permissionMode,
          bashPath: () => this.opts.settings().hostBash?.bashPath ?? "",
          defaultTimeoutMs: () => this.opts.settings().hostBash?.defaultTimeoutMs ?? 120_000,
          onLog: (line) => logger.info(line),
          onResult: (command, result) => {
            const parts: string[] = [];
            if (result.stdout) parts.push(result.stdout.trimEnd());
            if (result.stderr) parts.push(result.stderr.trimEnd());
            if (result.timedOut) parts.push(`[timed out after ${result.durationMs}ms]`);
            else if (result.exitCode !== 0 && result.exitCode !== null) parts.push(`[exit ${result.exitCode}]`);
            const list = runtime.hostBashOutputs ?? [];
            list.push({ command, output: truncate(parts.join("\n")) });
            if (list.length > 20) list.shift();
            runtime.hostBashOutputs = list;
          },
        });
        runtime.hostBashRoute = route;
        const hostAddr = settings.hostBash?.hostAddress?.trim() || "host.docker.internal";
        mcpServers.push({
          type: "http",
          name: "host-shell",
          url: `http://${hostAddr}:${port}${route.path}`,
          headers: [{ name: "Authorization", value: `Bearer ${route.token}` }],
        });
        logger.info(`[host_bash] registered MCP route http://${hostAddr}:${port}${route.path}`);
      } catch (err) {
        logger.error("Failed to start host-bash MCP server", err);
        this.addNotice(chat, "Не удалось запустить MCP-сервер host_bash: " + errorMessage(err), "error");
      }
    }

    const session = new AcpSession(client, {
      agentCwd,
      permissionMode: settings.permissionMode,
      mcpServers,
      handlers: {
        onUpdate: (update) => this.applyUpdate(entry, update),
        onQuestion: (question) => this.handleQuestion(entry, question),
        onPermission: (request) => this.handlePermission(entry, request),
        onNotice: (text, level) => this.addNotice(chat, text, level ?? "info"),
        onAuthRequired: (methods) => {
          this.addNotice(chat, "Authentication required", "error");
          void this.startAuthFlow(entry, methods);
        },
        onConfig: (configOptions, models) => {
          runtime.configOptions = configOptions;
          runtime.models = models;
          if (models?.currentModelId) runtime.currentModelId = models.currentModelId;
          this.broadcastConfig(chat);
        },
        onModes: (modes) => {
          runtime.modes = modes;
          this.broadcastModes(chat.id);
        },
        onCommands: (commands) => {
          runtime.commands = commands;
          this.broadcastCommands(chat.id);
        },
        onOpenUrl: (url) => this.opts.openExternal(url),
      },
    });
    runtime.transport = transport;
    runtime.client = client;
    runtime.session = session;
    transport.start();

    try {
      await session.initialize();
    } catch (err) {
      if (isAuthError(err)) {
        runtime.status = "idle";
        runtime.error = undefined;
        runtime.ready = false;
        this.broadcastStatus(chat.id);
        await this.startAuthFlow(entry, session.authMethods);
        throw new Error("Authentication required");
      }
      this.setError(entry, this.formatStartError(agent, runtime, err));
      throw err instanceof Error ? err : new Error(String(err));
    }

    try {
      if (chat.sessionId && session.agentCapabilities?.loadSession) {
        try {
          const suppressReplay = chat.items.length > 0;
          runtime.replaying = suppressReplay;
          let loaded;
          try {
            loaded = await session.loadSession(chat.sessionId);
          } finally {
            runtime.replaying = false;
          }
          chat.sessionId = loaded.sessionId ?? chat.sessionId;
          this.rememberSession(chat.sessionId);
        } catch (err) {
          logger.info("session/load failed: " + errorMessage(err));
          this.addNotice(chat, "Could not restore previous session; starting a new one", "info");
          chat.usage = undefined;
          const created = await session.newSession();
          chat.sessionId = created.sessionId ?? session.sessionId ?? chat.sessionId;
          this.rememberSession(chat.sessionId);
        }
      } else {
        const created = await session.newSession();
        chat.sessionId = created.sessionId ?? session.sessionId ?? chat.sessionId;
        this.rememberSession(chat.sessionId);
      }
    } catch (err) {
      if (isAuthError(err)) {
        runtime.status = "idle";
        runtime.error = undefined;
        runtime.ready = false;
        this.broadcastStatus(chat.id);
        await this.startAuthFlow(entry, session.authMethods);
        throw new Error("Authentication required");
      }
      this.setError(entry, this.formatStartError(agent, runtime, err));
      throw err instanceof Error ? err : new Error(String(err));
    }

    if (this.entries.get(chat.id) !== entry) {
      await this.killRuntime(entry);
      return;
    }
    runtime.ready = true;
    runtime.status = "idle";
    runtime.error = undefined;
    runtime.awaitingAgent = false;
    this.scheduleSave(entry);
    this.broadcastStatus(chat.id);
    this.refreshCursorUsage(entry);
    await this.applyRememberedModel(entry);
  }

  /** Pending prompt responses no longer own the run after the session is gone. */
  private invalidatePrompts(runtime: ChatRuntime): void {
    runtime.promptSeq = (runtime.promptSeq ?? 0) + 1;
    runtime.activePrompts = 0;
    runtime.activeToolCalls?.clear();
  }

  private async killRuntime(entry: ChatEntry): Promise<void> {
    const runtime = entry.runtime;
    if (runtime.ready) runtime.awaitingAgent = true;
    runtime.ready = false;
    this.clearTimers(runtime);
    const client = runtime.client;
    const transport = runtime.transport;
    runtime.client = undefined;
    runtime.transport = undefined;
    runtime.session = undefined;
    this.invalidatePrompts(runtime);
    this.failAllRunningTools(entry);
    runtime.hostBashRoute?.unregister();
    runtime.hostBashRoute = undefined;
    this.resolvePendingQuestions(entry, { action: "cancel" });
    this.resolvePendingPermissions(entry, { outcome: "cancelled" });
    client?.dispose();
    const cidFile = runtime.cidFile;
    runtime.cidFile = undefined;
    if (transport) {
      try {
        await transport.kill();
      } catch (err) {
        logger.error("Failed to stop agent process", err);
      }
    }
    if (cidFile) {
      try {
        await stopContainer(cidFile);
      } catch (err) {
        logger.error("Failed to stop Docker container", err);
      }
    }
  }

  private handleProcessClose(entry: ChatEntry, code: number | null): void {
    if (this.entries.get(entry.chat.id) !== entry) return;
    const { chat, runtime } = entry;
    if (!runtime.client && !runtime.transport) return;
    const wasStarting = runtime.status === "starting";
    const wasRunning = runtime.status === "running";
    runtime.ready = false;
    this.clearTimers(runtime);
    runtime.client = undefined;
    runtime.transport = undefined;
    runtime.session = undefined;
    this.invalidatePrompts(runtime);
    this.failAllRunningTools(entry);
    runtime.hostBashRoute?.unregister();
    runtime.hostBashRoute = undefined;
    this.resolvePendingQuestions(entry, { action: "cancel" });
    this.resolvePendingPermissions(entry, { outcome: "cancelled" });
    if (wasStarting) {
      if (runtime.status === "starting") {
        runtime.status = "idle";
        runtime.error = undefined;
        this.broadcastStatus(chat.id);
      }
      return;
    }
    if (wasRunning) {
      const tail = (runtime.stderrTail ?? []).filter((l) => l.trim() !== "");
      const codePart = code !== null ? ` (код ${code})` : "";
      const msg =
        tail.length > 0
          ? `Процесс агента завершился${codePart}:\n${tail.join("\n")}`
          : `Процесс агента завершился${codePart}`;
      runtime.status = "error";
      runtime.error = msg;
      this.addNotice(chat, msg, "error");
    } else {
      runtime.status = "idle";
      runtime.error = undefined;
    }
    this.broadcastStatus(chat.id);
    this.scheduleSave(entry);
  }

  private async enforceProcessLimit(entry: ChatEntry): Promise<void> {
    const max = this.opts.settings().maxActiveProcesses;
    if (!Number.isFinite(max) || max <= 0) return;
    let alive = [...this.entries.values()].filter(
      (candidate) => candidate !== entry && candidate.runtime.transport?.alive,
    );
    while (alive.length >= max) {
      const victim = alive
        .filter((candidate) => candidate.runtime.status !== "running" && candidate.runtime.status !== "starting")
        .sort((a, b) => (a.runtime.lastSpawn ?? 0) - (b.runtime.lastSpawn ?? 0))[0];
      if (!victim) return;
      logger.info("Stopping the oldest idle chat to stay within maxActiveProcesses");
      await this.killRuntime(victim);
      victim.runtime.status = "idle";
      this.broadcastStatus(victim.chat.id);
      alive = alive.filter((candidate) => candidate !== victim);
    }
  }

  private resetIdleTimer(entry: ChatEntry): void {
    const runtime = entry.runtime;
    if (runtime.idleTimer) {
      clearTimeout(runtime.idleTimer);
      runtime.idleTimer = undefined;
    }
    const minutes = this.opts.settings().idleTimeoutMinutes;
    if (!Number.isFinite(minutes) || minutes <= 0) return;
    runtime.idleTimer = setTimeout(() => {
      runtime.idleTimer = undefined;
      if (this.entries.get(entry.chat.id) !== entry) return;
      if (runtime.status === "running" || runtime.status === "starting") return;
      logger.info("Idle timeout: stopping the agent process");
      void this.killRuntime(entry).then(() => {
        runtime.status = "idle";
        runtime.error = undefined;
        this.broadcastStatus(entry.chat.id);
      });
    }, minutes * 60000);
  }

  private clearTimers(runtime: ChatRuntime): void {
    if (runtime.idleTimer) {
      clearTimeout(runtime.idleTimer);
      runtime.idleTimer = undefined;
    }
    if (runtime.cancelTimer) {
      clearTimeout(runtime.cancelTimer);
      runtime.cancelTimer = undefined;
    }
    if (runtime.usageTimer) {
      clearTimeout(runtime.usageTimer);
      runtime.usageTimer = undefined;
    }
    if (runtime.steerDispatchTimer) {
      clearTimeout(runtime.steerDispatchTimer);
      runtime.steerDispatchTimer = undefined;
    }
  }

  // ---- streaming updates ----

  private applyUpdate(entry: ChatEntry, update: SessionUpdate): void {
    if (this.entries.get(entry.chat.id) !== entry) return;
    // session/load replays history we already persist; do not duplicate it.
    if (entry.runtime.replaying && update.sessionUpdate !== "usage_update") return;
    const { chat, runtime } = entry;
    switch (update.sessionUpdate) {
      case "usage_update": {
        const u = update as unknown as { used?: unknown; size?: unknown; cost?: { amount?: unknown; currency?: unknown } | null };
        runtime.agentUsage = true;
        const usage = this.usageOf(chat, "agent");
        if (typeof u.used === "number" && Number.isFinite(u.used)) usage.used = u.used;
        if (typeof u.size === "number" && u.size > 0) usage.size = u.size;
        if (u.cost && typeof u.cost.amount === "number") {
          usage.cost = { amount: u.cost.amount, currency: typeof u.cost.currency === "string" ? u.cost.currency : "USD" };
        }
        if (runtime.compactionAwaitingSize && usage.used !== undefined) {
          const item = chat.items.find(
            (candidate): candidate is CompactionItem => candidate.kind === "compaction" && candidate.id === runtime.compactionAwaitingSize,
          );
          runtime.compactionAwaitingSize = undefined;
          if (item) {
            item.after = usage.used;
            this.opts.broadcast({ type: "itemPatched", chatId: chat.id, id: item.id, patch: { after: item.after } });
          }
        }
        this.broadcastUsage(entry);
        return;
      }
      case "compaction_update": {
        const u = update as unknown as { compactionId?: string; status?: string; summary?: ContentBlock[] | null; error?: string | null };
        const status: CompactionItem["status"] =
          u.status === "in_progress" ? "running" : u.status === "completed" ? "done" : "failed";
        const item = this.compactionItem(entry, u.compactionId ?? "");
        const patch: Record<string, unknown> = { status };
        item.status = status;
        const summary = (u.summary ?? []).map(contentText).filter((text): text is string => text !== null).join("\n");
        if (summary !== "") {
          item.summary = truncate(summary);
          patch.summary = item.summary;
        }
        if (status === "failed") {
          item.error = u.status === "cancelled" ? "отменено" : (u.error ?? undefined);
          patch.error = item.error;
        }
        if (status === "done") {
          this.usageOf(chat).compactions += 1;
          runtime.compactionAwaitingSize = item.id;
          this.broadcastUsage(entry);
        }
        this.opts.broadcast({ type: "itemPatched", chatId: chat.id, id: item.id, patch });
        this.scheduleSave(entry);
        return;
      }
      case "compaction_summary_chunk": {
        const u = update as unknown as { compactionId?: string; content?: ContentBlock };
        const text = contentText(u.content);
        if (text === null) return;
        const item = this.compactionItem(entry, u.compactionId ?? "");
        item.summary = truncate((item.summary ?? "") + text);
        this.opts.broadcast({ type: "itemPatched", chatId: chat.id, id: item.id, patch: { summary: item.summary } });
        this.scheduleSave(entry);
        return;
      }
      case "agent_message_chunk": {
        const text = contentText((update as unknown as { content: ContentBlock }).content);
        if (text === null) return;
        const chunk = truncate(text);
        const last = chat.items[chat.items.length - 1];
        let id = runtime.currentAssistantId ?? null;
        if (!id || !last || last.id !== id || last.kind !== "assistant") {
          id = randomUUID();
          const item: ChatItem = { kind: "assistant", id, text: "" };
          chat.items.push(item);
          runtime.currentAssistantId = id;
          this.opts.broadcast({ type: "itemAdded", chatId: chat.id, item });
        }
        const item = chat.items.find(
          (candidate): candidate is AssistantItem => candidate.kind === "assistant" && candidate.id === id,
        );
        if (!item) return;
        item.text += chunk;
        this.opts.broadcast({ type: "itemPatched", chatId: chat.id, id: item.id, patch: {}, appendText: chunk });
        this.scheduleSave(entry);
        return;
      }
      case "agent_thought_chunk": {
        const text = contentText((update as unknown as { content: ContentBlock }).content);
        if (text === null) return;
        const chunk = truncate(text);
        const last = chat.items[chat.items.length - 1];
        let id = runtime.currentThoughtId ?? null;
        if (!id || !last || last.id !== id || last.kind !== "thought") {
          id = randomUUID();
          const item: ChatItem = { kind: "thought", id, text: "" };
          chat.items.push(item);
          runtime.currentThoughtId = id;
          this.opts.broadcast({ type: "itemAdded", chatId: chat.id, item });
        }
        const item = chat.items.find(
          (candidate): candidate is ThoughtItem => candidate.kind === "thought" && candidate.id === id,
        );
        if (!item) return;
        item.text += chunk;
        this.opts.broadcast({ type: "itemPatched", chatId: chat.id, id: item.id, patch: {}, appendText: chunk });
        this.scheduleSave(entry);
        return;
      }
      case "tool_call": {
        const call = update as unknown as ToolCallUpdate;
        const map = this.pathMap(chat);
        const item: ToolItem = {
          kind: "tool",
          id: randomUUID(),
          toolCallId: call.toolCallId ?? "",
          title: call.title ?? "Tool",
          toolKind: call.kind ?? "other",
          status: call.status ?? "pending",
          content: this.mapContent(call.content, chat),
          locations: (call.locations ?? []).map((location) => ({
            path: mapAgentToLocal(location.path, map),
            line: location.line ?? undefined,
          })),
          rawInput: call.rawInput !== undefined ? stringifyJson(call.rawInput) : undefined,
        };
        runtime.currentAssistantId = null;
        chat.items.push(item);
        runtime.toolTurns?.set(item.id, runtime.promptSeq ?? 0);
        if (!isSettledToolStatus(item.status)) {
          runtime.activeToolCalls?.add(item.toolCallId);
        } else if ((runtime.activeToolCalls?.size ?? 0) === 0) {
          this.scheduleSteerAfterStep(entry);
        }
        this.opts.broadcast({ type: "itemAdded", chatId: chat.id, item });
        this.scheduleSave(entry);
        return;
      }
      case "tool_call_update": {
        const call = update as unknown as ToolCallUpdate;
        const map = this.pathMap(chat);
        // Newest first: some agents restart their tool call counters on every prompt.
        const toolCallId = call.toolCallId ?? "";
        let item: ToolItem | undefined;
        for (let i = chat.items.length - 1; i >= 0; i--) {
          const candidate = chat.items[i];
          if (candidate.kind === "tool" && candidate.toolCallId === toolCallId) {
            item = candidate;
            break;
          }
        }
        if (!item) return;
        const patch: Record<string, unknown> = {};
        if (call.status) {
          item.status = call.status;
          patch.status = call.status;
        }
        if (call.title) {
          item.title = call.title;
          patch.title = call.title;
        }
        if (call.rawInput !== undefined) {
          const serialized = stringifyJson(call.rawInput);
          item.rawInput = serialized;
          patch.rawInput = serialized;
        }
        if (call.content && call.content.length > 0) {
          item.content.push(...this.mapContent(call.content, chat));
          patch.content = item.content;
        }
        if (call.locations && call.locations.length > 0) {
          for (const location of call.locations) {
            const view = {
              path: mapAgentToLocal(location.path, map),
              line: location.line ?? undefined,
            };
            const exists = item.locations.some(
              (known) => known.path === view.path && known.line === view.line,
            );
            if (!exists) item.locations.push(view);
          }
          patch.locations = item.locations;
        }
        if (call.rawOutput !== undefined) {
          let output = truncate(stringifyValue(call.rawOutput));
          if (item.toolKind !== "execute") output = mapAgentPathsInText(output, map);
          if (/\bhost_bash\b/i.test(item.title) && /^\s*\{\s*"success"\s*:\s*(true|false)\s*\}\s*$/.test(output)) {
            const captured = this.consumeHostBashOutput(runtime, item.rawInput);
            if (captured !== undefined) output = captured;
          }
          item.rawOutput = output;
          patch.rawOutput = output;
        }
        const settled = isSettledToolStatus(call.status);
        if (settled) {
          runtime.toolTurns?.delete(item.id);
          runtime.activeToolCalls?.delete(item.toolCallId);
          if ((runtime.activeToolCalls?.size ?? 0) === 0) this.scheduleSteerAfterStep(entry);
        } else if (call.status !== undefined) {
          runtime.activeToolCalls?.add(item.toolCallId);
        }
        this.opts.broadcast({ type: "itemPatched", chatId: chat.id, id: item.id, patch });
        this.scheduleSave(entry);
        if (settled) this.scheduleCursorUsage(entry);
        return;
      }
      case "plan": {
        const rawEntries = (update as unknown as { entries?: PlanEntry[] }).entries ?? [];
        const entries: PlanEntry[] = rawEntries.map((planEntry) => ({
          content: planEntry.content,
          status: normalizePlanStatus(planEntry.status),
          priority: planEntry.priority,
        }));
        let item: PlanItem | undefined;
        if (runtime.planItemId) {
          item = chat.items.find(
            (candidate): candidate is PlanItem =>
              candidate.kind === "plan" && candidate.id === runtime.planItemId,
          );
        }
        if (item) {
          item.entries = entries;
          this.opts.broadcast({ type: "itemPatched", chatId: chat.id, id: item.id, patch: { entries } });
        } else {
          item = { kind: "plan", id: randomUUID(), entries };
          chat.items.push(item);
          runtime.planItemId = item.id;
          this.opts.broadcast({ type: "itemAdded", chatId: chat.id, item });
        }
        this.scheduleSave(entry);
        return;
      }
      case "config_option_update": {
        const opts = (update as unknown as { configOptions?: ConfigOption[] }).configOptions;
        if (Array.isArray(opts)) {
          runtime.configOptions = opts;
          const modelOpt = opts.find((c) => c.category === "model" || c.id === "model");
          if (modelOpt) {
            runtime.currentModelId = modelOpt.currentValue;
            if (runtime.models) runtime.models.currentModelId = modelOpt.currentValue;
          }
          this.broadcastConfig(chat);
        }
        return;
      }
      case "available_commands_update": {
        const commands = (update as { availableCommands?: AvailableCommand[] }).availableCommands;
        runtime.commands = Array.isArray(commands) ? commands : [];
        this.broadcastCommands(chat.id);
        return;
      }
      case "current_mode_update": {
        const modeId = (update as { currentModeId?: string }).currentModeId;
        if (typeof modeId === "string" && runtime.modes) {
          runtime.modes = { ...runtime.modes, currentModeId: modeId };
          this.broadcastModes(chat.id);
        }
        return;
      }
      case "user_message_chunk":
        logger.info("[update] " + update.sessionUpdate);
        return;
      default:
        return;
    }
  }

  // ---- usage & compaction ----

  private usageOf(chat: StoredChat, source?: UsageView["source"]): UsageView {
    if (!chat.usage) chat.usage = { compactions: 0, source: source ?? "agent" };
    if (source) chat.usage.source = source;
    return chat.usage;
  }

  private broadcastUsage(entry: ChatEntry): void {
    this.opts.broadcast({ type: "usage", chatId: entry.chat.id, usage: entry.chat.usage ?? null });
    this.scheduleSave(entry);
  }

  private attachTurnStats(entry: ChatEntry, usage: PromptUsage | null | undefined): void {
    const { chat, runtime } = entry;
    const stats = buildAssistantTurnStats(usage, runtime.turnStartedAt, this.agentConnected(runtime));
    runtime.turnStartedAt = undefined;
    for (let i = chat.items.length - 1; i >= 0; i--) {
      const item = chat.items[i];
      if (item.kind !== "assistant") continue;
      item.stats = stats;
      this.opts.broadcast({ type: "itemPatched", chatId: chat.id, id: item.id, patch: { stats } });
      break;
    }
  }

  private addSpent(entry: ChatEntry, turn: PromptUsage | null | undefined): void {
    if (!turn || typeof turn !== "object") return;
    const n = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    const usage = this.usageOf(entry.chat);
    const spent = usage.spent ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thought: 0, total: 0 };
    spent.input += n(turn.inputTokens);
    spent.output += n(turn.outputTokens);
    spent.cacheRead += n(turn.cachedReadTokens);
    spent.cacheWrite += n(turn.cachedWriteTokens);
    spent.thought += n(turn.thoughtTokens);
    spent.total +=
      n(turn.totalTokens) ||
      n(turn.inputTokens) + n(turn.outputTokens) + n(turn.thoughtTokens) + n(turn.cachedReadTokens) + n(turn.cachedWriteTokens);
    usage.spent = spent;
    this.broadcastUsage(entry);
  }

  private compactionItem(entry: ChatEntry, compactionId: string): CompactionItem {
    const { chat, runtime } = entry;
    runtime.compactionItems ??= new Map();
    const knownId = runtime.compactionItems.get(compactionId);
    const known = knownId
      ? chat.items.find((candidate): candidate is CompactionItem => candidate.kind === "compaction" && candidate.id === knownId)
      : undefined;
    if (known) return known;
    const item: CompactionItem = { kind: "compaction", id: randomUUID(), status: "running", before: chat.usage?.used };
    runtime.compactionItems.set(compactionId, item.id);
    this.pushMarker(entry, item);
    return item;
  }

  /** Adds a feed item that ends the current assistant/thought streams. */
  private pushMarker(entry: ChatEntry, item: ChatItem): void {
    entry.runtime.currentAssistantId = null;
    entry.runtime.currentThoughtId = null;
    entry.chat.items.push(item);
    this.opts.broadcast({ type: "itemAdded", chatId: entry.chat.id, item });
  }

  private scheduleCursorUsage(entry: ChatEntry): void {
    const runtime = entry.runtime;
    if (runtime.agentUsage || runtime.usageTimer) return;
    runtime.usageTimer = setTimeout(() => {
      runtime.usageTimer = undefined;
      this.refreshCursorUsage(entry);
    }, 1200);
  }

  /** Cursor CLI reports no usage over ACP; its local session store has the context window status. */
  private refreshCursorUsage(entry: ChatEntry): void {
    const { chat, runtime } = entry;
    if (runtime.usageTimer) {
      clearTimeout(runtime.usageTimer);
      runtime.usageTimer = undefined;
    }
    if (runtime.agentUsage || !chat.sessionId || this.entries.get(chat.id) !== entry) return;
    const context = readCursorContext(chat.sessionId);
    if (!context) return;
    const summarized = (categories?: { id: string; tokens: number }[]): number =>
      categories?.find((category) => category.id === "summarized_conversation")?.tokens ?? 0;
    const previous = chat.usage?.source === "cursor-store" ? chat.usage : undefined;
    const before = previous?.used;
    const compacted =
      previous !== undefined &&
      (summarized(context.categories) > summarized(previous.categories) ||
        (previous.messages !== undefined && context.messages < previous.messages));
    const unchanged =
      previous !== undefined &&
      !compacted &&
      previous.used === context.used &&
      previous.size === context.size &&
      previous.messages === context.messages;
    if (unchanged) return;
    const usage = this.usageOf(chat, "cursor-store");
    usage.used = context.used;
    usage.size = context.size;
    usage.categories = context.categories;
    usage.messages = context.messages;
    if (compacted) {
      usage.compactions += 1;
      this.pushMarker(entry, { kind: "compaction", id: randomUUID(), status: "done", before, after: context.used });
    }
    this.broadcastUsage(entry);
  }

  private mapContent(content: ToolCallContent[] | undefined, chat?: StoredChat): ToolContent[] {
    const map = this.pathMap(chat);
    const result: ToolContent[] = [];
    for (const block of content ?? []) {
      if (block.type === "content") {
        const text = contentText((block as { content?: ContentBlock }).content);
        result.push({ type: "text", text: text === null ? "[content not supported]" : truncate(text) });
      } else if (block.type === "diff") {
        const diff = block as unknown as { path: string; oldText?: string | null; newText: string };
        result.push({
          type: "diff",
          path: mapAgentToLocal(diff.path, map),
          oldText: diff.oldText ?? "",
          newText: diff.newText ?? "",
        });
      } else {
        result.push({ type: "text", text: "[terminal output not supported]" });
      }
    }
    return result;
  }

  private handlePermission(entry: ChatEntry, pending: PendingPermission): Promise<PermissionDecision> {
    if (this.entries.get(entry.chat.id) !== entry) {
      return Promise.resolve({ outcome: "cancelled" });
    }
    const { chat, runtime } = entry;
    const item: ChatItem = {
      kind: "permission",
      id: randomUUID(),
      permission: {
        permissionId: pending.permissionId,
        title: pending.title,
        message: pending.message,
        toolKind: pending.toolKind,
        locations: pending.locations,
        diffs: pending.diffs,
        options: pending.options.map((option) => ({
          optionId: option.optionId,
          name: option.name,
          kind: option.kind,
        })),
        resolved: false,
      },
    };
    chat.items.push(item);
    this.opts.broadcast({ type: "itemAdded", chatId: chat.id, item });
    this.scheduleSave(entry);
    return new Promise<PermissionDecision>((resolve) => {
      runtime.pendingPermissions.set(pending.permissionId, resolve);
    });
  }

  answerPermission(
    id: string,
    permissionId: string,
    outcome: "selected" | "cancelled",
    optionId?: string,
  ): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    const resolver = entry.runtime.pendingPermissions.get(permissionId);
    entry.runtime.pendingPermissions.delete(permissionId);
    const item = entry.chat.items.find(
      (candidate): candidate is Extract<ChatItem, { kind: "permission" }> =>
        candidate.kind === "permission" && candidate.permission.permissionId === permissionId,
    );
    if (item) {
      item.permission.resolved = true;
      this.opts.broadcast({
        type: "itemPatched",
        chatId: id,
        id: item.id,
        patch: { permission: { ...item.permission } },
      });
    }
    this.scheduleSave(entry);
    if (resolver) resolver({ outcome, optionId });
  }

  async setMode(id: string, modeId: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    try {
      await this.ensureRuntime(entry);
    } catch {
      return;
    }
    const session = entry.runtime.session;
    if (!session) return;
    try {
      await session.setMode(modeId);
      if (entry.runtime.modes) entry.runtime.modes = { ...entry.runtime.modes, currentModeId: modeId };
      this.broadcastModes(id);
    } catch (err) {
      this.addNotice(entry.chat, "Failed to set mode: " + errorMessage(err), "error");
    }
  }

  private workspaceSessionIds(): Set<string> {
    if (!this.workspaceSessions) {
      const saved = this.opts.context.workspaceState.get<string[]>(WORKSPACE_SESSIONS_KEY) ?? [];
      this.workspaceSessions = new Set(saved.filter((item) => typeof item === "string" && item !== ""));
    }
    return this.workspaceSessions;
  }

  private rememberSession(sessionId: string | null | undefined): void {
    if (!sessionId) return;
    const ids = this.workspaceSessionIds();
    if (ids.has(sessionId)) return;
    ids.add(sessionId);
    const list = [...ids];
    const trimmed = list.length > 400 ? list.slice(list.length - 400) : list;
    this.workspaceSessions = new Set(trimmed);
    void this.opts.context.workspaceState.update(WORKSPACE_SESSIONS_KEY, trimmed);
  }

  private sessionListScope(chat: StoredChat): SessionListScope {
    const folders = this.opts.workspaceFolders();
    const roots = folders.length > 0 ? folders : [process.cwd()];
    const vars = { workspaceFolder: roots[0] };
    const agent = this.resolveAgent(chat);
    const agentCwd = agent.agentCwd ? expandVars(agent.agentCwd, vars) : expandVars(agent.cwd, vars);
    return { roots, agentCwd, pathMap: this.pathMap(chat), ownedSessionIds: this.workspaceSessionIds() };
  }

  private localRootFor(cwd: string, scope: SessionListScope): string | undefined {
    const map = scope.pathMap ?? [];
    const want = canonicalCwd(cwd);
    const local = canonicalCwd(mapAgentToLocal(cwd, map));
    for (const root of scope.roots) {
      const norm = canonicalCwd(root);
      if (norm === want || norm === local) return root;
    }
    if (want && sharedAgentCwds(scope.roots, scope.agentCwd, map).has(want)) return scope.roots[0];
    return undefined;
  }

  private projectFit(session: { sessionId: string; cwd?: string }, scope: SessionListScope): ProjectFit {
    const cwd = session.cwd ?? "";
    if (!cwd || !cursorStoreExists(session.sessionId)) return "unknown";
    const root = this.localRootFor(cwd, scope);
    if (!root) return "unknown";
    const paths = readCursorProjectPaths(session.sessionId, cwd);
    if (!paths) return "unknown";
    return projectPathsFit(paths, (rel) => existsSync(path.join(root, ...rel.split("/"))));
  }

  private sessionsForWorkspace<T extends { sessionId: string; cwd?: string }>(
    sessions: T[],
    scope: SessionListScope,
  ): T[] {
    return sessionsForOpenFolder(sessions, scope, (session) => this.projectFit(session, scope));
  }

  async listSessions(id: string, requestId: number, cursor?: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) {
      this.opts.broadcast({ type: "sessionList", requestId, sessions: [], unsupported: true });
      return;
    }
    try {
      await this.ensureRuntime(entry);
    } catch {
      this.opts.broadcast({ type: "sessionList", requestId, sessions: [], unsupported: true });
      return;
    }
    const session = entry.runtime.session;
    if (!session) {
      this.opts.broadcast({ type: "sessionList", requestId, sessions: [], unsupported: true });
      return;
    }
    for (const other of this.entries.values()) this.rememberSession(other.chat.sessionId);
    const scope = this.sessionListScope(entry.chat);
    try {
      const collected: { sessionId: string; title: string; updatedAt?: string }[] = [];
      const seen = new Set<string>();
      let cursorArg = cursor;
      let nextCursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        let result;
        try {
          result = await session.listSessions(scope.agentCwd, cursorArg);
        } catch (err) {
          if (page === 0) throw err;
          break;
        }
        if (!result) {
          if (page === 0) {
            this.opts.broadcast({ type: "sessionList", requestId, sessions: [], unsupported: true });
            return;
          }
          break;
        }
        const batch = result.sessions ?? [];
        const matched = this.sessionsForWorkspace(batch, scope);
        for (const item of matched) {
          if (seen.has(item.sessionId)) continue;
          seen.add(item.sessionId);
          collected.push({
            sessionId: item.sessionId,
            title: item.title && item.title !== "" ? item.title : item.sessionId.slice(0, 8),
            updatedAt: item.updatedAt,
          });
        }
        nextCursor = result.nextCursor && result.nextCursor !== "" ? result.nextCursor : undefined;
        const kept = new Set(matched.map((item) => item.sessionId));
        const hasOtherFolders = batch.some((item) => !kept.has(item.sessionId));
        if (!nextCursor || !hasOtherFolders || matched.length > 0) break;
        cursorArg = nextCursor;
      }
      this.opts.broadcast({
        type: "sessionList",
        requestId,
        sessions: collected,
        nextCursor,
      });
    } catch (err) {
      logger.info("session/list failed: " + errorMessage(err));
      this.opts.broadcast({ type: "sessionList", requestId, sessions: [], unsupported: true });
    }
  }

  async openListedSession(chatId: string, sessionId: string): Promise<void> {
    const source = this.entries.get(chatId);
    if (!source) return;
    const containerId = await this.runtimeContainerId(source);
    const history = await this.loadLocalSessionHistory(sessionId, chatId, containerId);
    const hasUser = source.chat.items.some((item) => item.kind === "user");
    let target = source;
    if (hasUser) {
      const id = await this.createChat(source.chat.agentId, { connect: false });
      target = this.entries.get(id)!;
    } else {
      await this.killRuntime(source);
      this.clearOnlyNoticeItems(source);
      source.chat.items = [];
    }

    // History is opened read-only: the tab keeps no bound session until the user resumes it.
    target.chat.sessionId = undefined;
    target.chat.historySessionId = sessionId;
    target.chat.items = history?.items ?? [];
    target.chat.usage = history?.usage;
    target.chat.updatedAt = Date.now();
    target.runtime.agentUsage = false;
    target.runtime.status = "idle";
    target.runtime.error = undefined;
    target.runtime.awaitingAgent = false;
    const firstUser = target.chat.items.find((item) => item.kind === "user");
    const historyTitle = history?.title?.trim();
    if (historyTitle && historyTitle !== "New chat") target.chat.title = historyTitle;
    else if (firstUser && firstUser.kind === "user") target.chat.title = titleFromText(firstUser.text);
    this.rememberSession(sessionId);
    this.failStaleTools(target.chat);
    this.scheduleSave(target);
    this.broadcastTabs();
    this.opts.broadcast({ type: "state", state: this.getState() });
    this.addNotice(target.chat, this.sessionHistoryNotice(history), history ? "info" : "error");
  }

  /** Bind the read-only history tab to its session so the user can reconnect and continue. */
  async resumeHistory(chatId: string): Promise<void> {
    const entry = this.entries.get(chatId);
    const sessionId = entry?.chat.historySessionId;
    if (!entry || !sessionId) return;
    await this.killRuntime(entry);
    entry.chat.historySessionId = undefined;
    entry.chat.sessionId = sessionId;
    entry.chat.usage = undefined;
    entry.runtime.agentUsage = false;
    entry.runtime.status = "idle";
    entry.runtime.error = undefined;
    entry.runtime.awaitingAgent = true;
    this.rememberSession(sessionId);
    this.scheduleSave(entry);
    this.opts.broadcast({ type: "state", state: this.getState() });
    this.addNotice(entry.chat, "Сессия привязана. Нажмите «Переподключить», чтобы продолжить.", "info");
  }

  private sessionHistoryNotice(history: LocalSessionHistory | undefined): string {
    if (!history) {
      return "Не удалось прочитать историю сессии локально. Нажмите «Продолжить», чтобы загрузить её у агента.";
    }
    const base = "История сессии (просмотр). Нажмите «Продолжить», чтобы вернуться в неё, или отправьте сообщение, чтобы начать новую.";
    if (history.partial) {
      return base + " Показаны только сообщения пользователя и ассистента.";
    }
    return base;
  }

  private cloneChatItems(items: ChatItem[]): ChatItem[] {
    return JSON.parse(JSON.stringify(items)) as ChatItem[];
  }

  private async runtimeContainerId(entry: ChatEntry): Promise<string | undefined> {
    const cidFile = entry.runtime.cidFile;
    if (!cidFile) return undefined;
    try {
      const id = (await fs.readFile(cidFile, "utf8")).trim();
      return /^[a-f0-9]{12,64}$/i.test(id) ? id : undefined;
    } catch {
      return undefined;
    }
  }

  private async loadLocalSessionHistory(
    sessionId: string,
    excludeChatId: string,
    containerId?: string,
  ): Promise<LocalSessionHistory | undefined> {
    let best: StoredChat | null = null;
    for (const other of this.entries.values()) {
      if (other.chat.id === excludeChatId) continue;
      if (other.chat.sessionId !== sessionId || other.chat.items.length === 0) continue;
      if (!best || other.chat.items.length > best.items.length) best = other.chat;
    }
    if (!best) best = await this.opts.store.findBySessionId(sessionId);

    if (best) {
      return {
        partial: false,
        title: best.title,
        items: this.cloneChatItems(best.items),
        usage: best.usage,
      };
    }

    let transcript = readCursorSessionTranscript(sessionId);
    let usage = readCursorContext(sessionId);
    if (!transcript && containerId) {
      const snapshot = await readCursorSessionFromContainer(sessionId, containerId);
      transcript = snapshot?.transcript;
      usage = usage ?? snapshot?.usage;
    }
    if (!transcript || transcript.lines.length === 0) return undefined;

    const items: ChatItem[] = transcript.lines.map((line) =>
      line.role === "user"
        ? { kind: "user", id: randomUUID(), text: line.text, context: [] }
        : { kind: "assistant", id: randomUUID(), text: line.text },
    );
    const firstUser = transcript.lines.find((line) => line.role === "user");
    return {
      partial: transcript.partial,
      title: transcript.title ?? (firstUser ? titleFromText(firstUser.text) : undefined),
      items,
      usage: usage
        ? {
            used: usage.used,
            size: usage.size,
            categories: usage.categories,
            messages: usage.messages,
            compactions: 0,
            source: "cursor-store",
          }
        : undefined,
    };
  }

  private handleQuestion(entry: ChatEntry, pending: PendingQuestion): Promise<QuestionAnswer> {
    if (this.entries.get(entry.chat.id) !== entry) {
      return Promise.resolve({ action: "cancel" });
    }
    const { chat, runtime } = entry;
    const question: Question = {
      questionId: pending.questionId,
      source: pending.source,
      title: pending.title,
      message: pending.message,
      fields: pending.fields,
      allowFreeform: pending.allowFreeform,
      resolved: false,
    };
    const item: ChatItem = { kind: "question", id: randomUUID(), question };
    chat.items.push(item);
    this.opts.broadcast({ type: "itemAdded", chatId: chat.id, item });
    this.scheduleSave(entry);
    return new Promise<QuestionAnswer>((resolve) => {
      runtime.pendingQuestions.set(pending.questionId, resolve);
    });
  }

  private resolvePendingQuestions(entry: ChatEntry, answer: QuestionAnswer): void {
    for (const item of entry.chat.items) {
      if (item.kind === "question" && !item.question.resolved) {
        item.question.resolved = true;
        this.opts.broadcast({
          type: "itemPatched",
          chatId: entry.chat.id,
          id: item.id,
          patch: { question: { ...item.question } },
        });
      }
    }
    for (const item of entry.chat.items) {
      if (item.kind === "permission" && !item.permission.resolved) {
        item.permission.resolved = true;
        this.opts.broadcast({
          type: "itemPatched",
          chatId: entry.chat.id,
          id: item.id,
          patch: { permission: { ...item.permission } },
        });
      }
    }
    const resolvers = [...entry.runtime.pendingQuestions.values()];
    entry.runtime.pendingQuestions.clear();
    for (const resolve of resolvers) {
      try {
        resolve(answer);
      } catch {
        // A resolver must never break process cleanup.
      }
    }
  }

  private async startAuthFlow(entry: ChatEntry, methods: AuthMethod[]): Promise<void> {
    const { chat, runtime } = entry;
    const terminalMethod = methods.find(
      (method) => method.type === "terminal" || method._meta?.["terminal-auth"] === true,
    );
    if (terminalMethod) {
      const agent = this.resolveAgent(chat);
      const args = [...agent.args, ...(terminalMethod.args ?? ["--login"])];
      const commandLine = [agent.command, ...args].join(" ");
      this.addNotice(chat, "Login required. Run: " + commandLine, "info");
      const choice = await vscode.window.showInformationMessage(
        "Login required for " + (terminalMethod.name || "the agent"),
        "Open Login Terminal",
      );
      if (choice === "Open Login Terminal") {
        const terminal = vscode.window.createTerminal("ACP Login");
        terminal.sendText(commandLine);
        terminal.show();
      }
      return;
    }
    const method =
      methods.find((candidate) => candidate.type === "agent") ??
      methods.find((candidate) => candidate.type === undefined) ??
      methods[0];
    if (!method || !runtime.session) {
      this.addNotice(chat, "Authentication required. Log in, then reconnect", "error");
      return;
    }
    try {
      await runtime.session.authenticate(method.id);
      this.addNotice(chat, "Authenticated", "info");
    } catch (err) {
      this.addNotice(chat, "Authentication failed: " + errorMessage(err), "error");
    }
  }

  // ---- helpers ----

  /** Tail of the assistant bubble written by the prompt that just finished. */
  private assistantTail(entry: ChatEntry): string {
    const id = entry.runtime.currentAssistantId;
    if (!id) return "";
    const item = entry.chat.items.find(
      (candidate): candidate is Extract<ChatItem, { kind: "assistant" }> =>
        candidate.kind === "assistant" && candidate.id === id,
    );
    return item ? item.text.slice(-500) : "";
  }

  private buildPrompt(chat: StoredChat, text: string, context: ContextItem[]): ContentBlock[] {
    const map = this.pathMap(chat);
    const blocks: ContentBlock[] = [];
    if (text.length > 0) blocks.push({ type: "text", text });
    for (const item of context) {
      if (item.kind === "image") {
        if (item.data !== undefined && item.mimeType !== undefined) {
          blocks.push({ type: "image", data: item.data, mimeType: item.mimeType });
        }
        continue;
      }
      if (item.kind === "selection" || item.kind === "problem") {
        const location = item.path
          ? item.path +
            (item.line !== undefined
              ? ":" + item.line + (item.endLine !== undefined ? "-" + item.endLine : "")
              : "")
          : item.label;
        blocks.push({
          type: "text",
          text: location + "\n```\n" + (item.text ?? "") + "\n```",
        });
      } else {
        const target = item.path ?? item.label;
        const mapped = mapLocalToAgent(target, map).replace(/\\/g, "/");
        const uri = mapped.startsWith("/") ? "file://" + mapped : "file:///" + mapped;
        blocks.push({
          type: "resource_link",
          uri,
          name: item.label,
        });
      }
    }
    return blocks;
  }

  private addNotice(chat: StoredChat, text: string, level: "info" | "error" = "info"): void {
    const entry = this.entries.get(chat.id);
    if (!entry) return;
    const item: ChatItem = { kind: "notice", id: randomUUID(), text, level };
    entry.chat.items.push(item);
    this.opts.broadcast({ type: "itemAdded", chatId: chat.id, item });
    this.scheduleSave(entry);
  }

  private noticeActive(text: string, level: "info" | "error" = "info"): void {
    const entry = this.activeId ? this.entries.get(this.activeId) : undefined;
    if (entry) {
      this.addNotice(entry.chat, text, level);
    } else if (level === "error") {
      void vscode.window.showErrorMessage(text);
    } else {
      void vscode.window.showInformationMessage(text);
    }
  }

  private setError(entry: ChatEntry, message: string): void {
    const { chat, runtime } = entry;
    runtime.status = "error";
    runtime.error = message;
    runtime.ready = false;
    this.addNotice(chat, message, "error");
    this.broadcastStatus(chat.id);
    this.scheduleSave(entry);
  }

  private broadcastStatus(chatId: string): void {
    const entry = this.entries.get(chatId);
    if (!entry) return;
    this.opts.broadcast({
      type: "status",
      chatId,
      status: entry.runtime.status,
      error: entry.runtime.error,
      agentConnected: this.agentConnected(entry.runtime),
      steerSupported: this.steeringSupported(entry.runtime),
      awaitingAgent: entry.runtime.awaitingAgent === true,
      historySessionId: entry.chat.historySessionId ?? null,
    });
    this.broadcastTabs();
  }

  private broadcastTabs(): void {
    this.opts.broadcast({ type: "tabs", tabs: this.getTabs(), activeId: this.activeId });
  }

  private resolvePendingPermissions(entry: ChatEntry, decision: PermissionDecision): void {
    const resolvers = [...entry.runtime.pendingPermissions.values()];
    entry.runtime.pendingPermissions.clear();
    for (const resolve of resolvers) {
      try {
        resolve(decision);
      } catch {
        // ignore
      }
    }
  }

  private async applyRememberedModel(entry: ChatEntry): Promise<void> {
    const wanted = entry.chat.model;
    if (!wanted) return;
    const models = entry.runtime.models?.availableModels ?? [];
    const config = entry.runtime.configOptions?.find((c) => c.category === "model" || c.id === "model");
    const known =
      models.some((model) => model.modelId === wanted) ||
      (config?.options.some((option) => option.value === wanted) ?? false);
    if (!known) {
      entry.chat.model = null;
      this.scheduleSave(entry);
      return;
    }
    const current = config?.currentValue ?? entry.runtime.currentModelId;
    if (current === wanted) {
      this.rememberModel(this.resolveAgent(entry.chat).id, wanted);
      return;
    }
    try {
      await this.setModel(entry.chat.id, wanted);
    } catch (err) {
      this.addNotice(entry.chat, "Failed to set model: " + errorMessage(err), "error");
    }
  }

  private rememberedModel(agentId: string | undefined): string | null {
    if (!agentId) return null;
    const map = this.opts.context.workspaceState.get<Record<string, string>>(LAST_MODELS_KEY);
    const value = map?.[agentId];
    return typeof value === "string" && value !== "" ? value : null;
  }

  private rememberModel(agentId: string, modelId: string): void {
    const map = { ...(this.opts.context.workspaceState.get<Record<string, string>>(LAST_MODELS_KEY) ?? {}) };
    map[agentId] = modelId;
    void this.opts.context.workspaceState.update(LAST_MODELS_KEY, map);
  }

  private broadcastCommands(chatId: string): void {
    const entry = this.entries.get(chatId);
    if (!entry) return;
    this.opts.broadcast({ type: "commands", chatId, commands: commandsToView(entry.runtime.commands) });
  }

  private broadcastModes(chatId: string): void {
    const entry = this.entries.get(chatId);
    if (!entry) return;
    this.opts.broadcast({
      type: "modes",
      chatId,
      modes: modeOptions(entry.runtime),
      currentModeId: entry.runtime.modes?.currentModeId ?? null,
    });
  }

  private broadcastConfig(chat: StoredChat): void {
    const entry = this.entries.get(chat.id);
    if (!entry) return;
    this.opts.broadcast({
      type: "config",
      chatId: chat.id,
      configOptions: configToView(entry.runtime.configOptions),
      models: modelsToView(entry.runtime.models),
      currentModelId: entry.runtime.currentModelId ?? null,
    });
    this.scheduleSave(entry);
  }

  private getTabs(): TabInfo[] {
    return [...this.entries.values()].map((entry) => ({
      id: entry.chat.id,
      title: entry.chat.title,
      status: entry.runtime.status,
    }));
  }

  private scheduleSave(entry: ChatEntry): void {
    entry.chat.updatedAt = Date.now();
    const runtime = entry.runtime;
    if (runtime.saveTimer) clearTimeout(runtime.saveTimer);
    runtime.saveTimer = setTimeout(() => {
      runtime.saveTimer = undefined;
      void this.saveNow(entry);
    }, SAVE_DEBOUNCE_MS);
  }

  private async saveNow(entry: ChatEntry): Promise<void> {
    if (this.entries.get(entry.chat.id) !== entry) return;
    try {
      await this.opts.store.save(entry.chat);
    } catch (err) {
      logger.error("Failed to save chat", err);
    }
  }

  private async flushSave(entry: ChatEntry): Promise<void> {
    const runtime = entry.runtime;
    if (runtime.saveTimer) {
      clearTimeout(runtime.saveTimer);
      runtime.saveTimer = undefined;
    }
    await this.saveNow(entry);
  }

  private async persistTabs(): Promise<void> {
    const state: TabsState = { ids: [...this.entries.keys()], activeId: this.activeId };
    await this.opts.context.workspaceState.update(TABS_KEY, state);
  }

  private persistTabsSoon(): void {
    void this.persistTabs().catch((err: unknown) => logger.error("Failed to persist tabs", err));
  }
}

/** Session modes are a fallback when the agent did not advertise a mode config option. */
function modeOptions(runtime: ChatRuntime): ReturnType<typeof modesToView> {
  const hasModeConfig = (runtime.configOptions ?? []).some((option) => option.category === "mode" || option.id === "mode");
  if (hasModeConfig) return [];
  return modesToView(runtime.modes);
}
