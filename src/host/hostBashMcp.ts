// Lightweight HTTP Streamable MCP server exposing host Git Bash to containerized ACP agents.
// Zero external dependencies and NO vscode imports so it can be unit-tested in plain Node.

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { mapAgentToLocal, type PathMapEntry } from "../acp/paths";
import type { PermissionMode } from "../acp/permissions";

export interface HostBashRouteConfig {
  workspaceRoot: string;
  pathMap: PathMapEntry[];
  permissionMode: () => PermissionMode;
  bashPath?: () => string;
  defaultTimeoutMs?: () => number;
  onLog?: (line: string) => void;
  onResult?: (command: string, result: BashRunResult) => void;
}

export interface RegisteredRoute {
  routeId: string;
  token: string;
  path: string;
  unregister(): void;
}

export interface BashRunResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  cwd: string;
  durationMs: number;
}

interface InternalRoute extends HostBashRouteConfig {
  token: string;
  sessionId: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;
const TRUNCATION_NOTE = "\n...[output truncated]";

const HOST_BASH_TOOL = {
  name: "host_bash",
  description:
    "Execute a shell command on the user's Windows host via Git Bash (bash.exe). " +
    "Use this tool whenever you need host-installed toolchains or environment " +
    "(git, cargo, rustc, node, npm, python, dotnet, compilers, tests, local services) " +
    "that are not available inside the container. Container paths such as /workspace/... " +
    "are automatically translated to the corresponding Windows host workspace path.",
  inputSchema: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "Bash command to execute on the host machine.",
      },
      cwd: {
        type: "string",
        description:
          "Working directory (container path like /workspace/subdir, relative path, or Windows path). " +
          "Defaults to the workspace root.",
      },
      timeout_ms: {
        type: "number",
        description: "Command timeout in milliseconds (default 120000, max 600000).",
      },
    },
    required: ["command"],
  },
};

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function bashFromGitRoot(root: string): string | null {
  for (const rel of ["bin\\bash.exe", "usr\\bin\\bash.exe"]) {
    const candidate = path.join(root, rel);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/** Finds Git Bash on Windows without spawning helper processes (where.exe / cmd.exe). */
export function findGitBash(overridePath?: string): string | null {
  const custom = overridePath?.trim();
  if (custom) {
    if (isFile(custom)) return custom;
    if (isDir(custom)) {
      const fromRoot = bashFromGitRoot(custom);
      if (fromRoot) return fromRoot;
    }
    return null;
  }

  if (process.platform !== "win32") {
    for (const candidate of ["/bin/bash", "/usr/bin/bash"]) {
      if (isFile(candidate)) return candidate;
    }
    return null;
  }

  for (const envKey of ["GIT_ROOT", "EXEPATH"]) {
    const val = process.env[envKey]?.trim();
    if (val) {
      const found = bashFromGitRoot(val);
      if (found) return found;
    }
  }

  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    const lower = dir.toLowerCase();
    // Skip Windows System32 (WSL bash.exe lives there).
    if (lower.includes("\\system32") || lower.includes("\\syswow64")) continue;

    const directBash = path.join(dir, "bash.exe");
    if (isFile(directBash) && lower.includes("git")) return directBash;

    const gitExe = path.join(dir, "git.exe");
    if (isFile(gitExe)) {
      for (const up of ["..", "..\\.."]) {
        const found = bashFromGitRoot(path.resolve(dir, up));
        if (found) return found;
      }
    }
  }

  const candidates = [
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, "Git") : "",
    process.env["ProgramFiles(x86)"] ? path.join(process.env["ProgramFiles(x86)"], "Git") : "",
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "Git") : "",
    "C:\\Program Files\\Git",
    "D:\\Program Files\\Git",
  ];
  for (const root of candidates) {
    if (!root) continue;
    const found = bashFromGitRoot(root);
    if (found) return found;
  }
  return null;
}

export function resolveHostCwd(
  requested: string | undefined,
  workspaceRoot: string,
  pathMap: PathMapEntry[],
): string {
  const raw = requested?.trim();
  if (!raw) return workspaceRoot;
  const mapped = mapAgentToLocal(raw, pathMap);
  if (path.isAbsolute(mapped) || /^[A-Za-z]:[\\/]/.test(mapped)) {
    return path.normalize(mapped);
  }
  return path.resolve(workspaceRoot, mapped);
}

function killProcessTree(child: ChildProcess): void {
  try {
    child.kill();
  } catch {
    // ignore
  }
  if (process.platform === "win32" && child.pid !== undefined) {
    const pid = String(child.pid);
    setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        const killer = spawn("taskkill", ["/PID", pid, "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => {});
      } catch {
        // ignore
      }
    }, 400);
  }
}

export function formatBashOutput(result: BashRunResult): string {
  const header = [
    `exit_code: ${result.exitCode ?? "null"}${result.signal ? ` (signal ${result.signal})` : ""}${result.timedOut ? " [TIMED OUT]" : ""}`,
    `cwd: ${result.cwd}`,
    `duration_ms: ${result.durationMs}`,
  ];
  const parts = [header.join("\n")];
  if (result.stdout) parts.push("--- stdout ---\n" + result.stdout);
  if (result.stderr) parts.push("--- stderr ---\n" + result.stderr);
  if (!result.stdout && !result.stderr) parts.push("(no output)");
  return parts.join("\n");
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function jsonRpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export class HostBashMcpServer {
  private server: http.Server | null = null;
  private boundPort: number | null = null;
  private starting: Promise<number> | null = null;
  private readonly routes = new Map<string, InternalRoute>();
  private readonly activeChildren = new Set<ChildProcess>();

  get port(): number | null {
    return this.boundPort;
  }

  async ensureStarted(): Promise<number> {
    if (this.boundPort !== null && this.server?.listening) return this.boundPort;
    if (this.starting) return this.starting;
    this.starting = new Promise<number>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleHttp(req, res);
      });
      srv.once("error", (err) => {
        this.starting = null;
        reject(err);
      });
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        if (!addr || typeof addr === "string") {
          srv.close();
          this.starting = null;
          reject(new Error("Failed to bind host-bash MCP server"));
          return;
        }
        this.server = srv;
        this.boundPort = addr.port;
        this.starting = null;
        resolve(addr.port);
      });
    });
    return this.starting;
  }

  registerRoute(config: HostBashRouteConfig): RegisteredRoute {
    const routeId = randomUUID();
    const token = randomBytes(24).toString("hex");
    this.routes.set(routeId, {
      ...config,
      token,
      sessionId: randomUUID(),
    });
    return {
      routeId,
      token,
      path: `/mcp/${routeId}`,
      unregister: () => {
        this.routes.delete(routeId);
      },
    };
  }

  async close(): Promise<void> {
    for (const child of [...this.activeChildren]) {
      killProcessTree(child);
    }
    this.activeChildren.clear();
    this.routes.clear();
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const rawUrl = (req.url ?? "/").split("?")[0];
    const match = /^\/mcp\/([^/]+)$/.exec(rawUrl);
    if (!match) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    const route = this.routes.get(match[1]);
    if (!route) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unknown MCP route" }));
      return;
    }

    const authHeader = req.headers.authorization ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!bearer || !safeTokenEqual(bearer, route.token)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, DELETE" });
      res.end();
      return;
    }

    let payload: unknown;
    try {
      payload = await readJsonBody(req);
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify(jsonRpcError(null, -32700, err instanceof Error ? err.message : "Parse error")));
      return;
    }

    if (Array.isArray(payload)) {
      const responses: Record<string, unknown>[] = [];
      for (const item of payload) {
        const reply = await this.handleRpc(route, item);
        if (reply !== null) responses.push(reply);
      }
      if (responses.length === 0) {
        res.writeHead(202, { "Mcp-Session-Id": route.sessionId });
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Mcp-Session-Id": route.sessionId,
      });
      res.end(JSON.stringify(responses));
      return;
    }

    const reply = await this.handleRpc(route, payload);
    if (reply === null) {
      res.writeHead(202, { "Mcp-Session-Id": route.sessionId });
      res.end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Mcp-Session-Id": route.sessionId,
    });
    res.end(JSON.stringify(reply));
  }

  private async handleRpc(
    route: InternalRoute,
    raw: unknown,
  ): Promise<Record<string, unknown> | null> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return jsonRpcError(null, -32600, "Invalid JSON-RPC request");
    }
    const msg = raw as { id?: unknown; method?: unknown; params?: unknown };
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const method = typeof msg.method === "string" ? msg.method : "";

    // Notifications (no id) require no JSON-RPC response body.
    if (!hasId) {
      return null;
    }

    if (!method) {
      return jsonRpcError(msg.id, -32600, "Missing method");
    }

    switch (method) {
      case "initialize": {
        const params = (msg.params ?? {}) as { protocolVersion?: unknown };
        const protocolVersion =
          typeof params.protocolVersion === "string" && params.protocolVersion.trim()
            ? params.protocolVersion
            : "2025-03-26";
        return jsonRpcResult(msg.id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "acp-chat-host-bash", version: "0.5.2" },
        });
      }
      case "ping":
        return jsonRpcResult(msg.id, {});
      case "tools/list":
        return jsonRpcResult(msg.id, { tools: [HOST_BASH_TOOL] });
      case "resources/list":
        return jsonRpcResult(msg.id, { resources: [] });
      case "prompts/list":
        return jsonRpcResult(msg.id, { prompts: [] });
      case "tools/call":
        return this.handleToolCall(route, msg.id, msg.params);
      default:
        return jsonRpcError(msg.id, -32601, `Method not found: ${method}`);
    }
  }

  private async handleToolCall(
    route: InternalRoute,
    id: unknown,
    rawParams: unknown,
  ): Promise<Record<string, unknown>> {
    const params = (rawParams ?? {}) as { name?: unknown; arguments?: unknown };
    if (params.name !== "host_bash") {
      return jsonRpcError(id, -32602, `Unknown tool: ${String(params.name ?? "")}`);
    }

    if (route.permissionMode() === "readOnly") {
      return jsonRpcResult(id, {
        content: [
          {
            type: "text",
            text: "host_bash is disabled while acpChat.permissionMode is set to 'readOnly'.",
          },
        ],
        isError: true,
      });
    }

    const args = (params.arguments ?? {}) as {
      command?: unknown;
      cwd?: unknown;
      timeout_ms?: unknown;
    };
    const command = typeof args.command === "string" ? args.command : "";
    if (!command.trim()) {
      return jsonRpcResult(id, {
        content: [{ type: "text", text: "Missing required argument: command" }],
        isError: true,
      });
    }

    const bashExe = findGitBash(route.bashPath?.());
    if (!bashExe) {
      return jsonRpcResult(id, {
        content: [
          {
            type: "text",
            text: "Git Bash (bash.exe) was not found on the host. Install Git for Windows or set acpChat.hostBash.bashPath.",
          },
        ],
        isError: true,
      });
    }

    const cwd = resolveHostCwd(
      typeof args.cwd === "string" ? args.cwd : undefined,
      route.workspaceRoot,
      route.pathMap,
    );
    if (!isDir(cwd)) {
      return jsonRpcResult(id, {
        content: [{ type: "text", text: `Working directory does not exist on host: ${cwd}` }],
        isError: true,
      });
    }

    const configuredDefault = route.defaultTimeoutMs?.() ?? DEFAULT_TIMEOUT_MS;
    const requestedTimeout =
      typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
        ? args.timeout_ms
        : configuredDefault;
    const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(requestedTimeout)));

    route.onLog?.(`[host_bash] cwd=${cwd} cmd=${command.replace(/\r?\n/g, " ").slice(0, 200)}`);
    try {
      const result = await this.runBash(bashExe, command, cwd, timeoutMs);
      route.onLog?.(
        `[host_bash] exit=${result.exitCode ?? "null"} timedOut=${result.timedOut} ms=${result.durationMs}`,
      );
      route.onResult?.(command, result);
      return jsonRpcResult(id, {
        content: [{ type: "text", text: formatBashOutput(result) }],
        isError: result.timedOut || result.exitCode !== 0,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      route.onLog?.(`[host_bash] spawn error: ${message}`);
      return jsonRpcResult(id, {
        content: [{ type: "text", text: `Failed to run Git Bash on host: ${message}` }],
        isError: true,
      });
    }
  }

  private runBash(
    bashExe: string,
    command: string,
    cwd: string,
    timeoutMs: number,
  ): Promise<BashRunResult> {
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        TERM: "dumb",
        GIT_TERMINAL_PROMPT: "0",
      };
      if (process.platform === "win32") {
        if (!env.MSYSTEM) env.MSYSTEM = "MINGW64";
        if (!env.MSYS2_PATH_TYPE) env.MSYS2_PATH_TYPE = "inherit";
      }

      const child = spawn(bashExe, ["-c", command], {
        cwd,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.activeChildren.add(child);

      let stdout = "";
      let stderr = "";
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let timedOut = false;
      let settled = false;

      const appendChunk = (current: string, chunk: Buffer, truncated: boolean): [string, boolean] => {
        if (truncated) return [current, true];
        const text = chunk.toString("utf8");
        if (Buffer.byteLength(current, "utf8") + Buffer.byteLength(text, "utf8") <= MAX_OUTPUT_BYTES) {
          return [current + text, false];
        }
        const remaining = Math.max(0, MAX_OUTPUT_BYTES - Buffer.byteLength(current, "utf8"));
        return [current + Buffer.from(text, "utf8").subarray(0, remaining).toString("utf8") + TRUNCATION_NOTE, true];
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        [stdout, stdoutTruncated] = appendChunk(stdout, chunk, stdoutTruncated);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        [stderr, stderrTruncated] = appendChunk(stderr, chunk, stderrTruncated);
      });

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);

      const finish = (cb: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeChildren.delete(child);
        cb();
      };

      child.once("error", (err) => finish(() => reject(err)));
      child.once("close", (code, signal) =>
        finish(() =>
          resolve({
            exitCode: code,
            signal,
            timedOut,
            stdout,
            stderr,
            cwd,
            durationMs: Date.now() - started,
          }),
        ),
      );
    });
  }
}
