// ACP session: initialize/new/load/prompt plus handling of agent -> client requests.
// This file must NOT import vscode.

import { randomUUID } from "node:crypto";
import type {
  AcpMcpServer,
  AgentCapabilities,
  AuthMethod,
  ConfigOption,
  ContentBlock,
  ElicitationSchema,
  ElicitationSchemaProperty,
  InitializeResponse,
  PermissionOption,
  PlanEntry,
  PromptResponse,
  AvailableCommand,
  SessionInfoResponse,
  SessionListResult,
  SessionModes,
  SessionModels,
  SessionUpdate,
  SteeringResponse,
  ToolKind,
} from "./types";
import { PROTOCOL_VERSION } from "./types";
import { AcpClient, JsonRpcError } from "./client";
import { selectPermission } from "./permissions";
import type { PermissionMode } from "./permissions";
import type { QuestionAnswer, QuestionField } from "../webview/protocol";

export interface PendingQuestion {
  questionId: string;
  source: "elicitation" | "cursor" | "plan";
  title: string;
  message?: string;
  fields: QuestionField[];
  allowFreeform?: boolean;
}

export interface PendingPermission {
  permissionId: string;
  title: string;
  message?: string;
  toolKind?: string;
  options: PermissionOption[];
  locations: { path: string; line?: number }[];
  diffs: { path: string; oldText: string; newText: string }[];
}

export interface PermissionDecision {
  outcome: "selected" | "cancelled";
  optionId?: string;
}

export interface SessionHandlers {
  onUpdate(update: SessionUpdate): void;
  onQuestion(q: PendingQuestion): Promise<QuestionAnswer>;
  onPermission(request: PendingPermission): Promise<PermissionDecision>;
  onNotice(text: string, level?: "info" | "error"): void;
  onAuthRequired(methods: AuthMethod[]): void;
  onConfig(configOptions: ConfigOption[] | null, models: SessionModels | null): void;
  onModes(modes: SessionModes | null): void;
  onCommands(commands: AvailableCommand[]): void;
  onOpenUrl(url: string): void;
}

export interface SessionOptions {
  agentCwd: string;
  permissionMode: PermissionMode;
  handlers: SessionHandlers;
  clientInfo?: { name: string; version: string };
  mcpServers?: AcpMcpServer[];
}

const REQUEST_TIMEOUT_MS = 60_000;

export class AcpSession {
  sessionId: string | null = null;
  agentCapabilities: AgentCapabilities | undefined;
  authMethods: AuthMethod[] = [];
  /** The agent serves the `_session/steering` extension (advertised in initialize `_meta`). */
  steeringSupported = false;

  constructor(private readonly client: AcpClient, private readonly opts: SessionOptions) {
    this.client.setRequestHandler((method, params) => this.handleAgentRequest(method, params));
    this.client.setNotificationHandler((method, params) => {
      if (method !== "session/update") return;
      const update = (params as { update?: SessionUpdate } | null | undefined)?.update;
      if (update && typeof update === "object") {
        this.opts.handlers.onUpdate(update);
      }
    });
  }

  async initialize(): Promise<InitializeResponse> {
    const response = await this.client.request<InitializeResponse>(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          auth: { terminal: true },
          elicitation: { form: true },
          session: { compaction: {} },
          _meta: { parameterizedModelPicker: true },
        },
        clientInfo: this.opts.clientInfo ?? { name: "acp-chat", version: "0.5.2" },
        _meta: { "terminal-auth": true, parameterizedModelPicker: true },
      },
      REQUEST_TIMEOUT_MS
    );
    if (response.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error("Unsupported ACP protocol version: " + String(response.protocolVersion));
    }
    this.agentCapabilities = response.agentCapabilities;
    this.authMethods = response.authMethods ?? [];
    const steering = response._meta?.steering;
    this.steeringSupported =
      typeof steering === "object" && steering !== null && (steering as { supported?: unknown }).supported === true;
    return response;
  }

  async newSession(): Promise<SessionInfoResponse> {
    const response = await this.client.request<SessionInfoResponse>(
      "session/new",
      { cwd: this.opts.agentCwd, mcpServers: this.opts.mcpServers ?? [] },
      REQUEST_TIMEOUT_MS
    );
    if (response.sessionId !== undefined) {
      this.sessionId = response.sessionId;
    }
    this.publishSessionInfo(response);
    return response;
  }

  async loadSession(sessionId: string): Promise<SessionInfoResponse> {
    if (this.agentCapabilities?.loadSession === false) {
      throw new Error("Agent does not support session/load");
    }
    const response = await this.client.request<SessionInfoResponse>(
      "session/load",
      { sessionId, cwd: this.opts.agentCwd, mcpServers: this.opts.mcpServers ?? [] },
      REQUEST_TIMEOUT_MS
    );
    this.sessionId = response.sessionId ?? sessionId;
    this.publishSessionInfo(response);
    return response;
  }

  private publishSessionInfo(response: SessionInfoResponse): void {
    this.opts.handlers.onConfig(response.configOptions ?? null, response.models ?? null);
    this.opts.handlers.onModes(response.modes ?? null);
    if (Array.isArray(response.availableCommands)) this.opts.handlers.onCommands(response.availableCommands);
  }

  async setMode(modeId: string): Promise<void> {
    const sessionId = this.requireSessionId();
    await this.client.request("session/set_mode", { sessionId, modeId });
  }

  async listSessions(cwd: string, cursor?: string): Promise<SessionListResult | null> {
    try {
      const params: { cwd: string; cursor?: string } = { cwd };
      if (cursor) params.cursor = cursor;
      return await this.client.request<SessionListResult>("session/list", params, REQUEST_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof JsonRpcError && err.code === -32601) return null;
      throw err;
    }
  }

  async prompt(blocks: ContentBlock[]): Promise<PromptResponse> {
    const sessionId = this.requireSessionId();
    return this.client.request<PromptResponse>("session/prompt", { sessionId, prompt: blocks });
  }

  /**
   * Adds content to the turn already running on this session without starting a
   * second `session/prompt` (which would cancel or be rejected by most agents).
   * `idleBehavior: promptRequired` makes the agent leave the input with us when
   * the turn finishes before it can take it.
   */
  async steer(blocks: ContentBlock[]): Promise<SteeringResponse> {
    const sessionId = this.requireSessionId();
    const result = await this.client.request<SteeringResponse | null>("_session/steering", {
      sessionId,
      prompt: blocks,
      _meta: { steering: { idleBehavior: "promptRequired" } },
    });
    return result ?? {};
  }

  async cancel(): Promise<void> {
    const sessionId = this.requireSessionId();
    this.client.notify("session/cancel", { sessionId });
  }

  async authenticate(methodId: string): Promise<void> {
    await this.client.request("authenticate", { methodId });
  }

  async setConfigOption(configId: string, value: string): Promise<ConfigOption[] | null> {
    const sessionId = this.requireSessionId();
    const res = await this.client.request<{ configOptions?: ConfigOption[] | null } | null>(
      "session/set_config_option",
      { sessionId, configId, value },
    );
    return Array.isArray(res?.configOptions) ? res.configOptions : null;
  }

  /** `modelConfigId` routes the change through the session's model config option when it has one. */
  async setModel(modelId: string, modelConfigId?: string): Promise<ConfigOption[] | null> {
    const sessionId = this.requireSessionId();
    if (modelConfigId) {
      return this.setConfigOption(modelConfigId, modelId);
    }
    try {
      const res = await this.client.request<{ configOptions?: ConfigOption[] | null } | null>(
        "session/set_model",
        { sessionId, modelId },
      );
      return Array.isArray(res?.configOptions) ? res.configOptions : null;
    } catch (err) {
      if (err instanceof JsonRpcError && err.code === -32601) {
        return this.setConfigOption("model", modelId);
      }
      throw err;
    }
  }

  async handleAgentRequest(method: string, params: any): Promise<unknown> {
    switch (method) {
      case "session/request_permission":
        return this.handleRequestPermission(params);
      case "elicitation/create":
        return this.handleElicitation(params);
      case "cursor/ask_question":
        return this.handleAskQuestion(params);
      case "cursor/create_plan":
        return this.handleCreatePlan(params);
      case "cursor/update_todos":
        return this.handleUpdateTodos(params);
      case "fs/read_text_file":
      case "fs/write_text_file":
      case "terminal/create":
      case "terminal/output":
      case "terminal/release":
      case "terminal/wait_for_exit":
      case "terminal/kill":
        throw new JsonRpcError(-32601, "Client capability not supported: " + method);
      default:
        throw new JsonRpcError(-32601, "Method not found: " + method);
    }
  }

  private requireSessionId(): string {
    if (!this.sessionId) {
      throw new Error("No active ACP session");
    }
    return this.sessionId;
  }

  private async handleRequestPermission(params: any): Promise<unknown> {
    const options: PermissionOption[] = Array.isArray(params?.options) ? params.options : [];
    const toolCall = params?.toolCall;
    const toolKind = typeof toolCall?.kind === "string" ? toolCall.kind : undefined;
    if (this.opts.permissionMode === "ask") {
      const decision = await this.opts.handlers.onPermission(permissionFromParams(params, options));
      if (decision.outcome !== "selected" || !decision.optionId) {
        return { outcome: { outcome: "cancelled" } };
      }
      return { outcome: { outcome: "selected", optionId: decision.optionId } };
    }
    const known = toolKind !== undefined && KNOWN_TOOL_KINDS.has(toolKind) ? (toolKind as ToolKind) : undefined;
    const option = selectPermission(this.opts.permissionMode, options, known);
    return option
      ? { outcome: { outcome: "selected", optionId: option.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }

  private async handleElicitation(params: any): Promise<unknown> {
    if (params?.mode === "form") {
      const schema: ElicitationSchema | undefined = params.requestedSchema;
      const answer = await this.opts.handlers.onQuestion({
        questionId: randomUUID(),
        source: "elicitation",
        title: schema?.title ?? "Question",
        message: params.message,
        fields: mapSchema(schema),
      });
      return {
        action: answer.action,
        content: answer.action === "accept" ? answer.content ?? {} : undefined,
      };
    }
    if (params?.mode === "url") {
      this.opts.handlers.onOpenUrl(String(params.url ?? ""));
      return { action: "accept" };
    }
    throw new JsonRpcError(-32602, "Unsupported elicitation mode");
  }

  private async handleAskQuestion(params: any): Promise<unknown> {
    const rawOptions: any[] = Array.isArray(params?.options) ? params.options : [];
    const answer = await this.opts.handlers.onQuestion({
      questionId: randomUUID(),
      source: "cursor",
      title: params?.title ?? params?.question ?? "Question",
      fields: [
        {
          name: "answer",
          label: "Answer",
          type: "select",
          options: rawOptions.map((o: any) => ({
            value: o?.id ?? o?.optionId ?? o?.label ?? o?.name ?? "",
            label: o?.label ?? o?.name ?? "",
          })),
        },
      ],
      allowFreeform: true,
    });
    return { optionId: answer.optionId ?? answer.content?.answer, text: answer.text };
  }

  private async handleCreatePlan(params: any): Promise<unknown> {
    const answer = await this.opts.handlers.onQuestion({
      questionId: randomUUID(),
      source: "plan",
      title: params?.title ?? "Plan",
      message: params?.plan,
      fields: [],
    });
    return { accepted: answer.action === "accept" };
  }

  private handleUpdateTodos(params: any): unknown {
    const todos: any[] = Array.isArray(params?.todos) ? params.todos : [];
    const entries: PlanEntry[] = todos.map((t: any) => ({
      content: t?.content ?? t?.title ?? "",
      status: normalizeTodoStatus(t?.status),
    }));
    this.opts.handlers.onUpdate({ sessionUpdate: "plan", entries });
    return {};
  }
}

function normalizeTodoStatus(status: unknown): PlanEntry["status"] {
  if (status === "completed" || status === "in_progress" || status === "pending") {
    return status;
  }
  return "pending";
}

function questionFieldType(prop: ElicitationSchemaProperty): QuestionField["type"] {
  if (prop.type === "string") {
    return prop.enum || prop.oneOf ? "select" : "text";
  }
  if (prop.type === "array") return "multiselect";
  if (prop.type === "boolean") return "boolean";
  if (prop.type === "number" || prop.type === "integer") return "number";
  return "text";
}

function oneOfOptions(
  items: { const: string; title?: string; description?: string }[] | undefined
): QuestionField["options"] {
  return (items ?? []).map((item) => ({
    value: item.const,
    label: item.title ?? item.const,
    description: item.description,
  }));
}

function questionFieldOptions(prop: ElicitationSchemaProperty): QuestionField["options"] {
  if (prop.enum) return prop.enum.map((value) => ({ value, label: value }));
  if (prop.oneOf) return oneOfOptions(prop.oneOf);
  if (prop.items?.enum) return prop.items.enum.map((value) => ({ value, label: value }));
  if (prop.items?.anyOf) return oneOfOptions(prop.items.anyOf);
  return undefined;
}

function mapSchema(schema: ElicitationSchema | null | undefined): QuestionField[] {
  const properties = schema?.properties;
  if (!properties) return [];
  const required = new Set(schema?.required ?? []);
  return Object.entries(properties).map(([name, prop]) => {
    const field: QuestionField = {
      name,
      label: prop.title ?? name,
      type: questionFieldType(prop),
      required: required.has(name),
    };
    if (prop.description !== undefined) field.description = prop.description;
    if (prop.default !== undefined) field.default = prop.default;
    const options = questionFieldOptions(prop);
    if (options) field.options = options;
    return field;
  });
}

function errorText(err: unknown): string {
  const parts: string[] = [];
  if (err instanceof JsonRpcError) {
    parts.push(err.message);
    if (err.data !== undefined) {
      try {
        parts.push(JSON.stringify(err.data));
      } catch {
        // ignore non-serializable data
      }
    }
  } else if (err instanceof Error) {
    parts.push(err.message);
  } else if (typeof err === "string") {
    parts.push(err);
  } else if (err !== undefined) {
    try {
      parts.push(JSON.stringify(err));
    } catch {
      // ignore non-serializable value
    }
  }
  return parts.join(" ").toLowerCase();
}

export function isAuthError(err: unknown): boolean {
  if (err instanceof JsonRpcError && err.code === -32000) return true;
  const text = errorText(err);
  return text.includes("auth_required") || text.includes("auth");
}

const KNOWN_TOOL_KINDS = new Set<string>(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "other"]);

function permissionFromParams(params: any, options: PermissionOption[]): PendingPermission {
  const toolCall = params?.toolCall;
  const locations = Array.isArray(toolCall?.locations)
    ? toolCall.locations
        .filter((loc: { path?: unknown }) => typeof loc?.path === "string")
        .map((loc: { path: string; line?: number | null }) => ({
          path: loc.path,
          line: typeof loc.line === "number" ? loc.line : undefined,
        }))
    : [];
  const diffs: PendingPermission["diffs"] = [];
  if (Array.isArray(toolCall?.content)) {
    for (const block of toolCall.content) {
      if (block?.type === "diff" && typeof block.path === "string") {
        diffs.push({
          path: block.path,
          oldText: typeof block.oldText === "string" ? block.oldText : "",
          newText: typeof block.newText === "string" ? block.newText : "",
        });
      }
    }
  }
  const description = typeof params?.description === "string" ? params.description : undefined;
  const message =
    description ??
    (typeof toolCall?.rawInput === "string" ? toolCall.rawInput : undefined);
  return {
    permissionId: randomUUID(),
    title: typeof toolCall?.title === "string" && toolCall.title !== "" ? toolCall.title : "Разрешение",
    message,
    toolKind: typeof toolCall?.kind === "string" ? toolCall.kind : undefined,
    options,
    locations,
    diffs,
  };
}
