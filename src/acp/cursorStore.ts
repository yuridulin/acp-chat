// Context usage that the Cursor CLI keeps in its local ACP session store
// (<config>/acp-sessions/<sessionId>/store.db). Cursor does not report usage over ACP,
// and the store format is internal, so every step is defensive: surprises yield undefined.
// Config dir matches the CLI: CURSOR_CONFIG_DIR, else $XDG_CONFIG_HOME/cursor, else ~/.cursor.
// This file must NOT import vscode.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { projectPathsFromText } from "./sessionList";

export interface ContextCategory {
  id: string;
  label: string;
  tokens: number;
}

export interface CursorContextUsage {
  used: number;
  size: number;
  categories: ContextCategory[];
  /** Messages in the live conversation; drops when the CLI summarizes it. */
  messages: number;
}

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}
interface SqliteModule {
  DatabaseSync: new (file: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

let sqlite: SqliteModule | null | undefined;

function loadSqlite(): SqliteModule | null {
  if (sqlite === undefined) {
    try {
      sqlite = require("node:sqlite") as SqliteModule;
    } catch {
      sqlite = null;
    }
  }
  return sqlite;
}

export function cursorConfigDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const override = env.CURSOR_CONFIG_DIR?.trim();
  if (override) return override;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return path.join(xdg, "cursor");
  return path.join(home, ".cursor");
}

export function defaultCursorStoreRoot(): string {
  return path.join(cursorConfigDir(), "acp-sessions");
}

export function cursorStoreExists(sessionId: string, root = defaultCursorStoreRoot()): boolean {
  return /^[\w-]+$/.test(sessionId) && fs.existsSync(path.join(root, sessionId, "store.db"));
}

/** Relative project paths mentioned in a Cursor ACP session, for workspace matching. */
export function readCursorProjectPaths(sessionId: string, cwd: string, root = defaultCursorStoreRoot()): string[] | undefined {
  if (!cursorStoreExists(sessionId, root)) return undefined;
  const mod = loadSqlite();
  if (!mod) return undefined;
  let db: SqliteDatabase | undefined;
  try {
    db = new mod.DatabaseSync(path.join(root, sessionId, "store.db"), { readOnly: true });
    const rows = db.prepare("select data from blobs limit 60").all();
    const found: string[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const data = (row as { data?: unknown } | null)?.data;
      if (!(data instanceof Uint8Array)) continue;
      for (const rel of projectPathsFromText(Buffer.from(data).toString("utf8"), cwd)) {
        if (seen.has(rel)) continue;
        seen.add(rel);
        found.push(rel);
        if (found.length >= 12) return found;
      }
    }
    return found;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // already closed
    }
  }
}

export function readCursorContext(sessionId: string, root = defaultCursorStoreRoot()): CursorContextUsage | undefined {
  if (!cursorStoreExists(sessionId, root)) return undefined;
  const mod = loadSqlite();
  if (!mod) return undefined;
  let db: SqliteDatabase | undefined;
  try {
    db = new mod.DatabaseSync(path.join(root, sessionId, "store.db"), { readOnly: true });
    const rootId = latestRootBlobId(db.prepare("select value from meta").all());
    if (!rootId) return undefined;
    const row = db.prepare("select data from blobs where id = ?").get(rootId) as { data?: unknown } | undefined;
    return row?.data instanceof Uint8Array ? parseRootBlob(row.data) : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // already closed
    }
  }
}

/** Meta values are hex-encoded JSON (plain JSON is accepted too). */
export function latestRootBlobId(rows: unknown[]): string | undefined {
  for (const row of rows) {
    const value = (row as { value?: unknown } | null)?.value;
    if (typeof value !== "string") continue;
    const text = /^[0-9a-f]+$/i.test(value) && value.length % 2 === 0 ? Buffer.from(value, "hex").toString("utf8") : value;
    try {
      const meta = JSON.parse(text) as { latestRootBlobId?: unknown };
      if (typeof meta.latestRootBlobId === "string" && /^[0-9a-f]+$/i.test(meta.latestRootBlobId)) {
        return meta.latestRootBlobId;
      }
    } catch {
      // not JSON
    }
  }
  return undefined;
}

/**
 * Root conversation blob (protobuf): field 1 repeats message blob hashes; field 5 is the
 * context window status {1: used, 2: size, 3: {3: repeated {1: id, 2: label, 3: tokens}}}.
 */
export function parseRootBlob(data: Uint8Array): CursorContextUsage | undefined {
  const root = decodeFields(data);
  if (!root) return undefined;
  const messages = root.filter((f) => f.no === 1 && f.bytes !== undefined).length;
  const statusBytes = lastBytes(root, 5);
  const status = statusBytes ? decodeFields(statusBytes) : undefined;
  if (!status) return undefined;
  const used = lastNumber(status, 1);
  const size = lastNumber(status, 2);
  if (used === undefined || size === undefined || size <= 0) return undefined;
  const categories: ContextCategory[] = [];
  const breakdownBytes = lastBytes(status, 3);
  const breakdown = breakdownBytes ? decodeFields(breakdownBytes) : undefined;
  for (const field of breakdown ?? []) {
    if (field.no !== 3 || !field.bytes) continue;
    const category = decodeFields(field.bytes);
    if (!category) continue;
    const id = lastString(category, 1);
    if (!id) continue;
    categories.push({ id, label: lastString(category, 2) ?? id, tokens: lastNumber(category, 3) ?? 0 });
  }
  return { used, size, categories, messages };
}

interface ProtoField {
  no: number;
  num?: number;
  bytes?: Uint8Array;
}

function decodeFields(buf: Uint8Array): ProtoField[] | undefined {
  const out: ProtoField[] = [];
  let pos = 0;
  const varint = (): number | undefined => {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      if (pos >= buf.length) return undefined;
      const byte = buf[pos++];
      result += (byte & 0x7f) * scale;
      if (byte < 0x80) return result;
      scale *= 128;
    }
    return undefined;
  };
  while (pos < buf.length) {
    const key = varint();
    if (key === undefined) return undefined;
    const no = Math.floor(key / 8);
    const wire = key % 8;
    if (no === 0) return undefined;
    if (wire === 0) {
      const num = varint();
      if (num === undefined) return undefined;
      out.push({ no, num });
    } else if (wire === 2) {
      const len = varint();
      if (len === undefined || pos + len > buf.length) return undefined;
      out.push({ no, bytes: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else {
      return undefined;
    }
  }
  return pos === buf.length ? out : undefined;
}

function lastNumber(fields: ProtoField[], no: number): number | undefined {
  for (let i = fields.length - 1; i >= 0; i--) if (fields[i].no === no && fields[i].num !== undefined) return fields[i].num;
  return undefined;
}

function lastBytes(fields: ProtoField[], no: number): Uint8Array | undefined {
  for (let i = fields.length - 1; i >= 0; i--) if (fields[i].no === no && fields[i].bytes) return fields[i].bytes;
  return undefined;
}

function lastString(fields: ProtoField[], no: number): string | undefined {
  const bytes = lastBytes(fields, no);
  return bytes ? Buffer.from(bytes).toString("utf8") : undefined;
}
