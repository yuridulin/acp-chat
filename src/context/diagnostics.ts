import * as vscode from "vscode";
import type { ContextItem } from "../webview/protocol";

const MAX_PROBLEMS = 10;

export function problemContexts(): ContextItem[] {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return [];

  const document = editor.document;
  const relativePath = vscode.workspace.asRelativePath(document.uri, false);
  const items: ContextItem[] = [];

  for (const diagnostic of vscode.languages.getDiagnostics(document.uri)) {
    if (diagnostic.severity !== vscode.DiagnosticSeverity.Error && diagnostic.severity !== vscode.DiagnosticSeverity.Warning) {
      continue;
    }

    const line = diagnostic.range.start.line + 1;
    const severity = diagnostic.severity === vscode.DiagnosticSeverity.Error ? "error" : "warning";
    const source = diagnostic.source ?? "unknown";

    items.push({
      kind: "problem",
      label: `${relativePath}:${line} ${diagnostic.message.slice(0, 60)}`,
      path: document.uri.fsPath,
      line,
      text: `[${severity}] ${diagnostic.message} (${source})`,
    });

    if (items.length >= MAX_PROBLEMS) break;
  }

  return items;
}
