// Per-turn assistant metrics derived from prompt timing and usage.

import type { PromptUsage } from "../acp/types";
import type { AssistantTurnStats } from "../webview/protocol";

export function buildAssistantTurnStats(
  usage: PromptUsage | null | undefined,
  startedAt: number | undefined,
  agentLinked: boolean,
  now = Date.now(),
): AssistantTurnStats {
  const durationMs = startedAt !== undefined ? Math.max(0, now - startedAt) : undefined;
  const output = typeof usage?.outputTokens === "number" && Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0;
  const input = typeof usage?.inputTokens === "number" && Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0;
  const cacheRead =
    typeof usage?.cachedReadTokens === "number" && Number.isFinite(usage.cachedReadTokens) ? usage.cachedReadTokens : 0;
  const cacheDenom = input + cacheRead;
  const cacheHitPct = cacheDenom > 0 ? Math.round((cacheRead / cacheDenom) * 100) : undefined;
  const tokensPerSec =
    durationMs !== undefined && durationMs > 0 && output > 0
      ? Math.round(output / (durationMs / 1000))
      : undefined;
  return {
    finishedAt: now,
    durationMs,
    outputTokens: output > 0 ? output : undefined,
    tokensPerSec,
    cacheHitPct,
    agentLinked,
  };
}