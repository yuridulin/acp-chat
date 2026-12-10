// Detection of steering support failures and of transient backend stream
// failures that should resume the same turn.

/** How many times one user turn may continue after a dropped model stream. */
export const MAX_STREAM_RETRIES = 3;

export const STREAM_CONTINUE_TEXT =
  "The previous response was cut off by a transient backend error (stream closed). Continue from where you left off.";

/** The model stream dropped (HTTP/2) and the agent stopped on a retriable error. */
export function isRetriableStreamError(value: unknown): boolean {
  const message = errorDetail(value);
  if (/NGHTTP2_INTERNAL_ERROR/i.test(message)) return true;
  if (/Stream closed with error code/i.test(message)) return true;
  return /RetriableError/i.test(message) && /stream closed/i.test(message);
}

function errorDetail(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) {
    const data = (value as { data?: unknown }).data;
    if (data === undefined) return value.message;
    try {
      return value.message + " " + JSON.stringify(data);
    } catch {
      return value.message;
    }
  }
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

/** The agent does not serve the pre-standard `_session/steering` ACP extension. */
export function isUnsupportedMethodError(err: unknown): boolean {
  const code = (err as { code?: unknown } | undefined)?.code;
  if (code === -32601 || code === -32602) return true;
  const message = errorDetail(err);
  return /method\s+not\s+found|unknown\s+method|not\s+supported|unsupported/i.test(message);
}

/** The agent refused a concurrent `session/prompt` because the turn already owns one. */
export function isActivePromptError(err: unknown): boolean {
  const message = errorDetail(err);
  return /\b(?:session\s+)?already\s+has\s+(?:an?\s+)?active\s+(?:acp\s+)?prompt\b|\bprompt\s+(?:is\s+)?already\s+(?:in\s+progress|running|active)\b|\bactive\s+(?:acp\s+)?prompt\s+(?:already|in\s+progress|running)\b/i.test(
    message,
  );
}
