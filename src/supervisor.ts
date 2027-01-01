/**
 * The runner's service process: starts `run` from the version in
 * <home>/versions.json and swaps versions without the service manager.
 *
 * The service (systemd unit, launchd agent, Windows startup loop) runs
 * `acp-web-proxy supervise`. The supervisor itself stays up across updates, so
 * nothing needs to restart the service: when the runner exits with
 * EXIT_SWITCH, the supervisor starts the *trial* version, gives it
 * `updates.verify_timeout_s` to connect to carrier, and then either promotes it
 * (trial → current, current → previous) or kills it and starts the current
 * version again. The outcome is left in <home>/update-result.json; the runner
 * that comes up reports it to carrier.
 *
 * A current version that keeps crashing right after start is replaced by the
 * previous one the same way.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { Home } from "./home.js";
import type { Logger } from "./log.js";
import { writePid } from "./service.js";
import { exitAfterFlush } from "./sentry.js";
import {
  EXIT_SWITCH,
  readVersions,
  resultFile,
  updateSettings,
  writeVersions,
  type Slot,
  type UpdateResult,
  type UpdateSettings,
} from "./update.js";

/** Runners touch this file once registered with carrier. */
export const connectedFile = (home: Home) => join(home.dir, "connected.marker");

/** Starts after this many quick crashes in a row fall back to the previous version. */
const CRASH_LIMIT = 3;
const QUICK_CRASH_MS = 60_000;

export function readUpdateSettings(home: Home): UpdateSettings {
  try {
    const raw = (parseYaml(readFileSync(home.configFile, "utf8")) ?? {}) as Record<string, unknown>;
    return updateSettings(raw.updates);
  } catch {
    return updateSettings(undefined);
  }
}

export interface SupervisorDeps {
  spawnRunner?(cli: string, home: Home): ChildProcess;
  sleep?(ms: number): Promise<void>;
  /**
   * Fail when the installed version keeps crashing on start and there is none to
   * go back to. For a container, whose restart policy and alerts see only its exit.
   */
  failOnCrashes?: boolean;
  /** Stop after this many runner starts (tests). */
  maxStarts?: number;
}

function defaultSpawn(cli: string, home: Home): ChildProcess {
  return spawn(process.execPath, [cli, "run", "--home", home.dir], {
    stdio: "inherit",
    env: { ...process.env, ACP_WEB_PROXY_HOME: home.dir, ACP_WEB_PROXY_SUPERVISED: "1" },
    windowsHide: true,
  });
}

function exitOf(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(child.exitCode);
    child.once("exit", (code) => resolve(code));
    child.once("error", () => resolve(null));
  });
}

function writeResult(home: Home, r: Omit<UpdateResult, "at">): void {
  home.writeJson(resultFile(home), { ...r, at: new Date().toISOString() });
}

export async function supervise(home: Home, log: Logger, ownCli: string, deps: SupervisorDeps = {}): Promise<void> {
  home.ensure();
  writePid(home);
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const startRunner = deps.spawnRunner ?? defaultSpawn;
  let child: ChildProcess | null = null;
  let stopping = false;
  const stop = (sig: NodeJS.Signals) => {
    if (stopping) {
      child?.kill("SIGKILL");
      return;
    }
    stopping = true;
    log.info("supervisor stopping", { signal: sig });
    if (child && child.exitCode === null) child.kill(sig);
    // No time limit: the runner sends its last frames and runs the agents'
    // shutdown hooks. The service or container manager has a limit of its own.
    // Queued error reports (a rollback, a crash loop) go out before the supervisor ends.
    if (child) void exitOf(child).then(() => exitAfterFlush(0));
    else exitAfterFlush(0);
  };
  if (!deps.maxStarts) {
    process.on("SIGTERM", () => stop("SIGTERM"));
    process.on("SIGINT", () => stop("SIGINT"));
  }

  let crashes = 0;
  let starts = 0;
  while (!stopping && (!deps.maxStarts || starts < deps.maxStarts)) {
    starts++;
    const v = readVersions(home);
    const settings = readUpdateSettings(home);

    if (v.trial) {
      const trial = v.trial;
      if (!existsSync(trial.cli)) {
        delete v.trial;
        writeVersions(home, v);
        writeResult(home, { state: "failed", ref: trial.ref, sha: trial.sha, error: "the new version's files are gone" });
        continue;
      }
      log.info("starting new version on trial", { ref: trial.ref, sha: trial.sha });
      rmSync(connectedFile(home), { force: true });
      child = startRunner(trial.cli, home);
      const exited = exitOf(child);
      const deadline = Date.now() + settings.verify_timeout_s * 1000;
      let ok = false;
      let exitCode: number | null | undefined;
      void exited.then((c) => (exitCode = c));
      while (Date.now() < deadline && exitCode === undefined && !stopping) {
        if (existsSync(connectedFile(home))) {
          ok = true;
          break;
        }
        await sleep(500);
      }
      if (stopping) break;
      const fresh = readVersions(home);
      delete fresh.trial;
      if (ok) {
        const promoted: Slot = { cli: trial.cli, sha: trial.sha, ref: trial.ref, version: trial.version };
        if (fresh.current && fresh.current.sha !== promoted.sha) fresh.previous = fresh.current;
        fresh.current = promoted;
        writeVersions(home, fresh);
        writeResult(home, { state: "done", ref: trial.ref, sha: trial.sha });
        log.info("new version connected; kept", { ref: trial.ref, sha: trial.sha });
        crashes = 0;
        const code = await exited;
        if (code === EXIT_SWITCH) continue;
        if (!stopping) await sleep(5000);
        continue;
      }
      const why = exitCode !== undefined ? `exited with ${exitCode} before connecting` : `did not connect to carrier within ${settings.verify_timeout_s}s`;
      log.error("new version failed; rolling back", { ref: trial.ref, sha: trial.sha, why });
      if (exitCode === undefined) {
        child.kill("SIGTERM");
        const t = setTimeout(() => child?.kill("SIGKILL"), 10_000);
        await exited;
        clearTimeout(t);
      }
      writeVersions(home, fresh);
      writeResult(home, { state: "failed", ref: trial.ref, sha: trial.sha, error: `rolled back: the new version ${why}` });
      continue;
    }

    const slot = v.current && existsSync(v.current.cli) ? v.current : null;
    const cli = slot?.cli ?? ownCli;
    const started = Date.now();
    child = startRunner(cli, home);
    const code = await exitOf(child);
    if (stopping) break;
    if (code === EXIT_SWITCH) {
      crashes = 0;
      continue;
    }
    crashes = Date.now() - started < QUICK_CRASH_MS ? crashes + 1 : 0;
    log.warn("runner exited", { code, crashes });
    if (crashes >= CRASH_LIMIT && slot) {
      const fresh = readVersions(home);
      const back = fresh.previous && existsSync(fresh.previous.cli) ? fresh.previous : null;
      log.error("current version keeps crashing; going back", { sha: slot.sha, to: back?.sha ?? "installed" });
      fresh.current = back ?? undefined;
      delete fresh.previous;
      writeVersions(home, fresh);
      writeResult(home, { state: "failed", ref: slot.ref, sha: slot.sha, error: `rolled back: version ${slot.ref ?? slot.sha} kept crashing on start` });
      crashes = 0;
      continue;
    }
    if (crashes >= CRASH_LIMIT && deps.failOnCrashes) throw new Error(`the runner keeps crashing on start (exit code ${code})`);
    await sleep(5000);
  }
}
