import * as vscode from "vscode";
import type { PathMapEntry } from "./acp/paths";
import { ChatManager, type ManagerSettings } from "./chat/manager";
import { ChatStore } from "./chat/store";
import { registerCommands } from "./commands";
import { initLogger, logger } from "./log";
import { createStatusBar, type StatusBar } from "./statusbar";
import { ChatViewProvider } from "./webview/provider";

let activeManager: ChatManager | undefined;

function getSettings(): ManagerSettings {
  const config = vscode.workspace.getConfiguration("acpChat");
  return {
    command: config.get<string>("command", "agent"),
    args: config.get<string[]>("args", ["acp"]),
    cwd: config.get<string>("cwd", "${workspaceFolder}"),
    agentCwd: config.get<string>("agentCwd", ""),
    env: config.get<Record<string, string>>("env", {}),
    pathMap: config.get<PathMapEntry[]>("pathMap", []),
    idleTimeoutMinutes: config.get<number>("idleTimeoutMinutes", 20),
    maxActiveProcesses: config.get<number>("maxActiveProcesses", 3),
    permissionMode: config.get<"auto" | "readOnly">("permissionMode", "auto"),
    logProtocol: config.get<boolean>("logProtocol", false),
  };
}

export function activate(context: vscode.ExtensionContext): void {
  initLogger(context, () => getSettings().logProtocol);

  const store = new ChatStore(vscode.Uri.joinPath(context.globalStorageUri, "chats").fsPath);

  let provider: ChatViewProvider | undefined;
  let statusBar: StatusBar | undefined;

  const manager = new ChatManager({
    context,
    store,
    settings: getSettings,
    workspaceFolders: () => (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
    broadcast: (msg) => {
      provider?.broadcast(msg);
      statusBar?.update(manager.getState());
    },
    openExternal: (url) => {
      void vscode.env.openExternal(vscode.Uri.parse(url));
    },
  });
  activeManager = manager;

  provider = new ChatViewProvider(context, manager);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  registerCommands(context, manager, provider);
  statusBar = createStatusBar(manager);

  void manager.init().catch((err) => logger.error("Failed to initialize ACP Chat", err));

  context.subscriptions.push({
    dispose: () => {
      void manager.dispose();
    },
  });
}

export function deactivate(): Promise<void> | void {
  const manager = activeManager;
  activeManager = undefined;
  return manager?.dispose();
}
