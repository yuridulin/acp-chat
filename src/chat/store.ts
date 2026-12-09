// Chat persistence: one JSON file per chat under <dir>/<id>.json.
// This file must NOT import vscode.

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

import type { ChatItem, ContextItem, UsageView } from "../webview/protocol";

export interface StoredChat {
  id: string;
  title: string;
  agentId?: string;
  sessionId?: string;
  /** A session shown for reading only; not bound until the user resumes it. */
  historySessionId?: string;
  createdAt: number;
  updatedAt: number;
  items: ChatItem[];
  draft: string;
  context: ContextItem[];
  model?: string | null;
  config: Record<string, string>;
  usage?: UsageView;
}

const MAX_FIELD = 30000;
const TRUNCATION_SUFFIX = "...[truncated]";

/** Deep-copy JSON-like data, truncating any string longer than MAX_FIELD. */
function cloneTruncated(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (typeof value === "string") {
    return value.length > MAX_FIELD ? value.slice(0, MAX_FIELD) + TRUNCATION_SUFFIX : value;
  }
  if (value === null || typeof value !== "object") return value;
  const object = value as object;
  const existing = seen.get(object);
  if (existing !== undefined) return existing;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(object, out);
    for (const entry of value) out.push(cloneTruncated(entry, seen));
    return out;
  }
  const out: Record<string, unknown> = {};
  seen.set(object, out);
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = cloneTruncated(entry, seen);
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function normalize(data: Record<string, unknown>): StoredChat {
  return {
    id: data.id as string,
    title: typeof data.title === "string" ? data.title : "New chat",
    agentId: typeof data.agentId === "string" ? data.agentId : undefined,
    sessionId: typeof data.sessionId === "string" ? data.sessionId : undefined,
    historySessionId: typeof data.historySessionId === "string" ? data.historySessionId : undefined,
    createdAt: asNumber(data.createdAt, 0),
    updatedAt: asNumber(data.updatedAt, 0),
    items: Array.isArray(data.items) ? (data.items as ChatItem[]) : [],
    draft: typeof data.draft === "string" ? data.draft : "",
    context: Array.isArray(data.context) ? (data.context as ContextItem[]) : [],
    model: typeof data.model === "string" ? data.model : null,
    config: isRecord(data.config) ? (data.config as Record<string, string>) : {},
    usage: isRecord(data.usage) ? (data.usage as unknown as UsageView) : undefined,
  };
}

export class ChatStore {
  constructor(private readonly dir: string) {}

  private fileFor(id: string): string {
    return path.join(this.dir, id + ".json");
  }

  async load(id: string): Promise<StoredChat | null> {
    try {
      const raw = await fs.readFile(this.fileFor(id), "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || typeof parsed.id !== "string") return null;
      return normalize(parsed);
    } catch {
      return null;
    }
  }

  async save(chat: StoredChat): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    const copy: StoredChat = {
      ...chat,
      items: cloneTruncated(chat.items, new WeakMap()) as ChatItem[],
      context: chat.context.map((item) => ({ ...item })),
      config: { ...chat.config },
    };
    const target = this.fileFor(chat.id);
    const tmp = target + "." + randomUUID() + ".tmp";
    await fs.writeFile(tmp, JSON.stringify(copy, null, 2), "utf8");
    await fs.rename(tmp, target);
  }

  async delete(id: string): Promise<void> {
    try {
      await fs.unlink(this.fileFor(id));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  /** Latest saved chat linked to this ACP session id, if any. */
  async findBySessionId(sessionId: string): Promise<StoredChat | null> {
    let best: StoredChat | null = null;
    for (const entry of await this.list()) {
      const chat = await this.load(entry.id);
      if (!chat || chat.sessionId !== sessionId || chat.items.length === 0) continue;
      if (!best || chat.updatedAt > best.updatedAt) best = chat;
    }
    return best;
  }

  async list(): Promise<{ id: string; title: string; updatedAt: number }[]> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(this.dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const result: { id: string; title: string; updatedAt: number }[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const raw = await fs.readFile(path.join(this.dir, entry.name), "utf8");
        const data: unknown = JSON.parse(raw);
        if (!isRecord(data) || typeof data.id !== "string") continue;
        result.push({
          id: data.id,
          title: typeof data.title === "string" ? data.title : "New chat",
          updatedAt: asNumber(data.updatedAt, 0),
        });
      } catch {
        // Unreadable or corrupt file: ignore it.
      }
    }
    result.sort((a, b) => b.updatedAt - a.updatedAt);
    return result;
  }
}
