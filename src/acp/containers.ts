// Stop a Docker container left behind when the ACP CLI is killed.
// This file must NOT import vscode.

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const CID_RE = /^[a-f0-9]{12,64}$/i;

export function cidFilePath(chatId: string): string {
  const safe = chatId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || "chat";
  return path.join(os.tmpdir(), `acp-chat-${safe}.cid`);
}

/** docker stop, then docker rm -f. A missing or malformed cid file is a no-op. */
export async function stopContainer(cidPath: string): Promise<void> {
  let raw = "";
  try {
    raw = await fs.readFile(cidPath, "utf8");
  } catch {
    return;
  }
  const id = raw.trim();
  await fs.rm(cidPath, { force: true }).catch(() => undefined);
  if (!CID_RE.test(id)) return;
  await runDocker(["stop", "-t", "5", id]);
  await runDocker(["rm", "-f", id]);
}

function runDocker(args: string[]): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn("docker", args, { windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => {
      child.kill();
      resolve();
    }, 8000);
    child.on("error", () => {
      clearTimeout(timer);
      resolve();
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export interface DockerResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run docker with captured output. Failures and timeouts resolve with what was captured. */
export function runDockerCapture(args: string[], timeoutMs = 15000): Promise<DockerResult> {
  return new Promise((resolve) => {
    const child = spawn("docker", args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: DockerResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    timer = setTimeout(() => {
      child.kill();
      finish({ code: null, stdout, stderr });
    }, timeoutMs);
    child.on("error", (err) => finish({ code: null, stdout, stderr: stderr + String(err) }));
    child.on("close", (code) => finish({ code, stdout, stderr }));
  });
}
