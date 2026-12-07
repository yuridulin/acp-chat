// Detection of agents that reject a concurrent session/prompt, and of
// transient backend stream failures that should resume the same turn.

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

/** The agent refused a steer because another prompt already owns the session. */
export function isActivePromptError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err);
  return /\b(?:session\s+)?already\s+has\s+(?:an?\s+)?active\s+(?:acp\s+)?prompt\b|\bprompt\s+(?:is\s+)?already\s+(?:in\s+progress|running|active)\b|\bactive\s+(?:acp\s+)?prompt\s+(?:already|in\s+progress|running)\b/i.test(
    message,
  );
}
