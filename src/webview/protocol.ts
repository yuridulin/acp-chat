// Host <-> webview message protocol and shared view models.
// This file must NOT import vscode. Used by both src/ and web/.

import type { ToolKind, ToolStatus, PlanEntry, ConfigOption, SessionModels, SessionModes } from "../acp/types";

export type ChatStatus = "idle" | "starting" | "running" | "error";

export interface ContextItem {
  kind: "selection" | "file" | "folder" | "problem" | "image" | "git" | "terminal";
  label: string;
  path?: string;
  line?: number;
  endLine?: number;
  text?: string;
  data?: string;
  mimeType?: string;
}

export type SendMode = "steer" | "queue";

export interface QueueItemView { id: string; text: string; context: ContextItem[]; steer?: boolean }

export interface CommandView {
  name: string;
  description?: string;
  hint?: string;
}

export interface ModeView {
  id: string;
  name: string;
  description?: string;
}

export interface SessionListEntry {
  sessionId: string;
  title: string;
  updatedAt?: string;
}

export interface PermissionOptionView {
  optionId: string;
  name: string;
  kind: string;
}

export interface PermissionRequest {
  permissionId: string;
  title: string;
  message?: string;
  toolKind?: string;
  locations: { path: string; line?: number }[];
  diffs: { path: string; oldText: string; newText: string }[];
  options: PermissionOptionView[];
  resolved?: boolean;
}

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "diff"; path: string; oldText: string; newText: string };

export interface ToolLocationView { path: string; line?: number }

export interface QuestionField {
  name: string;
  label: string;
  description?: string;
  type: "text" | "select" | "multiselect" | "boolean" | "number";
  options?: { value: string; label: string; description?: string }[];
  default?: unknown;
  required?: boolean;
}

export interface Question {
  questionId: string;
  source: "elicitation" | "cursor" | "plan";
  title: string;
  message?: string;
  fields: QuestionField[];
  allowFreeform?: boolean;
  resolved?: boolean;
}

export interface QuestionAnswer {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
  optionId?: string;
  text?: string;
}

/** Metrics for a completed assistant turn (shown next to the copy button). */
export interface AssistantTurnStats {
  finishedAt: number;
  durationMs?: number;
  outputTokens?: number;
  tokensPerSec?: number;
  cacheHitPct?: number;
  agentLinked: boolean;
}

export type ChatItem =
  | { kind: "user"; id: string; text: string; context: ContextItem[] }
  | { kind: "assistant"; id: string; text: string; stats?: AssistantTurnStats }
  | { kind: "thought"; id: string; text: string }
  | {
      kind: "tool"; id: string; toolCallId: string; title: string;
      toolKind: ToolKind; status: ToolStatus;
      content: ToolContent[]; locations: ToolLocationView[];
      rawInput?: string; rawOutput?: string;
    }
  | { kind: "plan"; id: string; entries: PlanEntry[] }
  | { kind: "question"; id: string; question: Question }
  | { kind: "permission"; id: string; permission: PermissionRequest }
  | { kind: "notice"; id: string; text: string; level: "info" | "error" }
  | {
      kind: "compaction"; id: string; status: "running" | "done" | "failed";
      /** Context tokens before and after, when known. */
      before?: number; after?: number;
      summary?: string; error?: string;
    };

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  thought: number;
  total: number;
}

export interface UsageView {
  /** Tokens in the context window after the latest step. */
  used?: number;
  size?: number;
  /** Where the context goes (Cursor CLI store only). */
  categories?: { id: string; label: string; tokens: number }[];
  /** Tokens spent across all turns of the chat; only agents that report usage fill this. */
  spent?: TokenTotals;
  cost?: { amount: number; currency: string };
  compactions: number;
  /** Live conversation length from the Cursor CLI store; a drop means it was summarized. */
  messages?: number;
  source: "agent" | "cursor-store";
}

export interface TabInfo { id: string; title: string; status: ChatStatus }

export interface ConfigOptionView {
  id: string; name: string; category?: string; description?: string; currentValue: string;
  options: { value: string; name: string; description?: string }[];
}
export interface ModelView { modelId: string; name: string; description?: string }
export interface AgentProfileView { id: string; name: string; command: string }
export interface FileSearchResult { label: string; relPath: string; path: string }

export interface WebviewState {
  tabs: TabInfo[];
  activeId: string | null;
  items: ChatItem[];
  draft: string;
  context: ContextItem[];
  status: ChatStatus;
  error?: string;
  agents: AgentProfileView[];
  currentAgentId: string | null;
  configOptions: ConfigOptionView[];
  models: ModelView[];
  currentModelId: string | null;
  permissionMode: string;
  queue: QueueItemView[];
  commands: CommandView[];
  modes: ModeView[];
  currentModeId: string | null;
  usage?: UsageView | null;
  /** ACP session id when the tab is linked to agent history (may be offline until reconnect). */
  sessionId?: string | null;
  /** Session shown read-only in this tab; set until the user explicitly resumes it. */
  historySessionId?: string | null;
  /** Live ACP process is up and session is loaded. */
  agentConnected?: boolean;
  /** The agent can take a message mid-turn: `_session/steering` or a soft steer at the next step. */
  steerSupported?: boolean;
  /** User must press Reconnect (bound session or process was stopped). */
  awaitingAgent?: boolean;
  /** Local workspace folders with forward slashes; used to show project-relative paths. */
  workspaceRoots?: string[];
}

// host -> webview
export type HostMessage =
  | { type: "state"; state: WebviewState }
  | { type: "itemAdded"; chatId: string; item: ChatItem }
  | { type: "itemPatched"; chatId: string; id: string; patch: Record<string, unknown>; appendText?: string }
  | { type: "itemRemoved"; chatId: string; id: string }
  | { type: "tabs"; tabs: TabInfo[]; activeId: string | null }
  | {
      type: "status";
      chatId: string;
      status: ChatStatus;
      error?: string;
      agentConnected?: boolean;
      steerSupported?: boolean;
      awaitingAgent?: boolean;
      historySessionId?: string | null;
    }
  | { type: "context"; chatId: string; context: ContextItem[] }
  | { type: "config"; chatId: string; configOptions: ConfigOptionView[]; models: ModelView[]; currentModelId: string | null }
  | { type: "agents"; chatId: string; agents: AgentProfileView[]; currentAgentId: string | null }
  | { type: "draft"; chatId: string; draft: string }
  | { type: "queue"; chatId: string; queue: QueueItemView[] }
  | { type: "commands"; chatId: string; commands: CommandView[] }
  | { type: "modes"; chatId: string; modes: ModeView[]; currentModeId: string | null }
  | { type: "sessionList"; requestId: number; sessions: SessionListEntry[]; nextCursor?: string; unsupported?: boolean }
  | { type: "usage"; chatId: string; usage: UsageView | null }
  | { type: "fileSearchResults"; requestId: number; files: FileSearchResult[] }
  | { type: "batch"; messages: HostMessage[] };

// webview -> host
export type WebviewMessage =
  | { type: "ready" }
  | { type: "send"; chatId: string; text: string; context: ContextItem[]; mode?: SendMode }
  | { type: "cancel"; chatId: string }
  | { type: "newTab" }
  | { type: "closeTab"; chatId: string }
  | { type: "selectTab"; chatId: string }
  | { type: "renameTab"; chatId: string; title: string }
  | { type: "answerQuestion"; chatId: string; questionId: string; answer: QuestionAnswer }
  | { type: "answerPermission"; chatId: string; permissionId: string; outcome: "selected" | "cancelled"; optionId?: string }
  | { type: "setAgent"; chatId: string; agentId: string }
  | { type: "setModel"; chatId: string; modelId: string }
  | { type: "setConfig"; chatId: string; configId: string; value: string }
  | { type: "setMode"; chatId: string; modeId: string }
  | { type: "openFile"; path: string; line?: number }
  | { type: "openDiff"; path: string; oldText: string; newText: string }
  | { type: "openUrl"; url: string }
  | { type: "openSettings" }
  | { type: "removeContext"; chatId: string; index: number }
  | { type: "addContextRequest"; kind: "file" | "folder" | "selection" | "problem" | "git" | "terminal" }
  | { type: "addFileRange"; chatId: string; path: string; line: number; endLine: number }
  | { type: "searchFiles"; requestId: number; query: string }
  | { type: "dropFiles"; chatId: string; paths: string[] }
  | { type: "addImage"; chatId: string; data: string; mimeType: string; label: string }
  | { type: "clearQueue"; chatId: string }
  | { type: "removeQueue"; chatId: string; queueId: string }
  | { type: "steerQueue"; chatId: string; queueId: string }
  | { type: "editQueue"; chatId: string; queueId: string }
  | { type: "restoreComposer"; chatId: string; text: string; context: ContextItem[] }
  | { type: "listSessions"; chatId: string; requestId: number; cursor?: string }
  | { type: "openSession"; chatId: string; sessionId: string }
  | { type: "resumeHistory"; chatId: string }
  | { type: "draft"; chatId: string; text: string }
  | { type: "reconnect"; chatId: string }
  | { type: "copy"; text: string };

export function configToView(options: ConfigOption[] | null | undefined): ConfigOptionView[] {
  return (options ?? []).map((o) => ({
    id: o.id, name: o.name, category: o.category, description: o.description, currentValue: o.currentValue,
    options: o.options.map((x) => ({ value: x.value, name: x.name, description: x.description })),
  }));
}

export function modelsToView(models: SessionModels | null | undefined): ModelView[] {
  return (models?.availableModels ?? []).map((m) => ({ modelId: m.modelId, name: m.name, description: m.description }));
}

export function modesToView(modes: SessionModes | null | undefined): ModeView[] {
  return (modes?.availableModes ?? []).map((m) => ({ id: m.id, name: m.name, description: m.description }));
}
