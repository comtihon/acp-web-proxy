/**
 * `acp-web-proxy run`: what the installed service executes.
 *
 * Without credentials it polls the pending enrollment until a user approves
 * the number in carrier's UI; then it keeps the control socket to carrier
 * open. It never starts a new enrollment on its own (each one shows the user a
 * new number): after an expiry, denial or revocation it waits until
 * `install` writes a new enrollment or credentials.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { normalizeConfig, type ProxyConfig } from "./config.js";
import { startDial, type DialHandle } from "./dial.js";
import { connectUrl, pollEnrollment, registerDeviceKey } from "./enroll.js";
import { DeviceKey, type BrokerSpec } from "./broker.js";
import type { Credentials, Home } from "./home.js";
import type { Logger } from "./log.js";
import { writePid } from "./service.js";
import { BUILD } from "./buildinfo.js";
import { addSentrySecrets, flushSentry } from "./sentry.js";
import { connectedFile } from "./supervisor.js";
import { EXIT_SWITCH, Updater, updateSettings as updateSettingsOf, resultFile, type UpdateResult, type UpdateSettings } from "./update.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Days a run's directory stays after its last use when config.yaml does not say.
 * Runners only: listen mode and a `dial:` config of one's own keep everything.
 */
export const RUNNER_AUTOCLEAN_DAYS = 7;

export function loadRunnerConfig(home: Home, runnerId: string, token: string, carrierUrl: string, broker: BrokerSpec | null = null): ProxyConfig {
  const raw = (parseYaml(readFileSync(home.configFile, "utf8")) ?? {}) as Record<string, unknown>;
  const carrier = (raw.carrier ?? {}) as Record<string, unknown>;
  delete raw.carrier;
  delete raw.updates;
  const dial = (raw.dial ?? {}) as Record<string, unknown>;
  const cfg = normalizeConfig({
    state_dir: home.stateDir,
    ...raw,
    listen: null,
    broker,
    dial: { ...dial, url: connectUrl(String(carrier.url ?? carrierUrl)), token, runner_id: runnerId },
  });
  if (cfg.workspace_root && (raw.workspace_autoclean_days === undefined || raw.workspace_autoclean_days === null)) {
    cfg.workspace_autoclean_days = RUNNER_AUTOCLEAN_DAYS;
    cfg.workspace_autoclean_default = true;
  }
  return cfg;
}

/** The device key file: `broker.device_key_file` in config.yaml, else the home default. */
export function deviceKeyFile(home: Home): string {
  try {
    const raw = (parseYaml(readFileSync(home.configFile, "utf8")) ?? {}) as Record<string, unknown>;
    const file = (raw.broker as Record<string, unknown> | undefined)?.device_key_file;
    if (typeof file === "string" && file.trim()) return file.trim();
  } catch {
    /* no config yet */
  }
  return home.deviceKeyFile;
}

/**
 * The device key that signs enrollment polls, loaded (or created) at the path
 * `install` used for the enrollment's `device_key`; undefined when unreadable,
 * so the poll goes without proof and waits for ordinary approval.
 */
export function enrollmentKey(home: Home, log: Logger): DeviceKey | undefined {
  const file = deviceKeyFile(home);
  try {
    return DeviceKey.loadOrCreate(file);
  } catch (err) {
    log.warn("device key unreadable; enrollment poll goes without proof", { file, err: (err as Error).message });
    return undefined;
  }
}

/**
 * Make sure carrier holds this machine's device key, then return the broker
 * spec that signs every broker request with it — or null (no proofs) while
 * the key is not registered, since a proof carrier cannot match is refused.
 */
export async function ensureDeviceKey(home: Home, creds: Credentials, log: Logger): Promise<BrokerSpec | null> {
  const file = deviceKeyFile(home);
  let key: DeviceKey;
  try {
    key = DeviceKey.loadOrCreate(file);
  } catch (err) {
    log.error("device key unreadable; broker requests go without proof", { file, err: (err as Error).message });
    return null;
  }
  if (creds.device_key_thumbprint !== key.thumbprint) {
    const r = await registerDeviceKey(creds.carrier_url, creds.token, key);
    if (r.status !== "registered") {
      const fields = { status: r.status, ...("error" in r ? { error: r.error } : {}) };
      if (r.status === "unsupported") log.info("carrier does not take device keys; broker requests go without proof", fields);
      else log.warn("device key not registered; broker requests go without proof", fields);
      return null;
    }
    creds.device_key_thumbprint = r.thumbprint;
    home.writeJson(home.credentialsFile, creds, true);
    log.info("device key registered", { thumbprint: r.thumbprint });
  }
  return { device_key_file: file };
}

/**
 * Remove what connections of a killed runner left in its state directory:
 * launch.json and the agent's TMPDIR, which a shutdown deletes. Nothing is
 * resumed from there. A day of grace, in case a second runner uses this home.
 */
export function removeLeftState(dir: string, log: Logger, now = Date.now()): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // no state yet
  }
  for (const e of entries) {
    const path = join(dir, e.name);
    if (!e.isDirectory() || !existsSync(join(path, "launch.json")) || now - mtime(path) < 24 * 60 * 60 * 1000) continue;
    try {
      rmSync(path, { recursive: true, force: true });
      log.info("removed state of an earlier connection", { dir: path });
    } catch (err) {
      log.warn("could not remove state of an earlier connection", { dir: path, err: String(err) });
    }
  }
}

function mtime(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** Resolves once install has written a new enrollment or new credentials. */
async function waitForInstall(home: Home, shouldStop: () => boolean): Promise<void> {
  const before = [mtime(home.enrollmentFile), mtime(home.credentialsFile)];
  while (!shouldStop()) {
    await sleep(5000);
    if (mtime(home.enrollmentFile) !== before[0] || mtime(home.credentialsFile) !== before[1]) return;
  }
}

export async function runRunner(home: Home, log: Logger): Promise<void> {
  home.ensure();
  const supervised = process.env.ACP_WEB_PROXY_SUPERVISED === "1";
  // Under the supervisor, runner.pid is the supervisor's (stopping it stops both).
  if (!supervised) writePid(home);
  removeLeftState(home.stateDir, log);
  let stopping = false;
  let dial: DialHandle | null = null;
  const stop = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log.info("stopping", { signal: sig });
    await dial?.close();
    await flushSentry();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));

  // Loaded once (null: not tried yet); install writes the key before the enrollment that names it.
  let pollKey: DeviceKey | undefined | null = null;
  while (!stopping) {
    const creds = home.credentials();
    if (!creds) {
      const e = home.enrollment();
      if (!e) {
        if (!home.status() || home.status()!.state === "enrolling") home.setStatus({ state: "error", error: "not enrolled: run `acp-web-proxy install <carrier url>`" });
        await waitForInstall(home, () => stopping);
        continue;
      }
      home.setStatus({ state: "waiting_for_approval", carrier_url: e.carrier_url, code: e.code, expires_at: e.expires_at, approve_url: e.approve_url });
      addSentrySecrets(e.poll_token);
      if (pollKey === null) pollKey = enrollmentKey(home, log);
      const r = await pollEnrollment(e, fetch, pollKey);
      if (r.status === "pending" || r.status === "error") {
        if (r.status === "error") log.warn("enrollment poll failed", { error: r.error });
        if (Date.parse(e.expires_at) < Date.now() - 60_000) {
          home.remove(home.enrollmentFile);
          home.setStatus({ state: "expired", error: "the approval number expired; run `acp-web-proxy install` again for a new one" });
          continue;
        }
        await sleep(Math.max(2, e.interval_s) * 1000);
        continue;
      }
      if (r.status === "approved") {
        addSentrySecrets(r.token);
        home.writeJson(home.credentialsFile, { carrier_url: e.carrier_url, runner_id: r.runner_id, runner_name: r.runner_name, token: r.token }, true);
        home.remove(home.enrollmentFile);
        log.info("approved", { runner: r.runner_id, name: r.runner_name });
        home.setStatus({ state: "approved", runner_id: r.runner_id, runner_name: r.runner_name });
        continue;
      }
      home.remove(home.enrollmentFile);
      home.setStatus(
        r.status === "denied"
          ? { state: "denied", error: "the request was denied in carrier" }
          : { state: "expired", error: "the approval number expired; run `acp-web-proxy install` again for a new one" },
      );
      continue;
    }

    addSentrySecrets(creds.token);
    const broker = await ensureDeviceKey(home, creds, log);
    let cfg: ProxyConfig;
    try {
      cfg = loadRunnerConfig(home, creds.runner_id, creds.token, creds.carrier_url, broker);
    } catch (err) {
      home.setStatus({ state: "error", error: `config: ${(err as Error).message}` });
      await waitForInstall(home, () => stopping);
      continue;
    }
    let revoked = false;
    let switching = false;
    const credsAt = mtime(home.credentialsFile);
    let settings: UpdateSettings;
    try {
      settings = readUpdateSettingsStrict(home);
    } catch (err) {
      home.setStatus({ state: "error", error: `config: ${(err as Error).message}` });
      await waitForInstall(home, () => stopping);
      continue;
    }
    let handle: DialHandle | null = null;
    let connected = false;
    // The supervisor leaves the outcome of an update for whichever version runs
    // next; it may write it just after this one registered.
    const reportResult = () => {
      const result = connected ? home.readJson<UpdateResult>(resultFile(home)) : null;
      if (result && handle?.notify("_proxy/update_status", { state: result.state, ref: result.ref, sha: result.sha, error: result.error })) {
        rmSync(resultFile(home), { force: true });
      }
    };
    const updater = new Updater(
      home,
      settings,
      { commit: BUILD.commit, cli: ownCli(), version: BUILD.version },
      log,
      {
        isIdle: () => handle?.registry.idle ?? true,
        report: (st) => void handle?.notify("_proxy/update_status", { ...st }),
        switchTo: async () => {
          switching = true;
          await handle?.close();
          await flushSentry();
          process.exit(EXIT_SWITCH);
        },
      },
      supervised,
    );
    dial = handle = startDial(cfg, log, undefined, {
      register: { updates: { mode: settings.mode, source: settings.source, supervised } },
      onUpdate: (params) => updater.handle(params),
      onState: (state, info) => {
        if (state === "revoked") revoked = true;
        connected = state === "connected";
        if (state === "connected") {
          if (supervised) {
            try {
              writeFileSync(connectedFile(home), new Date().toISOString());
            } catch {
              /* the supervisor then rolls back; nothing better to do */
            }
          }
          reportResult();
        }
        home.setStatus({
          state,
          carrier_url: creds.carrier_url,
          runner_id: creds.runner_id,
          runner_name: info.name ?? creds.runner_name,
          agents: Object.keys(cfg.agents),
          ...(info.error ? { error: info.error } : {}),
        });
      },
    });
    // Run until revoked, or until install replaced the credentials.
    while (!stopping && !switching && !revoked && mtime(home.credentialsFile) === credsAt) {
      await sleep(2000);
      reportResult();
    }
    if (switching) return new Promise<void>(() => undefined);
    await dial.close();
    dial = null;
    if (revoked) {
      home.remove(home.credentialsFile);
      home.setStatus({ state: "revoked", error: "carrier revoked this runner; run `acp-web-proxy install <carrier url>` to connect it again" });
    }
  }
}

/** `updates:` of config.yaml; a broken section is an error here (the supervisor falls back to defaults). */
function readUpdateSettingsStrict(home: Home): UpdateSettings {
  const raw = (parseYaml(readFileSync(home.configFile, "utf8")) ?? {}) as Record<string, unknown>;
  return updateSettingsOf(raw.updates);
}

function ownCli(): string {
  try {
    return realpathSync(join(dirname(fileURLToPath(import.meta.url)), "cli.js"));
  } catch {
    return join(dirname(fileURLToPath(import.meta.url)), "cli.js");
  }
}
