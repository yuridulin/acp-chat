// Cursor-style message feed for the webview (ported from Pointer).
// Renders ChatItem protocol items into .chat-* DOM. No vscode imports.

import type {
  ChatItem,
  ContextItem,
  Question,
  QuestionAnswer,
  QuestionField,
  ToolContent,
} from "../src/webview/protocol";
import type { PlanEntry, ToolKind, ToolStatus } from "../src/acp/types";
import { icon, type IconName } from "./icons";
import { hookLinks, renderMarkdown } from "./markdown";

export interface UiActions {
  send(chatId: string, text: string, context: ContextItem[]): void;
  cancel(chatId: string): void;
  newTab(): void;
  closeTab(chatId: string): void;
  selectTab(chatId: string): void;
  renameTab(chatId: string, title: string): void;
  answerQuestion(chatId: string, questionId: string, answer: QuestionAnswer): void;
  setModel(chatId: string, modelId: string): void;
  setConfig(chatId: string, configId: string, value: string): void;
  openFile(path: string, line?: number): void;
  openDiff(path: string, oldText: string, newText: string): void;
  openUrl(url: string): void;
  removeContext(chatId: string, index: number): void;
  addContextRequest(kind: "file" | "folder" | "selection" | "problem"): void;
  dropFiles(chatId: string, paths: string[]): void;
  addImage(chatId: string, data: string, mimeType: string, label: string): void;
  clearQueue(chatId: string): void;
  draft(chatId: string, text: string): void;
  reconnect(chatId: string): void;
  copy(text: string): void;
}

interface OpenState {
  chatId: string;
  open: Set<string>;
}

interface StreamState {
  timer: number;
  token: number;
  text: string;
}

const actionsByContainer = new WeakMap<HTMLElement, UiActions>();
const openStates = new WeakMap<HTMLElement, OpenState>();
const streamStates = new WeakMap<HTMLElement, StreamState>();
const thoughtTimers = new WeakMap<HTMLElement, number>();

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== "") node.className = className;
  return node;
}

function span(className: string, text?: string): HTMLSpanElement {
  const node = element("span", className);
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className: string, label?: string): HTMLButtonElement {
  const node = element("button", className);
  node.type = "button";
  if (label !== undefined) node.textContent = label;
  return node;
}

// ---------------------------------------------------------------- open state

function openState(container: HTMLElement): OpenState {
  const chatId = container.dataset.chatId ?? "";
  const current = openStates.get(container);
  if (current !== undefined && current.chatId === chatId) return current;
  const next: OpenState = { chatId, open: new Set<string>() };
  openStates.set(container, next);
  return next;
}

// ------------------------------------------------------------- markdown glue

function markdownNode(text: string): HTMLElement {
  const node = element("div", "chat-md");
  try {
    node.innerHTML = renderMarkdown(text);
  } catch {
    node.textContent = text;
  }
  return node;
}

function scheduleStreamRender(node: HTMLElement, text: string): void {
  let state = streamStates.get(node);
  if (state === undefined) {
    state = { timer: 0, token: 0, text };
    streamStates.set(node, state);
  }
  state.text = text;
  if (state.timer !== 0) return;
  const token = ++state.token;
  node.dataset.mdToken = String(token);
  state.timer = window.requestAnimationFrame(() => {
    state.timer = 0;
    if (!node.isConnected) return;
    if (state.token !== token || node.dataset.mdToken !== String(token)) return;
    try {
      node.innerHTML = renderMarkdown(state.text);
    } catch {
      node.textContent = state.text;
    }
  });
}

const thoughtStarts = new WeakMap<HTMLElement, number>();

function markThoughtStreaming(details: HTMLElement): void {
  const summary = details.querySelector("summary");
  const label = summary?.lastElementChild;
  if (!(label instanceof HTMLElement)) return;
  if (!thoughtStarts.has(details)) thoughtStarts.set(details, Date.now());
  label.className = "shimmer";
  label.textContent = "Размышляю…";
  const pending = thoughtTimers.get(details);
  if (pending !== undefined) window.clearTimeout(pending);
  // A quiet gap means the thought stream ended; show how long it took.
  const timer = window.setTimeout(() => {
    thoughtTimers.delete(details);
    if (!details.isConnected || label.className !== "shimmer") return;
    const start = thoughtStarts.get(details);
    const secs = start !== undefined ? Math.max(1, Math.round((Date.now() - start) / 1000)) : 0;
    label.className = "thought-done";
    label.textContent = secs > 0 ? `Размышлял: ${secs}с` : "Размышления";
    thoughtStarts.delete(details);
  }, 1400);
  thoughtTimers.set(details, timer);
}

// ------------------------------------------------------------- tool helpers

interface ParsedToolInput {
  command: string;
  task: string;
  pattern: string;
  query: string;
  path: string;
}

function parseToolInput(rawInput: string | undefined): ParsedToolInput | null {
  if (rawInput === undefined) return null;
  const trimmed = rawInput.trim();
  if (trimmed === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const text = (key: string): string => {
    const candidate = record[key];
    return typeof candidate === "string" ? candidate : "";
  };
  return {
    command: text("command"),
    task: text("task"),
    pattern: text("pattern"),
    query: text("query"),
    path: text("path"),
  };
}

function firstLine(value: string): string {
  return value.split(/\r?\n/)[0] ?? value;
}

function toolSummary(item: Extract<ChatItem, { kind: "tool" }>): string {
  const args = parseToolInput(item.rawInput);
  if (args !== null) {
    if (args.command.trim() !== "") return firstLine(args.command.trim()).slice(0, 120);
    if (args.task.trim() !== "") return firstLine(args.task.trim()).slice(0, 120);
    if (args.pattern.trim() !== "") return args.pattern.trim().slice(0, 120);
    if (args.query.trim() !== "") return args.query.trim().slice(0, 120);
    if (args.path.trim() !== "") return args.path.trim();
  }
  const location = item.locations[0];
  if (location !== undefined) {
    return location.line !== undefined ? location.path + ":" + location.line : location.path;
  }
  return item.title;
}

function toolIcon(kind: ToolKind): IconName {
  switch (kind) {
    case "read":
      return "file";
    case "edit":
      return "edit";
    case "delete":
      return "trash";
    case "move":
      return "openFile";
    case "search":
      return "search";
    case "execute":
      return "terminal";
    case "think":
      return "chat";
    case "fetch":
      return "code";
    default:
      return "ellipsis";
  }
}

function toolVerb(kind: ToolKind, running: boolean): string {
  switch (kind) {
    case "read":
      return running ? "Читаю" : "Прочитан";
    case "delete":
      return running ? "Удаляю" : "Удалён";
    case "move":
      return running ? "Перемещаю" : "Перемещён";
    case "search":
      return running ? "Ищу" : "Поиск";
    case "edit":
      return running ? "Правлю" : "Изменён";
    case "execute":
      return running ? "Выполняю" : "Выполнено";
    case "think":
      return running ? "Думаю" : "Размышление";
    case "fetch":
      return running ? "Загружаю" : "Загружено";
    default:
      return running ? "Выполняю" : "Готово";
  }
}

function isCompactKind(kind: ToolKind): boolean {
  return kind === "read" || kind === "search" || kind === "think" || kind === "fetch";
}

function isEditKind(kind: ToolKind): boolean {
  return kind === "edit" || kind === "delete" || kind === "move";
}

function toolStatusValue(status: ToolStatus): "running" | "error" | "done" {
  if (status === "failed") return "error";
  if (status === "completed") return "done";
  return "running";
}

function toolIconNode(kind: ToolKind, compact: boolean): HTMLSpanElement {
  return compact
    ? icon("chevronRight", "chat-tool-chevron")
    : icon(toolIcon(kind));
}

function fillToolState(host: HTMLElement, status: ToolStatus): void {
  host.replaceChildren();
  const value = toolStatusValue(status);
  if (value === "running") {
    host.append(span("chat-tool-dot"));
    host.title = "выполняется";
  } else if (value === "error") {
    host.append(icon("warning"));
    host.title = "ошибка";
  } else {
    host.append(icon("check"));
    host.title = "готово";
  }
}

// ------------------------------------------------------------------ items

export function renderList(container: HTMLElement, items: ChatItem[], actions: UiActions): void {
  actionsByContainer.set(container, actions);
  openState(container);
  container.replaceChildren();

  if (items.length === 0) {
    container.append(emptyHero());
  } else {
    const chatId = container.dataset.chatId ?? "";
    for (const item of items) container.append(createItem(item, chatId, actions, container));
  }

  hookLinks(container, actions);
}

export function appendItem(container: HTMLElement, item: ChatItem, actions: UiActions): void {
  actionsByContainer.set(container, actions);
  container.querySelector(".chat-empty-hero")?.remove();
  const chatId = container.dataset.chatId ?? "";
  container.append(createItem(item, chatId, actions, container));
  hookLinks(container, actions);
}

export function updateItem(container: HTMLElement, item: ChatItem, appendText?: string): void {
  const current = findItem(container, item.id);
  if (current === undefined) {
    const actions = actionsByContainer.get(container);
    if (actions !== undefined) appendItem(container, item, actions);
    return;
  }

  if (
    appendText !== undefined &&
    appendText !== "" &&
    (item.kind === "assistant" || item.kind === "thought")
  ) {
    const body = current.querySelector<HTMLElement>(".chat-md");
    if (body !== null) {
      body.append(document.createTextNode(appendText));
      if (item.kind === "thought") markThoughtStreaming(current);
      scheduleStreamRender(body, item.text);
      return;
    }
  }

  const actions = actionsByContainer.get(container);
  if (actions === undefined) return;
  const chatId = container.dataset.chatId ?? "";
  current.replaceWith(createItem(item, chatId, actions, container));
  hookLinks(container, actions);
}

export function removeItem(container: HTMLElement, id: string): void {
  openState(container).open.delete(id);
  findItem(container, id)?.remove();
}

function findItem(container: HTMLElement, id: string): HTMLElement | undefined {
  for (const child of Array.from(container.children)) {
    if (child instanceof HTMLElement && child.dataset.id === id) return child;
  }
  return undefined;
}

function emptyHero(): HTMLElement {
  const box = element("div", "chat-empty-hero");
  box.append(icon("brand", "chat-empty-logo"));
  const title = element("p", "chat-empty-title");
  title.textContent = "Чем помочь?";
  const sub = element("p", "chat-empty-sub");
  sub.textContent = "Опишите задачу ниже — новый чат создастся автоматически.";
  box.append(title, sub);
  return box;
}

function createItem(
  item: ChatItem,
  chatId: string,
  actions: UiActions,
  container: HTMLElement,
): HTMLElement {
  switch (item.kind) {
    case "user":
      return createUser(item, actions);
    case "assistant":
      return createAssistant(item, actions);
    case "thought":
      return createThought(item);
    case "tool":
      return createTool(item, actions, openState(container).open);
    case "plan":
      return createPlan(item);
    case "question":
      return createQuestion(item.id, item.question, chatId, actions);
    case "notice":
      return createNotice(item);
  }
}

function createUser(
  item: Extract<ChatItem, { kind: "user" }>,
  actions: UiActions,
): HTMLElement {
  const turn = element("div", "chat-human");
  turn.dataset.id = item.id;

  const bubble = element("div", "chat-human-bubble");
  const body = element("div", "chat-human-text");
  body.textContent = item.text;

  const copy = button("icon-btn chat-human-copy");
  copy.title = "Скопировать";
  copy.setAttribute("aria-label", "Скопировать");
  copy.append(icon("copy"));
  copy.addEventListener("click", () => actions.copy(item.text));

  bubble.append(body, copy);

  if (item.context.length > 0) {
    const meta = element("div", "chat-human-meta");
    for (const context of item.context) {
      const badge = span("chat-badge", context.label);
      if (context.path !== undefined) badge.title = context.path;
      meta.append(badge);
    }
    turn.append(meta);
  }
  turn.append(bubble);

  return turn;
}

function createAssistant(
  item: Extract<ChatItem, { kind: "assistant" }>,
  actions: UiActions,
): HTMLElement {
  const wrap = element("div", "chat-assistant");
  wrap.dataset.id = item.id;
  const body = markdownNode(item.text);
  wrap.append(body);

  const turnActions = element("div", "chat-turn-actions");
  const copy = button("icon-btn");
  copy.title = "Скопировать ответ";
  copy.setAttribute("aria-label", "Скопировать ответ");
  copy.append(icon("copy"));
  // Copy reads the live markdown node so streamed text is included.
  copy.addEventListener("click", () => actions.copy(body.textContent ?? ""));
  turnActions.append(copy);
  wrap.append(turnActions);

  return wrap;
}

function createThought(item: Extract<ChatItem, { kind: "thought" }>): HTMLElement {
  const details = element("details", "chat-thought");
  details.dataset.id = item.id;

  const summary = element("summary");
  summary.append(icon("chevronRight", "thought-chevron"), span("", "Размышления"));
  details.append(summary, markdownNode(item.text));
  return details;
}

function createNotice(item: Extract<ChatItem, { kind: "notice" }>): HTMLElement {
  const notice = element("div", "chat-notice");
  notice.dataset.id = item.id;
  notice.dataset.kind = item.level;
  notice.append(icon(item.level === "error" ? "warning" : "chat"));
  const text = span("chat-notice-text", item.text);
  notice.append(text);
  return notice;
}

function createPlan(item: Extract<ChatItem, { kind: "plan" }>): HTMLElement {
  const card = element("div", "chat-tool chat-plan");
  card.dataset.id = item.id;

  const head = element("div", "chat-plan-head");
  head.append(icon("plan"), span("chat-plan-title", "План"));

  const list = element("ul", "plan-list");
  for (const entry of item.entries) list.append(createPlanEntry(entry));

  card.append(head, list);
  return card;
}

function createPlanEntry(entry: PlanEntry): HTMLElement {
  const row = element("li", "plan-entry " + entry.status);
  row.append(icon(entry.status === "completed" ? "check" : "todo", "plan-icon"));
  const text = span("plan-text", entry.content);
  row.append(text);
  return row;
}

// ------------------------------------------------------------------- tools

function createTool(
  item: Extract<ChatItem, { kind: "tool" }>,
  actions: UiActions,
  open: Set<string>,
): HTMLElement {
  const compact = isCompactKind(item.toolKind);
  const edit = isEditKind(item.toolKind);
  const shell = item.toolKind === "execute";

  const classes = ["chat-tool"];
  if (compact) classes.push("chat-tool-compact");
  else if (edit) classes.push("chat-tool-edit");
  else if (shell) classes.push("chat-tool-shell");
  const card = element("div", classes.join(" "));
  card.dataset.id = item.id;
  card.dataset.status = toolStatusValue(item.status);

  const isOpen = open.has(item.id);
  card.dataset.open = String(isOpen);

  const headRow = element("div", "chat-tool-head-row");
  const head = element("button", "chat-tool-head");
  head.type = "button";
  head.setAttribute("aria-expanded", String(isOpen));

  const running = toolStatusValue(item.status) === "running";
  head.append(toolIconNode(item.toolKind, compact));

  const name = span("chat-tool-name", item.toolKind === "other" ? item.title : toolVerb(item.toolKind, running));
  if (running) name.classList.add("shimmer");
  const summary = span("chat-tool-summary", toolSummary(item));
  head.append(name, summary);

  const openBtn = button("icon-btn chat-tool-open");
  openBtn.title = "Открыть файл в редакторе";
  openBtn.setAttribute("aria-label", "Открыть файл");
  openBtn.append(icon("openFile"));
  const location = item.locations[0];
  openBtn.hidden = location === undefined;
  openBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    if (location !== undefined) actions.openFile(location.path, location.line);
  });

  const stateHost = span("chat-tool-state");
  fillToolState(stateHost, item.status);

  headRow.append(head, openBtn, stateHost);

  const body = element("div", "chat-tool-body");
  body.hidden = !isOpen;

  for (const content of item.content) {
    if (content.type === "diff") body.append(createDiffBlock(content, actions));
  }

  for (const entry of item.locations) body.append(createLocationRow(entry, actions));

  const args = element("pre", "chat-tool-args");
  const argsText = item.rawInput ?? "";
  args.innerHTML = highlightJson(argsText);
  args.hidden = argsText === "";

  const out = element("pre", "chat-tool-out");
  const outText = toolOutput(item);
  out.innerHTML = highlightJson(outText);
  out.hidden = outText === "";

  body.append(args, out);

  head.addEventListener("click", () => {
    const next = card.dataset.open !== "true";
    card.dataset.open = String(next);
    head.setAttribute("aria-expanded", String(next));
    body.hidden = !next;
    if (next) open.add(item.id);
    else open.delete(item.id);
  });

  card.append(headRow, body);
  return card;
}

function toolOutput(item: Extract<ChatItem, { kind: "tool" }>): string {
  const parts: string[] = [];
  if (item.rawOutput !== undefined && item.rawOutput !== "") parts.push(item.rawOutput);
  for (const content of item.content) {
    if (content.type !== "text") continue;
    if (content.text === "") continue;
    if (!parts.includes(content.text)) parts.push(content.text);
  }
  return parts.join("\n");
}

function createDiffBlock(
  content: Extract<ToolContent, { type: "diff" }>,
  actions: UiActions,
): HTMLElement {
  const block = element("div", "diff-block");
  const head = element("div", "diff-head");
  head.append(span("diff-path", content.path));
  const open = button("btn btn-sm", "Открыть diff");
  open.addEventListener("click", (event) => {
    event.stopPropagation();
    actions.openDiff(content.path, content.oldText, content.newText);
  });
  head.append(open);
  const rows = element("div", "diff-rows");
  for (const row of diffLines(content.oldText, content.newText)) {
    const line = element("div", "diff-line " + row.type);
    line.append(span("diff-sign", row.type === "add" ? "+" : row.type === "del" ? "-" : " "));
    line.append(span("diff-text", row.text));
    rows.append(line);
  }
  block.append(head, rows);
  return block;
}

interface DiffRow { type: "ctx" | "del" | "add"; text: string }

function diffLines(oldText: string, newText: string): DiffRow[] {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  const n = a.length;
  const m = b.length;
  const out: DiffRow[] = [];
  // Guard against quadratic blowup on huge files: fall back to replace-all.
  if (n * m > 250_000) {
    for (const t of a) out.push({ type: "del", text: t });
    for (const t of b) out.push({ type: "add", text: t });
    return out;
  }
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ type: "ctx", text: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: "del", text: a[i] }); i++; }
    else { out.push({ type: "add", text: b[j] }); j++; }
  }
  while (i < n) out.push({ type: "del", text: a[i++] });
  while (j < m) out.push({ type: "add", text: b[j++] });
  return out;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (c) => (
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"
  ));
}

// Pretty-print + syntax-color JSON; non-JSON falls back to escaped plain text.
function highlightJson(raw: string): string {
  if (raw.trim() === "") return "";
  let text = raw;
  try {
    text = JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return escapeHtml(raw);
  }
  const re = /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g;
  let html = "";
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    html += escapeHtml(text.slice(last, match.index));
    const token = match[0];
    let cls = "j-num";
    if (token[0] === '"') cls = /:\s*$/.test(token) ? "j-key" : "j-str";
    else if (token === "true" || token === "false") cls = "j-bool";
    else if (token === "null") cls = "j-null";
    html += '<span class="' + cls + '">' + escapeHtml(token) + "</span>";
    last = match.index + token.length;
  }
  html += escapeHtml(text.slice(last));
  return html;
}

function createLocationRow(
  location: { path: string; line?: number },
  actions: UiActions,
): HTMLButtonElement {
  const row = button("file-link");
  row.title = "Открыть файл";
  row.textContent =
    location.line !== undefined ? location.path + ":" + location.line : location.path;
  row.addEventListener("click", (event) => {
    event.stopPropagation();
    actions.openFile(location.path, location.line);
  });
  return row;
}

// ---------------------------------------------------------------- questions

function createQuestion(
  itemId: string,
  question: Question,
  chatId: string,
  actions: UiActions,
): HTMLElement {
  const card = element("div", "chat-question");
  card.dataset.id = itemId;

  const head = element("div", "question-head");
  head.append(span("question-title", question.title));
  if (question.resolved === true) head.append(span("question-resolved", "Отвечено"));
  card.append(head);

  if (question.message !== undefined && question.message !== "") {
    const message = element("div", "question-message");
    message.textContent = question.message;
    card.append(message);
  }

  const fields = element("div", "question-fields");
  for (const field of question.fields) fields.append(createField(field));
  card.append(fields);

  if (question.resolved === true) {
    disable(card);
    return card;
  }

  const row = element("div", "question-actions");
  const primary = button(
    "btn btn-primary",
    question.source === "plan" ? "Принять" : "Отправить",
  );
  primary.addEventListener("click", () => {
    finishQuestion(card, head, actions, chatId, question, buildAnswer(card, question));
  });

  const secondary = button("btn", question.source === "plan" ? "Отклонить план" : "Отклонить");
  secondary.addEventListener("click", () => {
    finishQuestion(card, head, actions, chatId, question, { action: "decline" });
  });

  row.append(primary, secondary);
  card.append(row);
  return card;
}

function finishQuestion(
  card: HTMLElement,
  head: HTMLElement,
  actions: UiActions,
  chatId: string,
  question: Question,
  answer: QuestionAnswer,
): void {
  disable(card);
  card.dataset.resolved = "true";
  if (head.querySelector(".question-resolved") === null) {
    head.append(span("question-resolved", "Отвечено"));
  }
  actions.answerQuestion(chatId, question.questionId, answer);
}

function disable(card: HTMLElement): void {
  card
    .querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
      "input, select, textarea, button",
    )
    .forEach((control) => {
      control.disabled = true;
    });
}

function buildAnswer(card: HTMLElement, question: Question): QuestionAnswer {
  const content = collectValues(card, question);
  if (question.source === "plan") return { action: "accept", content: {} };
  const answer: QuestionAnswer = { action: "accept", content };
  if (question.source === "cursor" && typeof content.answer === "string") {
    answer.optionId = content.answer;
  }
  return answer;
}

function collectValues(card: HTMLElement, question: Question): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  const nodes = Array.from(card.querySelectorAll<HTMLElement>("[data-field]"));
  for (const field of question.fields) {
    const matches = nodes.filter((node) => node.dataset.field === field.name);
    if (field.type === "multiselect") {
      content[field.name] = matches
        .filter((node) => (node as HTMLInputElement).checked)
        .map((node) => (node as HTMLInputElement).value);
    } else if (field.type === "boolean") {
      content[field.name] = (matches[0] as HTMLInputElement | undefined)?.checked ?? false;
    } else if (field.type === "number") {
      const raw = (matches[0] as HTMLInputElement | undefined)?.value ?? "";
      if (raw !== "") content[field.name] = Number(raw);
    } else {
      const raw =
        (matches[0] as HTMLInputElement | HTMLSelectElement | undefined)?.value ?? "";
      if (raw !== "") content[field.name] = raw;
    }
  }
  return content;
}

function createField(field: QuestionField): HTMLElement {
  const wrapper = element("div", "field");

  if (field.type !== "select") {
    wrapper.append(span("field-label", field.label));
  }

  if (field.description !== undefined && field.description !== "") {
    wrapper.append(span("field-hint", field.description));
  }

  const options = field.options ?? [];
  switch (field.type) {
    case "select": {
      const hidden = element("input");
      hidden.type = "hidden";
      hidden.dataset.field = field.name;
      const defaultValue =
        typeof field.default === "string" ? field.default : (options[0]?.value ?? "");
      hidden.value = defaultValue;
      const pills = element("div", "field-pills");
      for (const option of options) {
        const pill = button(
          "field-pill" + (option.value === defaultValue ? " active" : ""),
          option.label,
        );
        pill.dataset.value = option.value;
        if (option.description !== undefined) pill.title = option.description;
        pill.addEventListener("click", () => {
          hidden.value = option.value;
          pills.querySelectorAll(".field-pill").forEach((p) => {
            p.classList.toggle("active", p === pill);
          });
        });
        pills.append(pill);
      }
      wrapper.append(hidden, pills);
      break;
    }
    case "multiselect": {
      const defaults = Array.isArray(field.default) ? field.default.map(String) : [];
      const group = element("div", "field-options");
      for (const option of options) {
        const item = element("label", "field-option");
        const box = element("input");
        box.type = "checkbox";
        box.dataset.field = field.name;
        box.value = option.value;
        box.checked = defaults.includes(option.value);
        item.append(box, span("", option.label));
        if (option.description !== undefined) item.title = option.description;
        group.append(item);
      }
      wrapper.append(group);
      break;
    }
    case "boolean": {
      const item = element("label", "field-option");
      const box = element("input");
      box.type = "checkbox";
      box.dataset.field = field.name;
      box.checked = field.default === true;
      item.append(box, span("", "Да"));
      wrapper.append(item);
      break;
    }
    case "number": {
      const input = element("input", "field-control");
      input.type = "number";
      input.dataset.field = field.name;
      if (typeof field.default === "number") input.value = String(field.default);
      wrapper.append(input);
      break;
    }
    default: {
      const input = element("input", "field-control");
      input.type = "text";
      input.dataset.field = field.name;
      if (typeof field.default === "string") input.value = field.default;
      wrapper.append(input);
      break;
    }
  }

  return wrapper;
}
