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

function createHarness(extraOnUpdate?: (update: SessionUpdate) => void, env?: Record<string, string>): Harness {
  const transport = new ChildProcessTransport({
    command: process.execPath,
    args: [agentPath],
    cwd: process.cwd(),
    env,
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

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("timeout waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a steering-capable agent takes a mid-turn message without a second prompt", { timeout: 20000 }, async () => {
  const h = createHarness();
  try {
    await h.session.initialize();
    assert.equal(h.session.steeringSupported, true);
    await h.session.newSession();

    const running = h.session.prompt(textPrompt("slow"));
    await waitFor(() =>
      h.updates.some(
        (update) => update.sessionUpdate === "agent_message_chunk" && updateText(update).includes("slow start"),
      ),
    );

    const steer = await h.session.steer(textPrompt("adjust"));
    assert.equal(steer.outcome, "injected");

    const result = await running;
    assert.equal(result.stopReason, "end_turn");
    const chunks = h.updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map(updateText);
    const text = chunks.join("");
    assert.ok(text.includes("steered: adjust."), "steer was not injected: " + text);
    assert.ok(text.endsWith("tick 2. "), "the original turn did not finish: " + text);
  } finally {
    await h.transport.kill();
  }
});

test("steering into an idle session leaves the message with the client", { timeout: 20000 }, async () => {
  const h = createHarness();
  try {
    await h.session.initialize();
    await h.session.newSession();

    const steer = await h.session.steer(textPrompt("later"));
    assert.equal(steer.outcome, "promptRequired");
    assert.equal(h.updates.length, 0, "an idle steer must not start a turn");
  } finally {
    await h.transport.kill();
  }
});

test("an agent without steering support is detected during initialize", { timeout: 20000 }, async () => {
  const h = createHarness(undefined, { FAKE_AGENT_NO_STEERING: "1" });
  try {
    await h.session.initialize();
    assert.equal(h.session.steeringSupported, false);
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
