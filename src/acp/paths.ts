// Path variable expansion, normalization and agent <-> local path mapping.
// This file must NOT import vscode.

export interface PathMapEntry {
  from: string;
  to: string;
}

export function expandVars(value: string, vars: Record<string, string>): string {
  return value.replace(/\$\{([^}]+)\}/g, (match, name: string) => {
    const replacement = vars[name];
    return replacement === undefined ? match : replacement;
  });
}

export function normalizePath(p: string): string {
  let out = p.replace(/\\/g, "/");
  out = out.replace(/\/{2,}/g, "/");
  const isDriveRoot = /^[A-Za-z]:\/$/.test(out);
  if (!isDriveRoot && out.length > 1 && out.endsWith("/")) {
    out = out.replace(/\/+$/, "");
  }
  if (/^[A-Za-z]:/.test(out)) {
    out = out[0].toLowerCase() + out.slice(1);
  }
  return out;
}

function joinMapped(to: string, rest: string): string {
  if (!rest) return to || "/";
  const base = to.replace(/\/+$/, "");
  const suffix = rest.startsWith("/") ? rest : "/" + rest;
  return base + suffix;
}

function applyMap(p: string, entries: PathMapEntry[], forward: boolean): string {
  const source = normalizePath(p);
  let bestSource: string | null = null;
  let bestTarget: string | null = null;
  for (const entry of entries) {
    const from = normalizePath(forward ? entry.from : entry.to);
    if (!from) continue;
    const boundary = from.endsWith("/") ? from : from + "/";
    if (source !== from && !source.startsWith(boundary)) continue;
    if (bestSource === null || from.length > bestSource.length) {
      bestSource = from;
      bestTarget = normalizePath(forward ? entry.to : entry.from);
    }
  }
  if (bestSource === null || bestTarget === null) return p;
  return joinMapped(bestTarget, source.slice(bestSource.length));
}

export function mapAgentToLocal(p: string, map: PathMapEntry[]): string {
  return applyMap(p, map, true);
}

export function mapLocalToAgent(p: string, map: PathMapEntry[]): string {
  return applyMap(p, map, false);
}

export function isInsideWorkspace(p: string, workspaceFolders: string[]): boolean {
  const target = normalizePath(p);
  return workspaceFolders.some((folder) => {
    const root = normalizePath(folder);
    if (!root) return false;
    if (target === root) return true;
    const boundary = root.endsWith("/") ? root : root + "/";
    return target.startsWith(boundary);
  });
}
