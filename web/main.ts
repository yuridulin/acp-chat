// Webview entry: Cursor-style layout, host message routing, scroll behavior.

import "./styles.css";
import type { ChatStatus, HostMessage, WebviewMessage, WebviewState } from "../src/webview/protocol";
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
import { openMenu, type MenuItem } from "./popover";
import type { SessionListEntry } from "../src/webview/protocol";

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
let historyAnchor: HTMLElement | null = null;
let sessionRequest = 0;
let sessionCursor: string | undefined;
/** User is parked at the bottom; new transcript growth should stay in view. */
let following = true;
/** Scroll events caused by our own scrollTop writes are not user intent. */
let ignoreScroll = 0;
/** How close to the bottom still counts as "following the live tail". */
const NEAR_BOTTOM = 24;
/** Ephemeral "agent is working" row; it is not part of the persisted transcript. */
let workingEl: HTMLElement | null = null;
const WORKING_TEXT: Partial<Record<ChatStatus, string>> = {
  starting: "Подключаюсь к агенту…",
  running: "Планирую следующие шаги…",
};

function post(message: WebviewMessage): void {
  vscode.postMessage(message);
}

const actions: UiActions = {
  send: (chatId, text, context, mode) => post({ type: "send", chatId, text, context, mode }),
  cancel: (chatId) => post({ type: "cancel", chatId }),
  newTab: () => post({ type: "newTab" }),
  closeTab: (chatId) => post({ type: "closeTab", chatId }),
  selectTab: (chatId) => post({ type: "selectTab", chatId }),
  renameTab: (chatId, title) => post({ type: "renameTab", chatId, title }),
  answerQuestion: (chatId, questionId, answer) => post({ type: "answerQuestion", chatId, questionId, answer }),
  answerPermission: (chatId, permissionId, outcome, optionId) =>
    post({ type: "answerPermission", chatId, permissionId, outcome, optionId }),
  setAgent: (chatId, agentId) => post({ type: "setAgent", chatId, agentId }),
  setModel: (chatId, modelId) => post({ type: "setModel", chatId, modelId }),
  setConfig: (chatId, configId, value) => post({ type: "setConfig", chatId, configId, value }),
  setMode: (chatId, modeId) => post({ type: "setMode", chatId, modeId }),
  openFile: (path, line) => post({ type: "openFile", path, line }),
  openDiff: (path, oldText, newText) => post({ type: "openDiff", path, oldText, newText }),
  openUrl: (url) => post({ type: "openUrl", url }),
  openSettings: () => post({ type: "openSettings" }),
  removeContext: (chatId, index) => post({ type: "removeContext", chatId, index }),
  addContextRequest: (kind) => post({ type: "addContextRequest", kind }),
  addFileRange: (chatId, path, line, endLine) => post({ type: "addFileRange", chatId, path, line, endLine }),
  searchFiles: (requestId, query) => post({ type: "searchFiles", requestId, query }),
  dropFiles: (chatId, paths) => post({ type: "dropFiles", chatId, paths }),
  addImage: (chatId, data, mimeType, label) => post({ type: "addImage", chatId, data, mimeType, label }),
  clearQueue: (chatId) => post({ type: "clearQueue", chatId }),
  removeQueue: (chatId, queueId) => post({ type: "removeQueue", chatId, queueId }),
  steerQueue: (chatId, queueId) => post({ type: "steerQueue", chatId, queueId }),
  editQueue: (chatId, queueId) => post({ type: "editQueue", chatId, queueId }),
  restoreComposer: (chatId, text, context) => post({ type: "restoreComposer", chatId, text, context }),
  draft: (chatId, text) => post({ type: "draft", chatId, text }),
  reconnect: (chatId) => post({ type: "reconnect", chatId }),
  resumeHistory: (chatId) => post({ type: "resumeHistory", chatId }),
  copy: (text) => post({ type: "copy", text }),
};

function requestSessions(cursor?: string): void {
  if (!state?.activeId) return;
  const requestId = ++sessionRequest;
  sessionCursor = cursor;
  post({ type: "listSessions", chatId: state.activeId, requestId, cursor });
}

function relativeTime(iso?: string): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const mins = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (mins < 1) return "только что";
  if (mins < 60) return `${mins} мин`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} ч`;
  return `${Math.round(hours / 24)} д`;
}

function showSessionList(
  requestId: number,
  sessions: SessionListEntry[],
  nextCursor: string | undefined,
  unsupported: boolean,
): void {
  if (requestId !== sessionRequest || !historyAnchor || !state?.activeId) return;
  const chatId = state.activeId;
  if (unsupported) {
    openMenu([{ label: "Агент не отдаёт историю", disabled: true, onSelect: () => undefined }], historyAnchor);
    return;
  }
  const items: MenuItem[] = sessions.map((session) => ({
    label: session.title,
    sub: relativeTime(session.updatedAt),
    onSelect: () => post({ type: "openSession", chatId, sessionId: session.sessionId }),
  }));
  if (items.length === 0) {
    items.push({ label: "Нет сессий в этой папке", disabled: true, onSelect: () => undefined });
  }
  if (nextCursor) {
    const cursor = nextCursor;
    items.push({
      label: "Ещё",
      onSelect: () => requestSessions(cursor),
    });
  }
  openMenu(items, historyAnchor);
}

function activeAgentName(s: WebviewState | null): string | undefined {
  if (!s) return undefined;
  const found = (s.agents ?? []).find((a) => a.id === s.currentAgentId) ?? s.agents?.[0];
  return found?.name;
}

function distanceFromBottom(): number {
  if (!view) return 0;
  return view.scroller.scrollHeight - view.scroller.scrollTop - view.scroller.clientHeight;
}
/** Pin before the next paint. MutationObserver runs after the DOM change and before paint. */
function pinBottom(): void {
  if (!view || !following) return;
  ignoreScroll++;
  view.scroller.scrollTop = view.scroller.scrollHeight;
  updateJump();
  requestAnimationFrame(() => {
    ignoreScroll = Math.max(0, ignoreScroll - 1);
  });
}
function updateJump(): void {
  if (!view) return;
  view.jump.hidden = state?.activeId == null || distanceFromBottom() <= 160;
}
function pauseFollow(): void {
  following = false;
  updateJump();
}
/** Last real transcript node, ignoring the ephemeral working row. */
function contentTail(): HTMLElement | null {
  if (!view) return null;
  for (let i = view.transcript.children.length - 1; i >= 0; i--) {
    const el = view.transcript.children[i];
    if (el instanceof HTMLElement && !el.classList.contains("chat-working")) return el;
  }
  return null;
}
function tailIsLive(el: HTMLElement | null): boolean {
  if (el === null) return false;
  return el.dataset.streaming === "true" || el.dataset.status === "running" || el.dataset.live === "true";
}
/** The agent is blocked on a permission or question card; that card is its own status. */
function tailAwaitsUser(el: HTMLElement | null): boolean {
  return el !== null && el.classList.contains("chat-question") && el.querySelector(".question-actions") !== null;
}
function createWorking(): HTMLElement {
  const row = document.createElement("div");
  row.className = "chat-working";
  row.setAttribute("role", "status");
  row.setAttribute("aria-live", "polite");
  const spin = document.createElement("span");
  spin.className = "chat-spinner";
  const label = document.createElement("span");
  label.className = "chat-working-label shimmer";
  row.append(spin, label);
  return row;
}
/** Keeps a "planning next moves" line under the last message while the run has nothing live to show. */
function syncWorking(): void {
  if (!view || !state) return;
  const text = WORKING_TEXT[state.status];
  const tail = contentTail();
  const show =
    text !== undefined &&
    state.activeId !== null &&
    state.items.length > 0 &&
    !tailIsLive(tail) &&
    !tailAwaitsUser(tail);
  if (!show) {
    if (workingEl !== null) {
      workingEl.remove();
      workingEl = null;
    }
    return;
  }
  if (workingEl === null || !workingEl.isConnected) workingEl = createWorking();
  const label = workingEl.querySelector<HTMLElement>(".chat-working-label");
  if (label !== null && label.textContent !== text) label.textContent = text;
  if (view.transcript.lastElementChild !== workingEl) {
    workingEl.classList.add("chat-enter");
    view.transcript.append(workingEl);
  }
}
function onTranscriptChange(): void {
  syncWorking();
  if (following) pinBottom();
  else updateJump();
}
/** A code block or tool output that can scroll on its own. */
function nestedScroller(target: EventTarget | null, stop: HTMLElement): HTMLElement | null {
  let el = target instanceof Element ? target : null;
  while (el && el !== stop) {
    if (el instanceof HTMLElement) {
      const overflow = getComputedStyle(el).overflowY;
      if ((overflow === "auto" || overflow === "scroll") && el.scrollHeight > el.clientHeight + 1) return el;
    }
    el = el.parentElement;
  }
  return null;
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
      onTranscriptChange();
      return;
    case "itemPatched": {
      if (message.chatId !== state.activeId) return;
      const item = state.items.find((entry) => entry.id === message.id);
      if (!item) return;
      Object.assign(item as unknown as Record<string, unknown>, message.patch);
      if (message.appendText && "text" in item) (item as { text: string }).text += message.appendText;
      updateItem(view.transcript, item, message.appendText);
      onTranscriptChange();
      return;
    }
    case "itemRemoved":
      if (message.chatId !== state.activeId) return;
      state.items = state.items.filter((item) => item.id !== message.id);
      removeItem(view.transcript, message.id);
      onTranscriptChange();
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
        if (message.agentConnected !== undefined) state.agentConnected = message.agentConnected;
        if (message.steerSupported !== undefined) state.steerSupported = message.steerSupported;
        if (message.awaitingAgent !== undefined) state.awaitingAgent = message.awaitingAgent;
        if (message.historySessionId !== undefined) state.historySessionId = message.historySessionId;
        if (message.status !== "running") settleStreaming(view.transcript);
        if (state.items.length === 0) {
          renderList(view.transcript, state.items, actions, {
            status: state.status,
            agentName: activeAgentName(state),
          });
        }
        onTranscriptChange();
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
    case "commands":
      if (message.chatId !== state.activeId) return;
      state.commands = message.commands;
      renderComposer(view.composer, state, actions);
      return;
    case "modes":
      if (message.chatId !== state.activeId) return;
      state.modes = message.modes;
      state.currentModeId = message.currentModeId;
      renderComposer(view.composer, state, actions);
      return;
    case "sessionList":
      showSessionList(message.requestId, message.sessions, message.nextCursor, message.unsupported === true);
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
  const keepScroll = !switched && !following ? view.scroller.scrollTop : null;
  renderList(view.transcript, state.items, actions, {
    status: state.status,
    agentName: activeAgentName(state),
  });
  syncWorking();
  renderComposer(view.composer, state, actions);
  if (keepScroll !== null) {
    ignoreScroll++;
    view.scroller.scrollTop = keepScroll;
    requestAnimationFrame(() => {
      ignoreScroll = Math.max(0, ignoreScroll - 1);
    });
    updateJump();
  } else {
    following = true;
    pinBottom();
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

  const historyBtn = document.createElement("button");
  historyBtn.type = "button";
  historyBtn.className = "icon-btn";
  historyBtn.title = "История сессий";
  historyBtn.append(icon("chat"));
  historyBtn.addEventListener("click", () => {
    historyAnchor = historyBtn;
    sessionCursor = undefined;
    requestSessions();
  });

  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "icon-btn";
  addBtn.title = "Новый чат";
  addBtn.append(icon("plus"));
  addBtn.addEventListener("click", () => actions.newTab());

  headerActions.append(historyBtn, addBtn);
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
    following = true;
    pinBottom();
  });
  scroller.append(transcript, jump);

  const composer = document.createElement("div");
  composer.className = "chat-composer";

  app.append(header, scroller, composer);
  view = { tabs, scroller, transcript, jump, composer };

  scroller.addEventListener("scroll", () => {
    if (ignoreScroll > 0) return;
    // The scrollbar is the source of truth: reaching the bottom re-pins the live tail.
    const atBottom = distanceFromBottom() <= NEAR_BOTTOM;
    if (atBottom !== following) {
      following = atBottom;
      updateJump();
    }
  }, { passive: true });
  scroller.addEventListener("wheel", (event) => {
    const nested = nestedScroller(event.target, scroller);
    if (nested) {
      const atTop = nested.scrollTop <= 0;
      const atBottom = nested.scrollTop + nested.clientHeight >= nested.scrollHeight - 1;
      if (event.deltaY < 0 && !atTop) return;
      if (event.deltaY > 0 && !atBottom) return;
    }
    if (event.deltaY < 0) {
      // Only unpin when the transcript actually overflows; a short chat must
      // keep following new messages, and a pending pin must not swallow the gesture.
      if (scroller.scrollHeight > scroller.clientHeight + 1) pauseFollow();
    } else if (event.deltaY > 0) {
      // The wheel scroll lands after the event; re-pin if it reached the bottom.
      requestAnimationFrame(() => {
        if (!following && distanceFromBottom() <= NEAR_BOTTOM) {
          following = true;
          updateJump();
        }
      });
    }
  }, { passive: true });
  scroller.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const rect = scroller.getBoundingClientRect();
    if (event.clientX >= rect.right - 14 && scroller.scrollHeight > scroller.clientHeight + 1) pauseFollow();
  });
  window.addEventListener("pointerup", () => {
    if (!following && distanceFromBottom() <= NEAR_BOTTOM) {
      following = true;
      updateJump();
    }
  });
  scroller.addEventListener("touchmove", (event) => {
    if (nestedScroller(event.target, scroller)) return;
    if (scroller.scrollHeight > scroller.clientHeight + 1) pauseFollow();
  }, { passive: true });
  scroller.addEventListener("touchend", () => {
    if (!following && distanceFromBottom() <= NEAR_BOTTOM) {
      following = true;
      updateJump();
    }
  }, { passive: true });
  scroller.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "PageUp" && event.key !== "Home") return;
    if (scroller.scrollHeight > scroller.clientHeight + 1) pauseFollow();
  });
  const mutations = new MutationObserver(() => onTranscriptChange());
  mutations.observe(transcript, { childList: true, subtree: true, characterData: true });
  // Images and mermaid change size without a DOM mutation. Only follow while pinned.
  const resize = new ResizeObserver(() => {
    if (following) pinBottom();
  });
  resize.observe(transcript);

  post({ type: "ready" });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
