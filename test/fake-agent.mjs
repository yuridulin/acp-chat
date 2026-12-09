#!/usr/bin/env node
// Minimal fake ACP agent used by the integration tests.
// Plain Node ESM, no dependencies. Line-based JSON-RPC over stdin/stdout.

import readline from "node:readline";

const SESSION_ID = "fake-session-1";

let nextRequestId = 1000;
const pending = new Map();
let cancelPrompt = null;
let compactionCapable = false;
// Running prompt on this single-session agent, used by _session/steering.
let activePrompt = null;

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function respond(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

function request(method, params) {
  const id = nextRequestId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function update(sessionId, payload) {
  notify("session/update", { sessionId, update: payload });
}

function promptText(params) {
  const blocks = Array.isArray(params && params.prompt) ? params.prompt : [];
  const first = blocks.find((b) => b && b.type === "text") || blocks[0];
  return first && typeof first.text === "string" ? first.text : "";
}

async function handlePrompt(msg) {
  const id = msg.id;
  const params = msg.params || {};
  const sessionId = params.sessionId || SESSION_ID;
  const text = promptText(params);

  if (text === "auth") {
    fail(id, -32000, "auth_required");
    return;
  }

  if (text === "crash") {
    process.exit(1);
    return;
  }

  if (text === "permission") {
    await request("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "t1", kind: "execute" },
      options: [
        { optionId: "a1", name: "Allow", kind: "allow_once" },
        { optionId: "r1", name: "Deny", kind: "reject_once" },
      ],
    });
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Permission tool",
      kind: "execute",
      status: "in_progress",
    });
    update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "permission body" } }],
    });
    respond(id, { stopReason: "end_turn" });
    return;
  }

  if (text === "stress") {
    await stressRun(sessionId);
    respond(id, { stopReason: "end_turn" });
    return;
  }

  if (text === "slow") {
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "slow start. " },
    });
    for (let i = 0; i < 3; i++) {
      await sleep(80);
      if (activePrompt) {
        while (activePrompt.steers.length > 0) {
          const steer = activePrompt.steers.shift();
          update(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "steered: " + steer + ". " },
          });
        }
      }
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "tick " + i + ". " },
      });
    }
    respond(id, { stopReason: "end_turn" });
    return;
  }

  // Mirrors OpenCode: context usage, compaction (when the client declares support), turn usage.
  if (text === "usage") {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Long answer. " } });
    update(sessionId, { sessionUpdate: "usage_update", used: 182000, size: 200000, cost: { amount: 0.42, currency: "USD" } });
    if (compactionCapable) {
      update(sessionId, { sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" });
      await sleep(30);
      update(sessionId, { sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "Summary: " } });
      update(sessionId, { sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "fixed the parser." } });
      update(sessionId, { sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" });
      update(sessionId, { sessionUpdate: "usage_update", used: 24000, size: 200000, cost: { amount: 0.45, currency: "USD" } });
    }
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Continued after compaction." } });
    respond(id, {
      stopReason: "end_turn",
      usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 181500, cachedReadTokens: 180000 },
    });
    return;
  }

  if (text === "cancel") {
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "working" },
    });
    await new Promise((resolve) => {
      cancelPrompt = () => {
        cancelPrompt = null;
        resolve();
      };
    });
    respond(id, { stopReason: "cancelled" });
    return;
  }

  update(sessionId, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "thinking..." },
  });
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Hello " },
  });
  update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "tc1",
    title: "Read file",
    kind: "read",
    status: "in_progress",
    locations: [{ path: "/workspace/src/a.ts", line: 3 }],
  });
  update(sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: "tc1",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "file body" } }],
  });

  let answer;
  try {
    answer = await request("elicitation/create", {
      mode: "form",
      sessionId,
      message: "Pick strategy",
      requestedSchema: {
        type: "object",
        properties: {
          strategy: { type: "string", title: "Strategy", enum: ["safe", "bold"] },
        },
        required: ["strategy"],
      },
    });
  } catch {
    answer = { action: "decline" };
  }

  const strategy = answer && answer.content ? answer.content.strategy : "";
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "chose " + strategy },
  });
  update(sessionId, {
    sessionUpdate: "plan",
    entries: [{ content: "step 1", status: "completed" }],
  });
  respond(id, { stopReason: "end_turn" });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function streamChunks(sessionId, kind, text, size, delay) {
  for (let i = 0; i < text.length; i += size) {
    update(sessionId, { sessionUpdate: kind, content: { type: "text", text: text.slice(i, i + size) } });
    if (delay) await sleep(delay);
  }
}

// Manual UI stress run: configure this script as an agent and send "stress".
async function stressRun(sessionId) {
  await streamChunks(sessionId, "agent_thought_chunk", "Читаю спецификацию, потом смотрю структуру и тесты. ".repeat(6), 3, 2);
  const cwd = process.cwd().replace(/\\/g, "/");
  for (const [i, file] of ["README.md", "package.json", "src/extension.ts", "web/chat.ts"].entries()) {
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "r" + i, title: "Read " + file, kind: "read", status: "in_progress", locations: [{ path: cwd + "/" + file }], rawInput: { path: file } });
    await sleep(30);
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "r" + i, status: "completed", rawOutput: { content: "x".repeat(4000) } });
  }
  update(sessionId, { sessionUpdate: "tool_call", toolCallId: "s1", title: "Grep", kind: "search", status: "in_progress", rawInput: { pattern: "renderMarkdown", path: cwd } });
  await sleep(40);
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "s1", status: "completed", rawOutput: { files: [cwd + "/web/chat.ts", cwd + "/web/markdown.ts"] } });
  update(sessionId, { sessionUpdate: "tool_call", toolCallId: "x1", title: "Terminal", kind: "execute", status: "in_progress", rawInput: { command: "npm test" } });
  let out = "";
  for (let i = 0; i < 40; i++) {
    out += `ok ${i} - case ${i}\n`;
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "x1", rawOutput: out });
    await sleep(10);
  }
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "x1", status: "completed", rawOutput: out });
  const body = Array.from({ length: 200 }, (_, i) => `const v${i} = ${i};`).join("\n");
  update(sessionId, { sessionUpdate: "tool_call", toolCallId: "e1", title: "Edit", kind: "edit", status: "completed", content: [{ type: "diff", path: cwd + "/stress.ts", oldText: body, newText: body.replace("const v100 = 100;", "const v100 = compute(100);") }] });
  await streamChunks(sessionId, "agent_thought_chunk", "Пишу итог.", 2, 5);
  const answer =
    "## Итог\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n<kbd>Ctrl</kbd>+<kbd>C</kbd>\n\n" +
    "```mermaid\nflowchart LR\n  A --> B --> C\n```\n\n```html\n<b>preview</b>\n```\n\n" +
    Array.from({ length: 60 }, (_, i) => `- пункт ${i} с \`кодом\` и **жирным**`).join("\n");
  await streamChunks(sessionId, "agent_message_chunk", answer, 2, 1);
}

async function handleRequest(msg) {
  const method = msg.method;
  const params = msg.params || {};
  const sessionId = params.sessionId || SESSION_ID;

  switch (method) {
    case "initialize":
      compactionCapable = !!msg.params?.clientCapabilities?.session?.compaction;
      respond(msg.id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { embeddedContext: true },
        },
        authMethods: [],
        ...(process.env.FAKE_AGENT_NO_STEERING === "1" ? {} : { _meta: { steering: { supported: true } } }),
      });
      return;
    case "session/new":
      respond(msg.id, {
        sessionId: SESSION_ID,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "m1",
            options: [
              { value: "m1", name: "Model 1" },
              { value: "m2", name: "Model 2" },
            ],
          },
        ],
      });
      return;
    case "session/load":
      // Per spec the history replay streams before the load response.
      update(sessionId, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "replayed user" },
      });
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "replayed" },
      });
      respond(msg.id, {});
      return;
    case "session/set_config_option":
    case "session/set_model":
    case "authenticate":
      respond(msg.id, {});
      return;
    case "session/prompt":
      activePrompt = { sessionId, steers: [] };
      try {
        await handlePrompt(msg);
      } finally {
        activePrompt = null;
      }
      return;
    case "_session/steering": {
      const idleBehavior = params._meta && params._meta.steering && params._meta.steering.idleBehavior;
      if (idleBehavior !== "promptRequired") {
        fail(msg.id, -32602, "invalid params");
        return;
      }
      if (activePrompt && activePrompt.sessionId === sessionId) {
        activePrompt.steers.push(promptText(params));
        respond(msg.id, { outcome: "injected" });
      } else {
        respond(msg.id, { outcome: "promptRequired", reason: "noRunningTurn" });
      }
      return;
    }
    default:
      fail(msg.id, -32601, "Method not found: " + method);
      return;
  }
}

function handleNotification(msg) {
  if (msg.method === "session/cancel" && cancelPrompt) {
    cancelPrompt();
  }
}

async function dispatch(msg) {
  if (!msg || typeof msg !== "object") return;

  if (typeof msg.method === "string") {
    if (msg.id === undefined || msg.id === null) {
      handleNotification(msg);
      return;
    }
    try {
      await handleRequest(msg);
    } catch (err) {
      fail(msg.id, -32603, err && err.message ? err.message : "Internal error");
    }
    return;
  }

  if (msg.id !== undefined && ("result" in msg || "error" in msg)) {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error) {
      entry.reject(new Error(msg.error.message || "Request failed"));
    } else {
      entry.resolve(msg.result);
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  void dispatch(msg);
});
