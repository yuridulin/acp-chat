// Cursor-style composer: image thumbs, file chips, @ file mentions, model & params popover, send/stop.

import type {
  ChatStatus,
  CommandView,
  ConfigOptionView,
  ContextItem,
  FileSearchResult,
  ModelView,
  SendMode,
  WebviewState,
} from "../src/webview/protocol";
import { turnDiffs, type UiActions } from "./chat";
import { icon, setIcon, type IconName } from "./icons";
import { closeFloatingMenu, openMenu, openPopover, positionFloating, type MenuItem } from "./popover";
import { parseModelValue, matchOption, uniqueBases, paramKeys, paramValues } from "./model-params";
import { paintUsageButton, toggleUsagePopover } from "./usage";

const DRAFT_DELAY = 300;
const MIN_INPUT_HEIGHT = 24;
const MAX_INPUT_HEIGHT = 180;

interface MentionState {
  start: number;
  end: number;
  query: string;
  requestId: number;
  files: FileSearchResult[];
  selectedIndex: number;
  popover: HTMLElement | null;
}

interface ComposerRefs {
  actions: UiActions | null;
  state: WebviewState | null;
  chatId: string;
  status: ChatStatus;
  context: ContextItem[];
  box: HTMLElement;
  chips: HTMLElement;
  textarea: HTMLTextAreaElement;
  left: HTMLElement;
  attach: HTMLButtonElement;
  usage: HTMLButtonElement;
  send: HTMLButtonElement;
  sendIcon: HTMLElement;
  stop: HTMLButtonElement;
  queueHost: HTMLElement;
  reviewHost: HTMLElement;
  slashHint: string;
  slashName: string;
  reconnect: HTMLButtonElement;
  resume: HTMLButtonElement;
  settingsBtn: HTMLButtonElement;
  draftTimer: number | null;
  lastChatId: string | null;
  mention: MentionState | null;
  slash: { query: string; selectedIndex: number; popover: HTMLElement | null } | null;
  controlsSignature: string;
}

const refsByContainer = new WeakMap<HTMLElement, ComposerRefs>();
const localDrafts = new Map<string, string>();
let activeComposerRefs: ComposerRefs | null = null;
let mentionSeq = 0;

/** Host-initiated draft replacement (e.g. a cancelled prompt returned to the input). */
export function applyHostDraft(chatId: string, text: string): void {
  localDrafts.set(chatId, text);
  const refs = activeComposerRefs;
  if (!refs || refs.chatId !== chatId) return;
  refs.textarea.value = text;
  const end = text.length;
  refs.textarea.setSelectionRange(end, end);
  autoGrow(refs.textarea);
  syncSend(refs);
  refs.textarea.focus();
}

export function handleFileSearchResults(requestId: number, files: FileSearchResult[]): void {
  const refs = activeComposerRefs;
  if (!refs || !refs.mention || refs.mention.requestId !== requestId) return;
  refs.mention.files = files;
  refs.mention.selectedIndex = 0;
  renderMentionPopover(refs);
}

export function renderComposer(
  container: HTMLElement,
  state: WebviewState,
  actions: UiActions,
): void {
  const refs = ensure(container);
  activeComposerRefs = refs;
  refs.state = state;
  refs.actions = actions;

  const activeId = state.activeId ?? "";
  const previousChatId = refs.chatId;
  if (previousChatId !== "" && previousChatId !== activeId) {
    closeMention(refs);
    if (refs.draftTimer !== null) {
      window.clearTimeout(refs.draftTimer);
      refs.draftTimer = null;
    }
    localDrafts.set(previousChatId, refs.textarea.value);
    refs.actions?.draft(previousChatId, refs.textarea.value);
  }

  refs.chatId = activeId;
  refs.status = state.status;
  refs.context = state.context;

  // The textarea is the source of truth for the active chat: host state only seeds it
  // when switching chats, so config/agent/status updates never clobber typed text.
  const switchedChat = refs.lastChatId !== state.activeId;
  if (switchedChat) {
    refs.textarea.value = localDrafts.get(activeId) ?? state.draft;
    refs.slashHint = "";
    refs.slashName = "";
    closeSlash(refs);
    closeMention(refs);
  }
  if ((state.commands ?? []).length === 0) closeSlash(refs);
  refs.textarea.disabled = activeId === "";
  const idlePlaceholder = refs.slashHint !== "" ? refs.slashHint : "Опишите задачу… (@ для файлов)";
  refs.textarea.placeholder =
    state.status === "running"
      ? state.steerSupported === true
        ? "Уйдёт в текущий ход после шага — Ctrl+Enter в очередь…"
        : "Сообщение встанет в очередь после текущего хода…"
      : state.status === "starting"
        ? "Подключение… можно уже писать задачу"
        : idlePlaceholder;
  autoGrow(refs.textarea);
  syncChips(refs);
  renderControls(refs);
  syncAgentLink(refs);
  renderReview(refs);
  renderQueue(refs);
  syncSend(refs);
  paintUsageButton(refs.usage, state.usage);

  const needsReconnect =
    state.historySessionId == null &&
    state.status !== "running" &&
    state.status !== "starting" &&
    (state.status === "error" || state.awaitingAgent === true);
  refs.reconnect.hidden = !needsReconnect;
  refs.reconnect.title = state.error ?? "Переподключиться к агенту";
  refs.resume.hidden = !(
    state.historySessionId != null &&
    state.historySessionId !== "" &&
    state.status !== "running" &&
    state.status !== "starting"
  );
  refs.settingsBtn.hidden = state.status !== "error";
  refs.lastChatId = state.activeId;
}

function ensure(container: HTMLElement): ComposerRefs {
  const existing = refsByContainer.get(container);
  if (existing) return existing;

  container.replaceChildren();
  container.classList.add("chat-composer");

  const box = element("div", "chat-box");

  const chips = element("div", "composer-chips");
  chips.hidden = true;

  const textarea = element("textarea", "chat-input");
  textarea.rows = 1;
  textarea.spellcheck = false;
  textarea.placeholder = "Опишите задачу… (@ для файлов)";
  textarea.setAttribute("aria-label", "Сообщение");

  const toolbar = element("div", "chat-toolbar");
  const left = element("div", "chat-toolbar-left");
  const right = element("div", "chat-toolbar-right");

  const attach = element("button", "icon-btn composer-attach");
  attach.type = "button";
  attach.title = "Добавить контекст";
  attach.setAttribute("aria-label", "Добавить контекст");
  attach.append(icon("paperclip"));

  const usage = element("button", "usage-btn");
  usage.type = "button";
  usage.hidden = true;

  const reconnect = element("button", "btn btn-sm");
  reconnect.type = "button";
  reconnect.textContent = "Переподключить";
  reconnect.hidden = true;

  const resume = element("button", "btn btn-sm");
  resume.type = "button";
  resume.textContent = "Продолжить";
  resume.title = "Привязать сессию и продолжить диалог";
  resume.hidden = true;

  const settingsBtn = element("button", "btn btn-sm");
  settingsBtn.type = "button";
  settingsBtn.textContent = "Настроить";
  settingsBtn.title = "Открыть настройки агентов (acpChat.agents)";
  settingsBtn.hidden = true;

  const send = element("button", "chat-send");
  send.type = "button";
  send.dataset.state = "idle";
  const sendIcon = icon("arrowUp");
  send.append(sendIcon);

  const stop = element("button", "chat-send chat-stop");
  stop.type = "button";
  stop.hidden = true;
  stop.title = "Остановить";
  stop.setAttribute("aria-label", "Остановить");
  stop.append(icon("stop"));

  right.append(usage, attach, settingsBtn, resume, reconnect, send, stop);
  toolbar.append(left, right);
  box.append(chips, textarea, toolbar);

  const reviewHost = element("div", "chat-review");
  reviewHost.hidden = true;
  const queueHost = element("div", "chat-queue");
  queueHost.hidden = true;
  container.append(reviewHost, queueHost, box);

  const refs: ComposerRefs = {
    actions: null,
    state: null,
    chatId: "",
    status: "idle",
    context: [],
    box,
    chips,
    textarea,
    left,
    attach,
    usage,
    send,
    sendIcon,
    stop,
    queueHost,
    reviewHost,
    slashHint: "",
    slashName: "",
    reconnect,
    resume,
    settingsBtn,
    draftTimer: null,
    lastChatId: null,
    mention: null,
    slash: null,
    controlsSignature: "",
  };

  attach.addEventListener("click", () => openContextMenu(refs, attach));
  usage.addEventListener("click", () => {
    if (refs.state?.usage) toggleUsagePopover(usage, refs.state.usage);
  });
  stop.addEventListener("click", () => refs.actions?.cancel(refs.chatId));

  textarea.addEventListener("input", () => {
    autoGrow(textarea);
    syncSend(refs);
    scheduleDraft(refs);
    checkSlashHint(refs);
    checkMentionTrigger(refs);
    checkSlashTrigger(refs);
  });

  textarea.addEventListener("click", () => checkMentionTrigger(refs));
  textarea.addEventListener("blur", () => {
    window.setTimeout(() => {
      if (refs.mention?.popover && !refs.mention.popover.matches(":hover")) {
        closeMention(refs);
      }
    }, 140);
  });

  textarea.addEventListener("keydown", (event) => {
    if (refs.slash && refs.slash.popover) {
      const items = slashMatches(refs);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (items.length === 0) return;
        const delta = event.key === "ArrowDown" ? 1 : -1;
        refs.slash.selectedIndex = (refs.slash.selectedIndex + delta + items.length) % items.length;
        renderSlashPopover(refs);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const chosen = items[refs.slash.selectedIndex];
        if (chosen) {
          event.preventDefault();
          acceptSlash(refs, chosen);
          return;
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        closeSlash(refs);
        return;
      }
    }
    if (refs.mention && refs.mention.popover) {
      const extras = mentionExtras(refs.mention.query);
      const total = extras.length + refs.mention.files.length;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (total > 0) {
          refs.mention.selectedIndex = (refs.mention.selectedIndex + 1) % total;
          renderMentionPopover(refs);
        }
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        if (total > 0) {
          refs.mention.selectedIndex = (refs.mention.selectedIndex - 1 + total) % total;
          renderMentionPopover(refs);
        }
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const index = refs.mention.selectedIndex;
        if (index < extras.length) {
          event.preventDefault();
          acceptMentionExtra(refs, extras[index].kind);
          return;
        }
        const chosen = refs.mention.files[index - extras.length];
        if (chosen) {
          event.preventDefault();
          acceptMention(refs, chosen);
          return;
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        closeMention(refs);
        return;
      }
    }

    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    // While running, Enter steers at the next agent step; Ctrl/Cmd+Enter
    // queues until the whole turn ends.
    const queue = refs.status === "running" && (event.ctrlKey || event.metaKey);
    doSend(refs, queue ? "queue" : "steer");
  });

  send.addEventListener("click", () => doSend(refs));
  resume.addEventListener("click", () => refs.actions?.resumeHistory(refs.chatId));
  reconnect.addEventListener("click", () => refs.actions?.reconnect(refs.chatId));
  settingsBtn.addEventListener("click", () => refs.actions?.openSettings());

  hookDropTarget(box, refs);
  refsByContainer.set(container, refs);
  return refs;
}

// --------------------------------------------------------------- @ mentions

function detectMention(value: string, cursor: number): { start: number; end: number; query: string } | null {
  const before = value.slice(0, cursor);
  const match = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[2];
  const atPos = cursor - query.length - 1;
  return { start: atPos, end: cursor, query };
}

interface MentionExtra {
  kind: "problem" | "git" | "terminal";
  label: string;
}

function mentionRange(query: string): { line: number; endLine: number } | null {
  const match = /#(\d+)(?:-(\d+))?$/.exec(query);
  if (!match) return null;
  const line = Number(match[1]);
  const endLine = match[2] ? Number(match[2]) : line;
  if (!Number.isFinite(line) || line < 1) return null;
  return { line, endLine: Math.max(line, endLine) };
}

function mentionExtras(query: string): MentionExtra[] {
  const q = query.replace(/#\d+(?:-\d+)?$/, "").toLowerCase();
  const all: MentionExtra[] = [
    { kind: "problem", label: "Проблема" },
    { kind: "git", label: "Git changes" },
    { kind: "terminal", label: "Вывод терминала" },
  ];
  if (q === "") return all;
  return all.filter((item) => item.label.toLowerCase().includes(q) || item.kind.startsWith(q));
}

function checkMentionTrigger(refs: ComposerRefs): void {
  const cursor = refs.textarea.selectionStart ?? refs.textarea.value.length;
  const detected = detectMention(refs.textarea.value, cursor);
  if (!detected) {
    closeMention(refs);
    return;
  }
  const requestId = ++mentionSeq;
  const prevPopover = refs.mention?.popover ?? null;
  refs.mention = {
    start: detected.start,
    end: detected.end,
    query: detected.query,
    requestId,
    files: refs.mention?.files ?? [],
    selectedIndex: 0,
    popover: prevPopover,
  };
  const fileQuery = detected.query.replace(/#\d+(?:-\d+)?$/, "");
  refs.actions?.searchFiles(requestId, fileQuery);
  renderMentionPopover(refs);
}

function renderMentionPopover(refs: ComposerRefs): void {
  const mention = refs.mention;
  if (!mention) return;

  if (!mention.popover) {
    const pop = element("div", "floating-menu mention-picker");
    document.body.append(pop);
    mention.popover = pop;
  }

  const pop = mention.popover;
  pop.replaceChildren();

  const header = element("div", "menu-label");
  header.textContent = mention.query ? `@${mention.query}` : "Контекст";
  pop.append(header);

  const extras = mentionExtras(mention.query);
  const list = element("div", "mention-list");
  extras.forEach((extra, idx) => {
    const btn = element("button", "menu-item");
    btn.type = "button";
    if (idx === mention.selectedIndex) btn.classList.add("active");
    const iconName: IconName = extra.kind === "problem" ? "warning" : extra.kind === "git" ? "diff" : "terminal";
    btn.append(icon(iconName, "mention-icon"));
    const lbl = element("span", "menu-item-label");
    lbl.textContent = extra.label;
    btn.append(lbl);
    btn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      acceptMentionExtra(refs, extra.kind);
    });
    list.append(btn);
  });
  if (mention.files.length === 0 && extras.length === 0) {
    const note = element("div", "menu-note");
    note.textContent = "Файлы не найдены";
    list.append(note);
  } else {
    mention.files.forEach((file, idx) => {
      const btn = element("button", "menu-item");
      btn.type = "button";
      if (idx + extras.length === mention.selectedIndex) btn.classList.add("active");
      btn.append(icon("file", "mention-icon"));
      const lbl = element("span", "menu-item-label");
      lbl.textContent = file.label;
      btn.append(lbl);
      if (file.relPath !== file.label) {
        const sub = element("span", "menu-item-sub");
        sub.textContent = file.relPath;
        btn.append(sub);
      }
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        acceptMention(refs, file);
      });
      list.append(btn);
    });
  }
  pop.append(list);

  const rect = refs.box.getBoundingClientRect();
  const popWidth = Math.min(360, Math.max(220, rect.width));
  pop.style.width = `${Math.round(popWidth)}px`;
  pop.style.left = `${Math.round(Math.max(8, rect.left))}px`;
  const popRect = pop.getBoundingClientRect();
  const top = Math.max(8, rect.top - popRect.height - 6);
  pop.style.top = `${Math.round(top)}px`;
}

function acceptMention(refs: ComposerRefs, file: FileSearchResult): void {
  const mention = refs.mention;
  if (!mention) return;
  const range = mentionRange(mention.query);
  clearMentionText(refs);
  if (refs.chatId === "") return;
  if (range) refs.actions?.addFileRange(refs.chatId, file.path, range.line, range.endLine);
  else refs.actions?.dropFiles(refs.chatId, [file.path]);
  refs.textarea.focus();
}

function acceptMentionExtra(refs: ComposerRefs, kind: "problem" | "git" | "terminal"): void {
  clearMentionText(refs);
  refs.actions?.addContextRequest(kind);
  refs.textarea.focus();
}

function clearMentionText(refs: ComposerRefs): void {
  const mention = refs.mention;
  if (!mention) return;
  const val = refs.textarea.value;
  const before = val.slice(0, mention.start);
  const after = val.slice(mention.end);
  const nextVal = (before + after).replace(/ {2,}/g, " ");
  refs.textarea.value = nextVal;
  const nextPos = Math.min(mention.start, nextVal.length);
  refs.textarea.setSelectionRange(nextPos, nextPos);
  closeMention(refs);
  autoGrow(refs.textarea);
  syncSend(refs);
  scheduleDraft(refs);
}

function closeMention(refs: ComposerRefs): void {
  if (refs.mention?.popover) {
    refs.mention.popover.remove();
  }
  refs.mention = null;
}

function detectSlash(value: string, cursor: number): string | null {
  if (!value.startsWith("/")) return null;
  const space = value.search(/\s/);
  const nameEnd = space === -1 ? value.length : space;
  if (cursor > nameEnd) return null;
  return value.slice(1, nameEnd);
}

function slashMatches(refs: ComposerRefs): CommandView[] {
  const query = (refs.slash?.query ?? "").toLowerCase();
  const commands = refs.state?.commands ?? [];
  return commands.filter((command) => command.name.toLowerCase().startsWith(query));
}

function checkSlashTrigger(refs: ComposerRefs): void {
  if (refs.mention) {
    closeSlash(refs);
    return;
  }
  const cursor = refs.textarea.selectionStart ?? refs.textarea.value.length;
  const query = detectSlash(refs.textarea.value, cursor);
  const commands = refs.state?.commands ?? [];
  if (query === null || commands.length === 0) {
    closeSlash(refs);
    return;
  }
  if (!refs.slash) refs.slash = { query, selectedIndex: 0, popover: null };
  else {
    refs.slash.query = query;
    refs.slash.selectedIndex = 0;
  }
  renderSlashPopover(refs);
}

function renderSlashPopover(refs: ComposerRefs): void {
  const slash = refs.slash;
  if (!slash) return;
  if (!slash.popover) {
    const pop = element("div", "floating-menu mention-picker");
    document.body.append(pop);
    slash.popover = pop;
  }
  const matches = slashMatches(refs);
  const pop = slash.popover;
  pop.replaceChildren();
  const list = element("div", "mention-list");
  if (matches.length === 0) {
    const note = element("div", "menu-note");
    note.textContent = "Нет такой команды";
    list.append(note);
  }
  matches.forEach((command, idx) => {
    const btn = element("button", "menu-item");
    btn.type = "button";
    if (idx === slash.selectedIndex) btn.classList.add("active");
    const label = element("span", "menu-item-label");
    label.textContent = "/" + command.name;
    btn.append(label);
    if (command.description) {
      const sub = element("span", "menu-item-sub");
      sub.textContent = command.description;
      btn.append(sub);
    }
    btn.addEventListener("mousedown", (event) => {
      event.preventDefault();
      acceptSlash(refs, command);
    });
    list.append(btn);
  });
  pop.append(list);
  const rect = refs.box.getBoundingClientRect();
  pop.style.width = `${Math.round(Math.min(360, Math.max(220, rect.width)))}px`;
  pop.style.left = `${Math.round(Math.max(8, rect.left))}px`;
  const popRect = pop.getBoundingClientRect();
  pop.style.top = `${Math.round(Math.max(8, rect.top - popRect.height - 6))}px`;
}

function acceptSlash(refs: ComposerRefs, command: CommandView): void {
  closeSlash(refs);
  if (!command.hint) {
    refs.slashHint = "";
    refs.slashName = "";
    refs.textarea.value = "/" + command.name;
    doSend(refs);
    return;
  }
  refs.textarea.value = "/" + command.name + " ";
  refs.slashName = command.name;
  refs.slashHint = command.hint;
  refs.textarea.placeholder = command.hint;
  const end = refs.textarea.value.length;
  refs.textarea.setSelectionRange(end, end);
  autoGrow(refs.textarea);
  syncSend(refs);
  scheduleDraft(refs);
  refs.textarea.focus();
}

function closeSlash(refs: ComposerRefs): void {
  if (refs.slash?.popover) refs.slash.popover.remove();
  refs.slash = null;
}

function checkSlashHint(refs: ComposerRefs): void {
  if (refs.slashName === "") return;
  if (!refs.textarea.value.startsWith("/" + refs.slashName)) {
    refs.slashHint = "";
    refs.slashName = "";
    if (refs.status !== "running" && refs.status !== "starting") {
      refs.textarea.placeholder = "Опишите задачу… (@ для файлов)";
    }
  }
}

// ------------------------------------------------------------- file drops

function fileUriToPath(uri: string): string {
  let value = uri.replace(/^file:\/\//i, "");
  try {
    value = decodeURIComponent(value);
  } catch {
    // keep raw on malformed escapes
  }
  if (/^\/[a-zA-Z]:/.test(value)) value = value.slice(1);
  return value;
}

function extractPaths(dt: DataTransfer | null): string[] {
  if (!dt) return [];
  const out: string[] = [];
  const push = (uri: string): void => {
    if (uri.startsWith("file://")) {
      const p = fileUriToPath(uri);
      if (p !== "") out.push(p);
    }
  };
  const uriList = dt.getData("text/uri-list");
  if (uriList !== "") {
    for (const line of uriList.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed !== "" && !trimmed.startsWith("#")) push(trimmed);
    }
  }
  if (out.length === 0) {
    const resourceUrls = dt.getData("resourceurls");
    if (resourceUrls !== "") {
      try {
        const arr = JSON.parse(resourceUrls) as unknown;
        if (Array.isArray(arr)) for (const u of arr) if (typeof u === "string") push(u);
      } catch {
        // ignore malformed
      }
    }
  }
  if (out.length === 0 && dt.files) {
    for (const file of Array.from(dt.files)) {
      const p = (file as File & { path?: string }).path;
      if (p !== undefined && p !== "") out.push(p);
    }
  }
  return out;
}

function hookDropTarget(box: HTMLElement, refs: ComposerRefs): void {
  const hasFiles = (dt: DataTransfer | null): boolean => {
    if (!dt) return false;
    const types = Array.from(dt.types);
    return types.includes("text/uri-list") || types.includes("resourceurls") || types.includes("Files");
  };
  box.addEventListener("dragover", (event) => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    box.classList.add("drag-over");
  });
  box.addEventListener("dragleave", (event) => {
    if (!box.contains(event.relatedTarget as Node | null)) box.classList.remove("drag-over");
  });
  box.addEventListener("drop", (event) => {
    box.classList.remove("drag-over");
    const paths = extractPaths(event.dataTransfer);
    if (paths.length > 0) {
      event.preventDefault();
      if (refs.chatId !== "") refs.actions?.dropFiles(refs.chatId, paths);
      return;
    }
    const images = event.dataTransfer
      ? Array.from(event.dataTransfer.files).filter((f) => f.type.startsWith("image/"))
      : [];
    if (images.length > 0) {
      event.preventDefault();
      for (const img of images) readImageFile(img, refs);
    }
  });
  box.addEventListener("paste", (event) => {
    const dt = event.clipboardData;
    const images = dt ? Array.from(dt.files).filter((f) => f.type.startsWith("image/")) : [];
    if (images.length > 0) {
      event.preventDefault();
      for (const img of images) readImageFile(img, refs);
      return;
    }
    const paths = extractPaths(dt);
    if (paths.length === 0) return;
    event.preventDefault();
    if (refs.chatId !== "") refs.actions?.dropFiles(refs.chatId, paths);
  });
}

function readImageFile(file: File, refs: ComposerRefs): void {
  const reader = new FileReader();
  reader.onload = () => {
    const result = String(reader.result ?? "");
    const comma = result.indexOf(",");
    const data = comma === -1 ? result : result.slice(comma + 1);
    if (refs.chatId !== "") {
      refs.actions?.addImage(refs.chatId, data, file.type || "image/png", file.name || "скриншот");
    }
  };
  reader.readAsDataURL(file);
}

// -------------------------------------------------- model & config helpers

const MODEL_PARAM_IDS = new Set(["context", "effort", "reasoning", "reasoning_effort", "fast", "thinking"]);

function isModelConfigOption(config: ConfigOptionView): boolean {
  return config.category === "model" || config.id === "model";
}

function isModelParamOption(config: ConfigOptionView): boolean {
  return (
    config.category === "model_config" ||
    config.category === "thought_level" ||
    MODEL_PARAM_IDS.has(config.id.toLowerCase())
  );
}

function isModeConfigOption(config: ConfigOptionView): boolean {
  return config.category === "mode" || config.id === "mode";
}

function paramLabel(key: string): string {
  switch (key.toLowerCase()) {
    case "effort":
    case "reasoning":
    case "reasoning_effort":
      return "Effort";
    case "thinking":
      return "Thinking";
    case "fast":
      return "Fast";
    case "context":
      return "Context";
    default:
      return key;
  }
}

function modeIcon(value: string): IconName | null {
  const v = value.toLowerCase();
  if (v.includes("agent") || v.includes("code") || v.includes("build")) return "infinity";
  if (v.includes("ask") || v.includes("chat")) return "chat";
  if (v.includes("plan")) return "plan";
  if (v.includes("debug")) return "bug";
  return null;
}

function contextIcon(kind: ContextItem["kind"]): IconName {
  switch (kind) {
    case "folder":
      return "folder";
    case "selection":
      return "code";
    case "problem":
      return "warning";
    case "git":
      return "diff";
    case "terminal":
      return "terminal";
    default:
      return "file";
  }
}

function agentLinkDot(state: WebviewState): HTMLElement {
  const dot = element("span", "agent-link-dot");
  paintAgentLinkDot(dot, state);
  return dot;
}

function paintAgentLinkDot(dot: HTMLElement, state: WebviewState): void {
  if (state.status === "starting") {
    dot.dataset.state = "connecting";
    dot.title = "Подключение к агенту…";
    return;
  }
  if (state.agentConnected === true) {
    dot.dataset.state = "on";
    dot.title = "Агент подключён";
    return;
  }
  dot.dataset.state = "off";
  dot.title = "Нет связи с агентом";
}

function syncAgentLink(refs: ComposerRefs): void {
  const state = refs.state;
  if (!state) return;
  const dots = refs.left.querySelectorAll<HTMLElement>(".agent-link-dot");
  if (dots.length === 0) {
    const connecting = refs.left.querySelector<HTMLElement>(".composer-connecting");
    if (connecting !== null) connecting.append(agentLinkDot(state));
    return;
  }
  dots.forEach((dot) => paintAgentLinkDot(dot, state));
}

function shortContextName(label: string): string {
  const normalized = label.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? label : normalized.slice(idx + 1) || label;
}

function renderControls(refs: ComposerRefs): void {
  const state = refs.state;
  if (!state) return;

  const signature = JSON.stringify([
    state.activeId,
    state.status,
    state.agentConnected,
    state.awaitingAgent,
    state.configOptions,
    state.models,
    state.currentModelId,
    state.currentAgentId,
    state.modes,
    state.currentModeId,
  ]);
  if (signature === refs.controlsSignature) return;
  refs.controlsSignature = signature;

  refs.left.replaceChildren();

  const modeConfigs = state.configOptions.filter(
    (c) => !isModelConfigOption(c) && !isModelParamOption(c),
  );
  const modelParams = state.configOptions.filter(isModelParamOption);
  const hasModels =
    state.models.length > 0 ||
    state.configOptions.some(isModelConfigOption) ||
    (state.currentModelId !== null && state.currentModelId !== "");

  // While connecting and before modes/models arrive, show a clear live connecting status.
  if (state.status === "starting" && modeConfigs.length === 0 && !hasModels) {
    const activeAgent = (state.agents ?? []).find((a) => a.id === state.currentAgentId) ?? state.agents?.[0];
    const connecting = element("span", "composer-connecting");
    connecting.append(element("span", "chat-spinner"));
    const txt = element("span", "shimmer");
    txt.textContent = activeAgent ? `Подключение к ${activeAgent.name}…` : "Подключение…";
    connecting.append(txt);
    refs.left.append(connecting);
    return;
  }

  const hasModeConfig = state.configOptions.some(isModeConfigOption);
  if (!hasModeConfig && state.modes.length > 0) {
    const current = state.modes.find((mode) => mode.id === state.currentModeId) ?? state.modes[0];
    const pill = element("button", "mode-pill");
    pill.type = "button";
    pill.title = current.description ?? current.name;
    const mIcon = modeIcon(current.id);
    if (mIcon !== null) pill.append(icon(mIcon, "mode-pill-icon"));
    const label = element("span", "mode-pill-label");
    label.textContent = current.name;
    pill.append(label, icon("chevronDown", "pill-chevron"));
    pill.addEventListener("click", () => {
      openMenu(
        state.modes.map((mode) => ({
          label: mode.name,
          sub: mode.description,
          icon: modeIcon(mode.id) ?? undefined,
          active: mode.id === state.currentModeId,
          onSelect: () => refs.actions?.setMode(refs.chatId, mode.id),
        })),
        pill,
      );
    });
    refs.left.append(pill);
  }

  // Mode pills (e.g. ∞ Agent ∨).
  for (const config of modeConfigs) {
    const option = config.options.find((item) => item.value === config.currentValue);
    const pill = element("button", "mode-pill");
    pill.type = "button";
    pill.title = config.name;
    const mIcon = isModeConfigOption(config) ? modeIcon(config.currentValue) : null;
    if (mIcon !== null) pill.append(icon(mIcon, "mode-pill-icon"));
    const label = element("span", "mode-pill-label");
    label.textContent = option?.name ?? config.currentValue;
    pill.append(label, icon("chevronDown", "pill-chevron"));
    pill.addEventListener("click", () => openConfigMenu(refs, config.id, pill));
    refs.left.append(pill);
  }

  // Model selector (Cursor style: "Gemini 4 Neon High ∨" + full settings popover).
  if (hasModels) {
    const modelButton = element("button", "model-btn");
    modelButton.type = "button";
    modelButton.title = modelParams.length > 0 ? "Модель и параметры" : "Выбрать модель";
    const parts = currentModelParts(state, modelParams);
    const modelLabel = element("span", "model-btn-name");
    modelLabel.textContent = parts.name;
    modelButton.append(modelLabel, agentLinkDot(state));
    if (parts.sub !== "") {
      const sub = element("span", "model-btn-sub");
      sub.textContent = parts.sub;
      modelButton.append(sub);
    }
    modelButton.append(icon("chevronDown", "pill-chevron"));
    modelButton.disabled = state.status === "running";
    modelButton.addEventListener("click", () => openModelChooser(refs, modelButton));
    refs.left.append(modelButton);
  }
}

function currentModelParts(
  state: WebviewState,
  modelParams: ConfigOptionView[],
): { name: string; sub: string } {
  let name = "";
  const modelConfig = state.configOptions.find(isModelConfigOption);
  const currentId = modelConfig?.currentValue ?? state.currentModelId ?? "";

  const modelObj = state.models.find((item) => item.modelId === currentId);
  if (modelObj) {
    name = prettyModelName(modelObj.name, modelObj.modelId);
  } else if (modelConfig) {
    const opt = modelConfig.options.find((o) => o.value === modelConfig.currentValue);
    if (opt) {
      name = prettyModelName(opt.name, opt.value);
    } else {
      const parsed = parseModelValue(modelConfig.currentValue);
      name = prettyModelName(parsed.base, parsed.base);
    }
  } else if (currentId !== "") {
    name = prettyModelName(currentId, currentId);
  } else {
    name = "Модель";
  }

  // Build concise muted suffix from active thought_level / fast params (Cursor style).
  const subParts: string[] = [];
  const effortParam = modelParams.find(
    (p) => p.category === "thought_level" || ["effort", "reasoning", "reasoning_effort"].includes(p.id.toLowerCase()),
  );
  if (effortParam) {
    const opt = effortParam.options.find((o) => o.value === effortParam.currentValue);
    const label = opt?.name ?? capitalize(effortParam.currentValue);
    if (label && label.toLowerCase() !== "none" && label.toLowerCase() !== "off") {
      subParts.push(label);
    }
  }
  const fastParam = modelParams.find((p) => p.id.toLowerCase() === "fast");
  if (fastParam && fastParam.currentValue === "true" && fastParam.options.length > 1) {
    subParts.push("Fast");
  }

  if (subParts.length > 0) {
    return { name, sub: subParts.join(" · ") };
  }

  // Fallback for bracket-encoded model values without separate configOptions.
  const parsed = parseModelValue(currentId);
  const fallbackEffort = parsed.params.effort ?? parsed.params.reasoning ?? parsed.params.reasoning_effort;
  if (fallbackEffort) {
    return { name, sub: capitalize(fallbackEffort) };
  }

  return splitModelAndTier(name);
}

function splitModelAndTier(name: string): { name: string; sub: string } {
  const m = /^(.*?)\s+(Low|Medium|High|Extra High|Xhigh|Max|Fast|Thinking)$/i.exec(name);
  if (!m) return { name, sub: "" };
  return { name: m[1], sub: m[2] };
}

function capitalize(s: string): string {
  return s === "" ? "" : s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

function openContextMenu(refs: ComposerRefs, anchor: HTMLElement): void {
  const items: MenuItem[] = [
    { label: "Файл", icon: "file", onSelect: () => refs.actions?.addContextRequest("file") },
    { label: "Папку", icon: "folder", onSelect: () => refs.actions?.addContextRequest("folder") },
    { label: "Выделение", icon: "code", onSelect: () => refs.actions?.addContextRequest("selection") },
    { label: "Проблему", icon: "warning", onSelect: () => refs.actions?.addContextRequest("problem") },
  ];
  openMenu(items, anchor, { prefer: "above", align: "right" });
}

// -------------------------------------------------- Cursor-style Model + Params Popover

function openModelChooser(refs: ComposerRefs, anchor: HTMLElement): void {
  const state = refs.state;
  if (!state) return;

  const modelParams = state.configOptions.filter((c) => isModelParamOption(c) && c.options.length > 1);
  const models = resolvedModelList(state);

  if (modelParams.length > 0) {
    openModelSettingsPopover(refs, modelParams, models, anchor);
    return;
  }

  // Legacy bracket-encoded multiple variants for same base (if any server sends them).
  const modelConfig = state.configOptions.find(isModelConfigOption);
  if (modelConfig && hasBracketVariants(modelConfig)) {
    openParameterizedPicker(refs, modelConfig, anchor);
    return;
  }

  if (models.length > 0) {
    openModelListPopover(refs, models, anchor);
    return;
  }

  openMenu([{ kind: "note", text: "Нет доступных моделей" }], anchor, {
    prefer: "above",
    align: "left",
  });
}

function resolvedModelList(state: WebviewState): ModelView[] {
  if (state.models.length > 0) return state.models;
  const mc = state.configOptions.find(isModelConfigOption);
  if (!mc) return [];
  return mc.options.map((o) => ({ modelId: o.value, name: o.name, description: o.description }));
}

function hasBracketVariants(config: ConfigOptionView): boolean {
  const values = config.options.map((o) => o.value);
  const parsed = parseModelValue(config.currentValue);
  return paramKeys(values, parsed.base).some((k) => paramValues(values, parsed.base, k).length > 1);
}

/**
 * Cursor-style two-pane (or adaptive drill-down on narrow sidebars) model settings popover:
 *   Context   300K  >
 *   Effort    High  >
 *   Fast      Off   >
 *   ─────────────────
 *   Model     Gemini 4 Neon >
 */
function openModelSettingsPopover(
  refs: ComposerRefs,
  modelParams: ConfigOptionView[],
  models: ModelView[],
  anchor: HTMLElement,
): void {
  const state = refs.state;
  if (!state) return;

  const currentParts = currentModelParts(state, modelParams);
  const anchorRect = anchor.getBoundingClientRect();
  const MAIN_WIDTH = 214;
  const SUB_WIDTH = 250;
  const roomRight = window.innerWidth - (anchorRect.left + MAIN_WIDTH) - 8;
  const roomLeft = anchorRect.left - 8;
  // Flyout beside the list when it fits, above it in narrow sidebars, else drill down in place.
  const side: "right" | "left" | "top" | null =
    roomRight >= SUB_WIDTH + 6
      ? "right"
      : roomLeft >= SUB_WIDTH + 6
        ? "left"
        : anchorRect.top >= 380 && window.innerWidth >= SUB_WIDTH + 16
          ? "top"
          : null;

  const shell = element("div", "model-settings-shell");
  if (side !== null) shell.classList.add("flyout", `flyout-${side}`);
  const mainPane = element("div", "model-settings-main");
  const subPane = element("div", "model-settings-sub");
  subPane.hidden = true;

  let activeKey: string | null = null;
  let activeRow: HTMLButtonElement | null = null;
  let hoverTimer = 0;
  const setActiveRow = (btn: HTMLButtonElement | null): void => {
    if (activeRow) activeRow.classList.remove("active");
    activeRow = btn;
    if (activeRow) activeRow.classList.add("active");
  };

  const showSub = (key: string, content: HTMLElement, title: string): void => {
    if (activeKey === key && !subPane.hidden) return;
    activeKey = key;
    subPane.replaceChildren();
    if (side === null) {
      const back = element("button", "model-sub-back");
      back.type = "button";
      back.append(icon("chevronRight", "back-chevron"), spanText(title));
      back.addEventListener("click", () => {
        activeKey = null;
        subPane.hidden = true;
        mainPane.hidden = false;
        setActiveRow(null);
      });
      subPane.append(back);
    }
    subPane.append(content);
    subPane.hidden = false;
    if (side === null) mainPane.hidden = true;
    if (side === "top") {
      subPane.style.left = "";
      const overflow = subPane.getBoundingClientRect().right - (window.innerWidth - 8);
      if (overflow > 0) subPane.style.left = `${-overflow}px`;
    }
  };

  const bindRow = (row: HTMLButtonElement, key: string, open: () => void): void => {
    row.addEventListener("click", () => {
      window.clearTimeout(hoverTimer);
      open();
    });
    if (side === null) return;
    // Hover intent: crossing a row on the way to the flyout must not switch it.
    row.addEventListener("mouseenter", () => {
      window.clearTimeout(hoverTimer);
      if (activeKey === key) return;
      hoverTimer = window.setTimeout(open, activeKey === null ? 0 : 160);
    });
    row.addEventListener("mouseleave", () => window.clearTimeout(hoverTimer));
  };
  subPane.addEventListener("mouseenter", () => window.clearTimeout(hoverTimer));

  for (const param of modelParams) {
    const curOpt = param.options.find((o) => o.value === param.currentValue);
    const row = element("button", "model-settings-row");
    row.type = "button";
    const leftLbl = element("span", "model-settings-key");
    leftLbl.textContent = param.name || paramLabel(param.id);
    const rightVal = element("span", "model-settings-val");
    rightVal.textContent = curOpt?.name ?? capitalize(param.currentValue);
    row.append(leftLbl, rightVal, icon("chevronRight", "model-settings-chevron"));

    bindRow(row, param.id, () => {
      setActiveRow(row);
      showSub(param.id, buildParamOptionsList(refs, param), leftLbl.textContent ?? "");
    });
    mainPane.append(row);
  }

  if (models.length > 0) {
    mainPane.append(element("div", "menu-sep"));

    const modelRow = element("button", "model-settings-row");
    modelRow.type = "button";
    const key = element("span", "model-settings-key");
    key.textContent = "Model";
    const val = element("span", "model-settings-val");
    val.textContent = currentParts.name;
    modelRow.append(key, val, icon("chevronRight", "model-settings-chevron"));

    bindRow(modelRow, "\u0000model", () => {
      setActiveRow(modelRow);
      const { node, input } = buildModelListBox(refs, models);
      showSub("\u0000model", node, "Model");
      input.focus({ preventScroll: true });
    });
    mainPane.append(modelRow);
  }

  shell.append(mainPane, subPane);
  openPopover(shell, anchor, { prefer: "above", align: "left", bare: true });
}

function buildParamOptionsList(refs: ComposerRefs, param: ConfigOptionView): HTMLElement {
  const wrap = element("div", "param-sub-list");
  if (param.description) wrap.title = param.description;
  for (const opt of param.options) {
    const active = opt.value === param.currentValue;
    const btn = element("button", "menu-item");
    btn.type = "button";
    if (opt.description) btn.title = opt.description;
    if (active) btn.classList.add("active");
    const lbl = element("span", "menu-item-label");
    lbl.textContent = opt.name || capitalize(opt.value);
    btn.append(lbl);
    if (active) btn.append(icon("check", "menu-item-check"));
    btn.addEventListener("click", () => {
      closeFloatingMenu();
      refs.actions?.setConfig(refs.chatId, param.id, opt.value);
    });
    wrap.append(btn);
  }
  return wrap;
}

function openModelListPopover(refs: ComposerRefs, models: ModelView[], anchor: HTMLElement): void {
  const { node, input } = buildModelListBox(refs, models);
  openPopover(node, anchor, { prefer: "above", align: "left" });
  input.focus();
}

function buildModelListBox(
  refs: ComposerRefs,
  models: ModelView[],
): { node: HTMLElement; input: HTMLInputElement } {
  const state = refs.state;
  const currentId =
    state?.configOptions.find(isModelConfigOption)?.currentValue ?? state?.currentModelId ?? "";

  const box = element("div", "model-picker");

  const search = element("div", "model-picker-search");
  search.append(icon("search"));
  const input = element("input");
  input.type = "search";
  input.placeholder = "Поиск моделей";
  input.setAttribute("aria-label", "Поиск моделей");
  input.autocomplete = "off";
  search.append(input);

  const list = element("div", "model-picker-list");
  list.setAttribute("role", "menu");

  const isCursorModel = (m: ModelView): boolean => {
    const id = m.modelId.toLowerCase();
    return id.startsWith("composer") || id.startsWith("grok");
  };
  const isAutoModel = (m: ModelView): boolean => {
    const id = m.modelId.toLowerCase();
    return id === "default" || id === "default[]" || m.name.toLowerCase() === "auto";
  };

  const renderGroup = (heading: string | null, group: ModelView[]): void => {
    if (group.length === 0) return;
    if (heading) {
      const lbl = element("div", "menu-label");
      lbl.textContent = heading;
      list.append(lbl);
    }
    for (const model of group) {
      const active = model.modelId === currentId;
      const button = element("button", "menu-item");
      button.type = "button";
      button.setAttribute("role", "menuitem");
      if (active) button.classList.add("active");

      const pretty = prettyModelName(model.name, model.modelId);
      const label = element("span", "menu-item-label");
      label.textContent = pretty;
      button.append(label);

      if (model.description !== undefined && model.description !== "") {
        const sub = element("span", "menu-item-sub");
        sub.textContent = model.description;
        button.append(sub);
      }
      if (active) button.append(icon("check", "menu-item-check"));

      button.addEventListener("click", () => {
        closeFloatingMenu();
        refs.actions?.setModel(refs.chatId, model.modelId);
      });
      list.append(button);
    }
  };

  const paint = (query: string): void => {
    list.replaceChildren();
    const needle = query.trim().toLowerCase();
    const filtered = models.filter((model) => {
      if (needle === "") return true;
      const haystack = `${prettyModelName(model.name, model.modelId)} ${model.name} ${model.description ?? ""} ${model.modelId}`.toLowerCase();
      return haystack.includes(needle);
    });

    if (filtered.length === 0) {
      const note = element("div", "menu-note");
      note.textContent = models.length === 0 ? "Нет доступных моделей" : "Ничего не найдено";
      list.append(note);
      return;
    }

    if (needle !== "") {
      renderGroup(null, filtered);
      return;
    }

    const autos = filtered.filter(isAutoModel);
    const cursorModels = filtered.filter((m) => !isAutoModel(m) && isCursorModel(m));
    const others = filtered.filter((m) => !isAutoModel(m) && !isCursorModel(m));

    if (cursorModels.length > 0 && others.length > 0) {
      renderGroup(null, autos);
      if (autos.length > 0) list.append(element("div", "menu-sep"));
      renderGroup("Cursor Models", cursorModels);
      list.append(element("div", "menu-sep"));
      renderGroup("Other Models", others);
    } else {
      renderGroup(null, filtered);
    }
  };

  paint("");
  input.addEventListener("input", () => paint(input.value));
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    list.querySelector<HTMLButtonElement>("button.menu-item")?.click();
  });

  box.append(search, list);
  return { node: box, input };
}

function openParameterizedPicker(refs: ComposerRefs, config: ConfigOptionView, anchor: HTMLElement): void {
  const values = config.options.map((o) => o.value);
  const parsed = parseModelValue(config.currentValue);
  const box = element("div", "model-picker");

  const search = element("div", "model-picker-search");
  search.append(icon("search"));
  const input = element("input");
  input.type = "search";
  input.placeholder = "Поиск моделей";
  input.autocomplete = "off";
  search.append(input);
  box.append(search);

  const apply = (base: string, params: Record<string, string>): void => {
    const match = matchOption(values, base, params);
    if (match !== null) {
      closeFloatingMenu();
      refs.actions?.setConfig(refs.chatId, config.id, match);
    }
  };

  const keys = paramKeys(values, parsed.base);
  if (keys.length > 0) {
    const head = element("div", "menu-label");
    head.textContent = "Параметры";
    box.append(head);
    for (const key of keys) {
      const vals = paramValues(values, parsed.base, key);
      if (vals.length < 2) continue;
      const row = element("div", "param-row");
      const name = element("span", "param-name");
      name.textContent = paramLabel(key);
      const sel = element("select", "param-select");
      for (const v of vals) {
        const opt = element("option");
        opt.value = v;
        opt.textContent = v;
        if (v === parsed.params[key]) opt.selected = true;
        sel.append(opt);
      }
      sel.addEventListener("change", () => apply(parsed.base, { ...parsed.params, [key]: sel.value }));
      row.append(name, sel);
      box.append(row);
    }
  }

  const modelHead = element("div", "menu-label");
  modelHead.textContent = "Модель";
  box.append(modelHead);
  const list = element("div", "model-picker-list");
  const paint = (query: string): void => {
    list.replaceChildren();
    const needle = query.trim().toLowerCase();
    for (const base of uniqueBases(values)) {
      const name = displayModelName(base);
      if (needle !== "" && !name.toLowerCase().includes(needle) && !base.toLowerCase().includes(needle)) continue;
      const btn = element("button", "menu-item");
      btn.type = "button";
      const active = base === parsed.base;
      if (active) btn.classList.add("active");
      const lbl = element("span", "menu-item-label");
      lbl.textContent = name;
      btn.append(lbl);
      if (active) btn.append(icon("check", "menu-item-check"));
      btn.addEventListener("click", () => apply(base, parsed.params));
      list.append(btn);
    }
  };
  paint("");
  input.addEventListener("input", () => paint(input.value));
  box.append(list);
  openPopover(box, anchor, { prefer: "above", align: "left" });
  input.focus();
}

function openConfigMenu(refs: ComposerRefs, configId: string, anchor: HTMLElement): void {
  const config = refs.state?.configOptions.find((item) => item.id === configId);
  if (!config) return;

  const items: MenuItem[] = [];
  for (const option of config.options) {
    items.push({
      label: option.name,
      icon: isModeConfigOption(config) ? (modeIcon(option.value) ?? undefined) : undefined,
      active: option.value === config.currentValue,
      onSelect: () => refs.actions?.setConfig(refs.chatId, config.id, option.value),
    });
  }
  if (config.options.length === 0) items.push({ kind: "note", text: "Нет вариантов" });

  openMenu(items, anchor, { prefer: "above", align: "left" });
}

// -------------------------------------------------- context chips & image thumbs

function syncChips(refs: ComposerRefs): void {
  const context = refs.context;
  refs.chips.replaceChildren();
  refs.chips.hidden = context.length === 0;
  if (context.length === 0) return;

  const images: { item: ContextItem; index: number }[] = [];
  const others: { item: ContextItem; index: number }[] = [];

  context.forEach((item, index) => {
    if (item.kind === "image" && item.data !== undefined) {
      images.push({ item, index });
    } else {
      others.push({ item, index });
    }
  });

  // Render screenshots as Cursor-style rounded square thumbnails (38x38) with hover ×.
  if (images.length > 0) {
    const thumbRow = element("div", "composer-thumbs");
    for (const { item, index } of images) {
      const wrap = element("div", "composer-img-wrap");
      wrap.title = item.label;

      const thumb = element("img", "chat-img-thumb");
      thumb.src = "data:" + (item.mimeType ?? "image/png") + ";base64," + (item.data ?? "");
      thumb.alt = item.label;

      const remove = element("button", "composer-img-remove");
      remove.type = "button";
      remove.title = "Удалить";
      remove.setAttribute("aria-label", `Удалить ${item.label}`);
      remove.append(icon("close"));
      remove.addEventListener("click", () => refs.actions?.removeContext(refs.chatId, index));

      wrap.append(thumb, remove);
      thumbRow.append(wrap);
    }
    refs.chips.append(thumbRow);
  }

  // Render files/folders/selections as clean Cursor blue context chips.
  if (others.length > 0) {
    const chipRow = element("div", "composer-chip-row");
    for (const { item, index } of others) {
      const badge = element("span", "chat-badge");
      badge.title = item.path ?? item.label;
      badge.append(icon(contextIcon(item.kind), "chat-badge-icon"));

      const label = element("span", "chat-badge-label");
      label.textContent = shortContextName(item.label);

      const remove = element("button", "chat-badge-remove");
      remove.type = "button";
      remove.title = "Удалить";
      remove.setAttribute("aria-label", `Удалить ${item.label}`);
      remove.append(icon("close"));
      remove.addEventListener("click", () => refs.actions?.removeContext(refs.chatId, index));

      badge.append(label, remove);
      chipRow.append(badge);
    }
    refs.chips.append(chipRow);
  }
}

function scheduleDraft(refs: ComposerRefs): void {
  if (refs.chatId !== "") localDrafts.set(refs.chatId, refs.textarea.value);
  if (refs.draftTimer !== null) window.clearTimeout(refs.draftTimer);
  refs.draftTimer = window.setTimeout(() => {
    refs.draftTimer = null;
    if (refs.chatId !== "") refs.actions?.draft(refs.chatId, refs.textarea.value);
  }, DRAFT_DELAY);
}

function doSend(refs: ComposerRefs, mode: SendMode = "steer"): void {
  const text = refs.textarea.value.trim();
  if (refs.chatId === "" || text === "") return;

  closeMention(refs);
  closeSlash(refs);
  refs.slashHint = "";
  refs.slashName = "";
  if (refs.draftTimer !== null) {
    window.clearTimeout(refs.draftTimer);
    refs.draftTimer = null;
  }

  refs.actions?.send(refs.chatId, text, refs.context, refs.status === "running" ? mode : undefined);
  localDrafts.set(refs.chatId, "");
  refs.textarea.value = "";
  autoGrow(refs.textarea);
  syncSend(refs);
  refs.actions?.draft(refs.chatId, "");
}

function syncSend(refs: ComposerRefs): void {
  const hasText = refs.textarea.value.trim() !== "";
  const running = refs.status === "running";
  refs.send.disabled = refs.chatId === "" || !hasText;
  refs.send.dataset.state = hasText ? "ready" : "idle";
  refs.send.hidden = running && !hasText;
  const label = running
    ? refs.state?.steerSupported === true
      ? "В текущий ход после шага (Enter) · в очередь (Ctrl+Enter)"
      : "В очередь (Enter) · после текущего хода"
    : "Отправить (Enter)";
  refs.send.title = label;
  refs.send.setAttribute("aria-label", label);
  setIcon(refs.sendIcon, "arrowUp");
  refs.stop.hidden = !running;
}

function renderReview(refs: ComposerRefs): void {
  const diffs = turnDiffs(refs.state?.items ?? []);
  refs.reviewHost.replaceChildren();
  refs.reviewHost.hidden = diffs.length === 0;
  if (diffs.length === 0) return;
  let added = 0;
  let removed = 0;
  for (const diff of diffs) {
    added += diff.added;
    removed += diff.removed;
  }
  const head = element("button", "chat-review-head");
  head.type = "button";
  const summary = element("span", "chat-review-sum");
  summary.textContent = `${diffs.length} ${diffs.length === 1 ? "файл" : "файлов"}`;
  head.append(summary);
  if (added > 0) head.append(spanEl("diff-stat-add", `+${added}`));
  if (removed > 0) head.append(spanEl("diff-stat-del", `−${removed}`));
  const body = element("div", "chat-review-body");
  body.hidden = true;
  for (const diff of diffs) {
    const row = element("button", "chat-review-file");
    row.type = "button";
    row.textContent = diff.path.replace(/\\/g, "/").split("/").pop() ?? diff.path;
    row.title = diff.path;
    row.addEventListener("click", () => refs.actions?.openDiff(diff.path, diff.oldText, diff.newText));
    body.append(row);
  }
  head.addEventListener("click", () => {
    body.hidden = !body.hidden;
  });
  refs.reviewHost.append(head, body);
}

function spanEl(className: string, text: string): HTMLElement {
  const node = element("span", className);
  node.textContent = text;
  return node;
}

function renderQueue(refs: ComposerRefs): void {
  const queue = refs.state?.queue ?? [];
  refs.queueHost.replaceChildren();
  refs.queueHost.hidden = queue.length === 0;
  if (queue.length === 0) return;
  for (const item of queue) {
    const row = element("div", "chat-queue-row");
    row.append(icon("reply"));
    const text = element("span", "chat-queue-text");
    text.textContent = item.text;
    text.title = item.text;
    row.append(text);
    const queuedContext = item.context ?? [];
    if (queuedContext.length > 0) {
      const chips = element("span", "chat-queue-chips");
      chips.textContent = queuedContext.map((c) => c.label).join(", ");
      row.append(chips);
    }
    if (item.steer === true) {
      const badge = element("span", "chat-queue-chips");
      badge.textContent = "после шага";
      badge.title = "Отправится в текущий ход, как только завершится текущий шаг агента";
      row.append(badge);
    }
    const edit = element("button", "chat-queue-action");
    edit.type = "button";
    edit.textContent = "Править";
    edit.addEventListener("click", () => refs.actions?.editQueue(refs.chatId, item.id));
    const remove = element("button", "chat-queue-action");
    remove.type = "button";
    remove.textContent = "Удалить";
    remove.addEventListener("click", () => refs.actions?.removeQueue(refs.chatId, item.id));
    const now = element("button", "chat-queue-action");
    now.type = "button";
    now.textContent = "Сейчас";
    now.title =
      refs.status === "running" && refs.state?.steerSupported !== true
        ? "Остановить текущий ход и отправить сообщение"
        : "Отправить в текущий ход сейчас";
    now.addEventListener("click", () => refs.actions?.steerQueue(refs.chatId, item.id));
    row.append(edit, now, remove);
    refs.queueHost.append(row);
  }
  const clear = element("button", "chat-queue-clear");
  clear.type = "button";
  clear.textContent = "Очистить";
  clear.addEventListener("click", () => refs.actions?.clearQueue(refs.chatId));
  refs.queueHost.append(clear);
}

function autoGrow(textarea: HTMLTextAreaElement): void {
  textarea.style.height = "auto";
  const height = Math.min(MAX_INPUT_HEIGHT, Math.max(MIN_INPUT_HEIGHT, textarea.scrollHeight));
  textarea.style.height = `${height}px`;
}

const MODEL_BRANDS: Record<string, string> = {
  gpt: "GPT",
  glm: "GLM",
  qwen: "Qwen",
  kimi: "Kimi",
  grok: "Grok",
  claude: "Claude",
  gemini: "Gemini",
  deepseek: "DeepSeek",
  minimax: "MiniMax",
  mimo: "MiMo",
  hy3: "HY3",
  hy4: "HY4",
};

/** Prefer human-formatted server name when it already has spaces/casing (e.g. "Gemini 4 Neon"), else format slug. */
function prettyModelName(name: string, modelId: string): string {
  const trimmed = name.trim();
  if (trimmed !== "" && (trimmed.includes(" ") || trimmed === "Auto")) {
    return trimmed;
  }
  return displayModelName(trimmed || parseModelValue(modelId).base);
}

function displayModelName(full: string): string {
  const clean = parseModelValue(full).base;
  const slash = clean.indexOf("/");
  const slug = (slash === -1 ? clean : clean.slice(slash + 1)).trim();
  if (slug === "") return full;

  const words: string[] = [];
  for (const token of slug.split(/[-_]+/).filter((part) => part !== "")) {
    const brand = MODEL_BRANDS[token.toLowerCase()];
    if (brand !== undefined) {
      words.push(brand);
      continue;
    }
    if (/^v\d/i.test(token)) {
      words.push(`V${token.slice(1)}`);
      continue;
    }
    if (/^\d/.test(token)) {
      const prev = words[words.length - 1];
      if (prev !== undefined && /^\d[\d.]*$/.test(prev)) words[words.length - 1] = `${prev}.${token}`;
      else words.push(token);
      continue;
    }
    words.push(token.charAt(0).toUpperCase() + token.slice(1));
  }
  return words.join(" ");
}

function spanText(text: string): HTMLSpanElement {
  const s = document.createElement("span");
  s.textContent = text;
  return s;
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  return node;
}
