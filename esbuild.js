const esbuild = require("esbuild");
const fs = require("fs");
const path = require("path");

const watch = process.argv.includes("--watch");
const tests = process.argv.includes("--tests");

const common = { bundle: true, sourcemap: true, logLevel: "info", target: "es2022" };

async function main() {
  if (tests) {
    const entries = fs.readdirSync(path.join(__dirname, "test")).filter((f) => f.endsWith(".test.ts"));
    await esbuild.build({
      ...common,
      entryPoints: entries.map((f) => path.join(__dirname, "test", f)),
      outdir: path.join(__dirname, "out", "test"),
      platform: "node",
      format: "cjs",
      external: ["vscode"],
    });
    return;
  }
  const ext = esbuild.context({
    ...common,
    entryPoints: [path.join(__dirname, "src", "extension.ts")],
    outfile: path.join(__dirname, "dist", "extension.js"),
    platform: "node",
    format: "cjs",
    external: ["vscode"],
  });
  const web = esbuild.context({
    ...common,
    entryPoints: [path.join(__dirname, "web", "main.ts")],
    outfile: path.join(__dirname, "dist", "webview.js"),
    platform: "browser",
    format: "iife",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  fs.mkdirSync(path.join(__dirname, "dist"), { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, "node_modules", "mermaid", "dist", "mermaid.min.js"),
    path.join(__dirname, "dist", "mermaid.min.js"),
  );
  const [e, w] = await Promise.all([ext, web]);
  if (watch) {
    await Promise.all([e.watch(), w.watch()]);
  } else {
    await Promise.all([e.rebuild(), w.rebuild()]);
    await Promise.all([e.dispose(), w.dispose()]);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
