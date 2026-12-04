// Cursor-style composer: context chips, input, model/config pickers, send/stop/reconnect.

import type {
  ChatStatus,
  ConfigOptionView,
  ContextItem,
  WebviewState,
} from "../src/webview/protocol";
import type { UiActions } from "./chat";
import { icon, setIcon } from "./icons";
import { closeFloatingMenu, openMenu, openPopover, type MenuItem } from "./popover";
import { parseModelValue, matchOption, uniqueBases, paramKeys, paramValues } from "./model-params";

const DRAFT_DELAY = 300;
const MIN_INPUT_HEIGHT = 22;
const MAX_INPUT_HEIGHT = 180;

interface ComposerRefs {
  actions: UiActions | null;
  state: WebviewState | null;
  chatId: string;
  status: ChatStatus;
  context: ContextItem[];
  chips: HTMLElement;
  textarea: HTMLTextAreaElement;
  left: HTMLElement;
  send: HTMLButtonElement;
  sendIcon: HTMLElement;
  stop: HTMLButtonElement;
  queueHost: HTMLElement;
  reconnect: HTMLButtonElement;
  draftTimer: number | null;
  lastChatId: string | null;
}

const refsByContainer = new WeakMap<HTMLElement, ComposerRefs>();

export function renderComposer(
  container: HTMLElement,
  state: WebviewState,
  actions: UiActions,
): void {
  const refs = ensure(container);
  refs.state = state;
  refs.actions = actions;

  const activeId = state.activeId ?? "";
  const previousChatId = refs.chatId;
  if (previousChatId !== "" && previousChatId !== activeId) {
    // Flush the draft of the chat we are leaving before showing the new one.
    if (refs.draftTimer !== null) {
      window.clearTimeout(refs.draftTimer);
      refs.draftTimer = null;
    }
    refs.actions?.draft(previousChatId, refs.textarea.value);
  }

  refs.chatId = activeId;
  refs.status = state.status;
  refs.context = state.context;

  const switchedChat = refs.lastChatId !== state.activeId;
  if (switchedChat || (document.activeElement !== refs.textarea && refs.draftTimer === null)) {
    refs.textarea.value = state.draft;
  }
  refs.textarea.disabled = activeId === "";
  autoGrow(refs.textarea);
  syncChips(refs);
  renderControls(refs);
  renderQueue(refs);
  syncSend(refs);

  refs.reconnect.hidden = state.status !== "error";
  refs.reconnect.title = state.error ?? "Переподключиться к агенту";
  refs.lastChatId = state.activeId;
}

function ensure(container: HTMLElement): ComposerRefs {
  const existing = refsByContainer.get(container);
  if (existing) return existing;

  container.replaceChildren();
  container.classList.add("chat-composer");

  const box = element("div", "chat-box");

  const chips = element("div", "chat-human-meta");
  chips.hidden = true;

  const textarea = element("textarea", "chat-input");
  textarea.rows = 1;
  textarea.spellcheck = false;
  textarea.placeholder = "Опишите задачу…";
  textarea.setAttribute("aria-label", "Сообщение");

  const toolbar = element("div", "chat-toolbar");
  const left = element("div", "chat-toolbar-left");
  const right = element("div", "chat-toolbar-right");

  const reconnect = element("button", "btn");
  reconnect.type = "button";
  reconnect.textContent = "Reconnect";
  reconnect.hidden = true;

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
  stop.addEventListener("click", () => refs.actions?.cancel(refs.chatId));

  right.append(stop, reconnect, send);
  toolbar.append(left, right);
  box.append(chips, textarea, toolbar);

  const queueHost = element("div", "chat-queue");
  queueHost.hidden = true;
  container.append(queueHost, box);

  const refs: ComposerRefs = {
    actions: null,
    state: null,
    chatId: "",
    status: "idle",
    context: [],
    chips,
    textarea,
    left,
    send,
    sendIcon,
    stop,
    queueHost,
    reconnect,
    draftTimer: null,
    lastChatId: null,
  };

  textarea.addEventListener("input", () => {
    autoGrow(textarea);
    syncSend(refs);
    scheduleDraft(refs);
  });

  textarea.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    doSend(refs);
  });

  send.addEventListener("click", () => doSend(refs));

  reconnect.addEventListener("click", () => refs.actions?.reconnect(refs.chatId));

  hookDropTarget(box, refs);
  refsByContainer.set(container, refs);
  return refs;
}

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
    const images = event.dataTransfer ? Array.from(event.dataTransfer.files).filter((f) => f.type.startsWith("image/")) : [];
    if (images.length > 0) {
      event.preventDefault();
      for (const img of images) readImageFile(img, refs);
    }
  });
  // Paste of file URIs (copied from Explorer) becomes the same context chips;
  // ordinary text paste falls through to the textarea untouched.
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

function paramLabel(key: string): string {
  switch (key) {
    case "effort":
    case "reasoning":
    case "reasoning_effort":
      return "Reasoning";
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

function renderControls(refs: ComposerRefs): void {
  const state = refs.state;
  if (!state) return;

  refs.left.replaceChildren();

  // Context "+" circle: opens a picker (file / folder / selection / problem).
  const contextAdd = element("button", "icon-btn context-add");
  contextAdd.type = "button";
  contextAdd.title = "Добавить контекст";
  contextAdd.setAttribute("aria-label", "Добавить контекст");
  contextAdd.append(icon("plus"));
  contextAdd.addEventListener("click", () => openContextMenu(refs, contextAdd));
  refs.left.append(contextAdd);

  // Mode / agent pills first (value only, no "Mode:" prefix).
  for (const config of state.configOptions) {
    if (config.category === "model") continue;
    const option = config.options.find((item) => item.value === config.currentValue);
    const pill = element("button", "mode-pill");
    pill.type = "button";
    pill.title = config.name;
    const label = element("span", "mode-pill-label");
    label.textContent = option?.name ?? config.currentValue;
    pill.append(label, icon("chevronDown", "pill-chevron"));
    pill.addEventListener("click", () => openConfigMenu(refs, config.id, pill));
    refs.left.append(pill);
  }

  // Model selector after the mode (real display name, not a slug).
  const modelButton = element("button", "model-btn");
  modelButton.type = "button";
  modelButton.title = "Выбрать модель";
  const modelLabel = element("span", "model-btn-name");
  modelLabel.textContent = currentModelLabel(state);
  modelButton.append(modelLabel, icon("chevronDown", "pill-chevron"));
  modelButton.disabled = state.status === "running";
  modelButton.addEventListener("click", () => openModelChooser(refs, modelButton));
  refs.left.append(modelButton);
}

function currentModelLabel(state: WebviewState): string {
  const model = state.models.find((item) => item.modelId === state.currentModelId);
  if (model) return displayModelName(model.name);
  const config = state.configOptions.find((item) => item.category === "model");
  if (config) {
    const parsed = parseModelValue(config.currentValue);
    const name = displayModelName(parsed.base);
    const effort = parsed.params.effort ?? parsed.params.reasoning ?? parsed.params.reasoning_effort;
    return effort !== undefined ? name + " · " + effort : name;
  }
  if (state.currentModelId !== null && state.currentModelId !== "") {
    return displayModelName(state.currentModelId);
  }
  return "Модель";
}

function openContextMenu(refs: ComposerRefs, anchor: HTMLElement): void {
  const items: MenuItem[] = [
    { label: "Файл", icon: "file", onSelect: () => refs.actions?.addContextRequest("file") },
    { label: "Папку", icon: "folder", onSelect: () => refs.actions?.addContextRequest("folder") },
    { label: "Выделение", icon: "code", onSelect: () => refs.actions?.addContextRequest("selection") },
    { label: "Проблему", icon: "warning", onSelect: () => refs.actions?.addContextRequest("problem") },
  ];
  openMenu(items, anchor, { prefer: "above", align: "left" });
}

function openModelChooser(refs: ComposerRefs, anchor: HTMLElement): void {
  const state = refs.state;
  if (!state) return;

  if (state.models.length > 0) {
    openModelPicker(refs, anchor);
    return;
  }

  const modelConfig = state.configOptions.find((config) => config.category === "model");
  if (modelConfig) {
    openParameterizedPicker(refs, modelConfig, anchor);
    return;
  }

  openMenu([{ kind: "note", text: "Нет доступных моделей" }], anchor, {
    prefer: "above",
    align: "left",
  });
}

function openModelPicker(refs: ComposerRefs, anchor: HTMLElement): void {
  const state = refs.state;
  if (!state) return;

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

  const models = state.models;
  const paint = (query: string): void => {
    list.replaceChildren();
    const needle = query.trim().toLowerCase();
    let visible = 0;

    for (const model of models) {
      const haystack = `${model.name} ${model.description ?? ""} ${model.modelId}`.toLowerCase();
      if (needle !== "" && !haystack.includes(needle)) continue;
      visible += 1;

      const active = model.modelId === state.currentModelId;
      const button = element("button", "menu-item");
      button.type = "button";
      button.setAttribute("role", "menuitem");
      if (active) button.classList.add("active");

      const label = element("span", "menu-item-label");
      label.textContent = displayModelName(model.name);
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

    if (visible === 0) {
      const note = element("div", "menu-note");
      note.textContent = models.length === 0 ? "Нет доступных моделей" : "Ничего не найдено";
      list.append(note);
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
  openPopover(box, anchor, { prefer: "above", align: "left" });
  input.focus();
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

  // Parameter controls for the current base (reasoning, thinking, fast, context...).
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
      active: option.value === config.currentValue,
      onSelect: () => refs.actions?.setConfig(refs.chatId, config.id, option.value),
    });
  }
  if (config.options.length === 0) items.push({ kind: "note", text: "Нет вариантов" });

  openMenu(items, anchor, { prefer: "above", align: "left" });
}

function syncChips(refs: ComposerRefs): void {
  const context = refs.context;
  refs.chips.replaceChildren();
  refs.chips.hidden = context.length === 0;

  context.forEach((item, index) => {
    const badge = element("span", "chat-badge");
    badge.title = item.label;
    badge.style.maxWidth = "100%";

    if (item.kind === "image" && item.data !== undefined) {
      const thumb = element("img", "chat-badge-thumb");
      thumb.src = "data:" + (item.mimeType ?? "image/png") + ";base64," + item.data;
      thumb.alt = item.label;
      badge.append(thumb);
    }
    const label = element("span");
    label.textContent = item.label;
    label.style.overflow = "hidden";
    label.style.textOverflow = "ellipsis";
    label.style.whiteSpace = "nowrap";
    label.style.maxWidth = "220px";

    const remove = element("button", "chat-badge-remove");
    remove.type = "button";
    remove.title = "Удалить";
    remove.setAttribute("aria-label", `Удалить ${item.label}`);
    remove.style.display = "inline-flex";
    remove.style.alignItems = "center";
    remove.style.padding = "0";
    remove.style.margin = "0 0 0 2px";
    remove.style.border = "0";
    remove.style.background = "transparent";
    remove.style.color = "inherit";
    remove.style.cursor = "pointer";
    const close = icon("close");
    close.style.width = "10px";
    close.style.height = "10px";
    remove.append(close);

    remove.addEventListener("click", () => {
      refs.actions?.removeContext(refs.chatId, index);
    });

    badge.append(label, remove);
    refs.chips.append(badge);
  });
}

function scheduleDraft(refs: ComposerRefs): void {
  if (refs.draftTimer !== null) window.clearTimeout(refs.draftTimer);
  refs.draftTimer = window.setTimeout(() => {
    refs.draftTimer = null;
    if (refs.chatId !== "") refs.actions?.draft(refs.chatId, refs.textarea.value);
  }, DRAFT_DELAY);
}

function doSend(refs: ComposerRefs): void {
  const text = refs.textarea.value.trim();
  if (refs.chatId === "" || text === "") return;

  if (refs.draftTimer !== null) {
    window.clearTimeout(refs.draftTimer);
    refs.draftTimer = null;
  }

  refs.actions?.send(refs.chatId, text, refs.context);
  refs.textarea.value = "";
  autoGrow(refs.textarea);
  syncSend(refs);
  refs.actions?.draft(refs.chatId, "");
}

function syncSend(refs: ComposerRefs): void {
  const hasText = refs.textarea.value.trim() !== "";
  refs.send.disabled = refs.chatId === "" || !hasText;
  refs.send.dataset.state = hasText ? "ready" : "idle";
  const label = refs.status === "running" ? "В очередь (Enter)" : "Отправить (Enter)";
  refs.send.title = label;
  refs.send.setAttribute("aria-label", label);
  setIcon(refs.sendIcon, "arrowUp");
  refs.stop.hidden = refs.status !== "running";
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

function displayModelName(full: string): string {
  const slash = full.indexOf("/");
  const slug = (slash === -1 ? full : full.slice(slash + 1)).trim();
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

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) node.className = className;
  return node;
}
