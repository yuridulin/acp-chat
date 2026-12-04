import * as vscode from "vscode";
import type { ContextItem } from "../webview/protocol";

export function getSelectionContext(): ContextItem | null {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return null;

  const document = editor.document;
  const selection = editor.selection;
  if (selection.isEmpty) return null;

  const startLine = selection.start.line + 1;
  const endLine = selection.end.line + 1;
  const relativePath = vscode.workspace.asRelativePath(document.uri, false);

  return {
    kind: "selection",
    label: `${relativePath}:${startLine}-${endLine}`,
    path: document.uri.fsPath,
    line: startLine,
    endLine,
    text: document.getText(selection),
  };
}
