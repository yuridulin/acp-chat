import * as vscode from "vscode";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import type { ChatManager } from "../chat/manager";
import { fileContextFromUri, folderContextFromUri } from "../context/files";
import { fileRangeContext, gitChangesContext, terminalOutputContext } from "../context/extra";
import { logger } from "../log";
import type { FileSearchResult, HostMessage, WebviewMessage, WebviewState } from "./protocol";

const FLUSH_INTERVAL_MS = 16;

const CONTEXT_COMMANDS: Record<"file" | "folder" | "selection" | "problem", string> = {
  file: "acpChat.addFile",
  folder: "acpChat.addFolder",
  selection: "acpChat.addSelection",
  problem: "acpChat.addProblem",
};

export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = "acpChat.chatView";

  private view: vscode.WebviewView | undefined;
  private outbox: HostMessage[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private multipleAgents: boolean | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly manager: ChatManager,
  ) {}

  resolveWebviewView(view: vscode.WebviewView, _ctx: unknown, _token: vscode.CancellationToken): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "dist")],
    };
    view.webview.html = this.getHtml(view.webview);
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined;
    });
    view.webview.onDidReceiveMessage((raw: unknown) => {
      void this.route(raw).catch((err) => logger.error("Webview message failed", err));
    });
  }

  broadcast(original: HostMessage): void {
    if (!this.view) return;
    // Messages wait in the outbox while the manager keeps mutating the same items
    // (e.g. appending stream chunks), so they must be frozen at enqueue time.
    const msg = structuredClone(original);
    const last = this.outbox[this.outbox.length - 1];
    if (
      last?.type === "itemPatched" &&
      msg.type === "itemPatched" &&
      last.chatId === msg.chatId &&
      last.id === msg.id
    ) {
      last.patch = { ...last.patch, ...msg.patch };
      if (msg.appendText !== undefined) last.appendText = (last.appendText ?? "") + msg.appendText;
    } else {
      this.outbox.push(msg);
    }
    if (this.flushTimer === undefined) {
      this.flushTimer = setTimeout(() => this.flush(), FLUSH_INTERVAL_MS);
    }
  }

  private flush(): void {
    this.flushTimer = undefined;
    const messages = this.outbox;
    this.outbox = [];
    if (messages.length === 0 || !this.view) return;
    const payload: HostMessage = messages.length === 1 ? messages[0] : { type: "batch", messages };
    void this.view.webview.postMessage(payload);
  }

  /** Mirrors the active chat's agent into the native view header (title bar). */
  syncHeader(state: WebviewState): void {
    const view = this.view;
    const agents = state.agents;
    const active = agents.find((a) => a.id === state.currentAgentId) ?? agents[0];
    const multiple = agents.length > 1;
    if (view) {
      // A lone view is merged into its container header, which shows the title but not the description.
      const title = active?.name ?? "ACP Chat";
      if (view.title !== title) view.title = title;
    }
    if (this.multipleAgents !== multiple) {
      this.multipleAgents = multiple;
      void vscode.commands.executeCommand("setContext", "acpChat.multipleAgents", multiple);
    }
  }

  reveal(): void {
    this.view?.show(true);
  }

  private async route(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as WebviewMessage;

    switch (msg.type) {
      case "ready":
        this.broadcast({ type: "state", state: this.manager.getState() });
        this.manager.warmupActive();
        return;
      case "send":
        await this.manager.send(msg.chatId, msg.text, msg.context, { mode: msg.mode });
        return;
      case "cancel":
        await this.manager.cancel(msg.chatId);
        return;
      case "newTab":
        await this.manager.createChat();
        return;
      case "closeTab":
        await this.manager.closeChat(msg.chatId);
        return;
      case "selectTab":
        this.manager.selectChat(msg.chatId);
        return;
      case "renameTab":
        await this.manager.renameChat(msg.chatId, msg.title);
        return;
      case "answerQuestion":
        this.manager.answerQuestion(msg.chatId, msg.questionId, msg.answer);
        return;
      case "setAgent":
        await this.manager.setAgent(msg.chatId, msg.agentId);
        return;
      case "setModel":
        await this.manager.setModel(msg.chatId, msg.modelId);
        return;
      case "setConfig":
        await this.manager.setConfig(msg.chatId, msg.configId, msg.value);
        return;
      case "openFile":
        await this.manager.openFile(msg.path, msg.line);
        return;
      case "openDiff":
        await this.manager.openDiff(msg.path, msg.oldText, msg.newText);
        return;
      case "openUrl":
        await vscode.env.openExternal(vscode.Uri.parse(msg.url));
        return;
      case "openSettings":
        await vscode.commands.executeCommand("workbench.action.openSettings", "acpChat.agents");
        return;
      case "removeContext":
        this.manager.removeContext(msg.chatId, msg.index);
        return;
      case "addContextRequest":
        if (msg.kind === "git" || msg.kind === "terminal") {
          const chatId = this.manager.getState().activeId;
          if (!chatId) return;
          const item = msg.kind === "git" ? await gitChangesContext() : await terminalOutputContext();
          if (item) this.manager.addContext(chatId, item);
          else {
            vscode.window.showInformationMessage(
              msg.kind === "git" ? "ACP Chat: нет изменений git" : "ACP Chat: нет вывода терминала",
            );
          }
          return;
        }
        await vscode.commands.executeCommand(CONTEXT_COMMANDS[msg.kind]);
        return;
      case "addFileRange": {
        const item = await fileRangeContext(msg.path, msg.line, msg.endLine);
        if (item) this.manager.addContext(msg.chatId, item);
        return;
      }
      case "answerPermission":
        this.manager.answerPermission(msg.chatId, msg.permissionId, msg.outcome, msg.optionId);
        return;
      case "setMode":
        await this.manager.setMode(msg.chatId, msg.modeId);
        return;
      case "removeQueue":
        this.manager.removeQueueItem(msg.chatId, msg.queueId);
        return;
      case "steerQueue":
        this.manager.steerQueueItem(msg.chatId, msg.queueId);
        return;
      case "editQueue":
        this.manager.editQueueItem(msg.chatId, msg.queueId);
        return;
      case "restoreComposer":
        this.manager.restoreComposer(msg.chatId, msg.text, msg.context);
        return;
      case "listSessions":
        await this.manager.listSessions(msg.chatId, msg.requestId, msg.cursor);
        return;
      case "openSession":
        await this.manager.openListedSession(msg.chatId, msg.sessionId);
        return;
      case "resumeHistory":
        await this.manager.resumeHistory(msg.chatId);
        return;
      case "searchFiles": {
        const files = await this.searchWorkspaceFiles(msg.query);
        this.broadcast({ type: "fileSearchResults", requestId: msg.requestId, files });
        return;
      }
      case "dropFiles": {
        const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
        for (const p of msg.paths) {
          const uri = vscode.Uri.file(p);
          let isDir = false;
          try {
            const st = await vscode.workspace.fs.stat(uri);
            isDir = (st.type & vscode.FileType.Directory) !== 0;
          } catch {
            // Missing path: still attach as a file reference.
          }
          const item = isDir ? folderContextFromUri(uri, folders) : fileContextFromUri(uri, folders);
          this.manager.addContext(msg.chatId, item);
        }
        return;
      }
      case "addImage":
        this.manager.addContext(msg.chatId, { kind: "image", label: msg.label, data: msg.data, mimeType: msg.mimeType });
        return;
      case "clearQueue":
        this.manager.clearQueue(msg.chatId);
        return;
      case "draft":
        this.manager.setDraft(msg.chatId, msg.text);
        return;
      case "reconnect":
        await this.manager.reconnect(msg.chatId);
        return;
      case "copy":
        await vscode.env.clipboard.writeText(msg.text);
        return;
      default:
        logger.info("Unknown webview message: " + String((msg as { type?: unknown }).type));
        return;
    }
  }

  private async searchWorkspaceFiles(query: string): Promise<FileSearchResult[]> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) return [];
    const needle = query.trim().toLowerCase();
    const exclude = "**/{node_modules,.git,dist,out,out-test,.next,target,build}/**";
    const uris = await vscode.workspace.findFiles("**/*", exclude, 400);
    const rootPaths = folders.map((f) => f.uri.fsPath);
    const scored: { score: number; item: FileSearchResult }[] = [];
    for (const uri of uris) {
      const fullPath = uri.fsPath;
      let relPath = fullPath;
      for (const root of rootPaths) {
        const rel = path.relative(root, fullPath);
        if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          relPath = rel.split(path.sep).join("/");
          break;
        }
      }
      const label = path.basename(fullPath);
      const lowerLabel = label.toLowerCase();
      const lowerRel = relPath.toLowerCase();
      let score = 0;
      if (needle === "") {
        score = 1;
      } else if (lowerLabel.startsWith(needle)) {
        score = 100 - label.length * 0.01;
      } else if (lowerLabel.includes(needle)) {
        score = 60 - label.length * 0.01;
      } else if (lowerRel.includes(needle)) {
        score = 30 - relPath.length * 0.01;
      } else {
        continue;
      }
      scored.push({ score, item: { label, relPath, path: fullPath } });
    }
    scored.sort((a, b) => b.score - a.score || a.item.relPath.localeCompare(b.item.relPath));
    return scored.slice(0, 15).map((s) => s.item);
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString("base64");
    const dist = vscode.Uri.joinPath(this.context.extensionUri, "dist");
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(dist, "webview.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(dist, "webview.css"));
    const mermaidUri = webview.asWebviewUri(vscode.Uri.joinPath(dist, "mermaid.min.js"));

    // Mermaid and HTML previews inject <style> elements, so styles cannot be nonce-locked.
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
      `img-src ${webview.cspSource} https: data:`,
      `font-src ${webview.cspSource}`,
    ].join("; ") + ";";

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${styleUri}" />
<title>ACP Chat</title>
</head>
<body data-mermaid-src="${mermaidUri}">
<div id="app"></div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
