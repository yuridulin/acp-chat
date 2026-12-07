// Permission selection policy for agent tool-call requests.
// This file must NOT import vscode.

import type { PermissionOption, ToolKind } from "./types";

export type PermissionMode = "auto" | "readOnly" | "ask";

const READ_ONLY_KINDS: ToolKind[] = ["read", "search", "think"];

function selectAllow(options: PermissionOption[]): PermissionOption | null {
  return (
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => o.kind === "allow_always") ??
    options.find((o) => o.kind.startsWith("allow")) ??
    null
  );
}

function selectReject(options: PermissionOption[]): PermissionOption | null {
  return (
    options.find((o) => o.kind === "reject_once") ??
    options.find((o) => o.kind === "reject_always") ??
    null
  );
}

export function selectPermission(
  mode: PermissionMode,
  options: PermissionOption[],
  toolKind?: ToolKind
): PermissionOption | null {
  const isReadOnlyTool = toolKind !== undefined && READ_ONLY_KINDS.includes(toolKind);
  if (mode === "readOnly" && !isReadOnlyTool) {
    return selectReject(options);
  }
  return selectAllow(options);
}
