// Extra composer context: a file line range, git diff, and the last terminal command output.

import { execFile } from "node:child_process";
import * as vscode from "vscode";
import type { ContextItem } from "../webview/protocol";

const MAX_TEXT = 30_000;

export async function fileRangeContext(filePath: string, line: number, endLine: number): Promise<ContextItem | null> {
  const uri = vscode.Uri.file(filePath);
  let text = "";
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    text = Buffer.from(bytes).toString("utf8");
  } catch {
    return null;
  }
  const lines = text.split(/\r?\n/);
  const start = Math.max(1, Math.min(line, lines.length));
  const end = Math.max(start, Math.min(endLine, lines.length));
  const slice = lines.slice(start - 1, end).join("\n");
  const rel = vscode.workspace.asRelativePath(uri, false);
  return {
    kind: "selection",
    label: `${rel}:${start}-${end}`,
    path: filePath,
    line: start,
    endLine: end,
    text: slice,
  };
}

export async function gitChangesContext(): Promise<ContextItem | null> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return null;
  const text = await run("git", ["diff", "HEAD"], root);
  const trimmed = text.trim();
  if (trimmed === "") return null;
  return {
    kind: "git",
    label: "Git changes",
    path: root,
    text: trimmed.slice(0, MAX_TEXT),
  };
}

export async function terminalOutputContext(): Promise<ContextItem | null> {
  const terminal = vscode.window.activeTerminal;
  if (!terminal) return null;
  const previous = await vscode.env.clipboard.readText();
  try {
    await vscode.commands.executeCommand("workbench.action.terminal.copyLastCommandOutput");
  } catch {
    return null;
  }
  const text = await vscode.env.clipboard.readText();
  await vscode.env.clipboard.writeText(previous);
  const trimmed = text.trim();
  if (trimmed === "" || text === previous) return null;
  return {
    kind: "terminal",
    label: terminal.name || "Terminal",
    text: trimmed.slice(0, MAX_TEXT),
  };
}

function run(command: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(command, args, { cwd, windowsHide: true, timeout: 8000, maxBuffer: 2_000_000 }, (err, stdout) => {
      if (err && !stdout) {
        resolve("");
        return;
      }
      resolve(stdout ?? "");
    });
  });
}
