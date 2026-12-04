# Implementation contracts — acp-chat v1

Read this fully before writing code. Also read: src/acp/types.ts, src/webview/protocol.ts, package.json.
The README.md describes the product; where README and this file conflict, THIS FILE wins.

## Global conventions

- TypeScript strict, ES2022, imports WITHOUT file extensions (moduleResolution bundler).
- NO vscode imports in: src/acp/*, src/chat/store.ts, src/chat/titles.ts, web/*, test/*.
  (These must run in plain Node for tests.) vscode imports allowed in: src/log.ts, src/chat/manager.ts,
  src/webview/provider.ts, src/extension.ts, src/commands.ts, src/statusbar.ts, src/context/*.
- No new npm dependencies. Bundled libs available: marked, dompurify (webview only).
- Every file must be readable in one sitting. Keep functions small. No speculative abstractions.
- Do NOT modify files owned by other workers. Do NOT run npm install or builds.
- Error handling: never throw raw strings; use Error or JsonRpcError. Unknown protocol data is ignored, never crashes.
- IDs: use crypto.randomUUID() (node:crypto in host code, globalThis.crypto in webview).

## File ownership

- W1: src/log.ts, src/acp/transport.ts, src/acp/client.ts
- W2: src/acp/permissions.ts, src/acp/paths.ts, src/acp/session.ts
- W3: src/chat/store.ts, src/chat/titles.ts, src/chat/manager.ts
- W4: src/webview/provider.ts, src/extension.ts, src/commands.ts, src/statusbar.ts, src/context/selection.ts, src/context/files.ts, src/context/diagnostics.ts
- W5: web/main.ts, web/tabs.ts, web/chat.ts, web/composer.ts, web/markdown.ts, web/styles.css
- W6: test/fake-agent.mjs, test/transport.test.ts, test/paths.test.ts, test/permissions.test.ts, test/store.test.ts, test/integration.test.ts

## W1 — logging and transport

### src/log.ts
import * as vscode from "vscode".
export function initLogger(context: vscode.ExtensionContext, isProtocolEnabled: () => boolean): void
export const logger: { info(msg: string): void; error(msg: string, err?: unknown): void; protocol(dir: "send" | "recv", line: string): void; show(): void }
export class RingBuffer { constructor(capacity: number); push(line: string): void; lines(): string[] }
- Output channel "ACP Chat". protocol() logs only when isProtocolEnabled(). logger.error also console.error.
- initLogger creates the channel once; calling twice is safe.

### src/acp/transport.ts (NO vscode)
export interface TransportOptions { command: string; args: string[]; cwd: string; env?: Record<string, string>; onStderr?: (line: string) => void; onSpawnError?: (err: Error) => void }
export interface Transport { start(): void; send(line: string): void; onLine(cb: (line: string) => void): void; onClose(cb: (code: number | null) => void): void; kill(): Promise<void>; readonly alive: boolean }
export class ChildProcessTransport implements Transport { constructor(opts: TransportOptions) }
- spawn(command, args, { cwd, env: { ...process.env, ...opts.env }, shell: false, stdio: ["pipe","pipe","pipe"], detached: process.platform !== "win32" }).
- Windows exception: if command ends with .cmd or .bat (case-insensitive), set shell: true (needed for batch wrappers). Nothing else uses shell.
- stdout: accumulate buffer, split on "\n", emit each complete line with trailing "\r" stripped. Partial tail stays buffered.
- stderr: split into lines, call onStderr per line.
- "error" event → onSpawnError(err), then close sequence. "close" event → alive=false, fire onClose(code) exactly once.
- send(): if alive, write line + "\n". Otherwise ignore.
- kill(): Windows: spawn("taskkill", ["/pid", String(pid), "/T", "/F"]) and ignore its errors; also kill(pid) fallback. POSIX: try process.kill(-pid, "SIGKILL") (process group), catch → kill(pid, "SIGKILL"). Resolve when close fired or after 3s fallback timeout. Never throws.
- start() twice is a no-op.

### src/acp/client.ts (NO vscode)
export class JsonRpcError extends Error { constructor(public code: number, message: string, public data?: unknown) }
export type RequestHandler = (method: string, params: any) => Promise<unknown>
export type NotificationHandler = (method: string, params: any) => void
export interface AcpClientOptions { onProtocol?: (dir: "send" | "recv", line: string) => void; onRequest?: RequestHandler; onNotification?: NotificationHandler; onClose?: (code: number | null) => void }
export class AcpClient {
  constructor(transport: Transport, opts?: AcpClientOptions)
  request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
  notify(method: string, params?: unknown): void
  setRequestHandler(h: RequestHandler): void
  setNotificationHandler(h: NotificationHandler): void
  dispose(): void
  readonly closed: boolean
}
- JSON-RPC 2.0 over transport lines. Outgoing requests: { jsonrpc:"2.0", id: <incrementing number>, method, params }.
- Incoming line: JSON.parse; on parse error skip line (report via onProtocol as recv of raw line). If it has "id" and ("result" in it or "error" in it) → resolve/reject pending (reject with JsonRpcError(code, message, data)). If it has "method" and "id" → agent request: call handler; result → { jsonrpc, id, result }; handler throws JsonRpcError → { error: { code, message, data } }; any other throw or no handler → error -32601 "Method not found". If "method" without id → notification handler.
- request(): default NO timeout; when timeoutMs given, reject with Error("timeout: <method>") and remove pending.
- transport onClose → closed=true, reject ALL pending with Error("ACP transport closed"), call opts.onClose.
- dispose(): reject pending, mark closed, remove transport listeners (do NOT kill transport — owner kills).
- onProtocol called for every raw line sent/received.

## W2 — permissions, paths, session

### src/acp/permissions.ts (NO vscode)
export type PermissionMode = "auto" | "readOnly"
export function selectPermission(mode: PermissionMode, options: PermissionOption[], toolKind?: ToolKind): PermissionOption | null
- auto: first kind==="allow_once", else first "allow_always", else first kind starting with "allow", else null.
- readOnly: if toolKind is "read"|"search"|"think" → same allow selection; otherwise first "reject_once", else "reject_always", else null.

### src/acp/paths.ts (NO vscode)
export interface PathMapEntry { from: string; to: string }
export function expandVars(value: string, vars: Record<string, string>): string  // replaces ${name} occurrences
export function normalizePath(p: string): string  // "\"→"/", collapse repeated "/", strip trailing "/" (except root), lowercase windows drive letter
export function mapAgentToLocal(p: string, map: PathMapEntry[]): string
export function mapLocalToAgent(p: string, map: PathMapEntry[]): string
export function isInsideWorkspace(p: string, workspaceFolders: string[]): boolean
- Longest-prefix match on normalized paths, prefix must end at a path boundary (next char is "/" or end). Replace prefix, keep remainder. No match → return original p unchanged. mapLocalToAgent uses entries reversed (to→from).
- isInsideWorkspace: normalized p equals or starts with a normalized folder + "/".

### src/acp/session.ts (NO vscode)
import types from ./types, AcpClient/JsonRpcError from ./client, selectPermission/PermissionMode from ./permissions, QuestionField/QuestionAnswer from ../webview/protocol.
export interface PendingQuestion { questionId: string; source: "elicitation" | "cursor" | "plan"; title: string; message?: string; fields: QuestionField[]; allowFreeform?: boolean }
export interface SessionHandlers {
  onUpdate(update: SessionUpdate): void
  onQuestion(q: PendingQuestion): Promise<QuestionAnswer>
  onNotice(text: string, level?: "info" | "error"): void
  onAuthRequired(methods: AuthMethod[]): void
  onConfig(configOptions: ConfigOption[] | null, models: SessionModels | null): void
  onOpenUrl(url: string): void
}
export interface SessionOptions { agentCwd: string; permissionMode: PermissionMode; handlers: SessionHandlers; clientInfo?: { name: string; version: string } }
export class AcpSession {
  constructor(client: AcpClient, opts: SessionOptions)  // wires client.setRequestHandler(this.handleAgentRequest) and notification handler for session/update → handlers.onUpdate
  sessionId: string | null
  agentCapabilities: AgentCapabilities | undefined
  authMethods: AuthMethod[]
  initialize(): Promise<InitializeResponse>
  newSession(): Promise<SessionInfoResponse>
  loadSession(sessionId: string): Promise<SessionInfoResponse>
  prompt(blocks: ContentBlock[]): Promise<PromptResponse>
  cancel(): Promise<void>
  authenticate(methodId: string): Promise<void>
  setConfigOption(configId: string, value: string): Promise<void>
  setModel(modelId: string): Promise<void>
  handleAgentRequest(method: string, params: any): Promise<unknown>
}
export function isAuthError(err: unknown): boolean  // JsonRpcError code -32000, or error message/data mentions auth_required / "auth" (case-insensitive)
- initialize params: { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: true }, elicitation: { form: true } }, clientInfo: opts.clientInfo ?? { name: "acp-chat", version: "0.1.0" }, _meta: { "terminal-auth": true, parameterizedModelPicker: true } }. Timeout 60000. If response.protocolVersion !== PROTOCOL_VERSION throw Error("Unsupported ACP protocol version: ..."). Store agentCapabilities/authMethods.
- newSession: { cwd: opts.agentCwd, mcpServers: [] }, timeout 60000. Store sessionId from response. Call handlers.onConfig(response.configOptions ?? null, response.models ?? null).
- loadSession: if agentCapabilities?.loadSession === false throw Error("Agent does not support session/load"). Params { sessionId, cwd: opts.agentCwd, mcpServers: [] }, timeout 60000. Set this.sessionId. onConfig from response. Agent replays history via session/update notifications (handled by notification wiring).
- prompt: { sessionId, prompt: blocks }. NO timeout. Requires sessionId, else throw.
- cancel: notify("session/cancel", { sessionId }).
- authenticate: request("authenticate", { methodId }).
- setConfigOption: request("session/set_config_option", { sessionId, configId, value }).
- setModel: try request("session/set_model", { sessionId, modelId }); if it fails with -32601, fall back to setConfigOption("model", modelId).
- handleAgentRequest cases:
  - "session/request_permission": opt = selectPermission(opts.permissionMode, params.options ?? [], params.toolCall?.kind); return opt ? { outcome: { outcome: "selected", optionId: opt.optionId } } : { outcome: { outcome: "cancelled" } }.
  - "elicitation/create": mode "form" → build PendingQuestion { questionId: randomUUID(), source: "elicitation", title: schema.title ?? "Question", message: params.message, fields: mapSchema(params.requestedSchema) }; await handlers.onQuestion; return { action: answer.action, content: answer.action === "accept" ? (answer.content ?? {}) : undefined }. mode "url" → handlers.onOpenUrl(params.url); return { action: "accept" }. Unknown mode → throw JsonRpcError(-32602, "Unsupported elicitation mode").
  - "cursor/ask_question": PendingQuestion source "cursor", title params.title ?? params.question ?? "Question", one field { name: "answer", label: "Answer", type: "select", options: (params.options ?? []).map(o => ({ value: o.id ?? o.optionId ?? o.label ?? o.name ?? "", label: o.label ?? o.name ?? "" })) }, allowFreeform true. Answer → return { optionId: answer.optionId ?? answer.content?.answer, text: answer.text }.
  - "cursor/create_plan": PendingQuestion source "plan", title params.title ?? "Plan", message params.plan, fields []. Answer → return { accepted: answer.action === "accept" }.
  - "cursor/update_todos": convert params.todos to plan entries (content: t.content ?? t.title ?? "", status normalized to pending/in_progress/completed, default pending) and call handlers.onUpdate({ sessionUpdate: "plan", entries }); return {}.
  - "fs/read_text_file", "fs/write_text_file", "terminal/create", "terminal/output", "terminal/release", "terminal/wait_for_exit", "terminal/kill": throw JsonRpcError(-32601, "Client capability not supported: " + method).
  - default: throw JsonRpcError(-32601, "Method not found: " + method).
- mapSchema(schema): for each property: type "string" with enum or oneOf → select (options from enum values or oneOf const/title); "array" → multiselect (options from items.enum or items.anyOf); "boolean" → boolean; "number"/"integer" → number; else text. label = prop.title ?? name; description, default, required (from schema.required) carried over.

## W3 — storage and chat manager

### src/chat/store.ts (NO vscode; node:fs/promises, node:path)
export interface StoredChat { id: string; title: string; sessionId?: string; createdAt: number; updatedAt: number; items: ChatItem[]; draft: string; context: ContextItem[]; model?: string | null; config: Record<string, string> }
export class ChatStore { constructor(dir: string); load(id): Promise<StoredChat | null>; save(chat): Promise<void>; delete(id): Promise<void>; list(): Promise<{ id: string; title: string; updatedAt: number }[]> }
- File per chat: <dir>/<id>.json. save: mkdir recursive, write tmp file then rename (atomic). Before writing, deep-copy items and truncate any string field longer than 30000 chars (tool rawInput/rawOutput, content text) to 30000 + "...[truncated]".
- load: missing/corrupt file → null (corrupt: return null, do not throw).
- list: read dir, parse each file's id/title/updatedAt only; ignore unreadable files.

### src/chat/titles.ts (NO vscode)
export function titleFromText(text: string, max?: number): string  // first non-empty line, collapse whitespace, slice to max (default 40) + "…" if longer; empty → "New chat"

### src/chat/manager.ts (imports vscode)
export interface ManagerSettings { command: string; args: string[]; cwd: string; agentCwd: string; env: Record<string, string>; pathMap: PathMapEntry[]; idleTimeoutMinutes: number; maxActiveProcesses: number; permissionMode: PermissionMode; logProtocol: boolean }
export interface ManagerOptions { context: vscode.ExtensionContext; store: ChatStore; settings: () => ManagerSettings; workspaceFolders: () => string[]; broadcast: (msg: HostMessage) => void; openExternal: (url: string) => void }
export class ChatManager {
  constructor(opts: ManagerOptions)
  init(): Promise<void>
  getState(): WebviewState
  createChat(): Promise<string>
  closeChat(id: string): Promise<void>
  selectChat(id: string): void
  renameChat(id: string, title?: string): Promise<void>
  send(id: string, text: string, context: ContextItem[]): Promise<void>
  cancel(id: string): Promise<void>
  reconnect(id: string): Promise<void>
  addContext(id: string, item: ContextItem): void
  removeContext(id: string, index: number): void
  setDraft(id: string, text: string): void
  answerQuestion(id: string, questionId: string, answer: QuestionAnswer): void
  setModel(id: string, modelId: string): Promise<void>
  setConfig(id: string, configId: string, value: string): Promise<void>
  openFile(path: string, line?: number): Promise<void>
  openDiff(path: string, oldText: string, newText: string): Promise<void>
  dispose(): Promise<void>
}
Behavior:
- In-memory per chat: StoredChat + runtime { transport?, client?, session?, status: ChatStatus, error?, idleTimer?, currentAssistantId?, currentThoughtId?, planItemId?, pendingQuestions: Map<string, (a: QuestionAnswer) => void>, saveTimer? }.
- init(): read workspaceState key "acpChat.tabs" ({ ids: string[], activeId: string | null }); load each chat from store (skip missing); if none → createChat(). Broadcast full state via opts.broadcast({ type: "state", state: getState() }).
- Persist tabs on every tab change (workspaceState.update). Persist chat via debounced store.save (500ms) on items/draft/context/title/sessionId changes; flush on close/dispose.
- createChat(): id randomUUID, title "New chat", empty items; add tab, select, broadcast tabs + state.
- ensureRuntime(chat): if session alive reuse. Else: settings = opts.settings(); cwd = expandVars(settings.cwd, { workspaceFolder: first workspace folder ?? process.cwd() }); must be absolute (path.isAbsolute) else notice error. agentCwd = settings.agentCwd ? expandVars(...) : cwd. Create ChildProcessTransport { command, args, cwd, env, onStderr: line => logger.info("[stderr] " + line) } — import logger from ../log. Create AcpClient with onProtocol → logger.protocol when settings.logProtocol, onNotification → route session/update (already wired by AcpSession; here only log unknown), onClose → handleProcessClose(chat). Create AcpSession with handlers:
  - onUpdate: applyUpdate(chat, update) (below)
  - onQuestion: create question ChatItem, broadcast itemAdded, return new Promise stored in pendingQuestions
  - onNotice: add notice item + broadcast
  - onAuthRequired: notice "Authentication required" + startAuthFlow(chat, methods)
  - onConfig: store configOptions/models/currentModelId on runtime, broadcast config message
  - onOpenUrl: opts.openExternal
  Then await session.initialize() (catch → status error + notice + broadcast). If chat.sessionId && session.agentCapabilities?.loadSession → try loadSession(chat.sessionId) catch → notice + newSession(); else newSession(). Store returned sessionId. On auth error (isAuthError) → startAuthFlow instead of hard error.
- startAuthFlow(chat, methods): if a method has type "terminal" or _meta["terminal-auth"]: show notice with login hint; vscode.window.showInformationMessage("Login required for <agent>", "Open Login Terminal") → create terminal (vscode.window.createTerminal("ACP Login")), sendText(command + " " + [...args, ...(method.args ?? ["--login"])].join(" ")), terminal.show(). After login user runs Reconnect. If method type "agent"/undefined: try session.authenticate(method.id), notice result; on failure notice error. Never loop retries.
- send(): if status running → notice "Stop or wait" and return. Ensure runtime (status starting → running). Title: if title === "New chat" → titleFromText(text), broadcast tabs. Push user item { text, context }. Build ContentBlock[]: main text block; per context item: selection/problem → text block "path:line-endLine\n```\n<text>\n```" (problem: message text); file/folder → resource_link { uri: "file://" + mapLocalToAgent(path, pathMap), name: label }. Clear chat.context, broadcast context. Reset currentAssistantId/currentThoughtId/planItemId. Await session.prompt(blocks). On success: status idle, broadcast status, flush save. On error: if isAuthError → startAuthFlow, status idle; else status error + error notice + broadcast.
- applyUpdate(chat, u): switch u.sessionUpdate:
  - agent_message_chunk: text from u.content (type text). If no currentAssistantId or last item is not that assistant → create assistant item. Append text; broadcast itemPatched { id, patch: {}, appendText }.
  - agent_thought_chunk: same pattern with thought item.
  - tool_call: create tool item { toolCallId, title: u.title ?? "Tool", toolKind: u.kind ?? "other", status: u.status ?? "pending", content: mapContent(u.content), locations: (u.locations ?? []).map(l => ({ path: mapAgentToLocal(l.path, pathMap), line: l.line ?? undefined })), rawInput: JSON.stringify(u.rawInput) if present }. currentAssistantId = null (next text starts new message). Broadcast itemAdded.
  - tool_call_update: find item by toolCallId; patch status/title; append mapped content; merge locations; rawOutput. Broadcast itemPatched with patch fields.
  - plan: upsert single plan item (planItemId); broadcast itemAdded or itemPatched { entries }.
  - user_message_chunk, available_commands_update, current_mode_update: ignore (log).
  - default: ignore.
  - mapContent: type "content" with content.type text → { type: "text", text }; type "diff" → { type: "diff", path: mapAgentToLocal(...), oldText: oldText ?? "", newText }; terminal/other → text placeholder "[terminal output not supported]". Truncate single text chunks > 30000 chars.
- handleProcessClose(chat): kill idle timer; resolve all pendingQuestions with { action: "cancel" } and mark question items resolved; if status was running/starting → status error, error "Agent process exited", notice + broadcast; else status idle. Keep sessionId for reload. Broadcast status.
- cancel(): if runtime session → await session.cancel(); setTimeout 2000 → if still running kill transport (use a plain timer; store handle to clear on close). Status stays running until prompt resolves with cancelled.
- reconnect(): kill existing runtime, ensureRuntime again, notice "Reconnected".
- Idle timeout: after each prompt completion reset timer (idleTimeoutMinutes * 60000); on fire → kill transport (session id kept), status idle, logger.info.
- maxActiveProcesses: before spawning, count runtimes with alive transport; if >= max, kill the oldest IDLE one (never a running one).
- closeChat(): if running → vscode.window.showWarningMessage modal "Chat is running. Close and stop it?" with "Close" / cancel; then cancel + kill, store.delete, remove tab, select neighbor, broadcast.
- answerQuestion(): resolver = pendingQuestions.get; delete; mark question item resolved (patch { question: { ...q, resolved: true } }); broadcast; resolver(answer).
- setModel/setConfig: require session (ensureRuntime if needed); call session; update stored model/config; broadcast config.
- openFile(): if !isInsideWorkspace(path, workspaceFolders()) → notice "Path outside workspace: ..." return. vscode.workspace.openTextDocument(Uri.file(path)) → showTextDocument, selection at (line-1, 0) when line given.
- openDiff(): write oldText to <globalStorageUri>/tmp/<hash>-<basename> (fs), then vscode.commands.executeCommand("vscode.diff", Uri.file(oldPath), Uri.file(path), title). New side: if file missing on disk, write newText to temp too.
- getState(): active chat → WebviewState { tabs, activeId, items, draft, context, status, error, configOptions: configToView(runtime.configOptions), models: modelsToView(runtime.models), currentModelId, permissionMode }. No active → empty state.
- dispose(): kill all transports, flush saves, clear timers.

## W4 — extension host wiring

### src/webview/provider.ts
export class ChatViewProvider implements vscode.WebviewViewProvider { static readonly viewType = "acpChat.chatView"; constructor(context: vscode.ExtensionContext, manager: ChatManager); resolveWebviewView(view: vscode.WebviewView, _ctx: unknown, _token: vscode.CancellationToken): void; broadcast(msg: HostMessage): void; reveal(): void }
- webview.options: { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "dist")] }.
- HTML: nonce via crypto.randomBytes(16).toString("base64"); CSP meta: default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} https: data:; font-src ${webview.cspSource};. Link dist/webview.css, script dist/webview.js (asWebviewUri). Body: <div id="app"></div>.
- view.webview.onDidReceiveMessage: route WebviewMessage to manager (send/cancel/newTab→createChat/closeTab/selectTab/renameTab/answerQuestion/setModel/setConfig/removeContext/draft→setDraft/reconnect). openFile/openDiff → manager. openUrl → vscode.env.openExternal. copy → vscode.env.clipboard.writeText. addContextRequest → execute corresponding acpChat command. ready → broadcast({ type: "state", state: manager.getState() }).
- retainContextWhenHidden: true. Keep this.view for reveal().

### src/extension.ts
export function activate(context: vscode.ExtensionContext): void
export function deactivate(): Promise<void> | void
- initLogger(context, () => getSettings().logProtocol).
- store = new ChatStore(vscode.Uri.joinPath(context.globalStorageUri, "chats").fsPath).
- getSettings(): read workspace config "acpChat" into ManagerSettings (defaults from package.json; expandVars applied in manager, keep raw here).
- manager = new ChatManager({ context, store, settings: getSettings, workspaceFolders: () => (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath), broadcast: (m) => { provider.broadcast(m); statusBar.update(manager.getState()); }, openExternal: (u) => vscode.env.openExternal(vscode.Uri.parse(u)) }).
- provider = new ChatViewProvider(context, manager); registerWebviewViewProvider.
- registerCommands(context, manager, provider); statusBar = createStatusBar(manager).
- await manager.init() (fire and forget with .catch(logger.error)).
- context.subscriptions.push({ dispose: () => manager.dispose() }).
- NOTE: broadcast closure references provider/statusBar declared later — use let and guard undefined.

### src/commands.ts
export function registerCommands(context: vscode.ExtensionContext, manager: ChatManager, provider: ChatViewProvider): void
- All 12 commands from package.json. activeChatId helper: manager.getState().activeId ?? await manager.createChat().
- addSelection: getSelectionContext() → manager.addContext + provider.reveal(); no selection → information message.
- addFile: uri argument (explorer) → fileContextFromUri; else pickFiles(). addFolder: uri arg or showOpenDialog({ canSelectFolders: true, canSelectFiles: false }).
- addProblem: problemContexts() → add each (cap 10).
- focusChat: executeCommand("workbench.view.extension.acp-chat") then provider.reveal().
- renameChat: manager.renameChat(active) (input box inside manager).
- showLogs: logger.show(). openSettings: executeCommand("workbench.action.openSettings", "acpChat").
- Wrap every handler in try/catch → logger.error + window.showErrorMessage.

### src/statusbar.ts
export interface StatusBar { update(state: WebviewState): void; dispose(): void }
export function createStatusBar(manager: ChatManager): StatusBar
- Main item: left, priority 100, text "$(comment-discussion) ACP: <active title or 'no chat'> · <status>", command acpChat.focusChat, tooltip.
- Stop item: shown only when status running, text "$(debug-stop) Stop", command acpChat.cancel.

### src/context/selection.ts
export function getSelectionContext(): ContextItem | null
- Active editor + non-empty selection → { kind: "selection", label: "<relative path>:<startLine>-<endLine>", path: fsPath, line: start.line + 1, endLine: end.line + 1, text: document.getText(selection) }.

### src/context/files.ts
export function fileContextFromUri(uri: vscode.Uri, workspaceFolders: string[]): ContextItem
export function folderContextFromUri(uri: vscode.Uri, workspaceFolders: string[]): ContextItem
export function pickFiles(workspaceFolders: string[]): Promise<ContextItem[]>
- label = relative path if inside workspace else fsPath. pickFiles: showOpenDialog({ canSelectMany: true, openLabel: "Add to Chat" }).

### src/context/diagnostics.ts
export function problemContexts(): ContextItem[]
- Active document diagnostics (vscode.languages.getDiagnostics(uri)), severity Error/Warning only, cap 10: { kind: "problem", label: "<rel path>:<line+1> <message first 60 chars>", path, line: range.start.line + 1, text: "[<severity>] <message> (<source>)" }.

## W5 — webview UI (NO vscode imports; DOM + protocol only)

Global: acquireVsCodeApi() once in main.ts. All host communication via postMessage(WebviewMessage). State applied from HostMessage. No frameworks.

### web/main.ts
- let state: WebviewState | null. const vscode = acquireVsCodeApi().
- window.addEventListener("message", e => apply(e.data as HostMessage)):
  - state → full replace + renderAll.
  - itemAdded/itemPatched/itemRemoved → mutate state.items (only when chatId === state.activeId) + chat.updateItem / renderItem / removeItem. appendText appends to item.text and updates DOM (throttled markdown).
  - tabs → state.tabs/activeId + tabs.render; if activeId changed → request full state? No: host sends state after select; just render tabs.
  - status/context/config/draft → update state fields + composer.render / chat status badge.
- post(msg) helper. Actions object passed to modules: { send, cancel, newTab, closeTab, selectTab, renameTab, answerQuestion, setModel, setConfig, openFile, openDiff, openUrl, removeContext, addContextRequest, draft, reconnect, copy }.
- On load: post({ type: "ready" }).
- Scroll pinning: before list mutation check nearBottom (scrollTop + clientHeight >= scrollHeight - 40); after render, if was near bottom → scroll to bottom.

### web/tabs.ts
export function renderTabs(container: HTMLElement, tabs: TabInfo[], activeId: string | null, actions): void
- Horizontal scrollable bar: per tab button (title, status dot: idle gray / running green pulse / error red), close ×, active highlight; "+" button → actions.newTab; double-click tab → inline rename input → actions.renameTab.

### web/chat.ts
export function renderList(container: HTMLElement, items: ChatItem[], actions): void
export function appendItem(container: HTMLElement, item: ChatItem, actions): void
export function updateItem(container: HTMLElement, item: ChatItem, appendText?: string): void
export function removeItem(container: HTMLElement, id: string): void
- Each item DOM node has data-id. user: right-aligned bubble, text as plain text (textContent), context chips below. assistant: markdown via renderMarkdown; thought: <details class="thought"><summary>Thinking</summary> markdown. notice: info/error banner. plan: checklist with status icons. question: card with title/message, fields (text input, select, multiselect checkboxes, boolean checkbox, number input), buttons Submit / Decline; source "plan" → Accept / Reject buttons; resolved → disabled + "Answered". Submit collects values → actions.answerQuestion(chatId, questionId, { action: "accept", content }) (plan: accept/decline; cursor select: content.answer + optionId). tool: card header kind icon + title + status badge (pending/in_progress spinner, completed ✓, failed ✗); collapsible body: locations as file links (actions.openFile), diff blocks with "Open diff" button (actions.openDiff), text content as <pre>, rawInput/rawOutput collapsible <pre>.
- updateItem with appendText: append to text node; re-render markdown throttled (100ms trailing) for assistant/thought; tool patches update header/body.
- File links in markdown: intercept clicks (see markdown.ts) → actions.openFile / openUrl.

### web/composer.ts
export function renderComposer(container: HTMLElement, state: WebviewState, actions): void
- Context chips row (label + × → actions.removeContext(index)).
- textarea (auto-grow up to 200px): Enter → send (if not shift), Shift+Enter newline. Input → debounced 300ms actions.draft. Value from state.draft (do not clobber while focused unless chat switched).
- Buttons row: add-context buttons (file, selection, problem → actions.addContextRequest), model <select> when models.length (change → setModel), config <select>s for configOptions (change → setConfig), Send button (disabled when running or empty text) / Stop button when running (actions.cancel). Error status → Reconnect button.
- Send: actions.send(activeId, text, state.context); clear textarea locally.

### web/markdown.ts
import { marked } from "marked"; import DOMPurify from "dompurify";
export function renderMarkdown(text: string): string  // marked.parse (async: false) + DOMPurify.sanitize
export function hookLinks(container: HTMLElement, actions: { openFile(path: string, line?: number): void; openUrl(url: string): void }): void
- hookLinks: delegated click on <a>: http(s) → openUrl; otherwise treat href as file path (strip file://, decode) with optional #L10 / :10 line suffix → openFile. Prevent default.
- Code blocks: add copy button per <pre> (delegated click → actions.copy via navigator.clipboard? NO — post copy message; hookLinks container gets copy handler through actions.copy). Keep simple: copy button uses actions.copy(text).

### web/styles.css
- Use var(--vscode-*) tokens only (foreground, editor-background, sideBar-background, input-background, input-border, button-background, button-foreground, descriptionForeground, errorForeground, focusBorder, list-activeSelection-background, textLink-foreground, badge-background, etc.).
- Layout: html,body height 100%; #app flex column; tab bar fixed height 34px horizontal scroll; message list flex 1 overflow-y auto padding 8px; composer bottom border-top.
- Cards: border 1px solid var(--vscode-panel-border, #444); border-radius 4px; margin 6px 0. User bubble: background var(--vscode-input-background); margin-left 24px. Tool header flex with status colors. Question card highlighted border var(--vscode-focusBorder). Buttons: var(--vscode-button-background). details summary cursor pointer. Spinner: CSS animation on .status-running dot.

## W6 — fake agent and tests

### test/fake-agent.mjs (plain Node ESM, no deps)
Line-based JSON-RPC over stdin/stdout (readline). Behavior keyed by prompt text:
- initialize → { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } }, authMethods: [] }
- session/new → { sessionId: "fake-session-1", configOptions: [{ id: "model", name: "Model", category: "model", currentValue: "m1", options: [{ value: "m1", name: "Model 1" }, { value: "m2", name: "Model 2" }] }] }
- session/load → {} then replay: user_message_chunk + agent_message_chunk "replayed"
- session/set_config_option, session/set_model, authenticate → {}
- session/prompt: read params.prompt[0].text:
  - "auth" → error response { code: -32000, message: "auth_required" }
  - "crash" → process.exit(1)
  - "permission" → send request session/request_permission { sessionId, toolCall: { toolCallId: "t1", kind: "execute" }, options: [{ optionId: "a1", name: "Allow", kind: "allow_once" }, { optionId: "r1", name: "Deny", kind: "reject_once" }] }; after response send tool_call + tool_call_update completed; finish end_turn
  - "cancel" → send agent_message_chunk "working", then wait for session/cancel notification → respond prompt { stopReason: "cancelled" }
  - default → sequence: agent_thought_chunk "thinking..."; agent_message_chunk "Hello "; tool_call { toolCallId: "tc1", title: "Read file", kind: "read", status: "in_progress", locations: [{ path: "/workspace/src/a.ts", line: 3 }] }; tool_call_update completed with content [{ type: "content", content: { type: "text", text: "file body" } }]; then REQUEST elicitation/create { mode: "form", sessionId, message: "Pick strategy", requestedSchema: { type: "object", properties: { strategy: { type: "string", title: "Strategy", enum: ["safe", "bold"] } }, required: ["strategy"] } }; after client response send agent_message_chunk "chose " + content.strategy; plan update { entries: [{ content: "step 1", status: "completed" }] }; respond { stopReason: "end_turn" }.
- session/cancel notification: if a prompt is pending in "cancel" mode resolve it; otherwise ignore.
- Unknown client request → error -32601. All stdout lines are single JSON objects + "\n". stderr free for logs.

### tests (node:test + node:assert/strict; import from ../src/... — esbuild bundles them)
- transport.test.ts: spawn process.execPath with -e script emitting partial chunks ("hel" then "lo\nworld\n") → assert lines ["hello","world"]; kill() → onClose fires; .cmd shell path not tested on POSIX.
- paths.test.ts: longest prefix wins; boundary ( /workspace2 must NOT match /workspace ); windows backslashes + drive case; no match → unchanged; reverse mapping; expandVars; isInsideWorkspace.
- permissions.test.ts: auto picks allow_once > allow_always > allow_*; readOnly read/search/think allow, execute reject_once, no reject option → null.
- store.test.ts: tmp dir (fs.mkdtemp os.tmpdir); save/load roundtrip; truncation of 40000-char rawOutput; corrupt file → null; list; delete.
- integration.test.ts: ChildProcessTransport spawning process.execPath [fake-agent.mjs absolute path via new URL(import.meta.url) — NOTE: bundled CJS, use path.resolve(__dirname, "../../test/fake-agent.mjs") — esbuild keeps __dirname in cjs out; fake-agent path resolved relative to out/test dir: path.join(__dirname, "..", "..", "test", "fake-agent.mjs")]. Wire AcpClient + AcpSession with collecting handlers (onQuestion auto-answers { action: "accept", content: { strategy: "bold" } }). Cases: (1) initialize+newSession+prompt "hello" → assert updates contain thought, tool_call, plan, final text includes "chose bold", stopReason end_turn; (2) prompt "auth" → isAuthError true; (3) prompt "crash" → onClose fires, pending rejected; (4) prompt "cancel" then session.cancel() → stopReason cancelled; (5) permission prompt → handler auto-selected allow_once (assert via request handler spy). Each case fresh process; overall test timeout 20000 per case.

## Verification (run by orchestrator, not workers)
- npm run typecheck (tsc --noEmit)
- npm run build (esbuild)
- npm test (bundles tests, node --test out/test/)
