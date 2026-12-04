#!/usr/bin/env node
// Minimal fake ACP agent used by the integration tests.
// Plain Node ESM, no dependencies. Line-based JSON-RPC over stdin/stdout.

import readline from "node:readline";

const SESSION_ID = "fake-session-1";

let nextRequestId = 1000;
const pending = new Map();
let cancelPrompt = null;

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

async function handleRequest(msg) {
  const method = msg.method;
  const params = msg.params || {};
  const sessionId = params.sessionId || SESSION_ID;

  switch (method) {
    case "initialize":
      respond(msg.id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { embeddedContext: true },
        },
        authMethods: [],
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
      respond(msg.id, {});
      update(sessionId, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "replayed user" },
      });
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "replayed" },
      });
      return;
    case "session/set_config_option":
    case "session/set_model":
    case "authenticate":
      respond(msg.id, {});
      return;
    case "session/prompt":
      await handlePrompt(msg);
      return;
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
