/**
 * Self-update of a runner, driven by carrier.
 *
 * Carrier decides WHICH version a runner should run; the machine decides
 * WHETHER and HOW it updates. Carrier sends `_proxy/update {ref, sha}` over the
 * runner's authenticated control socket. The runner accepts it only when its
 * own config.yaml allows it (`updates.mode: carrier`, the default) and only
 * for a release tag pinned to a full commit sha, installed from the source in
 * config.yaml (never from a URL carrier names). It then:
 *
 *   1. waits until no agent connection is open (at most `idle_wait_s`, and
 *      inside `window` when one is set),
 *   2. installs that exact commit into <home>/versions/<sha> (the running
 *      version is not touched) and checks npm resolved that commit,
 *   3. checks the new build starts and is the commit that was asked for,
 *   4. records it as the *trial* version in <home>/versions.json and exits
 *      with EXIT_SWITCH; the supervisor (supervisor.ts) starts the trial and
 *      promotes it once it connects to carrier, or rolls back to the previous
 *      version if it does not within `verify_timeout_s`.
 *
 * Progress goes back to carrier as `_proxy/update_status` notifications.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { readBuildInfo } from "./buildinfo.js";
import type { Home } from "./home.js";
import type { Logger } from "./log.js";

/** Exit code of a runner that asks its supervisor to start the trial version. */
export const EXIT_SWITCH = 75;
export const DEFAULT_SOURCE = "github:comtihon/acp-web-proxy";

export type UpdateMode = "carrier" | "off";

export interface UpdateSettings {
  mode: UpdateMode;
  /** npm package spec the runner installs from; carrier only picks the commit. */
  source: string;
  /** Longest wait for the runner to become idle before giving up (seconds). */
  idle_wait_s: number;
  /** Optional local-time window "HH:MM-HH:MM" in which updates may be applied. */
  window: { start: number; end: number } | null;
  /** How long a new version has to connect to carrier before it is rolled back (seconds). */
  verify_timeout_s: number;
  /** Timeout of the npm install of a new version (seconds). */
  install_timeout_s: number;
}

function minutes(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`updates.window: bad time '${hhmm}' (expected HH:MM)`);
  return Number(m[1]) * 60 + Number(m[2]);
}

function seconds(v: unknown, fallback: number, where: string): number {
  if (v === undefined || v === null) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${where}: expected a positive number of seconds`);
  return n;
}

/** `updates:` from the runner's config.yaml; absent means carrier-managed with defaults. */
export function updateSettings(raw: unknown): UpdateSettings {
  const u = (raw ?? {}) as Record<string, unknown>;
  if (typeof raw !== "undefined" && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) throw new Error("updates: expected a mapping");
  const mode = (u.mode ?? "carrier") as string;
  if (mode !== "carrier" && mode !== "off") throw new Error("updates.mode: expected 'carrier' or 'off'");
  const source = typeof u.source === "string" && u.source.trim() ? u.source.trim() : DEFAULT_SOURCE;
  if (/[#\s]/.test(source)) throw new Error("updates.source: a package spec without '#<ref>' (the commit comes from carrier)");
  let window: UpdateSettings["window"] = null;
  if (typeof u.window === "string" && u.window.trim()) {
    const [a, b] = u.window.split("-");
    if (b === undefined) throw new Error("updates.window: expected 'HH:MM-HH:MM'");
    window = { start: minutes(a), end: minutes(b) };
  }
  return {
    mode,
    source,
    idle_wait_s: seconds(u.idle_wait_s, 6 * 3600, "updates.idle_wait_s"),
    window,
    verify_timeout_s: seconds(u.verify_timeout_s, 120, "updates.verify_timeout_s"),
    install_timeout_s: seconds(u.install_timeout_s, 900, "updates.install_timeout_s"),
  };
}

/** Whether `now` (local time) is inside the window; no window means always. A window may wrap midnight. */
export function inWindow(window: UpdateSettings["window"], now: Date = new Date()): boolean {
  if (!window) return true;
  const m = now.getHours() * 60 + now.getMinutes();
  return window.start <= window.end ? m >= window.start && m < window.end : m >= window.start || m < window.end;
}

export interface UpdateRequest {
  ref: string;
  sha: string;
}

export type Check = { ok: true; request: UpdateRequest } | { ok: false; reason: string };

/** Validate carrier's request against what this machine allows. */
export function checkRequest(params: unknown, settings: UpdateSettings, ctx: { commit: string; supervised: boolean }): Check {
  if (settings.mode !== "carrier") return { ok: false, reason: "updates are turned off on this machine (updates.mode: off)" };
  if (!ctx.supervised) return { ok: false, reason: "this runner is not started by the supervisor; run `acp-web-proxy install` again" };
  const p = (params ?? {}) as Record<string, unknown>;
  const ref = typeof p.ref === "string" ? p.ref.trim() : "";
  const sha = typeof p.sha === "string" ? p.sha.trim().toLowerCase() : "";
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(ref)) return { ok: false, reason: `ref must be a release tag like v1.2.3, got '${ref}'` };
  if (!/^[0-9a-f]{40}$/.test(sha)) return { ok: false, reason: "sha must be a full 40-character commit" };
  return { ok: true, request: { ref, sha } };
}

// ── versions.json: which build the supervisor starts ───────────────────────

export interface Slot {
  /** Absolute path of that build's dist/cli.js. */
  cli: string;
  sha: string;
  ref?: string;
  version?: string;
}

export interface Versions {
  current?: Slot;
  previous?: Slot;
  /** Installed and asked for, not yet proven: the supervisor starts it next. */
  trial?: Slot & { started_at?: string };
}

export interface UpdateResult {
  state: "done" | "failed";
  ref?: string;
  sha?: string;
  error?: string;
  at: string;
}

export const versionsFile = (home: Home) => join(home.dir, "versions.json");
export const resultFile = (home: Home) => join(home.dir, "update-result.json");
export const versionsDir = (home: Home) => join(home.dir, "versions");

export function readVersions(home: Home): Versions {
  return home.readJson<Versions>(versionsFile(home)) ?? {};
}

export function writeVersions(home: Home, v: Versions): void {
  home.writeJson(versionsFile(home), v);
}

/** Remove installed builds that are neither current, previous nor trial. */
export function pruneVersions(home: Home, v: Versions): void {
  const keep = new Set([v.current, v.previous, v.trial].filter(Boolean).map((s) => s!.sha));
  let entries: string[] = [];
  try {
    entries = readdirSync(versionsDir(home));
  } catch {
    return;
  }
  for (const name of entries) if (!keep.has(name)) rmSync(join(versionsDir(home), name), { recursive: true, force: true });
}

/** dist/cli.js of the package installed into `prefix` (local layout; also the global one). */
export function installedCli(prefix: string): string | null {
  for (const c of [join(prefix, "node_modules", "acp-web-proxy", "dist", "cli.js"), join(prefix, "lib", "node_modules", "acp-web-proxy", "dist", "cli.js")]) {
    if (existsSync(c)) return c;
  }
  return null;
}

// ── the updater (runs inside the runner) ───────────────────────────────────

export type UpdateState = "accepted" | "waiting" | "installing" | "restarting" | "done" | "failed" | "refused";

export interface UpdaterDeps {
  /** No agent connection is open. */
  isIdle(): boolean;
  /** Send a `_proxy/update_status` notification (dropped while disconnected). */
  report(status: { state: UpdateState; ref?: string; sha?: string; error?: string }): void;
  /** Stop serving and exit so the supervisor starts the trial version. */
  switchTo(): Promise<void>;
  /** Install `spec` into `prefix`; resolves with npm's output or rejects. */
  install?(spec: string, prefix: string, timeoutS: number): Promise<void>;
  /** Run `node <cli> --version`; whether it worked. */
  probe?(cli: string): boolean;
  sleep?(ms: number): Promise<void>;
  now?(): Date;
}

export function npmInstall(spec: string, prefix: string, timeoutS: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    mkdirSync(prefix, { recursive: true });
    // A plain (not --global) install into its own directory: npm then builds a
    // git dependency with its dev dependencies, which some npm versions skip
    // for global installs.
    const child = spawn(npm, ["install", "--prefix", prefix, "--no-save", "--no-audit", "--no-fund", "--loglevel=error", spec], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
      windowsHide: true,
    });
    let out = "";
    child.stdout?.on("data", (d) => (out = (out + d).slice(-4000)));
    child.stderr?.on("data", (d) => (out = (out + d).slice(-4000)));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`npm install timed out after ${timeoutS}s`));
    }, timeoutS * 1000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`npm install exited ${code}: ${out.trim().split(/\r?\n/).slice(-5).join(" | ")}`));
    });
  });
}

export function probeCli(cli: string): boolean {
  const r = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8", timeout: 30_000, windowsHide: true });
  return r.status === 0 && /\d+\.\d+\.\d+/.test(r.stdout ?? "");
}

export class Updater {
  private inFlight: UpdateRequest | null = null;

  constructor(
    private readonly home: Home,
    private readonly settings: UpdateSettings,
    private readonly current: { commit: string; cli: string; version: string },
    private readonly log: Logger,
    private readonly deps: UpdaterDeps,
    private readonly supervised: boolean = process.env.ACP_WEB_PROXY_SUPERVISED === "1",
  ) {}

  get busy(): boolean {
    return this.inFlight !== null;
  }

  /** Answer to carrier's `_proxy/update`; the work continues in the background. */
  handle(params: unknown): { accepted: boolean; state: UpdateState; reason?: string } {
    const check = checkRequest(params, this.settings, { commit: this.current.commit, supervised: this.supervised });
    if (!check.ok) {
      this.log.warn("update refused", { reason: check.reason });
      return { accepted: false, state: "refused", reason: check.reason };
    }
    const req = check.request;
    if (req.sha === this.current.commit) return { accepted: true, state: "done", reason: "already running this commit" };
    if (this.inFlight) {
      if (this.inFlight.sha === req.sha) return { accepted: true, state: "accepted", reason: "already in progress" };
      return { accepted: false, state: "refused", reason: `another update (${this.inFlight.ref}) is in progress` };
    }
    this.inFlight = req;
    this.log.info("update accepted", { ref: req.ref, sha: req.sha });
    void this.apply(req).catch((err) => {
      this.log.error("update failed", { ref: req.ref, err: (err as Error).message });
      this.deps.report({ state: "failed", ref: req.ref, sha: req.sha, error: (err as Error).message });
      this.inFlight = null;
    });
    return { accepted: true, state: "accepted" };
  }

  private async apply(req: UpdateRequest): Promise<void> {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const now = this.deps.now ?? (() => new Date());
    this.deps.report({ state: "waiting", ref: req.ref, sha: req.sha });
    const deadline = now().getTime() + this.settings.idle_wait_s * 1000;
    while (!(this.deps.isIdle() && inWindow(this.settings.window, now()))) {
      if (now().getTime() > deadline) {
        throw new Error(
          this.deps.isIdle()
            ? `no update window within ${this.settings.idle_wait_s}s`
            : `runner stayed busy for ${this.settings.idle_wait_s}s; ask again later`,
        );
      }
      await sleep(5000);
    }

    this.deps.report({ state: "installing", ref: req.ref, sha: req.sha });
    const prefix = join(versionsDir(this.home), req.sha);
    let cli = installedCli(prefix);
    if (!cli) {
      rmSync(prefix, { recursive: true, force: true });
      await (this.deps.install ?? npmInstall)(`${this.settings.source}#${req.sha}`, prefix, this.settings.install_timeout_s);
      cli = installedCli(prefix);
    }
    if (!cli) throw new Error(`installed, but no acp-web-proxy/dist/cli.js under ${prefix}`);
    const info = readBuildInfo(dirname(cli));
    if (!info) throw new Error("the new build has no build-info.json (it predates self-update and cannot be supervised)");
    if (info.commit !== req.sha) throw new Error(`the new build is commit '${info.commit || "unknown"}', not ${req.sha}`);
    if (!(this.deps.probe ?? probeCli)(cli)) throw new Error("the new build does not start (`--version` failed)");

    // Another idle check: a run may have started while npm was busy.
    while (!this.deps.isIdle()) {
      if (now().getTime() > deadline) throw new Error(`runner stayed busy for ${this.settings.idle_wait_s}s; ask again later`);
      await sleep(5000);
    }
    const v = readVersions(this.home);
    v.current ??= { cli: this.current.cli, sha: this.current.commit, version: this.current.version };
    v.trial = { cli, sha: req.sha, ref: req.ref, version: info.version };
    writeVersions(this.home, v);
    pruneVersions(this.home, v);
    this.deps.report({ state: "restarting", ref: req.ref, sha: req.sha });
    this.log.info("switching to new version", { ref: req.ref, sha: req.sha });
    await this.deps.switchTo();
  }
}
