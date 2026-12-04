import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

export interface TransportOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  onStderr?: (line: string) => void;
  onSpawnError?: (err: Error) => void;
}

export interface Transport {
  start(): void;
  send(line: string): void;
  onLine(cb: (line: string) => void): void;
  onClose(cb: (code: number | null) => void): void;
  kill(): Promise<void>;
  readonly alive: boolean;
}

const KILL_TIMEOUT_MS = 3000;

/**
 * Line-oriented stdio transport over a child process.
 * Never throws from its public API; failures surface through callbacks.
 */
export class ChildProcessTransport implements Transport {
  private readonly opts: TransportOptions;
  private child: ChildProcess | null = null;
  private started = false;
  private isAlive = false;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private readonly lineCallbacks: Array<(line: string) => void> = [];
  private readonly closeCallbacks: Array<(code: number | null) => void> = [];
  private closeFired = false;
  private closeCode: number | null = null;
  private readonly killResolvers: Array<() => void> = [];

  constructor(opts: TransportOptions) {
    this.opts = opts;
  }

  get alive(): boolean {
    return this.isAlive;
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;

    const isBatchWrapper =
      process.platform === "win32" && /\.(cmd|bat)$/i.test(this.opts.command);

    let child: ChildProcess;
    try {
      child = spawn(this.opts.command, this.opts.args, {
        cwd: this.opts.cwd,
        env: { ...process.env, ...(this.opts.env ?? {}) },
        shell: isBatchWrapper,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (err) {
      this.handleSpawnError(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    this.child = child;
    this.isAlive = true;

    child.on("error", (err: Error) => this.handleSpawnError(err));
    child.on("close", (code: number | null) => this.fireClose(code));

    if (child.stdin) {
      // A closed pipe (EPIPE) is expected during shutdown.
      child.stdin.on("error", () => undefined);
    }

    if (child.stdout) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => this.consumeStdout(chunk));
    }

    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => this.consumeStderr(chunk));
    }
  }

  send(line: string): void {
    if (!this.isAlive) {
      return;
    }
    try {
      this.child?.stdin?.write(line + "\n");
    } catch {
      // Ignore writes to a pipe that is already gone.
    }
  }

  onLine(cb: (line: string) => void): void {
    this.lineCallbacks.push(cb);
  }

  onClose(cb: (code: number | null) => void): void {
    if (this.closeFired) {
      cb(this.closeCode);
      return;
    }
    this.closeCallbacks.push(cb);
  }

  async kill(): Promise<void> {
    const child = this.child;
    const pid = child?.pid;

    if (this.closeFired || !child || pid === undefined) {
      return;
    }

    if (process.platform === "win32") {
      try {
        const taskkill = spawn("taskkill", ["/pid", String(pid), "/T", "/F"]);
        taskkill.on("error", () => undefined);
        taskkill.on("close", () => undefined);
      } catch {
        // Fall through to the direct kill below.
      }
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }

    await new Promise<void>((resolve) => {
      if (this.closeFired) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        this.removeKillResolver(resolver);
        resolve();
      }, KILL_TIMEOUT_MS);
      const resolver = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.killResolvers.push(resolver);
    });
  }

  private removeKillResolver(resolver: () => void): void {
    const index = this.killResolvers.indexOf(resolver);
    if (index >= 0) {
      this.killResolvers.splice(index, 1);
    }
  }

  private consumeStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      for (const cb of this.lineCallbacks) {
        cb(line);
      }
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private consumeStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    let newline = this.stderrBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stderrBuffer.slice(0, newline).replace(/\r$/, "");
      this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
      this.opts.onStderr?.(line);
      newline = this.stderrBuffer.indexOf("\n");
    }
  }

  private handleSpawnError(err: Error): void {
    this.opts.onSpawnError?.(err);
    this.fireClose(null);
  }

  private fireClose(code: number | null): void {
    if (this.closeFired) {
      return;
    }
    this.closeFired = true;
    this.closeCode = code;
    this.isAlive = false;

    if (this.stderrBuffer.length > 0) {
      const line = this.stderrBuffer.replace(/\r$/, "");
      this.stderrBuffer = "";
      this.opts.onStderr?.(line);
    }

    const resolvers = this.killResolvers.splice(0, this.killResolvers.length);
    for (const resolve of resolvers) {
      resolve();
    }

    for (const cb of this.closeCallbacks) {
      cb(code);
    }
  }
}
