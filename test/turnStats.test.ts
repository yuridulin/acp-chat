import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAssistantTurnStats } from "../src/chat/turnStats";

test("buildAssistantTurnStats computes cache hit and throughput", () => {
  const stats = buildAssistantTurnStats(
    { inputTokens: 100, outputTokens: 200, cachedReadTokens: 300 },
    10_000,
    true,
    12_000,
  );
  assert.equal(stats.durationMs, 2000);
  assert.equal(stats.tokensPerSec, 100);
  assert.equal(stats.cacheHitPct, 75);
  assert.equal(stats.agentLinked, true);
});

test("buildAssistantTurnStats omits cache when no token data", () => {
  const stats = buildAssistantTurnStats(null, undefined, false, 1);
  assert.equal(stats.cacheHitPct, undefined);
  assert.equal(stats.tokensPerSec, undefined);
  assert.equal(stats.agentLinked, false);
});