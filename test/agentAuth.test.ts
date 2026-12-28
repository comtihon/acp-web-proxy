import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { AUTH_TIMES, localLogin, type AgentAuth, type SignedIn } from "../src/agentAuth.js";
import { normalizeConfig, type AgentSpec, type ProxyConfig } from "../src/config.js";
import { isAuthRequired } from "../src/connection.js";
import { startDial } from "../src/dial.js";
import { silentLogger, type Logger } from "../src/log.js";

const FAKE_AGENT = resolve(__dirname, "fixtures/fake-agent.mjs");
const EMAIL = "someone@example.com";

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

const until = async (pred: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** A machine with a coding CLI `cli` whose answers the test sets. */
function machine(cli: "claude" | "codex") {
  const dir = mkdtempSync(join(tmpdir(), "acpwp-auth-"));
  copyFileSync(resolve(__dirname, "fixtures/fake-cli.mjs"), join(dir, `${cli}.mjs`));
  writeFileSync(join(dir, cli), `#!/bin/sh\nexec "${process.execPath}" "${join(dir, `${cli}.mjs`)}" "$@"\n`);
  chmodSync(join(dir, cli), 0o755);
  const file = join(dir, "says.json");
  const env = { PATH: `${dir}:${process.env.PATH ?? ""}`, FAKE_CLI_FILE: file, CODEX_HOME: dir, CODEX_API_KEY: "", OPENAI_API_KEY: "", CLAUDE_CODE_EXECUTABLE: "" };
  const spec: AgentSpec = { command: [process.execPath, FAKE_AGENT, cli === "claude" ? "claude-agent-acp" : "codex-acp"], env };
  const says = (v: Record<string, unknown>) => writeFileSync(file, JSON.stringify({ version: "2.1.358 (Claude Code)", code: 0, ...v }));
  const claude = (loggedIn: boolean, more: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) =>
    says({ stdout: JSON.stringify({ loggedIn, authMethod: loggedIn ? "claude.ai" : "none", email: loggedIn ? EMAIL : undefined, loginExpiresAt: loggedIn ? "2027-01-01" : null, ...more }), code: loggedIn ? 0 : 1, ...rest });
  const calls = () => {
    try {
      return readFileSync(`${file}.calls`, "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };
  return { dir, spec, says, claude, calls };
}

describe("asking an agent's CLI for its login", () => {
  const states: Array<[string, (m: ReturnType<typeof machine>) => void, SignedIn]> = [
    ["signed in", (m) => m.claude(true), "yes"],
    ["signed out", (m) => m.claude(false), "no"],
    ["no JSON", (m) => m.says({ stdout: "Not logged in" }), "unknown"],
    ["JSON without loggedIn", (m) => m.says({ stdout: "{}" }), "unknown"],
  ];
  it.each(states)("claude: %s", async (_name, set, expected) => {
    const m = machine("claude");
    set(m);
    expect((await localLogin(m.spec)).signed_in).toBe(expected);
  });

  it("never runs `auth status` on a Claude Code that would take it for a prompt or lose the login", async () => {
    for (const version of ["2.1.40 (Claude Code)", "2.1.316 (Claude Code)", "1.9.999", "what"]) {
      const m = machine("claude");
      m.claude(true, {}, { version });
      expect((await localLogin(m.spec)).signed_in, version).toBe("unknown");
      expect(m.calls()).toEqual(["--version"]);
    }
  });

  it("codex: reads the answer from stderr, and says no only when nothing else could sign it in", async () => {
    const m = machine("codex");
    m.says({ stderr: "Logged in using ChatGPT" });
    expect((await localLogin(m.spec)).signed_in).toBe("yes");
    m.says({ stderr: "Not logged in", code: 1 });
    expect((await localLogin(m.spec)).signed_in).toBe("no");
    expect((await localLogin({ ...m.spec, env: { ...m.spec.env, CODEX_API_KEY: "dummy" } })).signed_in).toBe("unknown");
    writeFileSync(join(m.dir, "config.toml"), 'model_provider = "local"\n');
    expect((await localLogin(m.spec)).signed_in).toBe("unknown");
    m.says({ stderr: "error: unrecognized subcommand 'status'", code: 2 });
    expect((await localLogin(m.spec)).signed_in).toBe("unknown");
  });

  it("is unknown for another agent, a missing CLI and an agent whose environment a prepare hook decides", async () => {
    const m = machine("claude");
    m.claude(true);
    expect((await localLogin({ ...m.spec, command: ["gemini", "--experimental-acp"] })).signed_in).toBe("unknown");
    expect((await localLogin({ ...m.spec, env: { ...m.spec.env, CLAUDE_CODE_EXECUTABLE: join(m.dir, "gone") } })).signed_in).toBe("unknown");
    expect((await localLogin({ ...m.spec, hooks: { prepare: { command: ["true"] } } })).signed_in).toBe("unknown");
    expect(m.calls()).toEqual([]);
  });

  it("gives up on a CLI that does not answer in time, but lets it finish: it may be renewing the login", async () => {
    const m = machine("claude");
    m.claude(true, {}, { hang: 3000 });
    expect((await localLogin(m.spec, { ...AUTH_TIMES, timeoutMs: 1500 })).signed_in).toBe("unknown");
    expect(m.calls()).not.toContain("finished");
    await until(() => m.calls().includes("finished"));
  });

  it("kills a CLI that never ends", async () => {
    const m = machine("claude");
    m.claude(true, {}, { hang: 3000 });
    await localLogin(m.spec, { ...AUTH_TIMES, timeoutMs: 1000, killMs: 1500 });
    await new Promise((r) => setTimeout(r, 3000));
    expect(m.calls()).not.toContain("finished");
  });
});

describe("recognising a refused login", () => {
  it("takes the ACP error and claude's error kind, nothing else", () => {
    expect(isAuthRequired({ code: -32000, message: "Authentication required" })).toBe(true);
    expect(isAuthRequired({ code: -32603, message: "Internal error", data: { errorKind: "authentication_failed" } })).toBe(true);
    expect(isAuthRequired({ code: -32000, message: "busy" })).toBe(false);
    expect(isAuthRequired({ code: -32603, message: "Internal error", data: { errorKind: "rate_limit" } })).toBe(false);
    expect(isAuthRequired(undefined)).toBe(false);
  });
});

/** carrier's control endpoint: what it hears about logins, and prompts for the agent. */
async function carrier() {
  const heard: Array<{ method: string; agents: Record<string, AgentAuth> }> = [];
  const raw: string[] = [];
  let control: WebSocket | null = null;
  let n = 0;
  const waiting = new Map<string, (ws: WebSocket) => void>();
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws, req) => {
    const id = /\/connections\/(.+)$/.exec(req.url ?? "")?.[1];
    if (id) return waiting.get(id)?.(ws);
    control = ws;
    ws.on("message", (d) => {
      const text = (d as Buffer).toString();
      raw.push(text);
      const msg = JSON.parse(text) as { id?: string; method?: string; params: Record<string, unknown> };
      if (msg.method === "_proxy/register") {
        heard.push({ method: msg.method, agents: msg.params.agent_auth as Record<string, AgentAuth> });
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { runner_id: "r1", name: "box" } }));
      } else if (msg.method === "_proxy/agent_auth") {
        heard.push({ method: msg.method, agents: msg.params.agents as Record<string, AgentAuth> });
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(); server.close(() => r()); }));
  /** One turn on a connection of its own; the agent's answer. */
  const prompt = async (text: string): Promise<{ result?: unknown; error?: { message: string } }> => {
    const id = `c${++n}`;
    const socket = new Promise<WebSocket>((r) => waiting.set(id, r));
    control!.send(JSON.stringify({ jsonrpc: "2.0", id, method: "_proxy/open", params: { connection_id: id } }));
    const ws = await socket;
    const answer = new Promise<{ result?: unknown }>((r) => ws.on("message", (d) => {
      const msg = JSON.parse((d as Buffer).toString()) as { id?: number; method?: string; result?: unknown };
      if (msg.id === 1 && !msg.method) r(msg);
    }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text }] } }));
    return answer;
  };
  const last = () => heard.at(-1)?.agents.claude?.signed_in;
  const url = () => `ws://127.0.0.1:${(server.address() as { port: number }).port}/connect`;
  return { heard, raw, prompt, last, url, drop: () => control!.close() };
}

function runner(url: string, spec: AgentSpec, state_dir = mkdtempSync(join(tmpdir(), "acpwp-")), log: Logger = silentLogger, intervalMs = 100) {
  const cfg: ProxyConfig = normalizeConfig({ listen: null, state_dir, agents: { claude: spec }, dial: { url, token: "t", runner_id: "r1", reconnect_s: 0.05 } });
  const h = startDial(cfg, log, undefined, { authTimes: { intervalMs } });
  const close = () => h.close();
  closers.push(close);
  return { close, state_dir };
}

describe("telling carrier", () => {
  it("registers at once, reports the check, and follows a changed local login", async () => {
    const [c, m] = [await carrier(), machine("claude")];
    m.claude(false);
    runner(c.url(), m.spec);
    await until(() => c.last() === "no");
    expect(c.heard[0]).toEqual({ method: "_proxy/register", agents: { claude: { signed_in: "unknown", checked_at: null } } });
    expect(Date.parse(c.heard.at(-1)!.agents.claude.checked_at!)).toBeGreaterThan(Date.now() - 60_000);
    m.claude(true);
    await until(() => c.last() === "yes");
    // A new connection has it from the start.
    const before = c.heard.length;
    c.drop();
    await until(() => c.heard.slice(before).some((h) => h.method === "_proxy/register"));
    expect(c.heard.slice(before).find((h) => h.method === "_proxy/register")!.agents.claude.signed_in).toBe("yes");
  });

  it("sends and logs nothing about the account", async () => {
    const [c, m] = [await carrier(), machine("claude")];
    m.claude(true, { orgName: "Secret Org" });
    const lines: unknown[] = [];
    const log = Object.fromEntries(["debug", "info", "warn", "error"].map((l) => [l, (...a: unknown[]) => lines.push(a)])) as unknown as Logger;
    const { state_dir } = runner(c.url(), m.spec, undefined, log);
    await until(() => c.last() === "yes");
    await c.prompt("chunks=1");
    await c.prompt("signed-out");
    await until(() => c.last() === "no");
    const file = join(state_dir, "agent-auth.json");
    await until(() => { try { return readFileSync(file, "utf8").includes('"login":"'); } catch { return false; } });
    for (const text of [c.raw.join("\n"), JSON.stringify(lines), readFileSync(file, "utf8")]) {
      expect(text).not.toMatch(/example\.com|Secret Org|claude\.ai|2027-01-01/);
    }
    expect(Object.keys(c.heard.at(-1)!.agents.claude).sort()).toEqual(["checked_at", "signed_in"]);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("believes a refused turn over the CLI, also after a restart, until a turn succeeds", async () => {
    const [c, m] = [await carrier(), machine("claude")];
    m.claude(true);
    const first = runner(c.url(), m.spec);
    await until(() => c.last() === "yes");
    expect((await c.prompt("signed-out")).error?.message).toBe("Authentication required");
    await until(() => c.last() === "no");
    // Several checks later the CLI still says yes.
    const reports = c.heard.length;
    await until(() => c.heard.length > reports + 3);
    expect(c.heard.slice(reports).every((h) => h.agents.claude.signed_in === "no")).toBe(true);

    await first.close();
    const restarted = c.heard.length;
    runner(c.url(), m.spec, first.state_dir);
    await until(() => c.heard.length > restarted + 3);
    expect(c.heard.slice(restarted).every((h) => h.agents.claude.signed_in === "no")).toBe(true);

    await c.prompt("chunks=1");
    await until(() => c.last() === "yes");
  });

  it("believes the CLI again once the refused login was replaced", async () => {
    const [c, m] = [await carrier(), machine("claude")];
    m.claude(true);
    runner(c.url(), m.spec);
    await until(() => c.last() === "yes");
    await c.prompt("signed-out");
    await until(() => c.last() === "no");
    const calls = m.calls().length;
    await until(() => m.calls().length > calls + 3); // the refused login is known
    m.claude(true, { loginExpiresAt: "2027-02-02" });
    await until(() => c.last() === "yes");
  });

  it("reports a real answer at once, without waiting for the next check", async () => {
    const [c, m] = [await carrier(), machine("claude")];
    m.claude(true);
    runner(c.url(), m.spec, undefined, undefined, 3_600_000);
    await until(() => c.last() === "yes");
    await c.prompt("signed-out");
    await until(() => c.last() === "no");
    await c.prompt("chunks=1");
    await until(() => c.last() === "yes");
  });

  it("knows an agent without a check by its answers alone", async () => {
    const [c, m] = [await carrier(), machine("claude")];
    runner(c.url(), { ...m.spec, command: [process.execPath, FAKE_AGENT] });
    await until(() => c.heard.length > 2);
    expect(c.last()).toBe("unknown");
    await c.prompt("signed-out");
    await until(() => c.last() === "no");
    await c.prompt("chunks=1");
    await until(() => c.last() === "yes");
  });

  it("does not hold up a turn while a check hangs", async () => {
    const [c, m] = [await carrier(), machine("claude")];
    m.claude(true, {}, { hang: 3000 });
    runner(c.url(), m.spec);
    await until(() => m.calls().includes("auth status"));
    const began = Date.now();
    expect((await c.prompt("chunks=1")).result).toBeTruthy();
    expect(Date.now() - began).toBeLessThan(2000);
    await until(() => c.last() === "yes");
  });

  it("codex: a login written anew counts as another one", async () => {
    const m = machine("codex");
    m.says({ stderr: "Logged in using ChatGPT" });
    writeFileSync(join(m.dir, "auth.json"), "{}");
    const before = await localLogin(m.spec);
    expect(await localLogin(m.spec)).toEqual(before);
    utimesSync(join(m.dir, "auth.json"), 1, 1);
    expect((await localLogin(m.spec)).login).not.toBe(before.login);
  });
});
