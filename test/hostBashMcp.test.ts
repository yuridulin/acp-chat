import { describe, it, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as http from "node:http";
import * as path from "node:path";
import {
  findGitBash,
  HostBashMcpServer,
  resolveHostCwd,
} from "../src/host/hostBashMcp";
import type { PermissionMode } from "../src/acp/permissions";

function postJson(
  port: number,
  urlPath: string,
  body: unknown,
  token?: string,
): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const raw = JSON.stringify(body);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(raw)),
    };
    if (token !== undefined) headers.Authorization = `Bearer ${token}`;
    const req = http.request(
      { host: "127.0.0.1", port, path: urlPath, method: "POST", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: any = text;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            // leave raw
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers });
        });
      },
    );
    req.on("error", reject);
    req.end(raw);
  });
}

describe("hostBashMcp", () => {
  let server: HostBashMcpServer | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it("maps container paths to host workspace paths in resolveHostCwd", () => {
    const root = "D:\\Life\\acp-chat";
    const map = [{ from: "/workspace", to: root }];
    assert.equal(resolveHostCwd(undefined, root, map), root);
    assert.equal(
      resolveHostCwd("/workspace/src", root, map).toLowerCase(),
      path.normalize("D:\\Life\\acp-chat\\src").toLowerCase(),
    );
    assert.equal(
      resolveHostCwd("test", root, map).toLowerCase(),
      path.resolve(root, "test").toLowerCase(),
    );
  });

  it("finds Git Bash on this machine", () => {
    const bash = findGitBash();
    assert.ok(bash, "Expected bash executable to be auto-detected");
  });

  it("enforces bearer auth and serves initialize / tools/list / tools/call", async () => {
    server = new HostBashMcpServer();
    const port = await server.ensureStarted();
    let mode: PermissionMode = "auto";
    const route = server.registerRoute({
      workspaceRoot: process.cwd(),
      pathMap: [{ from: "/workspace", to: process.cwd() }],
      permissionMode: () => mode,
    });

    // Missing / wrong token rejected.
    const unauth = await postJson(port, route.path, { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(unauth.status, 401);
    const badAuth = await postJson(port, route.path, { jsonrpc: "2.0", id: 1, method: "ping" }, "wrong");
    assert.equal(badAuth.status, 401);

    // Initialize + notification.
    const init = await postJson(
      port,
      route.path,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      route.token,
    );
    assert.equal(init.status, 200);
    assert.equal(init.body.result.protocolVersion, "2025-03-26");
    assert.ok(init.headers["mcp-session-id"]);

    const notif = await postJson(
      port,
      route.path,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      route.token,
    );
    assert.equal(notif.status, 202);

    // tools/list exposes host_bash.
    const list = await postJson(
      port,
      route.path,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      route.token,
    );
    assert.equal(list.status, 200);
    assert.equal(list.body.result.tools.length, 1);
    assert.equal(list.body.result.tools[0].name, "host_bash");

    // tools/call executes real bash command in mapped cwd.
    const call = await postJson(
      port,
      route.path,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "host_bash",
          arguments: { command: "echo hello-from-host", cwd: "/workspace" },
        },
      },
      route.token,
    );
    assert.equal(call.status, 200);
    assert.equal(call.body.result.isError, false);
    const text: string = call.body.result.content[0].text;
    assert.match(text, /exit_code: 0/);
    assert.match(text, /hello-from-host/);

    // Non-zero exit code surfaces exit_code and isError=true.
    const fail = await postJson(
      port,
      route.path,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "host_bash",
          arguments: { command: "echo err-msg >&2; exit 7" },
        },
      },
      route.token,
    );
    assert.equal(fail.body.result.isError, true);
    assert.match(fail.body.result.content[0].text, /exit_code: 7/);
    assert.match(fail.body.result.content[0].text, /err-msg/);

    // readOnly permissionMode blocks execution.
    mode = "readOnly";
    const denied = await postJson(
      port,
      route.path,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "host_bash", arguments: { command: "echo nope" } },
      },
      route.token,
    );
    assert.equal(denied.body.result.isError, true);
    assert.match(denied.body.result.content[0].text, /readOnly/);

    // Unregistering route returns 404.
    route.unregister();
    const gone = await postJson(
      port,
      route.path,
      { jsonrpc: "2.0", id: 6, method: "ping" },
      route.token,
    );
    assert.equal(gone.status, 404);
  });
});
