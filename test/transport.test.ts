import { test } from "node:test";
import assert from "node:assert/strict";
import { ChildProcessTransport } from "../src/acp/transport";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("emits complete lines split across stdout chunks", { timeout: 20000 }, async () => {
  const script =
    'process.stdout.write("hel"); setTimeout(() => process.stdout.write("lo\\r\\nworld\\r\\n"), 50);';
  const transport = new ChildProcessTransport({
    command: process.execPath,
    args: ["-e", script],
    cwd: process.cwd(),
  });

  const lines: string[] = [];
  const closed = new Promise<void>((resolve, reject) => {
    transport.onClose(() => {
      if (lines.length >= 2) resolve();
      else reject(new Error("closed before lines arrived: " + JSON.stringify(lines)));
    });
  });
  transport.onLine((line) => lines.push(line));

  transport.start();
  await closed;

  assert.deepEqual(lines, ["hello", "world"]);
});

test("kill terminates the process and fires onClose", { timeout: 20000 }, async () => {
  const transport = new ChildProcessTransport({
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000);"],
    cwd: process.cwd(),
  });

  const closed = new Promise<number | null>((resolve) => {
    transport.onClose((code) => resolve(code));
  });
  transport.start();
  assert.equal(transport.alive, true);

  await delay(100);
  await transport.kill();

  assert.equal(transport.alive, false);
  const code = await Promise.race([
    closed,
    delay(2000).then(() => "timeout" as const),
  ]);
  assert.notEqual(code, "timeout");
});
