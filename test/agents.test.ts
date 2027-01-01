import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { detectAgents } from "../src/agents.js";

const ASKS_USER = { CODEX_CONFIG: '{"approvals_reviewer":"user"}' };

/** A PATH with only these commands on it, as each platform finds them. */
function pathWith(...commands: string[]): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "acpwp-"));
  for (const c of commands) writeFileSync(join(dir, process.platform === "win32" ? `${c}.cmd` : c), "");
  return { PATH: dir, PATHEXT: ".CMD" };
}

describe("the Codex image", () => {
  it("lets the client approve whatever config.yaml is used", () => {
    const dockerfile = readFileSync(new URL("../images/codex/Dockerfile", import.meta.url), "utf8");
    expect(dockerfile).toMatch(new RegExp(`^ENV CODEX_CONFIG='${ASKS_USER.CODEX_CONFIG}'\\r?$`, "m"));
  });
});

describe("detecting agents", () => {
  it("runs Codex through the maintained adapter when only its CLI is installed", () => {
    expect(detectAgents(undefined, pathWith("codex"))).toEqual({
      codex: { command: ["npx", "-y", "@agentclientprotocol/codex-acp"], env: ASKS_USER },
    });
  });

  it("uses a codex-acp that is on PATH, whichever package it is from", () => {
    expect(detectAgents(undefined, pathWith("codex", "codex-acp"))).toEqual({ codex: { command: ["codex-acp"], env: ASKS_USER } });
  });

  it("offers a named agent that is not installed, and refuses an unknown one", () => {
    expect(detectAgents(["codex"], pathWith())).toEqual({ codex: { command: ["npx", "-y", "@agentclientprotocol/codex-acp"], env: ASKS_USER } });
    expect(() => detectAgents(["nope"], pathWith())).toThrow(/unknown agent 'nope'/);
  });

  it.each(["images/codex/config.yaml", "examples/laptop-runner.yaml", "examples/pi-pod.yaml"])("%s has the client approve Codex's risky actions", (file) => {
    const cfg = parse(readFileSync(join(import.meta.dirname, "..", file), "utf8")) as { agents: { codex: { env: unknown } } };
    expect(cfg.agents.codex.env).toEqual(ASKS_USER);
  });
});
