import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { ChildProcessTransport } from "../src/acp/transport";
import { AcpClient, JsonRpcError } from "../src/acp/client";
import { AcpSession, isAuthError, type SessionHandlers } from "../src/acp/session";
import type { ContentBlock, SessionUpdate } from "../src/acp/types";
import type { QuestionAnswer } from "../src/webview/protocol";

// esbuild bundles tests to out/test as CJS, keeping __dirname.
const agentPath = path.join(__dirname, "..", "..", "test", "fake-agent.mjs");

interface Harness {
  transport: ChildProcessTransport;
  client: AcpClient;
  session: AcpSession;
  updates: SessionUpdate[];
  closed: Promise<number | null>;
}

function createHarness(extraOnUpdate?: (update: SessionUpdate) => void): Harness {
  const transport = new ChildProcessTransport({
    command: process.execPath,
    args: [agentPath],
    cwd: process.cwd(),
  });

  const updates: SessionUpdate[] = [];
  let resolveClosed: (code: number | null) => void = () => {};
  const closed = new Promise<number | null>((resolve) => {
    resolveClosed = resolve;
  });

  const client = new AcpClient(transport, {
    onClose: (code) => resolveClosed(code),
  });

  const handlers: SessionHandlers = {
    onUpdate: (update) => {
      updates.push(update);
      if (extraOnUpdate) extraOnUpdate(update);
    },
    onQuestion: async (): Promise<QuestionAnswer> => ({
      action: "accept",
      content: { strategy: "bold" },
    }),
    onNotice: () => {},
    onAuthRequired: () => {},
    onConfig: () => {},
    onOpenUrl: () => {},
    onPermission: async () => ({ outcome: "cancelled" }),
    onModes: () => {},
    onCommands: () => {},
  };

  const session = new AcpSession(client, {
    agentCwd: "/workspace",
    permissionMode: "auto",
    handlers,
  });

  transport.start();
  return { transport, client, session, updates, closed };
}

function textPrompt(text: string): ContentBlock[] {
  return [{ type: "text", text }];
}

function updateText(update: SessionUpdate): string {
  const content = (update as { content?: { text?: unknown } }).content;
  return content && typeof content.text === "string" ? content.text : "";
}

test("default prompt streams updates, answers elicitation and completes", { timeout: 20000 }, async () => {
  const h = createHarness();
  try {
    await h.session.initialize();
    await h.session.newSession();

    const result = await h.session.prompt(textPrompt("hello"));
    assert.equal(result.stopReason, "end_turn");

    const kinds = h.updates.map((update) => update.sessionUpdate);
    assert.ok(kinds.includes("agent_thought_chunk"), "missing thought update");
    assert.ok(kinds.includes("tool_call"), "missing tool_call update");
    assert.ok(kinds.includes("plan"), "missing plan update");

    const text = h.updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map(updateText)
      .join("");
    assert.ok(text.includes("chose bold"), "unexpected assistant text: " + text);
  } finally {
    await h.transport.kill();
  }
});

test("auth errors are reported through isAuthError", { timeout: 20000 }, async () => {
  const h = createHarness();
  try {
    await h.session.initialize();
    await h.session.newSession();

    let caught: unknown;
    try {
      await h.session.prompt(textPrompt("auth"));
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof JsonRpcError);
    assert.equal(isAuthError(caught), true);
  } finally {
    await h.transport.kill();
  }
});

test("a crashing agent closes the transport and rejects the pending prompt", { timeout: 20000 }, async () => {
  const h = createHarness();
  try {
    await h.session.initialize();
    await h.session.newSession();

    let rejected: unknown;
    const outcome = await h.session.prompt(textPrompt("crash")).then(
      () => "resolved",
      (err: unknown) => {
        rejected = err;
        return "rejected";
      },
    );

    assert.equal(outcome, "rejected");
    await h.closed;
    assert.ok(rejected instanceof Error);
  } finally {
    await h.transport.kill();
  }
});

test("session.cancel stops a running prompt", { timeout: 20000 }, async () => {
  let resolveWorking: () => void = () => {};
  const working = new Promise<void>((resolve) => {
    resolveWorking = resolve;
  });

  const h = createHarness((update) => {
    if (updateText(update) === "working") resolveWorking();
  });

  try {
    await h.session.initialize();
    await h.session.newSession();

    const prompt = h.session.prompt(textPrompt("cancel"));
    await working;
    await h.session.cancel();

    const result = await prompt;
    assert.equal(result.stopReason, "cancelled");
  } finally {
    await h.transport.kill();
  }
});

test("permission requests select allow_once", { timeout: 20000 }, async () => {
  const h = createHarness();
  try {
    await h.session.initialize();
    await h.session.newSession();

    let permissionResult: unknown;
    h.client.setRequestHandler(async (method, params) => {
      const result = await h.session.handleAgentRequest(method, params);
      if (method === "session/request_permission") permissionResult = result;
      return result;
    });

    const result = await h.session.prompt(textPrompt("permission"));
    assert.equal(result.stopReason, "end_turn");
    assert.deepEqual(permissionResult, { outcome: { outcome: "selected", optionId: "a1" } });

    const kinds = h.updates.map((update) => update.sessionUpdate);
    assert.ok(kinds.includes("tool_call"), "missing tool_call update");
    assert.ok(kinds.includes("tool_call_update"), "missing tool_call_update");
  } finally {
    await h.transport.kill();
  }
});

test("declared compaction support yields usage, compaction updates and turn usage", { timeout: 20000 }, async () => {
  const h = createHarness();
  try {
    await h.session.initialize();
    await h.session.newSession();

    const result = await h.session.prompt(textPrompt("usage"));
    assert.equal(result.usage?.inputTokens, 1200);
    assert.equal(result.usage?.totalTokens, 181500);

    const kinds = h.updates.map((update) => update.sessionUpdate);
    assert.equal(kinds.filter((kind) => kind === "usage_update").length, 2);
    assert.deepEqual(
      h.updates.filter((update) => update.sessionUpdate === "compaction_update").map((update) => (update as { status?: string }).status),
      ["in_progress", "completed"],
    );
    assert.equal(kinds.filter((kind) => kind === "compaction_summary_chunk").length, 2);
  } finally {
    await h.transport.kill();
  }
});
