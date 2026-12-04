import * as vscode from "vscode";
import type { ChatManager } from "./chat/manager";
import type { WebviewState } from "./webview/protocol";

export interface StatusBar {
  update(state: WebviewState): void;
  dispose(): void;
}

export function createStatusBar(manager: ChatManager): StatusBar {
  const main = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  main.command = "acpChat.focusChat";
  main.name = "ACP Chat";

  const stop = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  stop.text = "$(debug-stop) Stop";
  stop.command = "acpChat.cancel";
  stop.tooltip = "Stop the running ACP agent";
  stop.name = "ACP Chat Stop";

  let initialized = false;

  function update(state: WebviewState): void {
    const active = state.tabs.find((tab) => tab.id === state.activeId);
    const title = active?.title ?? "no chat";
    main.text = `$(comment-discussion) ACP: ${title} · ${state.status}`;
    main.tooltip = state.error ? `ACP Chat: ${title} — ${state.error}` : "Open ACP Chat";
    if (!initialized) {
      main.show();
      initialized = true;
    }
    if (state.status === "running") {
      stop.show();
    } else {
      stop.hide();
    }
  }

  return {
    update,
    dispose(): void {
      main.dispose();
      stop.dispose();
    },
  };
}
