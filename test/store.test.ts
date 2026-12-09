import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatStore, type StoredChat } from "../src/chat/store";
import type { ChatItem } from "../src/webview/protocol";

type ToolItem = Extract<ChatItem, { kind: "tool" }>;
type AssistantItem = Extract<ChatItem, { kind: "assistant" }>;

function makeChat(id: string, overrides: Partial<StoredChat> = {}): StoredChat {
  return {
    id,
    title: "Chat " + id,
    createdAt: 1000,
    updatedAt: 2000,
    items: [],
    draft: "",
    context: [],
    config: {},
    ...overrides,
  };
}

async function withStore(fn: (store: ChatStore, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "acp-chat-store-"));
  try {
    await fn(new ChatStore(dir), dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test("saves and loads a chat roundtrip", async () => {
  await withStore(async (store) => {
    const chat = makeChat("a", {
      historySessionId: "session-preview",
      draft: "draft text",
      model: "m2",
      config: { model: "m2" },
      context: [{ kind: "file", label: "a.ts", path: "/w/a.ts" }],
      items: [{ kind: "user", id: "u1", text: "hello", context: [] }],
    });
    await store.save(chat);

    const loaded = await store.load("a");
    assert.ok(loaded);
    assert.equal(loaded.id, "a");
    assert.equal(loaded.title, "Chat a");
    assert.equal(loaded.historySessionId, "session-preview");
    assert.equal(loaded.createdAt, 1000);
    assert.equal(loaded.updatedAt, 2000);
    assert.equal(loaded.draft, "draft text");
    assert.equal(loaded.model, "m2");
    assert.deepEqual(loaded.config, { model: "m2" });
    assert.deepEqual(loaded.context, [{ kind: "file", label: "a.ts", path: "/w/a.ts" }]);
    assert.equal(loaded.items.length, 1);
    assert.equal(loaded.items[0].kind, "user");
    if (loaded.items[0].kind === "user") assert.equal(loaded.items[0].text, "hello");
  });
});

test("truncates long string fields before writing", async () => {
  await withStore(async (store) => {
    const rawOutput = "x".repeat(40000);
    const rawInput = "y".repeat(35000);
    const text = "z".repeat(40000);
    const toolItem = {
      kind: "tool" as const,
      id: "t1",
      toolCallId: "tc1",
      title: "Tool",
      toolKind: "other" as const,
      status: "completed" as const,
      content: [],
      locations: [],
      rawInput,
      rawOutput,
    };
    const assistantItem = { kind: "assistant" as const, id: "a1", text };
    await store.save(makeChat("long", { items: [toolItem, assistantItem] }));

    // The caller's object must not be mutated by the deep copy.
    assert.equal(toolItem.rawOutput.length, 40000);
    assert.equal(toolItem.rawInput.length, 35000);
    assert.equal(assistantItem.text.length, 40000);

    const loaded = await store.load("long");
    assert.ok(loaded);
    const loadedTool = loaded.items.find((item): item is ToolItem => item.kind === "tool");
    assert.ok(loadedTool);
    assert.equal(loadedTool.rawOutput?.length, 30014);
    assert.ok(loadedTool.rawOutput?.startsWith("x".repeat(100)));
    assert.ok(loadedTool.rawOutput?.endsWith("...[truncated]"));
    assert.equal(loadedTool.rawInput?.length, 30014);

    const loadedAssistant = loaded.items.find((item): item is AssistantItem => item.kind === "assistant");
    assert.ok(loadedAssistant);
    assert.equal(loadedAssistant.text.length, 30014);
    assert.ok(loadedAssistant.text.endsWith("...[truncated]"));
  });
});

test("returns null for missing and corrupt files", async () => {
  await withStore(async (store, dir) => {
    assert.equal(await store.load("missing"), null);
    await writeFile(path.join(dir, "bad.json"), "{ this is not json", "utf8");
    assert.equal(await store.load("bad"), null);
  });
});

test("lists chat metadata and ignores unreadable files", async () => {
  await withStore(async (store, dir) => {
    await store.save(makeChat("one", { updatedAt: 10 }));
    await store.save(makeChat("two", { updatedAt: 20 }));
    await writeFile(path.join(dir, "junk.json"), "garbage", "utf8");

    const list = await store.list();
    assert.equal(list.length, 2);
    const byId = new Map(list.map((entry) => [entry.id, entry]));
    assert.equal(byId.get("one")?.title, "Chat one");
    assert.equal(byId.get("one")?.updatedAt, 10);
    assert.equal(byId.get("two")?.title, "Chat two");
    assert.equal(byId.get("two")?.updatedAt, 20);
  });
});

test("deletes a stored chat", async () => {
  await withStore(async (store) => {
    await store.save(makeChat("gone"));
    await store.delete("gone");
    assert.equal(await store.load("gone"), null);
    assert.deepEqual(await store.list(), []);
  });
});
