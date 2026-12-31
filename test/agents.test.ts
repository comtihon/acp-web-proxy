import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectAgents } from "../src/agents.js";

/** A PATH with only these commands on it, as each platform finds them. */
function pathWith(...commands: string[]): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "acpwp-"));
  for (const c of commands) writeFileSync(join(dir, process.platform === "win32" ? `${c}.cmd` : c), "");
  return { PATH: dir, PATHEXT: ".CMD" };
}

describe("detecting agents", () => {
  it("runs Codex through the maintained adapter when only its CLI is installed", () => {
    expect(detectAgents(undefined, pathWith("codex"))).toEqual({
      codex: { command: ["npx", "-y", "@agentclientprotocol/codex-acp"] },
    });
  });

  it("uses a codex-acp that is on PATH, whichever package it is from", () => {
    expect(detectAgents(undefined, pathWith("codex", "codex-acp"))).toEqual({ codex: { command: ["codex-acp"] } });
  });

  it("offers a named agent that is not installed, and refuses an unknown one", () => {
    expect(detectAgents(["codex"], pathWith())).toEqual({ codex: { command: ["npx", "-y", "@agentclientprotocol/codex-acp"] } });
    expect(() => detectAgents(["nope"], pathWith())).toThrow(/unknown agent 'nope'/);
  });
});
