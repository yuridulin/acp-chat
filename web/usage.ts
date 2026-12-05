// Context window ring + usage popover (tokens spent, context breakdown, compactions).

import type { UsageView } from "../src/webview/protocol";
import { openPopover } from "./popover";

const RING_RADIUS = 6;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

let openAtPointerDown = false;
window.addEventListener(
  "pointerdown",
  () => {
    openAtPointerDown = document.querySelector(".usage-popover") !== null;
  },
  true,
);

export function formatTokens(value: number): string {
  if (value < 1000) return String(Math.round(value));
  if (value < 10_000) return (value / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  if (value < 1_000_000) return Math.round(value / 1000) + "k";
  return (value / 1_000_000).toFixed(value < 10_000_000 ? 2 : 1).replace(/\.?0+$/, "") + "M";
}

function formatCost(cost: { amount: number; currency: string }): string {
  const digits = cost.amount > 0 && cost.amount < 0.1 ? 3 : 2;
  return cost.currency === "USD" ? `$${cost.amount.toFixed(digits)}` : `${cost.amount.toFixed(digits)} ${cost.currency}`;
}

function fraction(usage: UsageView): number | null {
  if (usage.used === undefined || !usage.size) return null;
  return Math.min(1, Math.max(0, usage.used / usage.size));
}

export function hasUsage(usage: UsageView | null | undefined): usage is UsageView {
  return !!usage && (fraction(usage) !== null || (usage.spent?.total ?? 0) > 0 || usage.compactions > 0);
}

/** Paints the toolbar indicator; returns false when there is nothing to show. */
export function paintUsageButton(button: HTMLButtonElement, usage: UsageView | null | undefined): boolean {
  if (!hasUsage(usage)) {
    button.hidden = true;
    return false;
  }
  button.hidden = false;
  const frac = fraction(usage);
  const level = frac === null ? "ok" : frac >= 0.95 ? "critical" : frac >= 0.8 ? "high" : "ok";
  button.dataset.level = level;
  const label =
    frac !== null
      ? `Контекст: ${formatTokens(usage.used ?? 0)} / ${formatTokens(usage.size ?? 0)} (${Math.round(frac * 100)}%)`
      : `Потрачено: ${formatTokens(usage.spent?.total ?? 0)} токенов`;
  button.title = label;
  button.setAttribute("aria-label", label);

  const text = frac !== null ? `${Math.round(frac * 100)}%` : formatTokens(usage.spent?.total ?? 0);
  const dash = frac === null ? 0 : Math.max(frac * RING_LENGTH, frac > 0 ? 1.2 : 0);
  const signature = `${text}|${dash.toFixed(2)}|${frac === null}`;
  if (button.dataset.signature === signature) return true;
  button.dataset.signature = signature;
  button.replaceChildren();
  if (frac !== null) {
    const svgNs = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNs, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.classList.add("usage-ring");
    const track = document.createElementNS(svgNs, "circle");
    const fill = document.createElementNS(svgNs, "circle");
    for (const circle of [track, fill]) {
      circle.setAttribute("cx", "8");
      circle.setAttribute("cy", "8");
      circle.setAttribute("r", String(RING_RADIUS));
    }
    track.classList.add("usage-ring-track");
    fill.classList.add("usage-ring-fill");
    fill.setAttribute("stroke-dasharray", `${dash.toFixed(2)} ${RING_LENGTH.toFixed(2)}`);
    fill.setAttribute("transform", "rotate(-90 8 8)");
    svg.append(track, fill);
    button.append(svg);
  }
  const caption = document.createElement("span");
  caption.className = "usage-btn-text";
  caption.textContent = text;
  button.append(caption);
  return true;
}

export function toggleUsagePopover(anchor: HTMLElement, usage: UsageView): void {
  if (openAtPointerDown) {
    openAtPointerDown = false;
    return;
  }
  openPopover(buildUsagePopover(usage), anchor, { prefer: "above", align: "right" });
}

function row(label: string, value: string, className = "usage-row"): HTMLElement {
  const line = document.createElement("div");
  line.className = className;
  const key = document.createElement("span");
  key.className = "usage-key";
  key.textContent = label;
  const val = document.createElement("span");
  val.className = "usage-val";
  val.textContent = value;
  line.append(key, val);
  return line;
}

function heading(text: string): HTMLElement {
  const node = document.createElement("div");
  node.className = "menu-label";
  node.textContent = text;
  return node;
}

function note(text: string): HTMLElement {
  const node = document.createElement("div");
  node.className = "usage-note";
  node.textContent = text;
  return node;
}

function buildUsagePopover(usage: UsageView): HTMLElement {
  const box = document.createElement("div");
  box.className = "usage-popover";

  const frac = fraction(usage);
  if (frac !== null) {
    box.append(heading("Контекст"));
    box.append(row(`${formatTokens(usage.used ?? 0)} / ${formatTokens(usage.size ?? 0)} токенов`, `${Math.round(frac * 100)}%`, "usage-row usage-row-main"));
    const bar = document.createElement("div");
    bar.className = "usage-bar";
    const fill = document.createElement("div");
    fill.className = "usage-bar-fill";
    fill.style.width = `${(frac * 100).toFixed(1)}%`;
    bar.append(fill);
    box.append(bar);
    const categories = (usage.categories ?? []).filter((category) => category.tokens > 0);
    for (const category of categories) box.append(row(category.label, formatTokens(category.tokens), "usage-row usage-row-sub"));
  }

  const spent = usage.spent;
  if (spent && spent.total > 0) {
    if (box.childElementCount > 0) box.append(sep());
    box.append(heading("Потрачено за чат"));
    box.append(row("Всего", formatTokens(spent.total), "usage-row usage-row-main"));
    box.append(row("Вход", formatTokens(spent.input), "usage-row usage-row-sub"));
    box.append(row("Выход", formatTokens(spent.output), "usage-row usage-row-sub"));
    if (spent.thought > 0) box.append(row("Рассуждения", formatTokens(spent.thought), "usage-row usage-row-sub"));
    if (spent.cacheRead > 0) box.append(row("Кэш (чтение)", formatTokens(spent.cacheRead), "usage-row usage-row-sub"));
    if (spent.cacheWrite > 0) box.append(row("Кэш (запись)", formatTokens(spent.cacheWrite), "usage-row usage-row-sub"));
  }
  if (usage.cost) box.append(row("Стоимость", formatCost(usage.cost)));

  if (box.childElementCount > 0) box.append(sep());
  box.append(row("Сжатий контекста", String(usage.compactions)));
  if (usage.source === "cursor-store" && !(spent && spent.total > 0)) {
    box.append(note("Cursor CLI не сообщает расход токенов по ACP — показан объём контекста из его локальной сессии."));
  }
  return box;
}

function sep(): HTMLElement {
  const node = document.createElement("div");
  node.className = "menu-sep";
  return node;
}
