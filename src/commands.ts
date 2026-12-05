import * as vscode from "vscode";
import type { ChatManager } from "./chat/manager";
import { problemContexts } from "./context/diagnostics";
import { fileContextFromUri, folderContextFromUri, pickFiles } from "./context/files";
import { getSelectionContext } from "./context/selection";
import { logger } from "./log";
import { ChatViewProvider } from "./webview/provider";

function workspaceFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
}

type CommandHandler = (...args: unknown[]) => Promise<void> | void;

export function registerCommands(context: vscode.ExtensionContext, manager: ChatManager, provider: ChatViewProvider): void {
  const activeChatId = async (): Promise<string> => manager.getState().activeId ?? (await manager.createChat());

  function register(command: string, handler: CommandHandler): void {
    const safe: CommandHandler = async (...args: unknown[]) => {
      try {
        await handler(...args);
      } catch (err) {
        logger.error(`Command ${command} failed`, err);
        vscode.window.showErrorMessage("ACP Chat: " + (err instanceof Error ? err.message : String(err)));
      }
    };
    context.subscriptions.push(vscode.commands.registerCommand(command, safe));
  }

  register("acpChat.newChat", async () => {
    await manager.createChat();
    provider.reveal();
  });

  register("acpChat.closeChat", async () => {
    await manager.closeChat(await activeChatId());
  });

  register("acpChat.renameChat", async () => {
    await manager.renameChat(await activeChatId());
  });

  register("acpChat.focusChat", async () => {
    await vscode.commands.executeCommand("workbench.view.extension.acp-chat");
    provider.reveal();
  });

  register("acpChat.cancel", async () => {
    const id = manager.getState().activeId;
    if (id) await manager.cancel(id);
  });

  register("acpChat.reconnect", async () => {
    const id = manager.getState().activeId;
    if (id) await manager.reconnect(id);
  });

  register("acpChat.selectAgent", async () => {
    const state = manager.getState();
    const id = state.activeId ?? (await manager.createChat());
    const items: (vscode.QuickPickItem & { agentId?: string; openSettings?: boolean })[] = state.agents.map((a) => ({
      label: a.name,
      description: a.command,
      detail: a.id === state.currentAgentId ? "Текущий агент" : undefined,
      agentId: a.id,
    }));
    items.push({
      label: "$(gear) Настроить агентов…",
      description: "acpChat.agents",
      openSettings: true,
    });
    const picked = await vscode.window.showQuickPick(items, { placeHolder: "Выберите ACP-агента для текущего чата" });
    if (!picked) return;
    if (picked.openSettings) {
      await vscode.commands.executeCommand("workbench.action.openSettings", "acpChat.agents");
      return;
    }
    if (picked.agentId) {
      await manager.setAgent(id, picked.agentId);
      provider.reveal();
    }
  });

  register("acpChat.addSelection", async () => {
    const item = getSelectionContext();
    if (!item) {
      void vscode.window.showInformationMessage("ACP Chat: select some code first.");
      return;
    }
    manager.addContext(await activeChatId(), item);
    provider.reveal();
  });

  register("acpChat.addFile", async (...args: unknown[]) => {
    const folders = workspaceFolders();
    const uri = args[0] instanceof vscode.Uri ? args[0] : undefined;
    const items = uri ? [fileContextFromUri(uri, folders)] : await pickFiles(folders);
    const chatId = await activeChatId();
    for (const item of items) manager.addContext(chatId, item);
    if (items.length > 0) provider.reveal();
  });

  register("acpChat.addFolder", async (...args: unknown[]) => {
    const folders = workspaceFolders();
    const uri = args[0] instanceof vscode.Uri ? args[0] : undefined;
    const selected = uri
      ? [folderContextFromUri(uri, folders)]
      : (
          await vscode.window.showOpenDialog({
            canSelectFolders: true,
            canSelectFiles: false,
            canSelectMany: false,
            openLabel: "Add to Chat",
          })
        )?.map((picked) => folderContextFromUri(picked, folders)) ?? [];
    const chatId = await activeChatId();
    for (const item of selected) manager.addContext(chatId, item);
    if (selected.length > 0) provider.reveal();
  });

  register("acpChat.addProblem", async () => {
    const problems = problemContexts().slice(0, 10);
    if (problems.length === 0) {
      void vscode.window.showInformationMessage("ACP Chat: no errors or warnings in the active file.");
      return;
    }
    const chatId = await activeChatId();
    for (const item of problems) manager.addContext(chatId, item);
    provider.reveal();
  });

  register("acpChat.showLogs", () => {
    logger.show();
  });

  register("acpChat.openSettings", async () => {
    await vscode.commands.executeCommand("workbench.action.openSettings", "acpChat");
  });
}
