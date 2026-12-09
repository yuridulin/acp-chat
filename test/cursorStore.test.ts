import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  cursorConfigDir,
  latestRootBlobId,
  parseRootBlob,
  readCursorContext,
  readCursorSessionTranscript,
} from "../src/acp/cursorStore";

function varint(value: number): number[] {
  const out: number[] = [];
  while (value >= 0x80) {
    out.push((value % 128) | 0x80);
    value = Math.floor(value / 128);
  }
  out.push(value);
  return out;
}
const num = (no: number, value: number): number[] => [...varint(no * 8), ...varint(value)];
const bytes = (no: number, data: number[] | Uint8Array): number[] => [...varint(no * 8 + 2), ...varint(data.length), ...data];
const str = (no: number, text: string): number[] => bytes(no, [...Buffer.from(text, "utf8")]);

function category(id: string, label: string, tokens?: number): number[] {
  return [...str(1, id), ...str(2, label), ...(tokens === undefined ? [] : num(3, tokens)), ...num(4, (tokens ?? 0) * 4)];
}

function rootBlob(messages: number, used: number, size: number, summarized?: number): Uint8Array {
  const breakdown = [
    ...num(1, used),
    ...num(2, size),
    ...bytes(3, category("system_prompt", "System prompt", 507)),
    ...bytes(3, category("summarized_conversation", "Summarized conversation", summarized)),
    ...bytes(3, category("conversation", "Conversation", used - 507 - (summarized ?? 0))),
  ];
  const status = [...num(1, used), ...num(2, size), ...bytes(3, breakdown)];
  const parts: number[] = [];
  for (let i = 0; i < messages; i++) parts.push(...bytes(1, new Array(32).fill(i)));
  parts.push(...bytes(5, status), ...str(22, "cli"), ...num(26, 1796465564001));
  return Uint8Array.from(parts);
}

test("parseRootBlob reads the context window status and breakdown", () => {
  const usage = parseRootBlob(rootBlob(6, 9950, 256000));
  assert.deepEqual(usage, {
    used: 9950,
    size: 256000,
    messages: 6,
    categories: [
      { id: "system_prompt", label: "System prompt", tokens: 507 },
      { id: "summarized_conversation", label: "Summarized conversation", tokens: 0 },
      { id: "conversation", label: "Conversation", tokens: 9443 },
    ],
  });
});

test("parseRootBlob rejects blobs without a status or with garbage", () => {
  assert.equal(parseRootBlob(Uint8Array.from(bytes(1, new Array(32).fill(1)))), undefined);
  assert.equal(parseRootBlob(Uint8Array.from([0xff, 0xff, 0xff])), undefined);
  assert.equal(parseRootBlob(new Uint8Array()), undefined);
});

test("latestRootBlobId decodes hex-encoded and plain JSON meta values", () => {
  const meta = JSON.stringify({ agentId: "a", latestRootBlobId: "f9a864af" });
  assert.equal(latestRootBlobId([{ value: Buffer.from(meta).toString("hex") }]), "f9a864af");
  assert.equal(latestRootBlobId([{ value: meta }]), "f9a864af");
  assert.equal(latestRootBlobId([{ value: "zz" }, { value: 3 }]), undefined);
});

let sqlite: { DatabaseSync: new (file: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): unknown }; close(): void } } | null = null;
try {
  sqlite = require("node:sqlite");
} catch {
  sqlite = null;
}

test("readCursorContext reads the latest root blob from a session store", { skip: sqlite === null }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-store-"));
  const sessionId = "9a4b9a55-4aab-4a81-bcce-3132d90314d0";
  fs.mkdirSync(path.join(root, sessionId));
  const db = new sqlite!.DatabaseSync(path.join(root, sessionId, "store.db"));
  db.exec("create table blobs (id text primary key, data blob); create table meta (key text primary key, value text);");
  db.prepare("insert into blobs values (?, ?)").run("aa11", rootBlob(4, 5000, 200000));
  db.prepare("insert into blobs values (?, ?)").run("bb22", rootBlob(2, 1200, 200000, 800));
  const meta = JSON.stringify({ latestRootBlobId: "bb22", blobEncryptionKey: "secret" });
  db.prepare("insert into meta values (?, ?)").run("0", Buffer.from(meta).toString("hex"));
  db.close();

  const usage = readCursorContext(sessionId, root);
  assert.equal(usage?.used, 1200);
  assert.equal(usage?.messages, 2);
  assert.equal(usage?.categories.find((c) => c.id === "summarized_conversation")?.tokens, 800);
  assert.equal(readCursorContext("missing", root), undefined);
  assert.equal(readCursorContext("../escape", root), undefined);
  fs.rmSync(root, { recursive: true, force: true });
});

function blobId(seed: number): Uint8Array {
  const id = new Uint8Array(32);
  id[31] = seed;
  return id;
}

function insertBlob(
  db: { prepare(sql: string): { run(...a: unknown[]): unknown } },
  id: Uint8Array,
  data: Uint8Array,
): void {
  db.prepare("insert into blobs values (?, ?)").run(Buffer.from(id).toString("hex"), data);
}

test("readCursorSessionTranscript reads user and assistant text", { skip: sqlite === null }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-transcript-"));
  const sessionId = "9a4b9a55-4aab-4a81-bcce-3132d90314d0";
  fs.mkdirSync(path.join(root, sessionId));
  const userId = blobId(1);
  const assistantId = blobId(2);
  const stepId = blobId(3);
  const agentTurnId = blobId(4);
  const turnId = blobId(5);
  const rootId = blobId(6);
  const db = new sqlite!.DatabaseSync(path.join(root, sessionId, "store.db"));
  db.exec("create table blobs (id text primary key, data blob); create table meta (key text primary key, value text);");
  insertBlob(db, userId, Uint8Array.from(str(1, "Привет из прошлой сессии")));
  insertBlob(db, assistantId, Uint8Array.from(str(1, "Ответ ассистента")));
  insertBlob(db, stepId, Uint8Array.from(bytes(1, [...assistantId])));
  insertBlob(db, agentTurnId, Uint8Array.from([...bytes(1, [...userId]), ...bytes(2, [...stepId])]));
  insertBlob(db, turnId, Uint8Array.from(bytes(1, [...agentTurnId])));
  insertBlob(db, rootId, Uint8Array.from(bytes(8, [...turnId])));
  const meta = JSON.stringify({ agentId: sessionId, latestRootBlobId: Buffer.from(rootId).toString("hex"), name: "Тестовый чат" });
  db.prepare("insert into meta values (?, ?)").run("0", Buffer.from(meta).toString("hex"));
  db.close();

  const transcript = readCursorSessionTranscript(sessionId, root);
  assert.deepEqual(transcript?.lines, [
    { role: "user", text: "Привет из прошлой сессии" },
    { role: "assistant", text: "Ответ ассистента" },
  ]);
  assert.equal(transcript?.title, "Тестовый чат");
  assert.equal(transcript?.partial, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test("readCursorSessionTranscript strips user_query tags", { skip: sqlite === null }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-transcript-"));
  const sessionId = "11111111-2222-3333-4444-555555555555";
  fs.mkdirSync(path.join(root, sessionId));
  const userId = blobId(11);
  const agentTurnId = blobId(12);
  const turnId = blobId(13);
  const rootId = blobId(14);
  const db = new sqlite!.DatabaseSync(path.join(root, sessionId, "store.db"));
  db.exec("create table blobs (id text primary key, data blob); create table meta (key text primary key, value text);");
  insertBlob(db, userId, Uint8Array.from(str(1, "prefix <user_query>Только вопрос</user_query> suffix")));
  insertBlob(db, agentTurnId, Uint8Array.from(bytes(1, [...userId])));
  insertBlob(db, turnId, Uint8Array.from(bytes(1, [...agentTurnId])));
  insertBlob(db, rootId, Uint8Array.from(bytes(8, [...turnId])));
  const meta = JSON.stringify({ agentId: sessionId, latestRootBlobId: Buffer.from(rootId).toString("hex") });
  db.prepare("insert into meta values (?, ?)").run("0", Buffer.from(meta).toString("hex"));
  db.close();

  const transcript = readCursorSessionTranscript(sessionId, root);
  assert.equal(transcript?.lines[0]?.text, "Только вопрос");
  fs.rmSync(root, { recursive: true, force: true });
});

test("readCursorSessionTranscript reads JSON message blobs from the current store", { skip: sqlite === null }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-json-transcript-"));
  const sessionId = "22222222-3333-4444-5555-666666666666";
  fs.mkdirSync(path.join(root, sessionId));
  const systemId = blobId(21);
  const userId = blobId(22);
  const toolId = blobId(23);
  const assistantId = blobId(24);
  const rootId = blobId(25);
  const db = new sqlite!.DatabaseSync(path.join(root, sessionId, "store.db"));
  db.exec("create table blobs (id text primary key, data blob); create table meta (key text primary key, value text);");
  const json = (value: unknown): Uint8Array => Buffer.from(JSON.stringify(value), "utf8");
  insertBlob(db, systemId, json({ role: "system", content: "system prompt" }));
  insertBlob(
    db,
    userId,
    json({
      role: "user",
      content: [
        { type: "text", text: "<user_info>workspace</user_info>" },
        { type: "text", text: "<timestamp>now</timestamp>\n<user_query>Сделай задачу</user_query>" },
        { type: "image", image: { hex: "00" } },
      ],
    }),
  );
  insertBlob(db, toolId, json({ role: "tool", content: [] }));
  insertBlob(
    db,
    assistantId,
    json({
      role: "assistant",
      content: [
        { type: "reasoning", text: "", signature: "secret" },
        { type: "text", text: "Готово" },
        { type: "tool-call", toolName: "Read" },
      ],
    }),
  );
  insertBlob(db, rootId, Uint8Array.from([...bytes(1, [...systemId]), ...bytes(1, [...userId]), ...bytes(1, [...toolId]), ...bytes(1, [...assistantId])]));
  const meta = JSON.stringify({ name: "JSON чат", latestRootBlobId: Buffer.from(rootId).toString("hex") });
  db.prepare("insert into meta values (?, ?)").run("0", Buffer.from(meta).toString("hex"));
  db.close();

  const transcript = readCursorSessionTranscript(sessionId, root);
  assert.deepEqual(transcript?.lines, [
    { role: "user", text: "Сделай задачу" },
    { role: "assistant", text: "Готово" },
  ]);
  assert.equal(transcript?.title, "JSON чат");
  assert.equal(transcript?.partial, true);
  fs.rmSync(root, { recursive: true, force: true });
});

test("cursor config dir follows CURSOR_CONFIG_DIR and XDG_CONFIG_HOME", () => {
  assert.equal(cursorConfigDir({ CURSOR_CONFIG_DIR: "/opt/cursor-cfg" }, "/home/me"), "/opt/cursor-cfg");
  assert.equal(cursorConfigDir({ XDG_CONFIG_HOME: "/home/me/.config" }, "/home/me"), path.join("/home/me/.config", "cursor"));
  assert.equal(cursorConfigDir({}, "/home/me"), path.join("/home/me", ".cursor"));
});
