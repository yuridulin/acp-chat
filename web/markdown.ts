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

function renderHtml(token: Tokens.HTML | Tokens.Tag): string {
  return escapeHtml(token.text ?? "");
}

function renderLink(this: RendererContext, token: Tokens.Link): string {
  const label = Array.isArray(token.tokens)
    ? this.parser.parseInline(token.tokens)
    : escapeHtml(token.text ?? "");
  const href = safeUrl(token.href, ["http", "https", "mailto"]);
  if (href === null) return label;
  const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
  return `<a href="${escapeHtml(href)}"${title} target="_blank" rel="noreferrer noopener">${label}</a>`;
}

function renderImage(token: Tokens.Image): string {
  const alt = escapeHtml(token.text ?? "");
  const src = safeUrl(token.href, ["http", "https"]);
  if (src === null) return alt;
  const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
  return `<img src="${escapeHtml(src)}" alt="${alt}" loading="lazy" referrerpolicy="no-referrer"${title}>`;
}

function renderCode(token: Tokens.Code): string {
  const lang = (token.lang ?? "").trim().split(/\s+/)[0] ?? "";
  const label = lang === "" ? "text" : escapeHtml(lang);
  return (
    `<div class="codeblock">` +
    `<div class="codeblock-head">` +
    `<span class="codeblock-lang">${label}</span>` +
    `<button type="button" class="codeblock-copy">Копировать</button>` +
    `</div>` +
    `<pre><code>${escapeHtml(token.text)}</code></pre>` +
    `</div>`
  );
}

marked.use({
  gfm: true,
  breaks: false,
  async: false,
  renderer: {
    html: renderHtml,
    link: renderLink,
    image: renderImage,
    code: renderCode,
  },
});

export function renderMarkdown(text: string): string {
  const html = marked.parse(text, { async: false, gfm: true, breaks: false });
  return String(DOMPurify.sanitize(html, { USE_PROFILES: { html: true } }));
}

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

    const copyButton = target.closest(".codeblock-copy");
    if (copyButton) {
      event.preventDefault();
      const block = copyButton.closest(".codeblock");
      const pre = block?.querySelector("pre") ?? copyButton.closest("pre");
      const code = pre?.querySelector("code");
      actions.copy?.(code?.textContent ?? pre?.textContent ?? "");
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
