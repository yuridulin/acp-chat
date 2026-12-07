// Which ACP sessions belong to the folders open in this window.
// This file must NOT import vscode.

import * as path from "node:path";
import { mapAgentToLocal, normalizePath, type PathMapEntry } from "./paths";

export interface SessionListScope {
  /** Editor workspace roots. */
  roots: string[];
  /** cwd the agent uses for session/new in this workspace. */
  agentCwd: string;
  pathMap?: PathMapEntry[];
  /** Sessions already opened in this workspace. */
  ownedSessionIds?: ReadonlySet<string>;
}

/** Absolute path, comparable across slash style, trailing slash and drive letter case. */
export function canonicalCwd(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : trimmed;
  return normalizePath(resolved);
}

function cwdSet(values: string[]): Set<string> {
  const out = new Set<string>();
  for (const value of values) {
    const cwd = canonicalCwd(value);
    if (cwd) out.add(cwd);
  }
  return out;
}

/** Agent directories that several host folders share (a container mount such as /workspace). */
export function sharedAgentCwds(roots: string[], agentCwd: string, pathMap: PathMapEntry[] = []): Set<string> {
  const local = cwdSet(roots);
  const shared = new Set<string>();
  const agent = canonicalCwd(agentCwd);
  if (agent && !local.has(agent)) shared.add(agent);
  for (const entry of pathMap) {
    const from = canonicalCwd(entry.from);
    if (!from || local.has(from)) continue;
    const landed = canonicalCwd(mapAgentToLocal(entry.from, pathMap));
    if (landed && local.has(landed)) shared.add(from);
  }
  return shared;
}

/**
 * Sessions whose working directory is one of the open folders.
 * A shared agent mount is not itself an open folder: those sessions stay in the
 * list so a later check can tell projects apart, and ones this workspace has
 * opened are always kept.
 * Entries without cwd are kept only when the agent was asked for a unique folder.
 */
export function selectWorkspaceSessions<T extends { sessionId: string; cwd?: string }>(
  sessions: T[],
  scope: SessionListScope,
): T[] {
  const roots = cwdSet(scope.roots);
  const agent = canonicalCwd(scope.agentCwd);
  const map = scope.pathMap ?? [];
  const shared = sharedAgentCwds(scope.roots, scope.agentCwd, map);
  const owned = scope.ownedSessionIds ?? new Set<string>();
  const uniqueFolder = agent !== "" && roots.has(agent);

  return sessions.filter((session) => {
    const cwd = canonicalCwd(session.cwd ?? "");
    if (owned.has(session.sessionId)) {
      if (!cwd) return true;
      return roots.has(cwd) || shared.has(cwd);
    }
    if (!cwd) return uniqueFolder;
    if (roots.has(cwd) || shared.has(cwd)) return true;
    const local = canonicalCwd(mapAgentToLocal(session.cwd ?? "", map));
    return local !== "" && roots.has(local);
  });
}

const GENERIC_TOP = new Set(["terminals", "agent-transcripts", "agent-tools", "node_modules", ".git"]);
const COMMON_FILE = new Set(["readme.md", "package.json", "license", "license.md", ".gitignore", "agents.md", "tsconfig.json"]);

/** Project-relative paths mentioned under `cwd`. Generic editor paths are skipped. */
export function projectPathsFromText(text: string, cwd: string): string[] {
  const root = canonicalCwd(cwd);
  if (!root) return [];
  const prefix = root.endsWith("/") ? root : root + "/";
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /(?:^|[\s"'`(=\[]|\\n)(\/[A-Za-z0-9._@+/-]{2,180}|[A-Za-z]:[\\/][A-Za-z0-9._@+/-\\]{2,180})/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const raw = match[1].replace(/[.,:;)\]]+$/, "");
    const norm = canonicalCwd(raw);
    if (norm !== root && !norm.startsWith(prefix)) continue;
    const rel = norm === root ? "" : norm.slice(prefix.length);
    if (!rel || rel.split("/").includes("..")) continue;
    const top = rel.split("/")[0];
    if (GENERIC_TOP.has(top)) continue;
    if (!rel.includes("/") && (COMMON_FILE.has(rel.toLowerCase()) || !rel.includes("."))) continue;
    const trimmed = rel.split("/").slice(0, 6).join("/");
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * `no` means the session names files from another tree.
 * A path whose parent directory exists counts as this workspace (the file may be new).
 */
export type ProjectFit = "yes" | "no" | "unknown";

/**
 * Final history for the open folder.
 * Another directory is always removed. When the same cwd was used by more than
 * one project (file evidence both matches and misses, or it is a shared mount),
 * only sessions that touch this tree — or that were opened here — stay.
 */
export function sessionsForOpenFolder<T extends { sessionId: string; cwd?: string }>(
  sessions: T[],
  scope: SessionListScope,
  fitOf: (session: T) => ProjectFit,
): T[] {
  const shared = sharedAgentCwds(scope.roots, scope.agentCwd, scope.pathMap);
  const candidates = selectWorkspaceSessions(sessions, scope);
  const evidence = new Map<string, { yes: boolean; no: boolean }>();
  const annotated = candidates.map((session) => {
    const cwd = canonicalCwd(session.cwd ?? "");
    const fit = fitOf(session);
    const bucket = evidence.get(cwd) ?? { yes: false, no: false };
    if (fit === "yes") bucket.yes = true;
    if (fit === "no") bucket.no = true;
    evidence.set(cwd, bucket);
    return { session, cwd, fit };
  });
  return annotated
    .filter(({ session, cwd, fit }) => {
      if (scope.ownedSessionIds?.has(session.sessionId)) return true;
      const bucket = evidence.get(cwd);
      const ambiguous = shared.has(cwd) || (bucket?.yes === true && bucket.no === true);
      if (ambiguous) return fit === "yes";
      return fit !== "no";
    })
    .map(({ session }) => session);
}

export function projectPathsFit(paths: string[], exists: (rel: string) => boolean): "yes" | "no" | "unknown" {
  if (paths.length === 0) return "unknown";
  let hit = 0;
  let miss = 0;
  for (const rel of paths) {
    const parts = rel.split("/");
    if (parts.length === 1 && !rel.includes(".")) continue;
    const parent = parts.length >= 3 ? parts.slice(0, -1).join("/") : "";
    const here = exists(rel) || (parent !== "" && exists(parent));
    if (here) hit++;
    else miss++;
  }
  if (hit > 0) return "yes";
  if (miss >= 2) return "no";
  return "unknown";
}
