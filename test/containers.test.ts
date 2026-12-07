import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cidFilePath, stopContainer } from "../src/acp/containers";

test("cidFilePath stays inside the temp directory and is stable per chat", () => {
  const file = cidFilePath("chat/id:1");
  assert.equal(path.dirname(file), os.tmpdir());
  assert.equal(file, cidFilePath("chat/id:1"));
  assert.notEqual(file, cidFilePath("other"));
});

test("stopContainer ignores a missing file and a malformed id", async () => {
  await stopContainer(path.join(os.tmpdir(), "acp-chat-missing-cid-file.cid"));
  const bad = path.join(os.tmpdir(), `acp-chat-bad-${process.pid}.cid`);
  await fs.writeFile(bad, "not a container id\n");
  await stopContainer(bad);
  await assert.rejects(fs.stat(bad));
});
