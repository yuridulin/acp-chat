import { test } from "node:test";
import assert from "node:assert/strict";
import { isActivePromptError, isRetriableStreamError, isUnsupportedMethodError } from "../src/chat/prompt";

test("detects an agent without the steering extension", () => {
  assert.equal(isUnsupportedMethodError({ code: -32601, message: "Method not found: _session/steering" }), true);
  assert.equal(isUnsupportedMethodError(new Error("Method not found: _session/steering")), true);
  assert.equal(isUnsupportedMethodError(new Error("Steering is not supported")), true);
});

test("does not treat a transient steering failure as an unsupported method", () => {
  assert.equal(isUnsupportedMethodError(new Error("Request timed out")), false);
  assert.equal(isUnsupportedMethodError("no session"), false);
});

test("detects OpenCode's active ACP prompt refusal", () => {
  assert.equal(
    isActivePromptError(new Error("Internal error: Session already has an active ACP prompt: ses_123")),
    true,
  );
  assert.equal(isActivePromptError("Prompt is already in progress"), true);
  assert.equal(isActivePromptError(new Error("Request timed out")), false);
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
