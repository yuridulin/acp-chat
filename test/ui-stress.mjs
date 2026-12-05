// UI stress run against ui-stress.html in headless Edge.
// Usage: node test/ui-stress.mjs [--dark] [--shots]   (needs playwright-core resolvable via NODE_PATH)
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const dark = process.argv.includes("--dark");
const shots = process.argv.includes("--shots");
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1")), "..");
const url = pathToFileURL(path.join(root, "ui-stress.html")).href + (dark ? "?dark" : "");
const shotDir = path.join(root, "out", "shots");
const suffix = dark ? "-dark" : "";

const browser = await chromium.launch({ channel: "msedge", headless: true });
const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });

await page.goto(url);
await page.waitForSelector(".chat-input");
await page.waitForTimeout(300);
const report = {};

// 1. Typed text survives settings changes (effort / model / agent).
await page.fill(".chat-input", "черновик, который нельзя терять");
// Sweep the pointer across every row like a user would; the main pane must not move.
report.pickerMoved = {};
for (const width of [760, 420]) {
  await page.setViewportSize({ width, height: 900 });
  await page.click(".model-btn");
  await page.waitForSelector(".model-settings-row");
  await page.waitForTimeout(250);
  const main = page.locator(".model-settings-main");
  const before = await main.boundingBox();
  const rows = page.locator(".model-settings-row");
  let moved = false;
  for (let i = 0; i < (await rows.count()); i++) {
    const box = await rows.nth(i).boundingBox();
    await page.mouse.move(box.x + 40, box.y + box.height / 2, { steps: 4 });
    await page.waitForTimeout(260);
    const now = await main.boundingBox();
    if (Math.abs(now.x - before.x) > 0.5 || Math.abs(now.y - before.y) > 0.5) moved = true;
  }
  report.pickerMoved[width] = moved;
  if (shots) await page.screenshot({ path: path.join(shotDir, `picker-${width}${suffix}.png`) });
  await page.keyboard.press("Escape");
}
await page.click(".model-btn");
await page.waitForTimeout(250);
await page.click(".model-settings-row >> nth=0");
await page.click(".param-sub-list .menu-item >> nth=0");
await page.waitForTimeout(400);
report.draftAfterConfig = await page.inputValue(".chat-input");

// 2. Full streaming run.
await page.evaluate(() => {
  window.__perfReset();
  window.__liveExplore = [];
  new MutationObserver(() => {
    const g = document.querySelector(".chat-explore");
    if (!g) return;
    const snap = `${g.dataset.count}:${g.dataset.live}:${g.dataset.open}:${g.querySelector(".chat-explore-verb")?.textContent}`;
    if (window.__liveExplore.at(-1) !== snap) window.__liveExplore.push(snap);
  }).observe(document.body, { subtree: true, childList: true, attributes: true });
});
await page.fill(".chat-input", "Опиши проект");
await page.press(".chat-input", "Enter");

// The first thought must close the moment the first tool appears.
await page.waitForSelector(".chat-step[data-kind='read']", { state: "attached" });
report.thoughtStillStreamingAfterTool = await page.evaluate(
  () => document.querySelector(".chat-thought")?.dataset.streaming,
);
report.liveExplore = await page.evaluate(() => window.__liveExplore);
await page.waitForFunction(() => window.__done === true, null, { timeout: 60000 });
await page.waitForTimeout(1500);
report.perf = await page.evaluate(() => window.__perfSummary());
report.dom = await page.evaluate(() => ({
  streamingThoughts: document.querySelectorAll('.chat-thought[data-streaming="true"]').length,
  thoughts: [...document.querySelectorAll(".chat-thought-head")].map((h) => h.textContent),
  mermaid: document.querySelector(".mermaid-view")?.dataset.state,
  steps: [...document.querySelectorAll(".chat-step-row")].map((r) => r.textContent),
  diffLines: document.querySelectorAll(".diff-line").length,
  inlineHtml: { kbd: document.querySelectorAll(".chat-md kbd").length, details: document.querySelectorAll(".chat-md details").length },
}));

// 3. Consecutive reads/searches fold into one collapsed group once the agent moves on.
report.exploreGroups = await page.evaluate(() =>
  [...document.querySelectorAll(".chat-explore")].map((g) => ({
    count: g.dataset.count,
    open: g.dataset.open,
    head: g.querySelector(".chat-explore-head")?.textContent,
  })),
);
await page.click(".chat-explore-head >> nth=0");

// 4. Read tools are links, never expandable.
report.readExpandable = await page.locator(".chat-step[data-kind='read'] .chat-step-chevron").count();
await page.click(".chat-step[data-kind='read'] .chat-step-head >> nth=0");
report.readClickPosted = await page.evaluate(() => window.__posted.filter((m) => m.type === "openFile").slice(-1)[0]);

// 4. Expand a search and the MCP tool for the screenshot.
await page.click(".chat-step[data-kind='search'] .chat-step-head.expandable >> nth=0");
await page.click(".chat-step[data-kind='other'] .chat-step-head");
await page.click(".codeblock-rich[data-kind='html'] .codeblock-toggle");
report.htmlPreview = await page.evaluate(() => !!document.querySelector(".html-view")?.shadowRoot?.querySelector("button"));

if (shots) {
  const scroller = page.locator(".chat-scroller");
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(shotDir, `run-top${suffix}.png`) });
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight * 0.42; });
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(shotDir, `run-mid${suffix}.png`) });
  await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(shotDir, `run-end${suffix}.png`) });
}

report.errors = errors;
console.log(JSON.stringify(report, null, 2));
await browser.close();
