// Webview entry: Cursor-style layout, host message routing, scroll behavior.

import "./styles.css";
import type { HostMessage, WebviewMessage, WebviewState, ChatItem } from "../src/webview/protocol";
import { appendItem, removeItem, renderList, updateItem, type UiActions } from "./chat";
import { renderComposer } from "./composer";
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
  setModel: (chatId, modelId) => post({ type: "setModel", chatId, modelId }),
  setConfig: (chatId, configId, value) => post({ type: "setConfig", chatId, configId, value }),
  openFile: (path, line) => post({ type: "openFile", path, line }),
  openDiff: (path, oldText, newText) => post({ type: "openDiff", path, oldText, newText }),
  openUrl: (url) => post({ type: "openUrl", url }),
  removeContext: (chatId, index) => post({ type: "removeContext", chatId, index }),
  addContextRequest: (kind) => post({ type: "addContextRequest", kind }),
  dropFiles: (chatId, paths) => post({ type: "dropFiles", chatId, paths }),
  addImage: (chatId, data, mimeType, label) => post({ type: "addImage", chatId, data, mimeType, label }),
  clearQueue: (chatId) => post({ type: "clearQueue", chatId }),
  draft: (chatId, text) => post({ type: "draft", chatId, text }),
  reconnect: (chatId) => post({ type: "reconnect", chatId }),
  copy: (text) => post({ type: "copy", text }),
};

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
function afterMutate(): void {
  if (stickToBottom) scrollBottom();
  else updateJump();
}

window.addEventListener("message", (event: MessageEvent) => {
  const message = event.data as HostMessage | undefined;
  if (!message || typeof message !== "object" || typeof message.type !== "string") return;
  apply(message);
});

function apply(message: HostMessage): void {
  if (!view || !state) {
    if (message.type === "state") { state = message.state; renderAll(); }
    return;
  }
  switch (message.type) {
    case "state":
      state = message.state;
      renderAll();
      return;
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
    case "draft":
      if (message.chatId !== state.activeId) return;
      state.draft = message.draft;
      renderComposer(view.composer, state, actions);
      return;
    case "queue":
      if (message.chatId !== state.activeId) return;
      state.queue = message.queue;
      renderComposer(view.composer, state, actions);
      return;
    default:
      return;
  }
}

function renderAll(): void {
  if (!view || !state) return;
  view.transcript.dataset.chatId = state.activeId ?? "";
  renderTabs(view.tabs, state.tabs, state.activeId, actions);
  renderList(view.transcript, state.items, actions);
  renderComposer(view.composer, state, actions);
  stickToBottom = true;
  scrollBottom();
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
  jump.addEventListener("click", () => { stickToBottom = true; scrollBottom(); });
  scroller.append(transcript, jump);

  const composer = document.createElement("div");
  composer.className = "chat-composer";

  app.append(header, scroller, composer);
  view = { tabs, scroller, transcript, jump, composer };

  scroller.addEventListener("scroll", () => {
    stickToBottom = distanceFromBottom() <= 32;
    updateJump();
  }, { passive: true });
  const resize = new ResizeObserver(() => { if (stickToBottom) scrollBottom(); });
  resize.observe(transcript);

  post({ type: "ready" });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
