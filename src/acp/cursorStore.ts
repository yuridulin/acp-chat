// Context usage that the Cursor CLI keeps in its local ACP session store
// (<config>/acp-sessions/<sessionId>/store.db). Cursor does not report usage over ACP,
// and the store format is internal, so every step is defensive: surprises yield undefined.
// Config dir matches the CLI: CURSOR_CONFIG_DIR, else $XDG_CONFIG_HOME/cursor, else ~/.cursor.
// This file must NOT import vscode.

import * as fs from "node:fs";
import { promises as fsp } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runDockerCapture } from "./containers";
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

function allBytes(fields: ProtoField[], no: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const field of fields) {
    if (field.no === no && field.bytes) out.push(field.bytes);
  }
  return out;
}

function bytesFields(fields: ProtoField[], no: number): Uint8Array[] {
  return allBytes(fields, no).filter((value) => value.length === 32);
}

function firstString(fields: ProtoField[], no: number): string | undefined {
  for (const field of fields) {
    if (field.no === no && field.bytes) {
      const text = Buffer.from(field.bytes).toString("utf8");
      if (text) return text;
    }
  }
  return undefined;
}

function bytesToHex(data: Uint8Array): string {
  return Buffer.from(data).toString("hex");
}

function stripUserQueryTags(text: string): string {
  const open = text.indexOf("<user_query>");
  const close = text.indexOf("</user_query>");
  if (open >= 0 && close > open) return text.slice(open + "<user_query>".length, close).trim();
  return text;
}

interface CursorMessage {
  role?: unknown;
  content?: unknown;
}

function parseCursorMessage(data: Uint8Array): CursorMessage | undefined {
  // Current Cursor stores keep messages as JSON blobs referenced from the root blob.
  if (data.length === 0 || data[0] !== 0x7b) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(data).toString("utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as CursorMessage)
      : undefined;
  } catch {
    return undefined;
  }
}

function textBlocks(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const candidate = block as { type?: unknown; text?: unknown };
    if (candidate.type === "text" && typeof candidate.text === "string") out.push(candidate.text);
  }
  return out;
}

/** Attachments are appended after the prompt; the transcript shows only what the user typed. */
function stripAcpContext(text: string): string {
  const marker = "\nAdditional ACP context:";
  const index = text.indexOf(marker);
  return (index >= 0 ? text.slice(0, index) : text).trim();
}

/** The prompt is in <user_query>; the rest of a user message is injected context. */
function userTextFromContent(content: unknown): string {
  const chunks = textBlocks(content);
  const queries: string[] = [];
  for (const chunk of chunks) {
    for (const match of chunk.matchAll(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/g)) {
      const text = stripAcpContext(match[1]);
      if (text) queries.push(text);
    }
  }
  if (queries.length > 0) return queries.join("\n\n");
  const text = chunks.join("\n").trim();
  if (!text) return "";
  const stripped = text.replace(/^<timestamp>[\s\S]*?<\/timestamp>\s*/, "").trim();
  if (/^<(user_info|agent_transcripts|rules|dynamic_tools|image_files|always_applied)/.test(stripped)) return "";
  return stripAcpContext(stripped);
}

function assistantTextFromContent(content: unknown): { text: string; skipped: boolean } {
  if (typeof content === "string") return { text: content.trim(), skipped: false };
  if (!Array.isArray(content)) return { text: "", skipped: false };
  const parts: string[] = [];
  let skipped = false;
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const candidate = block as { type?: unknown; text?: unknown };
    if (candidate.type === "text" && typeof candidate.text === "string") {
      if (candidate.text.trim()) parts.push(candidate.text);
    } else if (candidate.type === "reasoning" || candidate.type === "tool-call") {
      skipped = true;
    }
  }
  return { text: parts.join("\n").trim(), skipped };
}

export interface CursorSessionTranscriptLine {
  role: "user" | "assistant";
  text: string;
}

export interface CursorSessionTranscript {
  title?: string;
  lines: CursorSessionTranscriptLine[];
  /** Tool calls, thinking, or shell turns were skipped. */
  partial: boolean;
}

function readMetaJson(sessionId: string, root: string): Record<string, unknown> | undefined {
  try {
    const sidecar = path.join(root, sessionId, "meta.json");
    if (!fs.existsSync(sidecar)) return undefined;
    const parsed: unknown = JSON.parse(fs.readFileSync(sidecar, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function metaRootBlobId(db: SqliteDatabase): string | undefined {
  const rows = db.prepare("select value from meta").all();
  return latestRootBlobId(rows);
}

function metaTitle(db: SqliteDatabase): string | undefined {
  const rows = db.prepare("select value from meta").all();
  for (const row of rows) {
    const value = (row as { value?: unknown } | null)?.value;
    if (typeof value !== "string") continue;
    const text = /^[0-9a-f]+$/i.test(value) && value.length % 2 === 0 ? Buffer.from(value, "hex").toString("utf8") : value;
    try {
      const meta = JSON.parse(text) as { name?: unknown };
      if (typeof meta.name === "string" && meta.name.trim()) return meta.name.trim();
    } catch {
      // not JSON
    }
  }
  return undefined;
}

/** User/assistant text from a Cursor ACP session store for offline reading. */
export function readCursorSessionTranscript(
  sessionId: string,
  root = defaultCursorStoreRoot(),
): CursorSessionTranscript | undefined {
  if (!cursorStoreExists(sessionId, root)) return undefined;
  const mod = loadSqlite();
  if (!mod) return undefined;
  let db: SqliteDatabase | undefined;
  try {
    db = new mod.DatabaseSync(path.join(root, sessionId, "store.db"), { readOnly: true });
    const blob = (hexId: string): Uint8Array | undefined => {
      try {
        const row = db!.prepare("select data from blobs where id = ?").get(hexId.toLowerCase()) as
          | { data?: unknown }
          | undefined;
        return row?.data instanceof Uint8Array ? row.data : undefined;
      } catch {
        return undefined;
      }
    };
    const rootId = metaRootBlobId(db);
    const title = metaTitle(db) ?? (() => {
      const sidecar = readMetaJson(sessionId, root);
      return typeof sidecar?.title === "string" && sidecar.title.trim() ? sidecar.title.trim() : undefined;
    })();
    if (!rootId) return undefined;
    const rootData = blob(rootId);
    if (!rootData) return undefined;
    const rootFields = decodeFields(rootData);
    if (!rootFields) return undefined;

    const lines: CursorSessionTranscriptLine[] = [];
    let partial = false;
    const pushAssistant = (text: string): void => {
      const last = lines[lines.length - 1];
      if (last?.role === "assistant") last.text += "\n\n" + text;
      else lines.push({ role: "assistant", text });
    };

    // Current store: the root blob repeats message blob ids in field 1, each blob is JSON.
    for (const messageId of bytesFields(rootFields, 1)) {
      const data = blob(bytesToHex(messageId));
      if (!data) {
        partial = true;
        continue;
      }
      const message = parseCursorMessage(data);
      if (!message) continue;
      if (message.role === "system") continue;
      if (message.role === "user") {
        const text = userTextFromContent(message.content);
        if (text) lines.push({ role: "user", text });
        else partial = true;
      } else if (message.role === "assistant") {
        const parsed = assistantTextFromContent(message.content);
        if (parsed.text) pushAssistant(parsed.text);
        if (parsed.skipped) partial = true;
      } else {
        partial = true;
      }
    }

    // Older stores kept protobuf turns in field 8.
    for (const turnId of lines.length === 0 ? bytesFields(rootFields, 8) : []) {
      const turnHex = bytesToHex(turnId);
      const turnData = blob(turnHex);
      if (!turnData) {
        partial = true;
        continue;
      }
      const turnFields = decodeFields(turnData);
      if (!turnFields) {
        partial = true;
        continue;
      }
      const agentTurns = bytesFields(turnFields, 1);
      const shellTurns = bytesFields(turnFields, 2);
      if (agentTurns.length + shellTurns.length !== 1) {
        partial = true;
        continue;
      }
      if (shellTurns.length === 1) {
        partial = true;
        continue;
      }
      const agentTurnData = blob(bytesToHex(agentTurns[0]));
      if (!agentTurnData) {
        partial = true;
        continue;
      }
      const agentTurn = decodeFields(agentTurnData);
      if (!agentTurn) {
        partial = true;
        continue;
      }
      const userRefs = bytesFields(agentTurn, 1);
      if (userRefs.length !== 1) {
        partial = true;
        continue;
      }
      const userData = blob(bytesToHex(userRefs[0]));
      const userFields = userData ? decodeFields(userData) : undefined;
      const userText = userFields ? stripUserQueryTags(firstString(userFields, 1) ?? "") : "";
      if (!userText) {
        partial = true;
        continue;
      }
      lines.push({ role: "user", text: userText });

      for (const stepId of bytesFields(agentTurn, 2)) {
        const stepData = blob(bytesToHex(stepId));
        if (!stepData) {
          partial = true;
          continue;
        }
        const stepFields = decodeFields(stepData);
        if (!stepFields) {
          partial = true;
          continue;
        }
        const variants = [1, 2, 3].filter((no) => bytesFields(stepFields, no).length > 0);
        if (variants.length !== 1) {
          partial = true;
          continue;
        }
        if (variants[0] === 2 || variants[0] === 3) {
          partial = true;
          continue;
        }
        const assistantRefs = bytesFields(stepFields, 1);
        if (assistantRefs.length !== 1) {
          partial = true;
          continue;
        }
        const assistantData = blob(bytesToHex(assistantRefs[0]));
        const assistantFields = assistantData ? decodeFields(assistantData) : undefined;
        const assistantText = assistantFields ? firstString(assistantFields, 1) ?? "" : "";
        if (!assistantText) {
          partial = true;
          continue;
        }
        pushAssistant(assistantText);
      }
    }
    if (lines.length === 0) return undefined;
    return { title, lines, partial };
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export interface CursorSessionSnapshot {
  transcript?: CursorSessionTranscript;
  usage?: CursorContextUsage;
}

const CONTAINER_RE = /^[a-f0-9]{12,64}$/i;

/**
 * Read a Cursor session from a live Docker container that mounts the CLI config.
 * The agent's own cid file identifies the container; copying the store lets us
 * parse it without binding the session or keeping the ACP process for it.
 */
export async function readCursorSessionFromContainer(
  sessionId: string,
  containerId: string,
): Promise<CursorSessionSnapshot | undefined> {
  if (!/^[\w-]+$/.test(sessionId) || !CONTAINER_RE.test(containerId)) return undefined;
  const found = await runDockerCapture([
    "exec",
    containerId,
    "sh",
    "-lc",
    'for d in "$XDG_CONFIG_HOME" "$HOME/.config/cursor" "$HOME/.cursor"; do ' +
      `[ -n "$d" ] && [ -f "$d/cursor/acp-sessions/${sessionId}/store.db" ] && echo "$d/cursor" && exit 0; ` +
      `[ -n "$d" ] && [ -f "$d/acp-sessions/${sessionId}/store.db" ] && echo "$d" && exit 0; ` +
      "done",
  ]);
  if (found.code !== 0) return undefined;
  const configRoot = found.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("/"));
  if (!configRoot) return undefined;

  const source = `${configRoot}/acp-sessions/${sessionId}`;
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "acp-cursor-"));
  const targetDir = path.join(tempRoot, sessionId);
  try {
    await fsp.mkdir(targetDir, { recursive: true });
    for (const name of ["store.db", "store.db-wal", "store.db-shm", "meta.json"]) {
      await runDockerCapture(["cp", `${containerId}:${source}/${name}`, path.join(targetDir, name)], 20000);
    }
    if (!fs.existsSync(path.join(targetDir, "store.db"))) return undefined;
    let transcript = readCursorSessionTranscript(sessionId, tempRoot);
    let usage = readCursorContext(sessionId, tempRoot);
    if (!transcript) {
      // A copied WAL/SHM pair can be internally inconsistent; retry from the main file.
      await fsp.rm(path.join(targetDir, "store.db-wal"), { force: true }).catch(() => undefined);
      await fsp.rm(path.join(targetDir, "store.db-shm"), { force: true }).catch(() => undefined);
      transcript = readCursorSessionTranscript(sessionId, tempRoot);
      usage = usage ?? readCursorContext(sessionId, tempRoot);
    }
    return transcript || usage ? { transcript, usage } : undefined;
  } catch {
    return undefined;
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}
