// Markdown rendering + delegated link/copy handling for the webview.
// No vscode imports: this runs in the plain browser context.

import { marked } from "marked";
import type { Tokens } from "marked";
import DOMPurify from "dompurify";

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

function safeUrl(raw: string, schemes: readonly string[]): string | null {
  const url = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (url === "") return null;
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  if (match === null) return url;
  const scheme = match[1]?.toLowerCase();
  return scheme !== undefined && schemes.includes(scheme) ? url : null;
}

interface RendererContext {
  parser: {
    parseInline(tokens: Tokens.Generic[]): string;
  };
}

function renderLink(this: RendererContext, token: Tokens.Link): string {
  const label = Array.isArray(token.tokens)
    ? this.parser.parseInline(token.tokens)
    : escapeHtml(token.text ?? "");
  const href = safeUrl(token.href, ["http", "https", "mailto", "file"]);
  if (href === null) return label;
  const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
  return `<a href="${escapeHtml(href)}"${title} target="_blank" rel="noreferrer noopener">${label}</a>`;
}

function renderImage(token: Tokens.Image): string {
  const alt = escapeHtml(token.text ?? "");
  const src = safeUrl(token.href, ["http", "https", "data"]);
  if (src === null) return alt;
  const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
  return `<img src="${escapeHtml(src)}" alt="${alt}" loading="lazy" referrerpolicy="no-referrer"${title}>`;
}

function fenceClosed(raw: string): boolean {
  return /(^|\n) {0,3}(`{3,}|~{3,})\s*$/.test(raw.trimEnd()) && raw.trim().split("\n").length > 1;
}

function codeHead(label: string, extra = ""): string {
  return (
    `<div class="codeblock-head">` +
    `<span class="codeblock-lang">${label}</span>` +
    `<span class="codeblock-tools">${extra}` +
    `<button type="button" class="codeblock-btn codeblock-copy" title="Копировать">Копировать</button>` +
    `</span></div>`
  );
}

function renderCode(token: Tokens.Code): string {
  const lang = ((token.lang ?? "").trim().split(/\s+/)[0] ?? "").toLowerCase();
  const label = lang === "" ? "text" : escapeHtml(lang);
  const code = `<pre><code>${escapeHtml(token.text)}</code></pre>`;
  const complete = fenceClosed(token.raw);

  if (lang === "mermaid" && complete) {
    return (
      `<div class="codeblock codeblock-rich" data-kind="mermaid" data-view="preview">` +
      codeHead(label, `<button type="button" class="codeblock-btn codeblock-toggle">Код</button>`) +
      `<div class="mermaid-view"></div>` +
      code +
      `</div>`
    );
  }
  if ((lang === "html" || lang === "svg") && complete) {
    return (
      `<div class="codeblock codeblock-rich" data-kind="html" data-view="code">` +
      codeHead(label, `<button type="button" class="codeblock-btn codeblock-toggle">Просмотр</button>`) +
      `<div class="html-view"></div>` +
      code +
      `</div>`
    );
  }
  return `<div class="codeblock">` + codeHead(label) + code + `</div>`;
}

marked.use({
  gfm: true,
  breaks: false,
  async: false,
  renderer: {
    link: renderLink,
    image: renderImage,
    code: renderCode,
  },
});

const PURIFY_CONFIG = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ["style", "form", "iframe", "object", "embed", "link", "meta", "base"],
  ADD_ATTR: ["target"],
};

export function renderMarkdown(text: string): string {
  const html = marked.parse(text, { async: false, gfm: true, breaks: false });
  return String(DOMPurify.sanitize(html, PURIFY_CONFIG));
}

// ------------------------------------------------------------ rich blocks

interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  render(id: string, text: string): Promise<{ svg: string }>;
}

const scriptNonce = (document.currentScript as HTMLScriptElement | null)?.nonce ?? "";
const mermaidCache = new Map<string, { svg?: string; error?: string }>();
let mermaidLoad: Promise<MermaidApi> | null = null;
let mermaidTheme = "";
let mermaidSeq = 0;

function themeIsDark(): boolean {
  const kind = document.body.dataset.vscodeThemeKind ?? "";
  return kind === "vscode-dark" || kind === "vscode-high-contrast";
}

function loadMermaid(): Promise<MermaidApi> {
  if (mermaidLoad !== null) return mermaidLoad;
  mermaidLoad = new Promise<MermaidApi>((resolve, reject) => {
    const src = document.body.dataset.mermaidSrc;
    if (!src) {
      reject(new Error("Mermaid is not available"));
      return;
    }
    const script = document.createElement("script");
    script.src = src;
    if (scriptNonce !== "") script.nonce = scriptNonce;
    script.onload = () => {
      const api = (window as unknown as { mermaid?: MermaidApi }).mermaid;
      if (api) resolve(api);
      else reject(new Error("Mermaid failed to initialize"));
    };
    script.onerror = () => reject(new Error("Mermaid failed to load"));
    document.head.append(script);
  });
  mermaidLoad.catch(() => {
    mermaidLoad = null;
  });
  return mermaidLoad;
}

function ensureMermaidTheme(api: MermaidApi): void {
  const theme = themeIsDark() ? "dark" : "default";
  if (theme === mermaidTheme) return;
  mermaidTheme = theme;
  mermaidCache.clear();
  const style = getComputedStyle(document.body);
  api.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme,
    fontFamily: style.fontFamily,
    fontSize: 13,
  });
}

function paintMermaid(view: HTMLElement, result: { svg?: string; error?: string }): void {
  const block = view.closest<HTMLElement>(".codeblock-rich");
  if (result.svg !== undefined) {
    view.innerHTML = result.svg;
    view.dataset.state = "ready";
  } else {
    view.textContent = "Не удалось построить диаграмму: " + (result.error ?? "ошибка");
    view.dataset.state = "error";
    if (block) block.dataset.view = "code";
  }
}

function mermaidSource(view: HTMLElement): string {
  return view.parentElement?.querySelector("pre code")?.textContent ?? "";
}

async function renderMermaid(view: HTMLElement): Promise<void> {
  const source = mermaidSource(view);
  const cached = mermaidCache.get(source);
  if (cached !== undefined && mermaidTheme === (themeIsDark() ? "dark" : "default")) {
    paintMermaid(view, cached);
    return;
  }
  view.dataset.state = "loading";
  let result: { svg?: string; error?: string };
  try {
    const api = await loadMermaid();
    ensureMermaidTheme(api);
    const { svg } = await api.render(`acp-mermaid-${++mermaidSeq}`, source);
    result = { svg };
  } catch (err) {
    result = { error: err instanceof Error ? err.message : String(err) };
  }
  mermaidCache.set(source, result);
  if (view.isConnected) paintMermaid(view, result);
}

/** Starts loading mermaid while the model is still writing the diagram. */
export function prefetchRich(text: string): void {
  if (mermaidLoad !== null || !text.includes("```mermaid")) return;
  const start = (): void => {
    void loadMermaid().catch(() => undefined);
  };
  window.requestIdleCallback(start, { timeout: 1500 });
}

/** Upgrades rendered markdown: mermaid diagrams. Cheap to call repeatedly. */
export function hydrateRich(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>(".mermaid-view:not([data-state])").forEach((view) => {
    const cached = mermaidCache.get(mermaidSource(view));
    if (cached !== undefined) paintMermaid(view, cached);
    else void renderMermaid(view);
  });
}

const PREVIEW_BASE_CSS =
  ":host{all:initial;display:block;font-family:var(--font-ui);font-size:13px;line-height:1.45;color:var(--fg)}" +
  ".root{padding:10px 12px;overflow:auto;max-height:420px}" +
  "img,svg{max-width:100%}";

function paintHtmlPreview(block: HTMLElement): void {
  const host = block.querySelector<HTMLElement>(".html-view");
  if (!host || host.shadowRoot) return;
  const source = block.querySelector("pre code")?.textContent ?? "";
  const clean = String(
    DOMPurify.sanitize(source, {
      USE_PROFILES: { html: true, svg: true },
      FORBID_TAGS: ["form", "iframe", "object", "embed", "link", "meta", "base"],
      ADD_TAGS: ["style"],
      FORCE_BODY: true,
    }),
  );
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `<style>${PREVIEW_BASE_CSS}</style><div class="root">${clean}</div>`;
}

function toggleRich(block: HTMLElement, button: HTMLElement): void {
  const kind = block.dataset.kind;
  const showingCode = block.dataset.view === "code";
  block.dataset.view = showingCode ? "preview" : "code";
  if (kind === "html") {
    button.textContent = showingCode ? "Код" : "Просмотр";
    if (showingCode) paintHtmlPreview(block);
  } else {
    button.textContent = showingCode ? "Код" : "Диаграмма";
  }
}

const themeObserver = new MutationObserver(() => {
  const theme = themeIsDark() ? "dark" : "default";
  if (mermaidTheme === "" || theme === mermaidTheme) return;
  document.querySelectorAll<HTMLElement>(".mermaid-view[data-state]").forEach((view) => {
    delete view.dataset.state;
  });
  void loadMermaid().then((api) => {
    ensureMermaidTheme(api);
    hydrateRich(document.body);
  });
});
themeObserver.observe(document.body, { attributes: true, attributeFilter: ["data-vscode-theme-kind"] });

// ------------------------------------------------------------ link handling

export interface LinkActions {
  openFile(path: string, line?: number): void;
  openUrl(url: string): void;
  copy?(text: string): void;
}

const linkedContainers = new WeakSet<HTMLElement>();

export function hookLinks(container: HTMLElement, actions: LinkActions): void {
  if (linkedContainers.has(container)) return;
  linkedContainers.add(container);
  container.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const copyButton = target.closest<HTMLElement>(".codeblock-copy");
    if (copyButton) {
      event.preventDefault();
      const block = copyButton.closest(".codeblock");
      const pre = block?.querySelector("pre") ?? copyButton.closest("pre");
      const code = pre?.querySelector("code");
      actions.copy?.(code?.textContent ?? pre?.textContent ?? "");
      copyButton.textContent = "Скопировано";
      window.setTimeout(() => {
        copyButton.textContent = "Копировать";
      }, 1200);
      return;
    }

    const toggle = target.closest<HTMLElement>(".codeblock-toggle");
    if (toggle) {
      event.preventDefault();
      const block = toggle.closest<HTMLElement>(".codeblock-rich");
      if (block) toggleRich(block, toggle);
      return;
    }

    const anchor = target.closest("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (!href || href.startsWith("#")) return;
    event.preventDefault();

    if (/^https?:/i.test(href) || /^mailto:/i.test(href)) {
      actions.openUrl(href);
      return;
    }

    const { path, line } = parseFileHref(href);
    if (path) actions.openFile(path, line);
  });
}

export function parseFileHref(href: string): { path: string; line?: number } {
  let value = href;
  if (/^file:\/\//i.test(value)) value = value.replace(/^file:\/\//i, "");
  // file:///C:/dir/file.ts leaves a leading slash before the drive letter.
  if (/^\/[a-zA-Z]:/.test(value)) value = value.slice(1);
  try {
    value = decodeURIComponent(value);
  } catch {
    // Keep the raw value when it contains malformed escapes.
  }
  const match = /^(.*?)(?:#L|:)(\d+)$/.exec(value);
  if (match && match[1]) return { path: match[1], line: Number(match[2]) };
  return { path: value };
}
