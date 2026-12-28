/**
 * Whether the coding agents of this machine are signed in, without a model call.
 *
 * Two sources: the agent's own CLI (`claude auth status`, `codex login status`),
 * which knows the stored login only, and what the agent really answers. A real
 * answer wins: after "Authentication required" an agent stays `no` until a turn
 * succeeds or its local login is another one than the refused one, even across a
 * restart of the proxy.
 *
 * Only `yes`, `no` or `unknown` and a time leave this module. The CLIs also print
 * the account; that is neither logged, stored nor sent (a hash tells one login
 * from the next, and stays in `state_dir`).
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentSpec, ProxyConfig } from "./config.js";
import { baseEnv } from "./connection.js";
import type { Logger } from "./log.js";
import { killTree, spawnArgv } from "./spawnCommand.js";

export type SignedIn = "yes" | "no" | "unknown";

/** What carrier is told about one agent. */
export interface AgentAuth {
  signed_in: SignedIn;
  /** When this was last found out; null: never. */
  checked_at: string | null;
}

/** What the CLI says; `login` tells one stored login from another. */
export interface LocalLogin {
  signed_in: SignedIn;
  login: string | null;
}

export interface AuthTimes {
  /** Between two checks of all agents. */
  intervalMs: number;
  /** A CLI that has not answered by then counts as `unknown`. */
  timeoutMs: number;
  /** Then it is killed. Much later: it may be renewing the login, and a CLI killed in that moment signs the user out. */
  killMs: number;
}

export const AUTH_TIMES: AuthTimes = { intervalMs: 10 * 60_000, timeoutMs: 10_000, killMs: 120_000 };

/** How long a refusal is believed when the CLI cannot tell whether the login changed. */
const UNVERIFIED_REFUSAL_MS = 30 * 60_000;
const MAX_OUTPUT = 64 * 1024;
const UNKNOWN: LocalLogin = { signed_in: "unknown", login: null };

/**
 * First Claude Code whose `auth status` is safe to run: versions without it
 * (< 2.1.41) take the words for a prompt, those before 2.1.317 could lose the
 * login when it was due for renewal, and 2.1.318 added `loginExpiresAt`.
 */
const CLAUDE_MIN = [2, 1, 318];

type Env = Record<string, string>;
type Run = (argv: string[]) => Promise<{ code: number | null; out: string } | null>;

function hash(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function atLeast(version: string, min: number[]): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!m) return false;
  for (let i = 0; i < 3; i++) {
    const d = Number(m[i + 1]) - min[i];
    if (d !== 0) return d > 0;
  }
  return true;
}

async function claudeLogin(run: Run, env: Env): Promise<LocalLogin> {
  // The adapter runs this executable too.
  const cli = env.CLAUDE_CODE_EXECUTABLE || "claude";
  const version = await run([cli, "--version"]);
  if (version?.code !== 0 || !atLeast(version.out, CLAUDE_MIN)) return UNKNOWN;
  const res = await run([cli, "auth", "status"]);
  if (!res) return UNKNOWN;
  let s: Record<string, unknown>;
  try {
    s = JSON.parse(res.out.slice(res.out.indexOf("{"))) as Record<string, unknown>;
  } catch {
    return UNKNOWN;
  }
  if (typeof s.loggedIn !== "boolean") return UNKNOWN;
  const given = [env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN, env.CLAUDE_CODE_OAUTH_TOKEN];
  return {
    signed_in: s.loggedIn ? "yes" : "no",
    login: hash([s.loggedIn, s.authMethod, s.email, s.orgId, s.loginExpiresAt, given]),
  };
}

async function codexLogin(run: Run, env: Env): Promise<LocalLogin> {
  const res = await run(["codex", "login", "status"]);
  if (!res) return UNKNOWN;
  const home = env.CODEX_HOME || join(env.HOME || homedir(), ".codex");
  const written = await stat(join(home, "auth.json")).then((s) => s.mtimeMs, () => null);
  if (res.code === 0 && /^Logged in/m.test(res.out)) return { signed_in: "yes", login: hash([true, written]) };
  if (!/^Not logged in/m.test(res.out)) return UNKNOWN;
  // It knows the stored login only; a key in the environment or another model provider works without one.
  const config = await readFile(join(home, "config.toml"), "utf8").catch(() => "");
  if (env.CODEX_API_KEY || env.OPENAI_API_KEY || /^\s*(model_provider|profile)\s*=/m.test(config)) return UNKNOWN;
  return { signed_in: "no", login: hash([false, written]) };
}

/** The check for an agent, by its ACP adapter; null when there is none. */
function checkFor(spec: AgentSpec): ((run: Run, env: Env) => Promise<LocalLogin>) | null {
  // Its environment is decided per launch, so a check here could look at another login.
  if (spec.hooks?.prepare) return null;
  const runs = (name: string) => spec.command.some((arg) => new RegExp(`(^|[\\\\/])${name}([\\\\/.@]|$)`).test(arg));
  if (runs("claude-agent-acp") || runs("claude-code-acp")) return claudeLogin;
  if (runs("codex-acp")) return codexLogin;
  return null;
}

/** Run a CLI where and as the agent runs; null when it did not start or answer in time. */
function runCli(argv: string[], env: Env, cwd: string | undefined, times: AuthTimes): Promise<{ code: number | null; out: string } | null> {
  return new Promise((resolve) => {
    let out = "";
    const child = spawnArgv(argv, { env, cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    const late = setTimeout(() => resolve(null), times.timeoutMs);
    const kill = setTimeout(() => killTree(child, "SIGKILL"), times.killMs);
    for (const t of [late, kill]) t.unref();
    const end = (result: { code: number | null; out: string } | null) => {
      clearTimeout(late);
      clearTimeout(kill);
      resolve(result);
    };
    // codex answers on stderr.
    for (const stream of [child.stdout, child.stderr]) {
      stream?.setEncoding("utf8").on("data", (c: string) => { out = (out + c).slice(0, MAX_OUTPUT); });
    }
    child.on("error", () => end(null));
    child.on("close", (code) => end({ code, out }));
  });
}

/** What the CLI of `spec` says about its login, asked with the agent's own environment. */
export async function localLogin(spec: AgentSpec, times: AuthTimes = AUTH_TIMES): Promise<LocalLogin> {
  const check = checkFor(spec);
  if (!check) return UNKNOWN;
  const env = { ...baseEnv(), ...(spec.env ?? {}) };
  return check((argv) => runCli(argv, env, spec.cwd, times), env);
}

/** What an agent really answered, and with which login. */
interface Proof {
  signed_in: "yes" | "no";
  at: string;
  /** Null until the CLI was asked. */
  login: string | null;
}

function isProof(v: unknown): v is Proof {
  if (typeof v !== "object" || v === null) return false;
  const p = v as Record<string, unknown>;
  return (p.signed_in === "yes" || p.signed_in === "no") && typeof p.at === "string" && (p.login === null || typeof p.login === "string");
}

/** Keeps the state of every agent and calls `report` when there is something to tell. */
export class AgentAuthMonitor {
  private states = new Map<string, AgentAuth>();
  private proofs = new Map<string, Proof>();
  /** The last login the CLI named. */
  private logins = new Map<string, string>();
  private running = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private saving: Promise<void> = Promise.resolve();
  private closed = false;
  private times: AuthTimes;
  private file: string;

  constructor(private cfg: ProxyConfig, private log: Logger, private report: () => void, times: Partial<AuthTimes> = {}) {
    this.times = { ...AUTH_TIMES, ...times };
    this.file = join(cfg.state_dir, "agent-auth.json");
    const stored = this.load();
    for (const name of Object.keys(cfg.agents)) {
      const proof = stored[name];
      if (isProof(proof)) this.proofs.set(name, proof);
      this.states.set(name, isProof(proof) ? { signed_in: proof.signed_in, checked_at: proof.at } : { signed_in: "unknown", checked_at: null });
    }
  }

  /** Every agent's state, as `_proxy/register` and `_proxy/agent_auth` carry it. */
  snapshot(): Record<string, AgentAuth> {
    return Object.fromEntries(this.states);
  }

  start(): void {
    this.timer ??= setInterval(() => void this.checkAll(), this.times.intervalMs);
    this.timer.unref();
  }

  /** Ask every agent's CLI, one after the other, then report. */
  async checkAll(): Promise<void> {
    for (const name of this.states.keys()) await this.check(name);
    if (!this.closed) this.report();
  }

  /** What an agent answered to a request that needs a login. */
  answered(name: string, signedIn: boolean): void {
    const before = this.states.get(name);
    if (!before || this.closed) return;
    const at = new Date().toISOString();
    const signed_in = signedIn ? "yes" : "no";
    // A refused login is asked for anew: it may have been renewed since the last check.
    const proof: Proof = { signed_in, at, login: signedIn ? this.logins.get(name) ?? null : null };
    const old = this.proofs.get(name);
    this.proofs.set(name, proof);
    this.states.set(name, { signed_in, checked_at: at });
    if (old?.signed_in !== signed_in || old.login !== proof.login) this.save();
    if (before.signed_in !== signed_in) {
      this.log.info("agent login state changed", { agent: name, signed_in });
      this.report();
    }
    if (!signedIn || before.signed_in !== signed_in) {
      void this.check(name).then(() => {
        if (!this.closed && this.states.get(name)?.signed_in !== signed_in) this.report();
      });
    }
  }

  /** Stops checking. A CLI that still runs may be renewing the login and is left to end by itself. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.saving;
  }

  private check(name: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    let check = this.running.get(name);
    if (!check) {
      check = localLogin(this.cfg.agents[name], this.times)
        .then((local) => this.learn(name, local))
        .catch((err: unknown) => this.log.warn("agent login check failed", { agent: name, err: (err as Error).message }))
        .finally(() => this.running.delete(name));
      this.running.set(name, check);
    }
    return check;
  }

  private learn(name: string, local: LocalLogin): void {
    if (this.closed) return;
    if (local.login) this.logins.set(name, local.login);
    const at = new Date().toISOString();
    const proof = this.proofs.get(name);
    const before = this.states.get(name);
    let next: AgentAuth = { signed_in: local.signed_in, checked_at: at };
    if (proof && local.login === null) {
      // Nobody could say when the login changed, so a refusal must not count for ever.
      const over = proof.signed_in === "no" && Date.now() - Date.parse(proof.at) > UNVERIFIED_REFUSAL_MS;
      if (over) this.forget(name);
      else next = { signed_in: proof.signed_in, checked_at: proof.at };
    } else if (proof && (proof.login === null || proof.login === local.login)) {
      if (proof.login === null) {
        proof.login = local.login;
        this.save();
      }
      next.signed_in = proof.signed_in;
    } else if (proof) {
      this.forget(name);
    }
    this.states.set(name, next);
    if (before?.signed_in !== next.signed_in) this.log.info("agent login state changed", { agent: name, signed_in: next.signed_in });
  }

  private forget(name: string): void {
    this.proofs.delete(name);
    this.save();
  }

  private load(): Record<string, unknown> {
    try {
      const v = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
      return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
    } catch {
      return {}; // none yet
    }
  }

  private save(): void {
    const text = JSON.stringify(Object.fromEntries(this.proofs));
    this.saving = this.saving
      .then(async () => {
        await mkdir(this.cfg.state_dir, { recursive: true, mode: 0o700 });
        const tmp = `${this.file}.${process.pid}.tmp`;
        await writeFile(tmp, text, { mode: 0o600 });
        await rename(tmp, this.file);
      })
      .catch((err: unknown) => this.log.warn("could not store agent login state", { err: (err as Error).message }));
  }
}
