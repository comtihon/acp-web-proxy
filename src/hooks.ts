import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { HookSpec } from "./config.js";
import { killTree, spawnArgv } from "./spawnCommand.js";

export interface HookResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Run a hook with `input` on stdin; never throws for a non-zero exit. */
export function runHook(
  hook: HookSpec,
  input: string,
  env: Record<string, string>,
  cwd?: string,
  abort?: AbortSignal,
): Promise<HookResult> {
  return new Promise((resolve) => {
    const child = spawnArgv(hook.command, { env, cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" }) as ChildProcessWithoutNullStreams;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timeoutMs = (hook.timeout_s ?? 300) * 1000;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, "SIGKILL");
    }, timeoutMs);
    // Aborted (connection shutting down): kill the hook's whole process group.
    const onAbort = () => killTree(child, "SIGKILL");
    if (abort?.aborted) onAbort();
    else abort?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8").on("data", (c: string) => { stdout += c; });
    child.stderr.setEncoding("utf8").on("data", (c: string) => { stderr = (stderr + c).slice(-64 * 1024); });
    child.on("error", (err) => {
      clearTimeout(timer);
      abort?.removeEventListener("abort", onAbort);
      resolve({ code: -1, stdout, stderr: stderr + `\n[spawn error] ${err.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      abort?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr, timedOut });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export interface PrepareOutput {
  env?: Record<string, string>;
  cwd?: string;
  args?: string[];
  command?: string[];
}

/** The last JSON object a prepare hook printed (hooks may log before it). */
export function parsePrepareOutput(stdout: string): PrepareOutput {
  const trimmed = stdout.trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed) as PrepareOutput;
  } catch {
    const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith("{")) {
        try {
          return JSON.parse(lines[i]) as PrepareOutput;
        } catch {
          /* keep looking */
        }
      }
    }
    throw new Error("prepare hook printed no JSON object on stdout");
  }
}
