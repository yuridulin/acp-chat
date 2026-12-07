// Detection of agents that reject a concurrent session/prompt.

/** The agent refused a steer because another prompt already owns the session. */
export function isActivePromptError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err);
  return /\b(?:session\s+)?already\s+has\s+(?:an?\s+)?active\s+(?:acp\s+)?prompt\b|\bprompt\s+(?:is\s+)?already\s+(?:in\s+progress|running|active)\b|\bactive\s+(?:acp\s+)?prompt\s+(?:already|in\s+progress|running)\b/i.test(
    message,
  );
}
