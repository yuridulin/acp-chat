import * as vscode from "vscode";
import type { PathMapEntry } from "./acp/paths";
import { ChatManager, type AgentProfile, type ManagerSettings } from "./chat/manager";
import { ChatStore } from "./chat/store";
import { registerCommands } from "./commands";
import { initLogger, logger } from "./log";
import { createStatusBar, type StatusBar } from "./statusbar";
import { ChatViewProvider } from "./webview/provider";

let activeManager: ChatManager | undefined;

interface RawAgentProfile {
  id?: unknown;
  name?: unknown;
  command?: unknown;
  args?: unknown;
  cwd?: unknown;
  agentCwd?: unknown;
  env?: unknown;
  pathMap?: unknown;
  hostBash?: unknown;
}

function parseAgents(raw: unknown): AgentProfile[] {
  if (!Array.isArray(raw)) return [];
  const out: AgentProfile[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as RawAgentProfile;
    const command = typeof entry.command === "string" ? entry.command.trim() : "";
    if (!command) continue;
    const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : command;
    if (seen.has(id)) continue;
    seen.add(id);
    const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : id;
    const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : ["acp"];
    const cwd = typeof entry.cwd === "string" && entry.cwd.trim() ? entry.cwd : "${workspaceFolder}";
    const agentCwd = typeof entry.agentCwd === "string" ? entry.agentCwd : "";
    const env: Record<string, string> = {};
    if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
      for (const [k, v] of Object.entries(entry.env as Record<string, unknown>)) {
        if (typeof v === "string") env[k] = v;
      }
    }
    const pathMap: PathMapEntry[] = [];
    if (Array.isArray(entry.pathMap)) {
      for (const p of entry.pathMap) {
        if (p && typeof p === "object") {
          const from = (p as { from?: unknown }).from;
          const to = (p as { to?: unknown }).to;
          if (typeof from === "string" && typeof to === "string") pathMap.push({ from, to });
        }
      }
    }
    const hostBash = entry.hostBash === true;
    out.push({ id, name, command, args, cwd, agentCwd, env, pathMap, hostBash });
  }
  return out;
}

function getSettings(): ManagerSettings {
  const config = vscode.workspace.getConfiguration("acpChat");
  return {
    agents: parseAgents(config.get<unknown>("agents", [])),
    defaultAgent: config.get<string>("defaultAgent", ""),
    command: config.get<string>("command", "agent"),
    args: config.get<string[]>("args", ["acp"]),
    cwd: config.get<string>("cwd", "${workspaceFolder}"),
    agentCwd: config.get<string>("agentCwd", ""),
    env: config.get<Record<string, string>>("env", {}),
    pathMap: config.get<PathMapEntry[]>("pathMap", []),
    hostBash: {
      enabled: config.get<boolean>("hostBash.enabled", false),
      bashPath: config.get<string>("hostBash.bashPath", ""),
      hostAddress: config.get<string>("hostBash.hostAddress", "host.docker.internal"),
      defaultTimeoutMs: config.get<number>("hostBash.defaultTimeoutMs", 120000),
    },
    idleTimeoutMinutes: config.get<number>("idleTimeoutMinutes", 20),
    maxActiveProcesses: config.get<number>("maxActiveProcesses", 3),
    permissionMode: config.get<"auto" | "readOnly" | "ask">("permissionMode", "auto"),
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
      if (msg.type === "state" || msg.type === "status" || msg.type === "tabs" || msg.type === "agents") {
        const state = manager.getState();
        statusBar?.update(state);
        provider?.syncHeader(state);
      }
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

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("acpChat")) {
        manager.onSettingsChanged();
      }
    }),
    {
      dispose: () => {
        void manager.dispose();
      },
    },
  );
}

export function deactivate(): Promise<void> | void {
  const manager = activeManager;
  activeManager = undefined;
  return manager?.dispose();
}
