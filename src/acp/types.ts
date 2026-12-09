// ACP protocol types (v1) + Cursor extensions + ACP elicitation.
// Pragmatic subset: strong types for what we render, loose for the rest.
// This file must NOT import vscode.

export type ToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "other";
export type ToolStatus = "pending" | "in_progress" | "completed" | "failed";

export interface TextContent { type: "text"; text: string }
export interface ImageContent { type: "image"; data: string; mimeType: string }
export interface ResourceLinkContent { type: "resource_link"; uri: string; name?: string; title?: string; mimeType?: string; description?: string; size?: number }
export interface EmbeddedResourceContent { type: "resource"; resource: { uri: string; text?: string; blob?: string; mimeType?: string } }
export type ContentBlock = TextContent | ImageContent | ResourceLinkContent | EmbeddedResourceContent | { type: string; [k: string]: unknown };

export interface ToolLocation { path: string; line?: number | null }
export type ToolCallContent =
  | { type: "content"; content: ContentBlock }
  | { type: "diff"; path: string; oldText?: string | null; newText: string }
  | { type: "terminal"; terminalId: string }
  | { type: string; [k: string]: unknown };

export interface ToolCallFields {
  toolCallId: string;
  title?: string;
  kind?: ToolKind;
  status?: ToolStatus;
  content?: ToolCallContent[];
  locations?: ToolLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface PlanEntry { content: string; status: "pending" | "in_progress" | "completed"; priority?: string }
export interface AvailableCommand { name: string; description?: string; input?: { hint?: string } | null }

export type SessionUpdate =
  | { sessionUpdate: "user_message_chunk"; content: ContentBlock }
  | { sessionUpdate: "agent_message_chunk"; content: ContentBlock }
  | { sessionUpdate: "agent_thought_chunk"; content: ContentBlock }
  | ({ sessionUpdate: "tool_call" } & ToolCallFields)
  | ({ sessionUpdate: "tool_call_update" } & ToolCallFields)
  | { sessionUpdate: "plan"; entries: PlanEntry[] }
  | { sessionUpdate: "available_commands_update"; availableCommands: AvailableCommand[] }
  | { sessionUpdate: "current_mode_update"; currentModeId: string }
  | { sessionUpdate: "usage_update"; used: number; size: number; cost?: { amount: number; currency: string } | null }
  | {
      sessionUpdate: "compaction_update"; compactionId: string;
      status: "in_progress" | "completed" | "failed" | "cancelled" | string;
      summary?: ContentBlock[] | null; error?: string | null;
    }
  | { sessionUpdate: "compaction_summary_chunk"; compactionId: string; content: ContentBlock }
  | { sessionUpdate: string; [k: string]: unknown };

export interface PermissionOption { optionId: string; name: string; kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" }
export interface RequestPermissionParams {
  sessionId: string;
  toolCall?: ToolCallFields;
  options: PermissionOption[];
  _meta?: Record<string, unknown>;
}

export interface ConfigOption {
  id: string; name: string; description?: string; category?: string;
  currentValue: string;
  options: { value: string; name: string; description?: string }[];
}
export interface SessionModels { availableModels: { modelId: string; name: string; description?: string }[]; currentModelId: string }
export interface SessionModes { availableModes: { id: string; name: string; description?: string }[]; currentModeId: string }

export interface AuthMethod {
  id: string; name: string; description?: string;
  type?: "agent" | "terminal" | "env";
  args?: string[];
  _meta?: Record<string, unknown>;
}

export interface AgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
  mcpCapabilities?: { http?: boolean; sse?: boolean };
  sessionCapabilities?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export interface InitializeResponse {
  protocolVersion: number;
  agentCapabilities?: AgentCapabilities;
  authMethods?: AuthMethod[];
  _meta?: Record<string, unknown>;
}

/** `_session/steering` outcome (pre-standard ACP extension advertised in initialize `_meta`). */
export interface SteeringResponse {
  outcome?: "injected" | "startedNewTurn" | "promptRequired" | "failed";
  reason?: string;
  messageId?: string;
}
export interface SessionInfoResponse {
  sessionId?: string;
  models?: SessionModels | null;
  modes?: SessionModes | null;
  configOptions?: ConfigOption[] | null;
  availableCommands?: AvailableCommand[] | null;
  _meta?: Record<string, unknown>;
}
export interface SessionListEntry {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string;
}
export interface SessionListResult {
  sessions: SessionListEntry[];
  nextCursor?: string | null;
}
export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";
export interface PromptUsage {
  inputTokens?: number; outputTokens?: number; totalTokens?: number;
  thoughtTokens?: number; cachedReadTokens?: number; cachedWriteTokens?: number;
}
export interface PromptResponse { stopReason: StopReason; usage?: PromptUsage | null; _meta?: Record<string, unknown> }

// ---- Elicitation (ACP standard, form/url modes) ----
export interface ElicitationSchemaProperty {
  type: string;
  title?: string;
  description?: string;
  enum?: string[];
  oneOf?: { const: string; title?: string; description?: string }[];
  anyOf?: { const: string; title?: string; description?: string }[];
  items?: { type?: string; enum?: string[]; anyOf?: { const: string; title?: string }[] };
  default?: unknown;
  minLength?: number; maxLength?: number;
  minimum?: number; maximum?: number;
  minItems?: number; maxItems?: number;
  format?: string;
}
export interface ElicitationSchema {
  type: "object";
  properties: Record<string, ElicitationSchemaProperty>;
  required?: string[];
  title?: string;
  description?: string;
}
export interface ElicitationFormParams {
  mode: "form";
  message: string;
  requestedSchema: ElicitationSchema;
  sessionId?: string;
  toolCallId?: string | null;
  requestId?: string | number;
  _meta?: Record<string, unknown>;
}
export interface ElicitationUrlParams {
  mode: "url";
  elicitationId: string;
  url: string;
  message: string;
  sessionId?: string;
  requestId?: string | number;
  _meta?: Record<string, unknown>;
}
export type ElicitationParams = ElicitationFormParams | ElicitationUrlParams | { mode: string; [k: string]: unknown };
export interface ElicitationResponse {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown> | null;
}

// ---- Cursor extensions (optional, capability-gated) ----
export interface CursorAskQuestionParams {
  sessionId?: string;
  questionId?: string;
  question?: string;
  title?: string;
  options?: { id?: string; optionId?: string; label?: string; name?: string; description?: string }[];
  [k: string]: unknown;
}
export interface CursorCreatePlanParams {
  sessionId?: string;
  planId?: string;
  plan?: string;
  title?: string;
  [k: string]: unknown;
}
export interface CursorUpdateTodosParams {
  sessionId?: string;
  todos?: { id?: string; content?: string; title?: string; status?: string }[];
  [k: string]: unknown;
}

export interface McpHeader { name: string; value: string }
export type AcpMcpServer =
  | { type: "http"; name: string; url: string; headers?: McpHeader[] }
  | { type: "sse"; name: string; url: string; headers?: McpHeader[] }
  | { name: string; command: string; args?: string[]; env?: { name: string; value: string }[]; cwd?: string };

export const PROTOCOL_VERSION = 1;
