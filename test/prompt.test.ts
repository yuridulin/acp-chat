import { test } from "node:test";
import assert from "node:assert/strict";
import { isActivePromptError, isRetriableStreamError } from "../src/chat/prompt";

test("detects OpenCode's active ACP prompt refusal", () => {
  assert.equal(
    isActivePromptError(new Error("Internal error: Session already has an active ACP prompt: ses_123")),
    true,
  );
});

test("detects common prompt-in-progress refusals", () => {
  assert.equal(isActivePromptError("Prompt is already in progress"), true);
  assert.equal(isActivePromptError("an active prompt is already running"), true);
});

test("does not treat unrelated failures as a steering refusal", () => {
  assert.equal(isActivePromptError(new Error("Request timed out")), false);
  assert.equal(isActivePromptError("no session"), false);
});

test("detects a dropped HTTP/2 model stream", () => {
  const message = "Error: RetriableError: [internal] Stream closed with error code NGHTTP2_INTERNAL_ERROR";
  assert.equal(isRetriableStreamError(message), true);
  assert.equal(isRetriableStreamError(new Error(message)), true);
  assert.equal(isRetriableStreamError("Stream closed with error code NGHTTP2_REFUSED_STREAM"), true);
});

test("does not treat ordinary failures as a dropped stream", () => {
  assert.equal(isRetriableStreamError(new Error("Request timed out")), false);
  assert.equal(isRetriableStreamError("RetriableError: rate limit"), false);
  assert.equal(isRetriableStreamError("no session"), false);
});
