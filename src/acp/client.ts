import type { Transport } from "./transport";

export class JsonRpcError extends Error {
  constructor(
    public code: number,
    message: string,
    public data?: unknown,
  ) {
    super(message);
    this.name = "JsonRpcError";
  }
}

export type RequestHandler = (method: string, params: any) => Promise<unknown>;
export type NotificationHandler = (method: string, params: any) => void;

export interface AcpClientOptions {
  onProtocol?: (dir: "send" | "recv", line: string) => void;
  onRequest?: RequestHandler;
  onNotification?: NotificationHandler;
  onClose?: (code: number | null) => void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

type JsonRpcId = number | string;

const CLOSED_MESSAGE = "ACP transport closed";

/**
 * Minimal JSON-RPC 2.0 client over a line transport, with support for
 * agent-to-client requests and notifications.
 */
export class AcpClient {
  private readonly transport: Transport;
  private readonly opts: AcpClientOptions;
  private readonly pending = new Map<number, PendingRequest>();
  private requestHandler: RequestHandler | undefined;
  private notificationHandler: NotificationHandler | undefined;
  private nextId = 0;
  private isClosed = false;
  private disposed = false;

  constructor(transport: Transport, opts?: AcpClientOptions) {
    this.transport = transport;
    this.opts = opts ?? {};
    this.requestHandler = this.opts.onRequest;
    this.notificationHandler = this.opts.onNotification;

    this.transport.onLine((line) => this.handleLine(line));
    this.transport.onClose((code) => this.handleTransportClose(code));
  }

  get closed(): boolean {
    return this.isClosed;
  }

  request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (this.isClosed) {
      return Promise.reject(new Error(CLOSED_MESSAGE));
    }

    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const pending: PendingRequest = {
        resolve: (value: unknown) => resolve(value as T),
        reject,
      };

      if (timeoutMs !== undefined && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            reject(new Error(`timeout: ${method}`));
          }
        }, timeoutMs);
      }

      this.pending.set(id, pending);
      this.sendMessage({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.isClosed) {
      return;
    }
    this.sendMessage({ jsonrpc: "2.0", method, params });
  }

  setRequestHandler(h: RequestHandler): void {
    this.requestHandler = h;
  }

  setNotificationHandler(h: NotificationHandler): void {
    this.notificationHandler = h;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.isClosed = true;
    this.rejectAllPending(new Error(CLOSED_MESSAGE));
    this.requestHandler = undefined;
    this.notificationHandler = undefined;
  }

  private sendMessage(message: Record<string, unknown>): void {
    const line = JSON.stringify(message);
    this.opts.onProtocol?.("send", line);
    this.transport.send(line);
  }

  private handleLine(line: string): void {
    if (this.disposed) {
      return;
    }
    this.opts.onProtocol?.("recv", line);

    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }

    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      return;
    }

    const msg = message as Record<string, unknown>;

    if (isResponse(msg)) {
      this.handleResponse(msg);
      return;
    }

    if (typeof msg.method !== "string") {
      return;
    }

    if ("id" in msg && (typeof msg.id === "number" || typeof msg.id === "string")) {
      void this.handleAgentRequest(msg.id, msg.method, msg.params);
      return;
    }

    this.handleAgentNotification(msg.method, msg.params);
  }

  private handleResponse(msg: Record<string, unknown>): void {
    const id = msg.id;
    if (typeof id !== "number") {
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) {
      return;
    }
    this.pending.delete(id);
    clearPendingTimer(pending);

    if ("error" in msg) {
      pending.reject(toJsonRpcError(msg.error));
      return;
    }
    pending.resolve(msg.result);
  }

  private async handleAgentRequest(id: JsonRpcId, method: string, params: any): Promise<void> {
    const handler = this.requestHandler;
    let response: Record<string, unknown>;

    if (!handler) {
      response = {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found" },
      };
    } else {
      try {
        const result = await handler(method, params);
        response = { jsonrpc: "2.0", id, result: result ?? null };
      } catch (err) {
        response =
          err instanceof JsonRpcError
            ? {
                jsonrpc: "2.0",
                id,
                error: {
                  code: err.code,
                  message: err.message,
                  ...(err.data !== undefined ? { data: err.data } : {}),
                },
              }
            : {
                jsonrpc: "2.0",
                id,
                error: { code: -32601, message: "Method not found" },
              };
      }
    }

    if (this.isClosed) {
      return;
    }
    this.sendMessage(response);
  }

  private handleAgentNotification(method: string, params: any): void {
    const handler = this.notificationHandler;
    if (!handler) {
      return;
    }
    try {
      handler(method, params);
    } catch {
      // Notifications must never crash the client.
    }
  }

  private handleTransportClose(code: number | null): void {
    if (this.disposed || this.isClosed) {
      return;
    }
    this.isClosed = true;
    this.rejectAllPending(new Error(CLOSED_MESSAGE));
    this.opts.onClose?.(code);
  }

  private rejectAllPending(err: Error): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const request of pending) {
      clearPendingTimer(request);
      request.reject(err);
    }
  }
}

function isResponse(msg: Record<string, unknown>): boolean {
  return "id" in msg && ("result" in msg || "error" in msg);
}

function toJsonRpcError(error: unknown): JsonRpcError {
  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    const code = typeof record.code === "number" ? record.code : -32603;
    const message = typeof record.message === "string" ? record.message : "Unknown error";
    return new JsonRpcError(code, message, record.data);
  }
  return new JsonRpcError(-32603, typeof error === "string" ? error : "Unknown error");
}

function clearPendingTimer(pending: PendingRequest): void {
  if (pending.timer !== undefined) {
    clearTimeout(pending.timer);
    pending.timer = undefined;
  }
}
