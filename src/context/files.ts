import * as path from "node:path";
import * as vscode from "vscode";
import type { ContextItem } from "../webview/protocol";

function isSameOrInside(filePath: string, folder: string): boolean {
  const relative = path.relative(folder, filePath);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

function labelFor(uri: vscode.Uri, workspaceFolders: string[]): string {
  const filePath = uri.fsPath;
  for (const folder of workspaceFolders) {
    if (isSameOrInside(filePath, folder)) {
      const relative = path.relative(folder, filePath);
      return relative === "" ? path.basename(filePath) : relative.split(path.sep).join("/");
    }
  }
  return filePath;
}

export function fileContextFromUri(uri: vscode.Uri, workspaceFolders: string[]): ContextItem {
  return {
    kind: "file",
    label: labelFor(uri, workspaceFolders),
    path: uri.fsPath,
  };
}

export function folderContextFromUri(uri: vscode.Uri, workspaceFolders: string[]): ContextItem {
  return {
    kind: "folder",
    label: labelFor(uri, workspaceFolders),
    path: uri.fsPath,
  };
}

export async function pickFiles(workspaceFolders: string[]): Promise<ContextItem[]> {
  const selected = await vscode.window.showOpenDialog({
    canSelectMany: true,
    canSelectFiles: true,
    canSelectFolders: false,
    openLabel: "Add to Chat",
  });
  return (selected ?? []).map((uri) => fileContextFromUri(uri, workspaceFolders));
}
