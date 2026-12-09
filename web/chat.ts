// Cursor-style message feed for the webview.
// Renders ChatItem protocol items into .chat-* DOM. No vscode imports.

import type {
  AssistantTurnStats,
  ChatItem,
  ChatStatus,
  ContextItem,
  PermissionRequest,
  Question,
  QuestionAnswer,
  QuestionField,
  SendMode,
  ToolContent,
} from "../src/webview/protocol";
import type { PlanEntry, ToolKind, ToolStatus } from "../src/acp/types";
import { icon, type IconName } from "./icons";
import { hookLinks, hydrateRich, prefetchRich, renderMarkdown } from "./markdown";
import { formatTokens } from "./usage";

export interface EmptyHeroInfo {
  status: ChatStatus;
  agentName?: string;
}

export interface UiActions {
  send(chatId: string, text: string, context: ContextItem[], mode?: SendMode): void;
  cancel(chatId: string): void;
  newTab(): void;
  closeTab(chatId: string): void;
  selectTab(chatId: string): void;
  renameTab(chatId: string, title: string): void;
  answerQuestion(chatId: string, questionId: string, answer: QuestionAnswer): void;
  answerPermission(chatId: string, permissionId: string, outcome: "selected" | "cancelled", optionId?: string): void;
  setAgent(chatId: string, agentId: string): void;
  setModel(chatId: string, modelId: string): void;
  setConfig(chatId: string, configId: string, value: string): void;
  setMode(chatId: string, modeId: string): void;
  openFile(path: string, line?: number): void;
  openDiff(path: string, oldText: string, newText: string): void;
  openUrl(url: string): void;
  openSettings(): void;
  removeContext(chatId: string, index: number): void;
  addContextRequest(kind: "file" | "folder" | "selection" | "problem" | "git" | "terminal"): void;
  addFileRange(chatId: string, path: string, line: number, endLine: number): void;
  searchFiles(requestId: number, query: string): void;
  dropFiles(chatId: string, paths: string[]): void;
  addImage(chatId: string, data: string, mimeType: string, label: string): void;
  clearQueue(chatId: string): void;
  removeQueue(chatId: string, queueId: string): void;
  steerQueue(chatId: string, queueId: string): void;
  editQueue(chatId: string, queueId: string): void;
  restoreComposer(chatId: string, text: string, context: ContextItem[]): void;
  draft(chatId: string, text: string): void;
  reconnect(chatId: string): void;
  resumeHistory(chatId: string): void;
  copy(text: string): void;
}

type ToolItem = Extract<ChatItem, { kind: "tool" }>;

interface OpenState {
  chatId: string;
  open: Set<string>;
}

interface StreamState {
  timer: number;
  text: string;
  lastRender: number;
  cost: number;
}

const actionsByContainer = new WeakMap<HTMLElement, UiActions>();
const openStates = new WeakMap<HTMLElement, OpenState>();
const streamStates = new WeakMap<HTMLElement, StreamState>();
const thoughtStarts = new WeakMap<HTMLElement, number>();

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

function paintMarkdown(node: HTMLElement, text: string): void {
  try {
    node.innerHTML = renderMarkdown(text);
  } catch {
    node.textContent = text;
  }
  hydrateRich(node);
}

function markdownNode(text: string): HTMLElement {
  const node = element("div", "chat-md");
  paintMarkdown(node, text);
  return node;
}

function renderStreamNow(node: HTMLElement, state: StreamState): void {
  if (state.timer !== 0) {
    window.clearTimeout(state.timer);
    state.timer = 0;
  }
  if (!node.isConnected) return;
  const started = performance.now();
  paintMarkdown(node, state.text);
  state.lastRender = performance.now();
  state.cost = state.lastRender - started;
}

/** Throttled re-render; the interval adapts to render cost so long answers stay smooth. */
function scheduleStreamRender(node: HTMLElement, text: string): void {
  let state = streamStates.get(node);
  if (state === undefined) {
    state = { timer: 0, text, lastRender: 0, cost: 0 };
    streamStates.set(node, state);
  }
  state.text = text;
  prefetchRich(text);
  if (state.timer !== 0) return;
  const interval = Math.min(250, Math.max(32, state.cost * 4));
  const wait = Math.max(0, state.lastRender + interval - performance.now());
  const current = state;
  current.timer = window.setTimeout(() => {
    current.timer = 0;
    renderStreamNow(node, current);
  }, wait);
}

function flushStream(node: HTMLElement): void {
  const state = streamStates.get(node);
  if (state !== undefined && state.timer !== 0) renderStreamNow(node, state);
}

// ------------------------------------------------------------- thoughts

const TURN_META_TICK_MS = 60_000;
let turnMetaTicker: number | null = null;

function relativeAgoMs(ms: number, now = Date.now()): string {
  const mins = Math.max(0, Math.round((now - ms) / 60000));
  if (mins < 1) return "только что";
  if (mins < 60) return `${mins} мин назад`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} ч назад`;
  return `${Math.round(hours / 24)} д назад`;
}

function formatExactClock(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return time;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return `вчера ${time}`;
  return d.toLocaleString("ru-RU", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function ensureTurnMetaTicker(): void {
  if (turnMetaTicker !== null) return;
  turnMetaTicker = window.setInterval(() => refreshAllTurnMetaTimes(), TURN_META_TICK_MS);
}

export function refreshAllTurnMetaTimes(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>(".turn-meta[data-finished-at]").forEach((meta) => {
    updateTurnMetaText(meta);
  });
}

function formatDurationMs(ms: number): string {
  const secs = Math.max(1, Math.round(ms / 1000));
  if (secs < 60) return `${secs} с`;
  const mins = Math.floor(secs / 60);
  const rest = secs % 60;
  return rest > 0 ? `${mins} мин ${rest} с` : `${mins} мин`;
}

function updateTurnMetaText(meta: HTMLElement, now = Date.now()): void {
  const finishedAt = Number(meta.dataset.finishedAt);
  if (!Number.isFinite(finishedAt)) return;
  const parts: string[] = [];
  const exact = formatExactClock(finishedAt, now);
  const rel = relativeAgoMs(finishedAt, now);
  parts.push(rel === "только что" ? exact : `${exact} · ${rel}`);
  const durationMs = Number(meta.dataset.durationMs);
  if (Number.isFinite(durationMs)) parts.push(formatDurationMs(durationMs));
  const tps = Number(meta.dataset.tokensPerSec);
  if (Number.isFinite(tps)) parts.push(`${tps} tok/s`);
  const cache = meta.dataset.cacheHitPct;
  if (cache !== undefined && cache !== "") parts.push(`кэш ${cache}%`);
  meta.textContent = parts.join(" · ");
  meta.title = new Date(finishedAt).toLocaleString("ru-RU");
}

function applyTurnMetaEl(meta: HTMLElement, stats: AssistantTurnStats): void {
  meta.dataset.finishedAt = String(stats.finishedAt);
  if (stats.durationMs !== undefined) meta.dataset.durationMs = String(stats.durationMs);
  else delete meta.dataset.durationMs;
  if (stats.tokensPerSec !== undefined) meta.dataset.tokensPerSec = String(stats.tokensPerSec);
  else delete meta.dataset.tokensPerSec;
  if (stats.cacheHitPct !== undefined) meta.dataset.cacheHitPct = String(stats.cacheHitPct);
  else delete meta.dataset.cacheHitPct;
  updateTurnMetaText(meta);
}

function paintTurnMeta(host: HTMLElement, stats: AssistantTurnStats | undefined): void {
  const actions = host.querySelector<HTMLElement>(".chat-turn-actions") ?? host;
  let meta = actions.querySelector<HTMLElement>(".turn-meta");
  if (!stats) {
    meta?.remove();
    return;
  }
  if (!meta) {
    meta = span("turn-meta");
    actions.append(meta);
  }
  applyTurnMetaEl(meta, stats);
}

function thoughtDuration(details: HTMLElement): string {
  const start = thoughtStarts.get(details);
  if (start === undefined) return "";
  const secs = Math.max(1, Math.round((Date.now() - start) / 1000));
  return `${secs}с`;
}

function finishThought(thought: HTMLElement): void {
  if (thought.dataset.streaming !== "true") return;
  const body = thought.querySelector<HTMLElement>(".chat-md");
  if (body) flushStream(body);
  const wasOpen = thought.dataset.open === "true";
  thought.dataset.streaming = "false";
  const label = thought.querySelector<HTMLElement>(".thought-label");
  const meta = thought.querySelector<HTMLElement>(".thought-time");
  if (label) {
    label.classList.remove("shimmer");
    label.textContent = "Размышления";
  }
  if (meta) meta.textContent = thoughtDuration(thought);
  thoughtStarts.delete(thought);
  if (!wasOpen) animateThought(thought, false);
}

function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Height animation so a tall reasoning block closes instead of jumping. */
function animateThought(thought: HTMLElement, open: boolean): void {
  const body = thought.querySelector<HTMLElement>(".chat-md");
  const head = thought.querySelector<HTMLElement>(".chat-thought-head");
  if (!body) return;
  thought.dataset.open = String(open);
  head?.setAttribute("aria-expanded", String(open));
  if (prefersReducedMotion()) {
    body.style.height = "";
    body.style.transition = "";
    body.style.maxHeight = "";
    return;
  }
  body.style.overflow = "clip";
  body.style.maxHeight = "none";
  const from = body.getBoundingClientRect().height;
  body.style.height = "auto";
  const target = open ? body.scrollHeight : 0;
  body.style.height = `${from}px`;
  void body.offsetHeight;
  body.style.transition = "height 180ms ease-out";
  body.style.height = `${target}px`;
  const done = (): void => {
    body.style.transition = "";
    body.style.height = "";
    body.style.maxHeight = "";
    body.removeEventListener("transitionend", done);
  };
  body.addEventListener("transitionend", done);
}

/** Ends every live "thinking…" indicator (next step started or the run finished). */
function isLiveElement(el: HTMLElement): boolean {
  if (el.dataset.streaming === "true" || el.dataset.status === "running" || el.dataset.live === "true") return true;
  return el.querySelector('[data-streaming="true"], [data-status="running"]') !== null;
}

/** Completed history can skip layout; the live tail stays in normal flow. */
function refreshSettled(container: HTMLElement): void {
  const kids = Array.from(container.children).filter((el): el is HTMLElement => el instanceof HTMLElement);
  let tailStart = kids.length;
  for (let i = kids.length - 1; i >= 0; i--) {
    if (!isLiveElement(kids[i])) break;
    tailStart = i;
  }
  for (let i = 0; i < kids.length; i++) {
    kids[i].classList.toggle("chat-settled", i < tailStart);
  }
}

export function settleStreaming(container: HTMLElement): void {
  container.querySelectorAll<HTMLElement>('.chat-thought[data-streaming="true"]').forEach(finishThought);
  container.querySelectorAll<HTMLElement>('.chat-assistant[data-streaming="true"]').forEach((el) => {
    el.dataset.streaming = "false";
  });
  container.querySelectorAll<HTMLElement>(".chat-md").forEach(flushStream);
  settleExplore(container);
  refreshSettled(container);
}

// ------------------------------------------------- explore groups (reads + searches)

function isExploreItem(item: ChatItem): item is ToolItem {
  return item.kind === "tool" && (item.toolKind === "read" || item.toolKind === "search");
}

function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} ${one}`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} ${few}`;
  return `${n} ${many}`;
}

function createExploreGroup(firstId: string, open: Set<string>, live: boolean): HTMLElement {
  const groupId = "grp:" + firstId;
  const group = element("div", "chat-explore");
  group.dataset.group = groupId;
  group.dataset.live = String(live);
  group.dataset.open = String(open.has(groupId) || (live && !open.has("closed:" + groupId)));

  const head = button("chat-explore-head");
  head.append(span("chat-explore-verb"), span("chat-explore-sum"), icon("chevronRight", "chat-step-chevron"));
  head.addEventListener("click", () => {
    const next = group.dataset.open !== "true";
    group.dataset.open = String(next);
    head.setAttribute("aria-expanded", String(next));
    open.delete(next ? "closed:" + groupId : groupId);
    open.add(next ? groupId : "closed:" + groupId);
  });
  group.append(head, element("div", "chat-explore-body"));
  return group;
}

function refreshExploreGroup(group: HTMLElement): void {
  const body = group.querySelector<HTMLElement>(".chat-explore-body");
  const steps = body ? Array.from(body.children) as HTMLElement[] : [];
  group.dataset.count = String(steps.length);
  const files = new Set<string>();
  let unnamedReads = 0;
  let searches = 0;
  let running = false;
  for (const step of steps) {
    if (step.dataset.status === "running") running = true;
    if (step.dataset.kind === "search") searches++;
    else if (step.dataset.path) files.add(step.dataset.path);
    else unnamedReads++;
  }
  const fileCount = files.size + unnamedReads;
  const parts: string[] = [];
  if (fileCount > 0) parts.push(plural(fileCount, "файл", "файла", "файлов"));
  if (searches > 0) parts.push(plural(searches, "поиск", "поиска", "поисков"));
  const verb = group.querySelector<HTMLElement>(".chat-explore-verb");
  const sum = group.querySelector<HTMLElement>(".chat-explore-sum");
  if (verb) {
    verb.textContent = running ? "Изучаю" : "Изучено";
    verb.classList.toggle("shimmer", running);
  }
  if (sum) sum.textContent = parts.join(", ");
  group.querySelector(".chat-explore-head")?.setAttribute("aria-expanded", String(group.dataset.open === "true"));
}

/** Collapses live explore groups once the agent moves on (unless the user opened them). */
function settleExplore(container: HTMLElement): void {
  const open = openState(container).open;
  container.querySelectorAll<HTMLElement>('.chat-explore[data-live="true"]').forEach((group) => {
    group.dataset.live = "false";
    if (!open.has(group.dataset.group ?? "")) group.dataset.open = "false";
    refreshExploreGroup(group);
  });
}

/** Appends an explore step to the trailing group, or starts a new group. */
function placeExploreStep(container: HTMLElement, step: HTMLElement, itemId: string, live: boolean): void {
  const last = container.lastElementChild;
  let group = last instanceof HTMLElement && last.classList.contains("chat-explore") ? last : null;
  if (group === null) {
    group = createExploreGroup(itemId, openState(container).open, live);
    if (live) group.classList.add("chat-enter");
    container.append(group);
  } else if (live) {
    step.classList.add("chat-enter");
  }
  group.querySelector(".chat-explore-body")?.append(step);
  refreshExploreGroup(group);
}

// ------------------------------------------------------------- tool helpers

type ToolArgs = Record<string, unknown>;

function parseJsonObject(raw: string | undefined): ToolArgs | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed[0] !== "{") return null;
  try {
    const value = JSON.parse(trimmed) as unknown;
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as ToolArgs;
  } catch {
    // not JSON
  }
  return null;
}

function argString(args: ToolArgs | null, ...keys: string[]): string {
  if (args === null) return "";
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

function argNumber(args: ToolArgs | null, ...keys: string[]): number | undefined {
  if (args === null) return undefined;
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function firstLine(value: string): string {
  return value.split(/\r?\n/)[0] ?? value;
}

let workspaceRoots: string[] = [];

export function setWorkspaceRoots(roots: string[] | undefined): void {
  workspaceRoots = (roots ?? []).map((root) => root.toLowerCase());
}

/** File name plus a short directory hint: project-relative inside the workspace, last folders outside it. */
function splitPath(value: string): { name: string; dir: string } {
  let normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  const lower = normalized.toLowerCase();
  const root = workspaceRoots.find((r) => lower.startsWith(r + "/"));
  if (root !== undefined) normalized = normalized.slice(root.length + 1);
  const idx = normalized.lastIndexOf("/");
  if (idx === -1) return { name: normalized, dir: "" };
  const parts = normalized.slice(0, idx).split("/").filter((p) => p !== "");
  const keep = root !== undefined ? 3 : 2;
  const dir = parts.length > keep ? "…/" + parts.slice(-keep).join("/") : parts.join("/");
  return { name: normalized.slice(idx + 1), dir };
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
      return running ? "Выполняю" : "Выполнено";
  }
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

function isEditKind(kind: ToolKind): boolean {
  return kind === "edit" || kind === "delete" || kind === "move";
}

function toolStatusValue(status: ToolStatus): "running" | "error" | "done" {
  if (status === "failed") return "error";
  if (status === "completed") return "done";
  return "running";
}

/** Human-readable tool output: unwraps {"content": "..."}-style JSON envelopes. */
function toolOutput(item: ToolItem): string {
  const parts: string[] = [];
  const raw = item.rawOutput ?? "";
  if (raw.trim() !== "") parts.push(unwrapOutput(raw));
  for (const content of item.content) {
    if (content.type !== "text" || content.text === "") continue;
    if (!parts.includes(content.text) && content.text !== raw) parts.push(content.text);
  }
  return parts.join("\n").trimEnd();
}

const OUTPUT_KEYS = ["content", "text", "output", "stdout", "result", "message", "error"];

function unwrapOutput(raw: string): string {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value.join("\n");
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const texts = OUTPUT_KEYS.map((key) => record[key]).filter(
      (v): v is string => typeof v === "string" && v.trim() !== "",
    );
    const keys = Object.keys(record);
    if (texts.length === 1 && keys.length <= 3) return texts[0];
    if (texts.length > 0 && typeof record.stdout === "string") {
      return [record.stdout, record.stderr].filter((v) => typeof v === "string" && v !== "").join("\n");
    }
  }
  return raw;
}

/** Paths reported by a search: explicit locations first, else path-like output lines. */
function searchResults(item: ToolItem): { path: string; line?: number }[] {
  if (item.locations.length > 0) return item.locations;
  const out: { path: string; line?: number }[] = [];
  const collect = (value: unknown): void => {
    if (out.length >= 200) return;
    if (typeof value === "string") {
      if (/^[\w.~:\\/-][^\n]*\.[\w]{1,8}(:\d+)?$/.test(value) && /[\\/]/.test(value)) {
        const m = /^(.*?):(\d+)$/.exec(value);
        out.push(m ? { path: m[1], line: Number(m[2]) } : { path: value });
      }
    } else if (Array.isArray(value)) {
      for (const v of value) collect(v);
    } else if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      if (typeof record.path === "string") {
        out.push({ path: record.path, line: typeof record.line === "number" ? record.line : undefined });
        return;
      }
      for (const v of Object.values(record)) collect(v);
    }
  };
  const raw = item.rawOutput ?? "";
  try {
    collect(JSON.parse(raw) as unknown);
  } catch {
    for (const line of raw.split(/\r?\n/)) collect(line.trim());
  }
  return out;
}

function searchCount(item: ToolItem, found: number): number | null {
  if (found > 0) return found;
  const output = parseJsonObject(item.rawOutput);
  if (output !== null) {
    for (const key of ["totalFiles", "totalMatches", "total", "count", "numFiles", "matches"]) {
      const value = output[key];
      if (typeof value === "number") return value;
    }
  }
  return null;
}

// ------------------------------------------------------------------ items

export function renderList(
  container: HTMLElement,
  items: ChatItem[],
  actions: UiActions,
  heroInfo?: EmptyHeroInfo,
): void {
  ensureTurnMetaTicker();
  actionsByContainer.set(container, actions);
  openState(container);
  container.replaceChildren();

  if (items.length === 0) {
    container.append(emptyHero(heroInfo));
  } else {
    const chatId = container.dataset.chatId ?? "";
    for (const item of items) {
      const node = createItem(item, chatId, actions, container, false);
      if (isExploreItem(item)) placeExploreStep(container, node, item.id, false);
      else container.append(node);
    }
  }

  hookLinks(container, actions);
  refreshSettled(container);
}

export function appendItem(container: HTMLElement, item: ChatItem, actions: UiActions): void {
  ensureTurnMetaTicker();
  actionsByContainer.set(container, actions);
  container.querySelector(".chat-empty-hero")?.remove();
  const chatId = container.dataset.chatId ?? "";
  const node = createItem(item, chatId, actions, container, true);
  if (isExploreItem(item)) {
    // Reads/searches end a thought but keep the current explore group open.
    container.querySelectorAll<HTMLElement>('.chat-thought[data-streaming="true"]').forEach(finishThought);
    placeExploreStep(container, node, item.id, true);
  } else {
    // A new step means any in-flight thought or exploration is over.
    if (item.kind !== "thought") settleStreaming(container);
    node.classList.add("chat-enter");
    container.append(node);
  }
  hookLinks(container, actions);
  refreshSettled(container);
}

export function updateItem(container: HTMLElement, item: ChatItem, appendText?: string): void {
  const current = findItem(container, item.id);
  if (current === undefined) {
    const actions = actionsByContainer.get(container);
    if (actions !== undefined) appendItem(container, item, actions);
    return;
  }

  if (item.kind === "tool" && patchTool(current, item)) {
    refreshSettled(container);
    return;
  }

  if (item.kind === "assistant" && item.stats !== undefined) {
    paintTurnMeta(current, item.stats);
  }

  if (appendText !== undefined && (item.kind === "assistant" || item.kind === "thought")) {
    const body = current.querySelector<HTMLElement>(".chat-md");
    if (body !== null) {
      if (item.kind === "assistant") current.dataset.streaming = "true";
      if (item.kind === "thought" && current.dataset.streaming !== "true") {
        current.dataset.streaming = "true";
        if (!thoughtStarts.has(current)) thoughtStarts.set(current, Date.now());
        const label = current.querySelector<HTMLElement>(".thought-label");
        if (label) {
          label.classList.add("shimmer");
          label.textContent = "Размышляю…";
        }
      }
      scheduleStreamRender(body, item.text);
      refreshSettled(container);
      return;
    }
  }

  const actions = actionsByContainer.get(container);
  if (actions === undefined) return;
  const chatId = container.dataset.chatId ?? "";
  const next = createItem(item, chatId, actions, container, false);
  current.replaceWith(next);
  const group = next.closest<HTMLElement>(".chat-explore");
  if (group !== null) refreshExploreGroup(group);
  hookLinks(container, actions);
  refreshSettled(container);
}

export function removeItem(container: HTMLElement, id: string): void {
  openState(container).open.delete(id);
  const node = findItem(container, id);
  if (node === undefined) return;
  const group = node.closest<HTMLElement>(".chat-explore");
  node.remove();
  if (group !== null) {
    if (group.querySelector(".chat-explore-body")?.childElementCount === 0) group.remove();
    else refreshExploreGroup(group);
  }
  refreshSettled(container);
}

function findItem(container: HTMLElement, id: string): HTMLElement | undefined {
  const children = container.children;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (!(child instanceof HTMLElement)) continue;
    if (child.dataset.id === id) return child;
    if (child.classList.contains("chat-explore")) {
      const nested = child.querySelector<HTMLElement>(`.chat-explore-body > [data-id="${CSS.escape(id)}"]`);
      if (nested !== null) return nested;
    }
  }
  return undefined;
}

function emptyHero(info?: EmptyHeroInfo): HTMLElement {
  const box = element("div", "chat-empty-hero");
  if (info?.status === "starting") {
    const spin = element("span", "chat-spinner chat-spinner-lg");
    const title = element("p", "chat-empty-title shimmer");
    title.textContent = info.agentName ? `Подключение к ${info.agentName}…` : "Подключение к агенту…";
    const sub = element("p", "chat-empty-sub");
    sub.textContent = "Инициализация сессии и загрузка моделей";
    box.append(spin, title, sub);
    return box;
  }
  box.append(icon("brand", "chat-empty-logo"));
  const title = element("p", "chat-empty-title");
  title.textContent = "Чем помочь?";
  const sub = element("p", "chat-empty-sub");
  sub.textContent = "Опишите задачу ниже или добавьте файл через @";
  box.append(title, sub);
  return box;
}

function shortContextName(label: string): string {
  const normalized = label.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? label : normalized.slice(idx + 1) || label;
}

function createItem(
  item: ChatItem,
  chatId: string,
  actions: UiActions,
  container: HTMLElement,
  live: boolean,
): HTMLElement {
  switch (item.kind) {
    case "user":
      return createUser(item, chatId, actions);
    case "assistant":
      return createAssistant(item, actions, live);
    case "thought":
      return createThought(item, live);
    case "tool":
      return createTool(item, actions, openState(container).open);
    case "plan":
      return createPlan(item);
    case "question":
      return createQuestion(item.id, item.question, chatId, actions);
    case "permission":
      return createPermission(item.id, item.permission, chatId, actions);
    case "notice":
      return createNotice(item);
    case "compaction":
      return createCompaction(item);
  }
}

function createUser(
  item: Extract<ChatItem, { kind: "user" }>,
  chatId: string,
  actions: UiActions,
): HTMLElement {
  const turn = element("div", "chat-human");
  turn.dataset.id = item.id;

  const bubble = element("div", "chat-human-bubble");

  const context = item.context ?? [];
  if (context.length > 0) {
    const images = context.filter((c) => c.kind === "image" && c.data !== undefined);
    const others = context.filter((c) => !(c.kind === "image" && c.data !== undefined));

    if (images.length > 0) {
      const thumbs = element("div", "chat-human-thumbs");
      for (const img of images) {
        const thumb = element("img", "chat-img-thumb");
        thumb.src = "data:" + (img.mimeType ?? "image/png") + ";base64," + (img.data ?? "");
        thumb.alt = img.label;
        thumb.title = img.label;
        thumbs.append(thumb);
      }
      bubble.append(thumbs);
    }

    if (others.length > 0) {
      const chips = element("div", "chat-human-chips");
      for (const ctx of others) {
        const badge = element("span", "chat-badge" + (ctx.path ? " clickable" : ""));
        badge.append(icon(contextIcon(ctx.kind), "chat-badge-icon"), span("chat-badge-label", shortContextName(ctx.label)));
        badge.title = ctx.path ?? ctx.label;
        if (ctx.path) {
          badge.addEventListener("click", () => actions.openFile(ctx.path!, ctx.line));
        }
        chips.append(badge);
      }
      bubble.append(chips);
    }
  }

  const row = element("div", "chat-human-row");
  const body = element("div", "chat-human-text");
  body.textContent = item.text;

  const copy = button("icon-btn chat-human-copy");
  copy.title = "Скопировать";
  copy.setAttribute("aria-label", "Скопировать");
  copy.append(icon("copy"));
  copy.addEventListener("click", () => actions.copy(item.text));

  const edit = button("icon-btn chat-human-edit");
  edit.title = "Изменить";
  edit.setAttribute("aria-label", "Изменить");
  edit.append(icon("edit"));
  edit.addEventListener("click", () => actions.restoreComposer(chatId, item.text, context));

  row.append(body, edit, copy);
  bubble.append(row);
  turn.append(bubble);

  return turn;
}

function createAssistant(
  item: Extract<ChatItem, { kind: "assistant" }>,
  actions: UiActions,
  streaming: boolean,
): HTMLElement {
  const wrap = element("div", "chat-assistant");
  wrap.dataset.id = item.id;
  wrap.dataset.streaming = String(streaming);
  const body = markdownNode(item.text);
  wrap.append(body);

  const turnActions = element("div", "chat-turn-actions");
  const copy = button("icon-btn");
  copy.title = "Скопировать ответ";
  copy.setAttribute("aria-label", "Скопировать ответ");
  copy.append(icon("copy"));
  copy.addEventListener("click", () => {
    flushStream(body);
    actions.copy(item.text);
  });
  turnActions.append(copy);
  if (item.stats) {
    const meta = span("turn-meta");
    applyTurnMetaEl(meta, item.stats);
    turnActions.append(meta);
  }
  wrap.append(turnActions);

  return wrap;
}

function createThought(item: Extract<ChatItem, { kind: "thought" }>, live: boolean): HTMLElement {
  const wrap = element("div", "chat-thought");
  wrap.dataset.id = item.id;
  wrap.dataset.open = "false";
  wrap.dataset.streaming = String(live);
  if (live) thoughtStarts.set(wrap, Date.now());

  const head = button("chat-thought-head");
  head.setAttribute("aria-expanded", "false");
  const label = span(live ? "thought-label shimmer" : "thought-label", live ? "Размышляю…" : "Размышления");
  head.append(label, span("thought-time", ""), icon("chevronRight", "thought-chevron"));
  head.addEventListener("click", () => {
    animateThought(wrap, wrap.dataset.open !== "true");
  });

  const body = markdownNode(item.text);
  wrap.append(head, body);
  return wrap;
}

function createNotice(item: Extract<ChatItem, { kind: "notice" }>): HTMLElement {
  const notice = element("div", "chat-notice");
  notice.dataset.id = item.id;
  notice.dataset.kind = item.level;
  if (item.level === "error") notice.append(icon("warning"));
  const text = span("chat-notice-text", item.text);
  notice.append(text);
  return notice;
}

function createCompaction(item: Extract<ChatItem, { kind: "compaction" }>): HTMLElement {
  const wrap = element("div", "chat-compaction");
  wrap.dataset.id = item.id;
  wrap.dataset.status = item.status;
  wrap.dataset.open = "false";

  let text: string;
  if (item.status === "running") text = "Сжимаю контекст…";
  else if (item.status === "failed") text = item.error ? `Не удалось сжать контекст: ${item.error}` : "Не удалось сжать контекст";
  else text = "Контекст сжат";
  const sizes =
    item.status === "done" && item.before !== undefined && item.after !== undefined
      ? ` · ${formatTokens(item.before)} → ${formatTokens(item.after)}`
      : "";

  const head = button("chat-compaction-head");
  head.append(span(item.status === "running" ? "compaction-label shimmer" : "compaction-label", text + sizes));
  wrap.append(head);
  if (item.summary) {
    head.append(icon("chevronRight", "compaction-chevron"));
    head.setAttribute("aria-expanded", "false");
    head.title = "Показать сводку";
    head.addEventListener("click", () => {
      const next = wrap.dataset.open !== "true";
      wrap.dataset.open = String(next);
      head.setAttribute("aria-expanded", String(next));
    });
    wrap.append(markdownNode(item.summary));
  } else {
    head.disabled = true;
  }
  return wrap;
}

function createPlan(item: Extract<ChatItem, { kind: "plan" }>): HTMLElement {
  const card = element("div", "chat-plan-card");
  card.dataset.id = item.id;

  const doneCount = item.entries.filter((e) => e.status === "completed").length;

  const head = element("div", "chat-plan-head");
  head.append(
    icon("plan", "chat-plan-icon"),
    span("chat-plan-title", "План"),
    span("chat-plan-count", `${doneCount}/${item.entries.length}`),
  );

  const list = element("ul", "plan-list");
  for (const entry of item.entries) list.append(createPlanEntry(entry));

  card.append(head, list);
  return card;
}

function createPlanEntry(entry: PlanEntry): HTMLElement {
  const row = element("li", "plan-entry " + entry.status);
  const iconName: IconName =
    entry.status === "completed"
      ? "checkCircle"
      : entry.status === "in_progress"
        ? "circleProgress"
        : "circle";
  row.append(icon(iconName, "plan-icon"));
  row.append(span("plan-text", entry.content));
  return row;
}

// ------------------------------------------------------------------- tools

function isHostBashTool(item: ToolItem): boolean {
  return /\bhost_bash\b/i.test(item.title);
}

function toolShape(item: ToolItem): string {
  const running = toolStatusValue(item.status) === "running";
  if (item.toolKind === "execute" || isHostBashTool(item)) {
    return "shell:" + (toolOutput(item) === "" ? "empty" : "out");
  }
  if (isEditKind(item.toolKind)) {
    return item.content.some((c) => c.type === "diff") ? "edit:diff" : "edit:plain";
  }
  if (item.toolKind === "read") return "read";
  if (item.toolKind === "search") return "search:" + (running ? "run" : "done");
  const hasBody =
    (item.rawInput ?? "").trim() !== "" && item.rawInput?.trim() !== "{}" ||
    toolOutput(item) !== "" ||
    item.content.some((c) => c.type === "diff") ||
    item.locations.length > 0;
  return "step:" + (hasBody ? "body" : "line");
}

/** Status and output stay on the existing card. A new shape (first diff, first shell output) rebuilds. */
function patchTool(current: HTMLElement, item: ToolItem): boolean {
  const shape = toolShape(item);
  if (current.dataset.shape !== shape) return false;
  const status = toolStatusValue(item.status);
  current.dataset.status = status;
  const running = status === "running";
  const verb = current.querySelector<HTMLElement>(".chat-step-verb, .chat-edit-verb");
  if (verb && item.toolKind !== "other") {
    verb.textContent = toolVerb(item.toolKind, running);
    verb.classList.toggle("shimmer", running);
  }
  const preview = current.querySelector<HTMLElement>(".chat-shell-out");
  if (preview) {
    const out = toolOutput(item);
    preview.textContent = out;
    preview.hidden = out === "";
    if (running && current.dataset.open !== "true") preview.scrollTop = preview.scrollHeight;
  }
  const state = current.querySelector<HTMLElement>(".chat-card-state");
  if (state) {
    state.replaceChildren();
    if (running) state.append(element("span", "chat-spinner"));
    else if (status === "error") state.append(icon("warning", "chat-card-err"));
  }
  const row = current.querySelector<HTMLElement>(":scope > .chat-step-row, :scope > .chat-card-head-row");
  const existingErr = row?.querySelector<HTMLElement>(":scope > .chat-step-err");
  if (status === "error" && !existingErr && !state && row) row.append(errorMark(item));
  if (status !== "error" && existingErr) existingErr.remove();
  if (shape === "edit:diff") {
    const stats = current.querySelector<HTMLElement>(".diff-stats");
    let added = 0;
    let removed = 0;
    for (const content of item.content) {
      if (content.type !== "diff") continue;
      for (const rowLine of diffLines(content.oldText, content.newText)) {
        if (rowLine.type === "add") added++;
        else if (rowLine.type === "del") removed++;
      }
    }
    if (stats) {
      stats.replaceChildren();
      if (added > 0) stats.append(span("diff-stat-add", `+${added}`));
      if (removed > 0) stats.append(span("diff-stat-del", `-${removed}`));
    }
  }
  return true;
}

function createTool(item: ToolItem, actions: UiActions, open: Set<string>): HTMLElement {
  const node =
    item.toolKind === "execute" || isHostBashTool(item)
      ? createShellTool(item, open)
      : isEditKind(item.toolKind)
        ? createEditTool(item, actions, open)
        : item.toolKind === "read"
          ? createReadTool(item, actions)
          : item.toolKind === "search"
            ? createSearchTool(item, actions, open)
            : createStepTool(item, actions, open);
  node.dataset.shape = toolShape(item);
  return node;
}

function stepShell(item: ToolItem): { wrap: HTMLElement; row: HTMLElement; status: "running" | "error" | "done" } {
  const status = toolStatusValue(item.status);
  const wrap = element("div", "chat-step");
  wrap.dataset.id = item.id;
  wrap.dataset.kind = item.toolKind;
  wrap.dataset.status = status;
  const row = element("div", "chat-step-row");
  wrap.append(row);
  return { wrap, row, status };
}

function errorMark(item: ToolItem): HTMLElement {
  const err = icon("warning", "chat-step-err");
  const out = toolOutput(item);
  err.title = out !== "" ? firstLine(out).slice(0, 300) : "Ошибка";
  return err;
}

/** Makes a step row expandable; the body is built lazily on first open. */
function makeExpandable(
  wrap: HTMLElement,
  head: HTMLButtonElement,
  id: string,
  open: Set<string>,
  build: () => HTMLElement,
): void {
  head.classList.add("expandable");
  head.append(icon("chevronRight", "chat-step-chevron"));
  let body: HTMLElement | null = null;
  const apply = (next: boolean): void => {
    wrap.dataset.open = String(next);
    head.setAttribute("aria-expanded", String(next));
    if (next && body === null) {
      body = build();
      wrap.append(body);
    }
    if (body !== null) body.hidden = !next;
  };
  apply(open.has(id));
  head.addEventListener("click", () => {
    const next = wrap.dataset.open !== "true";
    if (next) open.add(id);
    else open.delete(id);
    apply(next);
  });
}

/** Read: a single quiet line pointing at the file. Click opens it; nothing expands. */
function createReadTool(item: ToolItem, actions: UiActions): HTMLElement {
  const { wrap, row, status } = stepShell(item);
  const running = status === "running";
  const args = parseJsonObject(item.rawInput);
  const location = item.locations[0];
  const target = location?.path ?? argString(args, "path", "file_path", "filePath", "file", "target_file");
  const offset = argNumber(args, "offset", "start_line", "startLine", "line");
  const limit = argNumber(args, "limit", "lines");
  const line = location?.line ?? offset;

  const head = button("chat-step-head");
  const verb = span("chat-step-verb", toolVerb("read", running));
  if (running) verb.classList.add("shimmer");
  head.append(verb);

  if (target !== "") {
    wrap.dataset.path = target.replace(/\\/g, "/");
    const { name, dir } = splitPath(target);
    const file = span("chat-file-ref");
    file.append(icon("file", "chat-file-icon"), span("chat-file-name", name));
    if (offset !== undefined && limit !== undefined) file.append(span("chat-file-range", `L${offset}–${offset + limit}`));
    else if (line !== undefined) file.append(span("chat-file-range", `L${line}`));
    if (dir !== "") file.append(span("chat-file-dir", dir));
    head.append(file);
    head.title = target;
    head.classList.add("linky");
    head.addEventListener("click", () => actions.openFile(target, line));
  } else {
    head.append(span("chat-step-detail", item.title));
  }
  row.append(head);
  if (status === "error") row.append(errorMark(item));
  return wrap;
}

function createSearchTool(item: ToolItem, actions: UiActions, open: Set<string>): HTMLElement {
  const { wrap, row, status } = stepShell(item);
  const running = status === "running";
  const args = parseJsonObject(item.rawInput);
  const query = argString(args, "pattern", "query", "regex", "glob", "glob_pattern", "search", "q") || item.title;
  const scope = argString(args, "path", "target_directory", "directory", "dir", "cwd");

  const head = button("chat-step-head");
  const verb = span("chat-step-verb", toolVerb("search", running));
  if (running) verb.classList.add("shimmer");
  head.append(verb, span("chat-step-query", firstLine(query).slice(0, 140)));
  if (scope !== "") head.append(span("chat-step-detail", "в " + splitPath(scope).name));

  const results = running ? [] : searchResults(item);
  const count = running ? null : searchCount(item, results.length);
  if (count !== null) {
    head.append(span("chat-step-count", count === 0 ? "ничего" : plural(count, "результат", "результата", "результатов")));
  }
  row.append(head);
  if (status === "error") row.append(errorMark(item));

  const output = toolOutput(item);
  if (!running && (results.length > 0 || (count === null && output !== ""))) {
    makeExpandable(wrap, head, item.id, open, () => {
      const body = element("div", "chat-step-body");
      if (results.length > 0) body.append(fileList(results, actions));
      else body.append(outputBlock(output));
      return body;
    });
  }
  return wrap;
}

function fileList(files: { path: string; line?: number }[], actions: UiActions): HTMLElement {
  const list = element("div", "chat-file-list");
  const shown = files.slice(0, 60);
  for (const file of shown) {
    const { name, dir } = splitPath(file.path);
    const rowBtn = button("chat-file-row");
    rowBtn.title = file.path;
    rowBtn.append(icon("file", "chat-file-icon"), span("chat-file-name", name));
    if (file.line !== undefined) rowBtn.append(span("chat-file-range", `L${file.line}`));
    if (dir !== "") rowBtn.append(span("chat-file-dir", dir));
    rowBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      actions.openFile(file.path, file.line);
    });
    list.append(rowBtn);
  }
  if (files.length > shown.length) {
    list.append(span("chat-file-more", `… и ещё ${files.length - shown.length}`));
  }
  return list;
}

/** Generic tool (MCP, fetch, think, other): one line, details as a key/value sheet. */
function createStepTool(item: ToolItem, actions: UiActions, open: Set<string>): HTMLElement {
  const { wrap, row, status } = stepShell(item);
  const running = status === "running";
  const args = parseJsonObject(item.rawInput);
  const verbText = item.toolKind === "other" ? item.title : toolVerb(item.toolKind, running);
  const summary =
    argString(args, "url", "task", "description", "prompt", "query", "command", "path", "name") ||
    (item.toolKind === "other" ? "" : item.title);

  const head = button("chat-step-head");
  const verb = span("chat-step-verb", verbText);
  if (running) verb.classList.add("shimmer");
  head.append(verb);
  if (summary !== "" && summary !== verbText) head.append(span("chat-step-detail", firstLine(summary).slice(0, 160)));
  row.append(head);
  if (status === "error") row.append(errorMark(item));

  const output = toolOutput(item);
  const hasArgs = (item.rawInput ?? "").trim() !== "" && item.rawInput?.trim() !== "{}";
  const diffs = item.content.filter((c): c is Extract<ToolContent, { type: "diff" }> => c.type === "diff");
  if (hasArgs || output !== "" || diffs.length > 0 || item.locations.length > 0) {
    makeExpandable(wrap, head, item.id, open, () => {
      const body = element("div", "chat-step-body");
      if (hasArgs) body.append(argsSheet(item.rawInput ?? ""));
      for (const diff of diffs) body.append(diffView(diff, actions, true));
      if (item.locations.length > 0) body.append(fileList(item.locations, actions));
      if (output !== "") body.append(outputBlock(output, hasArgs ? "Результат" : undefined));
      return body;
    });
  }
  return wrap;
}

function argsSheet(raw: string): HTMLElement {
  const args = parseJsonObject(raw);
  if (args === null) return outputBlock(raw, "Параметры");
  const sheet = element("div", "chat-kv");
  for (const [key, value] of Object.entries(args)) {
    const keyEl = span("chat-kv-key", key);
    let valueEl: HTMLElement;
    if (typeof value === "string") {
      valueEl = element(value.includes("\n") || value.length > 160 ? "pre" : "span", "chat-kv-val");
      valueEl.textContent = value;
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      valueEl = span("chat-kv-val chat-kv-lit", String(value));
    } else {
      valueEl = element("pre", "chat-kv-val chat-kv-json");
      valueEl.innerHTML = highlightJson(JSON.stringify(value));
    }
    sheet.append(keyEl, valueEl);
  }
  return sheet;
}

function outputBlock(text: string, label?: string): HTMLElement {
  const box = element("div", "chat-out");
  if (label !== undefined) box.append(span("chat-out-label", label));
  const pre = element("pre", "chat-out-text");
  const trimmed = text.length > 20000 ? text.slice(0, 20000) + "\n…" : text;
  if (/^\s*[[{]/.test(trimmed)) pre.innerHTML = highlightJson(trimmed);
  else pre.textContent = trimmed;
  box.append(pre);
  return box;
}

/** Terminal card: command line + live output preview. */
function createShellTool(item: ToolItem, open: Set<string>): HTMLElement {
  const status = toolStatusValue(item.status);
  const running = status === "running";
  const isOpen = open.has(item.id);
  const args = parseJsonObject(item.rawInput);
  const nested =
    args && typeof args.args === "object" && args.args !== null && !Array.isArray(args.args)
      ? (args.args as Record<string, unknown>)
      : null;
  const cmd =
    argString(args, "command", "cmd", "script") ||
    argString(nested, "command", "cmd", "script");
  const isHost = isHostBashTool(item);
  const outText = toolOutput(item);

  const card = element("div", "chat-card chat-shell-card");
  card.dataset.id = item.id;
  card.dataset.status = status;
  card.dataset.open = String(isOpen);

  const head = button("chat-card-head");
  head.setAttribute("aria-expanded", String(isOpen));
  head.append(icon("terminal", "chat-card-icon"));

  if (cmd !== "") {
    const line = span("chat-shell-cmd");
    line.append(span("chat-shell-prompt", isHost ? "host $" : "$"), span("chat-shell-text", firstLine(cmd)));
    if (cmd.includes("\n")) line.append(span("chat-shell-more", "…"));
    line.title = cmd;
    head.append(line);
  } else {
    head.append(span("chat-card-title", item.title || toolVerb("execute", running)));
  }

  const state = element("span", "chat-card-state");
  if (running) state.append(element("span", "chat-spinner"));
  else if (status === "error") state.append(icon("warning", "chat-card-err"));
  head.append(state);
  card.append(head);

  const preview = element("pre", "chat-shell-out");
  preview.textContent = outText;
  preview.hidden = outText === "";
  if (isOpen) preview.classList.add("expanded");
  card.append(preview);
  if (!isOpen && running) {
    requestAnimationFrame(() => {
      preview.scrollTop = preview.scrollHeight;
    });
  }

  if (outText !== "") {
    head.addEventListener("click", () => {
      const next = card.dataset.open !== "true";
      card.dataset.open = String(next);
      head.setAttribute("aria-expanded", String(next));
      preview.classList.toggle("expanded", next);
      if (next) open.add(item.id);
      else open.delete(item.id);
    });
  } else {
    head.classList.add("static");
  }

  return card;
}

/** Edit/diff card: filename + +N -M + compact hunks. */
function createEditTool(item: ToolItem, actions: UiActions, open: Set<string>): HTMLElement {
  const status = toolStatusValue(item.status);
  const running = status === "running";
  const diffs = item.content.filter((c): c is Extract<ToolContent, { type: "diff" }> => c.type === "diff");
  const firstDiff = diffs[0];
  const location = item.locations[0];
  const args = parseJsonObject(item.rawInput);
  const targetPath = firstDiff?.path ?? location?.path ?? argString(args, "path", "file_path", "filePath", "target_file");
  const { name, dir } = splitPath(targetPath);

  let added = 0;
  let removed = 0;
  const computed = diffs.map((d) => {
    const rows = diffLines(d.oldText, d.newText);
    for (const r of rows) {
      if (r.type === "add") added++;
      else if (r.type === "del") removed++;
    }
    return { diff: d, rows };
  });

  const hasDiff = computed.length > 0;
  const isOpen = hasDiff && !open.has("collapsed:" + item.id);

  const card = element("div", "chat-card chat-edit-card");
  card.dataset.id = item.id;
  card.dataset.status = status;
  card.dataset.open = String(isOpen);

  const headRow = element("div", "chat-card-head-row");
  const head = button("chat-card-head");
  head.setAttribute("aria-expanded", String(isOpen));
  head.append(icon(item.toolKind === "delete" ? "trash" : "fileCode", "chat-card-icon"));

  const verbEl = span("chat-edit-verb", toolVerb(item.toolKind, running));
  if (running) verbEl.classList.add("shimmer");
  head.append(verbEl);
  if (targetPath !== "") {
    const fileEl = span("chat-card-title", name);
    fileEl.title = targetPath;
    head.append(fileEl);
    if (dir !== "") head.append(span("chat-card-sub", dir));
  } else {
    head.append(span("chat-card-title", item.title));
  }

  if (added > 0 || removed > 0) {
    const stats = element("span", "diff-stats");
    if (added > 0) stats.append(span("diff-stat-add", `+${added}`));
    if (removed > 0) stats.append(span("diff-stat-del", `-${removed}`));
    head.append(stats);
  }
  headRow.append(head);

  if (firstDiff !== undefined) {
    const openDiffBtn = button("chat-card-action", "Diff");
    openDiffBtn.title = "Открыть diff в редакторе";
    openDiffBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      actions.openDiff(firstDiff.path, firstDiff.oldText, firstDiff.newText);
    });
    headRow.append(openDiffBtn);
  }
  if (targetPath !== "") {
    const openFileBtn = button("icon-btn chat-card-open");
    openFileBtn.title = "Открыть файл";
    openFileBtn.append(icon("openFile"));
    openFileBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      actions.openFile(targetPath, location?.line);
    });
    headRow.append(openFileBtn);
  }
  if (status === "error") headRow.append(errorMark(item));
  card.append(headRow);

  if (hasDiff) {
    const body = element("div", "chat-card-body");
    body.hidden = !isOpen;
    for (const { diff, rows } of computed) {
      if (computed.length > 1) {
        const subHead = element("div", "diff-subhead");
        subHead.append(span("diff-path", splitPath(diff.path).name));
        body.append(subHead);
      }
      body.append(diffRows(rows));
    }
    card.append(body);
    head.addEventListener("click", () => {
      const next = card.dataset.open !== "true";
      card.dataset.open = String(next);
      head.setAttribute("aria-expanded", String(next));
      body.hidden = !next;
      if (next) open.delete("collapsed:" + item.id);
      else open.add("collapsed:" + item.id);
    });
  } else {
    const output = toolOutput(item);
    if (output !== "" && status === "error") {
      const body = element("div", "chat-card-body");
      body.append(outputBlock(output));
      card.append(body);
    }
    if (targetPath !== "") head.addEventListener("click", () => actions.openFile(targetPath, location?.line));
    else head.classList.add("static");
  }

  return card;
}

function diffView(
  content: Extract<ToolContent, { type: "diff" }>,
  actions: UiActions,
  withHead: boolean,
): HTMLElement {
  const block = element("div", "diff-block");
  if (withHead) {
    const head = element("div", "diff-head");
    head.append(span("diff-path", content.path));
    const openBtn = button("chat-card-action", "Diff");
    openBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      actions.openDiff(content.path, content.oldText, content.newText);
    });
    head.append(openBtn);
    block.append(head);
  }
  block.append(diffRows(diffLines(content.oldText, content.newText)));
  return block;
}

interface DiffRow { type: "ctx" | "del" | "add"; text: string; line: number }

const DIFF_CONTEXT = 3;
const DIFF_MAX_ROWS = 400;

function diffRows(rows: DiffRow[]): HTMLElement {
  const host = element("div", "diff-rows");
  const keep = new Array<boolean>(rows.length).fill(false);
  rows.forEach((row, index) => {
    if (row.type === "ctx") return;
    for (let k = Math.max(0, index - DIFF_CONTEXT); k <= Math.min(rows.length - 1, index + DIFF_CONTEXT); k++) {
      keep[k] = true;
    }
  });
  let rendered = 0;
  let skipped = 0;
  const flushGap = (): void => {
    if (skipped === 0) return;
    host.append(span("diff-gap", `⋯ ${skipped} ${skipped === 1 ? "строка" : "строк"} без изменений`));
    skipped = 0;
  };
  for (let i = 0; i < rows.length; i++) {
    if (!keep[i]) {
      skipped++;
      continue;
    }
    if (rendered >= DIFF_MAX_ROWS) {
      flushGap();
      host.append(span("diff-gap", `… ещё ${rows.length - i} строк — откройте Diff`));
      return host;
    }
    flushGap();
    const row = rows[i];
    const line = element("div", "diff-line " + row.type);
    line.append(
      span("diff-num", String(row.line)),
      span("diff-sign", row.type === "add" ? "+" : row.type === "del" ? "−" : " "),
      span("diff-text", row.text === "" ? " " : row.text),
    );
    host.append(line);
    rendered++;
  }
  if (skipped > 0 && rendered > 0) flushGap();
  return host;
}

function diffLines(oldText: string, newText: string): DiffRow[] {
  const a = oldText === "" ? [] : oldText.split("\n");
  const b = newText === "" ? [] : newText.split("\n");
  // Trim the shared prefix/suffix first so a one-line edit in a big file stays cheap.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const out: DiffRow[] = [];
  for (let k = 0; k < start; k++) out.push({ type: "ctx", text: a[k], line: k + 1 });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;
  let oldLine = start + 1;
  let newLine = start + 1;
  if (n * m > 400_000) {
    for (const t of midA) out.push({ type: "del", text: t, line: oldLine++ });
    for (const t of midB) out.push({ type: "add", text: t, line: newLine++ });
  } else {
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        out.push({ type: "ctx", text: midA[i], line: newLine });
        i++; j++; oldLine++; newLine++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        out.push({ type: "del", text: midA[i++], line: oldLine++ });
      } else {
        out.push({ type: "add", text: midB[j++], line: newLine++ });
      }
    }
    while (i < n) out.push({ type: "del", text: midA[i++], line: oldLine++ });
    while (j < m) out.push({ type: "add", text: midB[j++], line: newLine++ });
  }

  for (let k = endB; k < b.length; k++) out.push({ type: "ctx", text: b[k], line: k + 1 });
  return out;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (c) => (
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"
  ));
}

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

// ---------------------------------------------------------------- questions

function createPermission(
  itemId: string,
  permission: PermissionRequest,
  chatId: string,
  actions: UiActions,
): HTMLElement {
  const card = element("div", "chat-question chat-permission");
  card.dataset.id = itemId;
  const head = element("div", "question-head");
  head.append(span("question-title", permission.title));
  if (permission.resolved) head.append(span("question-resolved", "Отвечено"));
  card.append(head);
  if (permission.message) {
    const message = element("div", "question-message");
    message.textContent = permission.message;
    card.append(message);
  }
  for (const location of permission.locations) {
    const link = button("file-link");
    link.textContent = location.line ? `${location.path}:${location.line}` : location.path;
    link.addEventListener("click", () => actions.openFile(location.path, location.line));
    card.append(link);
  }
  for (const diff of permission.diffs) {
    card.append(diffView({ type: "diff", ...diff }, actions, true));
  }
  if (permission.resolved) {
    disable(card);
    return card;
  }
  const row = element("div", "question-actions");
  let focused = false;
  for (const option of permission.options) {
    const allow = option.kind.startsWith("allow");
    const btn = button(allow ? "btn btn-sm btn-primary" : "btn btn-sm btn-danger-solid", option.name);
    if (allow && !focused) {
      focused = true;
      queueMicrotask(() => btn.focus());
    }
    btn.addEventListener("click", () => {
      disable(card);
      permission.resolved = true;
      if (!head.querySelector(".question-resolved")) head.append(span("question-resolved", "Отвечено"));
      actions.answerPermission(chatId, permission.permissionId, "selected", option.optionId);
    });
    row.append(btn);
  }
  card.append(row);
  card.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    disable(card);
    permission.resolved = true;
    const head = card.querySelector(".question-head");
    if (head && !head.querySelector(".question-resolved")) head.append(span("question-resolved", "Отвечено"));
    actions.answerPermission(chatId, permission.permissionId, "cancelled");
  });
  return card;
}

export interface TurnDiff {
  path: string;
  added: number;
  removed: number;
  oldText: string;
  newText: string;
}

/** Diffs from the latest user turn, last write per path. */
export function turnDiffs(items: ChatItem[]): TurnDiff[] {
  let start = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === "user") {
      start = i + 1;
      break;
    }
  }
  const byPath = new Map<string, TurnDiff>();
  for (const item of items.slice(start)) {
    if (item.kind !== "tool") continue;
    for (const content of item.content) {
      if (content.type !== "diff") continue;
      let added = 0;
      let removed = 0;
      for (const row of diffLines(content.oldText, content.newText)) {
        if (row.type === "add") added++;
        else if (row.type === "del") removed++;
      }
      byPath.set(content.path, {
        path: content.path,
        added,
        removed,
        oldText: content.oldText,
        newText: content.newText,
      });
    }
  }
  return [...byPath.values()];
}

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
  const secondary = button("btn btn-sm", question.source === "plan" ? "Отклонить план" : "Отклонить");
  secondary.addEventListener("click", () => {
    finishQuestion(card, head, actions, chatId, question, { action: "decline" });
  });

  const primary = button(
    "btn btn-sm btn-primary",
    question.source === "plan" ? "Принять" : "Отправить",
  );
  primary.addEventListener("click", () => {
    finishQuestion(card, head, actions, chatId, question, buildAnswer(card, question));
  });

  row.append(secondary, primary);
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
