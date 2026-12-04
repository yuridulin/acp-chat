import * as vscode from "vscode";

const CHANNEL_NAME = "ACP Chat";

let channel: vscode.OutputChannel | undefined;
let protocolEnabled: () => boolean = () => false;

/**
 * Fixed-size ring buffer of log lines. Older lines are dropped once capacity
 * is reached. Used to keep recent protocol traffic available for diagnostics.
 */
export class RingBuffer {
  private readonly buffer: string[] = [];
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = Math.max(0, Math.floor(capacity));
  }

  push(line: string): void {
    if (this.capacity === 0) {
      return;
    }
    this.buffer.push(line);
    if (this.buffer.length > this.capacity) {
      this.buffer.splice(0, this.buffer.length - this.capacity);
    }
  }

  lines(): string[] {
    return [...this.buffer];
  }
}

function getChannel(): vscode.OutputChannel | undefined {
  return channel;
}

function formatError(err: unknown): string {
  if (err === undefined || err === null) {
    return "";
  }
  if (err instanceof Error) {
    return err.stack ?? err.message;
  }
  return String(err);
}

export const logger = {
  info(msg: string): void {
    getChannel()?.appendLine(`[info] ${msg}`);
  },

  error(msg: string, err?: unknown): void {
    const detail = formatError(err);
    const line = detail ? `[error] ${msg} — ${detail}` : `[error] ${msg}`;
    getChannel()?.appendLine(line);
    console.error(msg, err);
  },

  protocol(dir: "send" | "recv", line: string): void {
    if (!protocolEnabled()) {
      return;
    }
    const arrow = dir === "send" ? "→" : "←";
    getChannel()?.appendLine(`[${dir}] ${arrow} ${line}`);
  },

  show(): void {
    getChannel()?.show(true);
  },
};

/**
 * Creates the shared output channel once and installs the predicate that
 * gates protocol logging. Calling it again is safe and only refreshes the
 * predicate.
 */
export function initLogger(context: vscode.ExtensionContext, isProtocolEnabled: () => boolean): void {
  protocolEnabled = isProtocolEnabled;
  if (!channel) {
    channel = vscode.window.createOutputChannel(CHANNEL_NAME);
    context.subscriptions.push(channel);
  }
}
