import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import type { ChatManager } from "../chat/manager";
import { fileContextFromUri, folderContextFromUri } from "../context/files";
import { logger } from "../log";
import type { HostMessage, WebviewMessage } from "./protocol";

const CONTEXT_COMMANDS: Record<"file" | "folder" | "selection" | "problem", string> = {
  file: "acpChat.addFile",
  folder: "acpChat.addFolder",
  selection: "acpChat.addSelection",
  problem: "acpChat.addProblem",
};

export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = "acpChat.chatView";

  private view: vscode.WebviewView | undefined;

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
    view.webview.onDidReceiveMessage((raw: unknown) => {
      void this.route(raw).catch((err) => logger.error("Webview message failed", err));
    });
  }

  broadcast(msg: HostMessage): void {
    void this.view?.webview.postMessage(msg);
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
        return;
      case "send":
        await this.manager.send(msg.chatId, msg.text, msg.context);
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
      case "removeContext":
        this.manager.removeContext(msg.chatId, msg.index);
        return;
      case "addContextRequest":
        await vscode.commands.executeCommand(CONTEXT_COMMANDS[msg.kind]);
        return;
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

  private getHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString("base64");
    const dist = vscode.Uri.joinPath(this.context.extensionUri, "dist");
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(dist, "webview.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(dist, "webview.css"));

    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource} 'nonce-${nonce}'`,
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
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
