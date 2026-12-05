// Webview entry: Cursor-style layout, host message routing, scroll behavior.

import "./styles.css";
import type { HostMessage, WebviewMessage, WebviewState } from "../src/webview/protocol";
import {
  appendItem,
  removeItem,
  renderList,
  setWorkspaceRoots,
  settleStreaming,
  updateItem,
  type UiActions,
} from "./chat";
import { applyHostDraft, handleFileSearchResults, renderComposer } from "./composer";
import { renderTabs } from "./tabs";
import { icon } from "./icons";

declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
const vscode = acquireVsCodeApi();

let state: WebviewState | null = null;

interface View {
  tabs: HTMLElement;
  scroller: HTMLElement;
  transcript: HTMLElement;
  jump: HTMLButtonElement;
  composer: HTMLElement;
}
let view: View | null = null;
let stickToBottom = true;
let scrollFrame = 0;

function post(message: WebviewMessage): void {
  vscode.postMessage(message);
}

const actions: UiActions = {
  send: (chatId, text, context) => post({ type: "send", chatId, text, context }),
  cancel: (chatId) => post({ type: "cancel", chatId }),
  newTab: () => post({ type: "newTab" }),
  closeTab: (chatId) => post({ type: "closeTab", chatId }),
  selectTab: (chatId) => post({ type: "selectTab", chatId }),
  renameTab: (chatId, title) => post({ type: "renameTab", chatId, title }),
  answerQuestion: (chatId, questionId, answer) => post({ type: "answerQuestion", chatId, questionId, answer }),
  setAgent: (chatId, agentId) => post({ type: "setAgent", chatId, agentId }),
  setModel: (chatId, modelId) => post({ type: "setModel", chatId, modelId }),
  setConfig: (chatId, configId, value) => post({ type: "setConfig", chatId, configId, value }),
  openFile: (path, line) => post({ type: "openFile", path, line }),
  openDiff: (path, oldText, newText) => post({ type: "openDiff", path, oldText, newText }),
  openUrl: (url) => post({ type: "openUrl", url }),
  openSettings: () => post({ type: "openSettings" }),
  removeContext: (chatId, index) => post({ type: "removeContext", chatId, index }),
  addContextRequest: (kind) => post({ type: "addContextRequest", kind }),
  searchFiles: (requestId, query) => post({ type: "searchFiles", requestId, query }),
  dropFiles: (chatId, paths) => post({ type: "dropFiles", chatId, paths }),
  addImage: (chatId, data, mimeType, label) => post({ type: "addImage", chatId, data, mimeType, label }),
  clearQueue: (chatId) => post({ type: "clearQueue", chatId }),
  draft: (chatId, text) => post({ type: "draft", chatId, text }),
  reconnect: (chatId) => post({ type: "reconnect", chatId }),
  copy: (text) => post({ type: "copy", text }),
};

function activeAgentName(s: WebviewState | null): string | undefined {
  if (!s) return undefined;
  const found = (s.agents ?? []).find((a) => a.id === s.currentAgentId) ?? s.agents?.[0];
  return found?.name;
}

function distanceFromBottom(): number {
  if (!view) return 0;
  return view.scroller.scrollHeight - view.scroller.scrollTop - view.scroller.clientHeight;
}
function scrollBottom(): void {
  if (!view) return;
  view.scroller.scrollTop = view.scroller.scrollHeight;
  updateJump();
}
function updateJump(): void {
  if (!view) return;
  view.jump.hidden = state?.activeId == null || distanceFromBottom() <= 160;
}
/** Coalesces scroll work to one layout read per frame. */
function afterMutate(): void {
  if (scrollFrame !== 0) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0;
    if (stickToBottom) scrollBottom();
    else updateJump();
  });
}

window.addEventListener("message", (event: MessageEvent) => {
  const message = event.data as HostMessage | undefined;
  if (!message || typeof message !== "object" || typeof message.type !== "string") return;
  if (message.type === "batch") {
    for (const inner of message.messages) apply(inner);
    return;
  }
  apply(message);
});

function apply(message: HostMessage): void {
  if (message.type === "fileSearchResults") {
    handleFileSearchResults(message.requestId, message.files);
    return;
  }
  if (message.type === "state") {
    state = message.state;
    setWorkspaceRoots(state.workspaceRoots);
    renderAll();
    return;
  }
  if (!view || !state) return;
  switch (message.type) {
    case "itemAdded":
      if (message.chatId !== state.activeId) return;
      state.items.push(message.item);
      appendItem(view.transcript, message.item, actions);
      afterMutate();
      return;
    case "itemPatched": {
      if (message.chatId !== state.activeId) return;
      const item = state.items.find((entry) => entry.id === message.id);
      if (!item) return;
      Object.assign(item as unknown as Record<string, unknown>, message.patch);
      if (message.appendText && "text" in item) (item as { text: string }).text += message.appendText;
      updateItem(view.transcript, item, message.appendText);
      afterMutate();
      return;
    }
    case "itemRemoved":
      if (message.chatId !== state.activeId) return;
      state.items = state.items.filter((item) => item.id !== message.id);
      removeItem(view.transcript, message.id);
      return;
    case "tabs":
      state.tabs = message.tabs;
      state.activeId = message.activeId;
      view.transcript.dataset.chatId = message.activeId ?? "";
      renderTabs(view.tabs, message.tabs, message.activeId, actions);
      return;
    case "status": {
      const tab = state.tabs.find((entry) => entry.id === message.chatId);
      if (tab) tab.status = message.status;
      if (message.chatId === state.activeId) {
        state.status = message.status;
        state.error = message.error;
        if (message.status !== "running") settleStreaming(view.transcript);
        if (state.items.length === 0) {
          renderList(view.transcript, state.items, actions, {
            status: state.status,
            agentName: activeAgentName(state),
          });
        }
        renderComposer(view.composer, state, actions);
      }
      renderTabs(view.tabs, state.tabs, state.activeId, actions);
      return;
    }
    case "context":
      if (message.chatId !== state.activeId) return;
      state.context = message.context;
      renderComposer(view.composer, state, actions);
      return;
    case "config":
      if (message.chatId !== state.activeId) return;
      state.configOptions = message.configOptions;
      state.models = message.models;
      state.currentModelId = message.currentModelId;
      renderComposer(view.composer, state, actions);
      return;
    case "agents":
      if (message.chatId !== state.activeId) return;
      state.agents = message.agents;
      state.currentAgentId = message.currentAgentId;
      renderComposer(view.composer, state, actions);
      return;
    case "draft":
      state.draft = message.chatId === state.activeId ? message.draft : state.draft;
      applyHostDraft(message.chatId, message.draft);
      return;
    case "queue":
      if (message.chatId !== state.activeId) return;
      state.queue = message.queue;
      renderComposer(view.composer, state, actions);
      return;
    case "usage":
      if (message.chatId !== state.activeId) return;
      state.usage = message.usage;
      renderComposer(view.composer, state, actions);
      return;
    default:
      return;
  }
}

function renderAll(): void {
  if (!view || !state) return;
  const switched = view.transcript.dataset.chatId !== (state.activeId ?? "");
  view.transcript.dataset.chatId = state.activeId ?? "";
  renderTabs(view.tabs, state.tabs, state.activeId, actions);
  const keepScroll = !switched && !stickToBottom ? view.scroller.scrollTop : null;
  renderList(view.transcript, state.items, actions, {
    status: state.status,
    agentName: activeAgentName(state),
  });
  renderComposer(view.composer, state, actions);
  if (keepScroll !== null) {
    view.scroller.scrollTop = keepScroll;
    updateJump();
  } else {
    stickToBottom = true;
    scrollBottom();
  }
}

function init(): void {
  const app = document.getElementById("app");
  if (!app) return;

  const header = document.createElement("header");
  header.className = "chat-header";
  const tabs = document.createElement("div");
  tabs.className = "chat-tabs";
  const headerActions = document.createElement("div");
  headerActions.className = "chat-header-actions";

  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "icon-btn";
  addBtn.title = "Новый чат";
  addBtn.append(icon("plus"));
  addBtn.addEventListener("click", () => actions.newTab());

  headerActions.append(addBtn);
  header.append(tabs, headerActions);

  const scroller = document.createElement("div");
  scroller.className = "chat-scroller";
  const transcript = document.createElement("div");
  transcript.className = "chat-transcript";
  const jump = document.createElement("button");
  jump.type = "button";
  jump.className = "chat-jump";
  jump.title = "Вниз";
  jump.hidden = true;
  jump.append(icon("arrowDown"));
  jump.addEventListener("click", () => {
    stickToBottom = true;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
  });
  scroller.append(transcript, jump);

  const composer = document.createElement("div");
  composer.className = "chat-composer";

  app.append(header, scroller, composer);
  view = { tabs, scroller, transcript, jump, composer };

  scroller.addEventListener("scroll", () => {
    stickToBottom = distanceFromBottom() <= 32;
    updateJump();
  }, { passive: true });
  // User intent wins over auto-follow: any upward wheel/touch detaches immediately.
  scroller.addEventListener("wheel", (event) => {
    if (event.deltaY < 0) stickToBottom = false;
  }, { passive: true });
  const resize = new ResizeObserver(() => { if (stickToBottom) scrollBottom(); });
  resize.observe(transcript);

  post({ type: "ready" });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
