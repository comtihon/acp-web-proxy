#!/usr/bin/env node
import { readFileSync, realpathSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadConfig, normalizeConfig, type ProxyConfig } from "./config.js";
import { createLogger, type Logger } from "./log.js";
import { closeWithDeadline, ConnectionRegistry, startServer } from "./server.js";
import { startDial, VERSION } from "./dial.js";
import { detectAgents, KNOWN_AGENTS } from "./agents.js";
import { createEnrollment, discoverCarrier, enrollmentRequest, formatCode, normalizeUrl, selfRevoke } from "./enroll.js";
import { Home, type Status } from "./home.js";
import { installService, serviceStatus, uninstallService } from "./service.js";
import { deviceKeyFile, RUNNER_AUTOCLEAN_DAYS, runRunner } from "./runner.js";
import { readUpdateSettings, supervise } from "./supervisor.js";
import { BUILD } from "./buildinfo.js";
import { pruneVersions, readVersions, updateSettings, writeVersions } from "./update.js";
import { DeviceKey, type PublicJwk } from "./broker.js";
import { resolveSpawn } from "./spawnCommand.js";
import { gitCredentialHelper } from "./gitCredential.js";
import { addSentrySecrets, captureError, flushSentry, initSentry, readSentryBlock, reportingLogger, sentrySettings } from "./sentry.js";

/** Overall bound on stopping (SIGTERM/SIGINT): after it the process exits regardless. */
const STOP_DEADLINE_MS = 90 * 1000;

const USAGE = `acp-web-proxy ${VERSION} — serve a local ACP agent over WebSocket

Connect this machine to carrier (installs a background service):
  acp-web-proxy install <carrier url> [--agents claude,codex] [--wait]
  acp-web-proxy status [--json]
  acp-web-proxy logs [-n 100]
  acp-web-proxy uninstall [--purge]
  acp-web-proxy runner key [--device-key <f>]   print this machine's public device key (JSON)
  acp-web-proxy git-credential get              git credential helper (set up for agents by the proxy)
  acp-web-proxy version

Serve agents directly:
  acp-web-proxy --config <file.yaml>
  acp-web-proxy --agent "<command>" [--port 8000] [--host 127.0.0.1] [--token <t>]

install options:
  --agents <list>   agents to offer (default: every installed one of ${KNOWN_AGENTS.map((a) => a.name).join(", ")})
  --wait            wait until the number is approved (default: return at once)
  --timeout <s>     with --wait (default 600)
  --reenroll        enroll again even if this machine is already connected
  --background      run detached instead of as a login service
  --no-service      only enroll and write the config; start it yourself with \`acp-web-proxy run\`
  --no-global       do not install acp-web-proxy globally when run through npx
  --home <dir>      home directory (or ACP_WEB_PROXY_HOME)
  --device-key <f>  device key file (default: <home>/device-key.json, or ACP_WEB_PROXY_DEVICE_KEY)
  --updates <mode>  carrier (default): carrier may ask this runner to update itself; off: never.
                    Kept across reinstalls; see "updates:" in config.yaml.

serve options:
  --config <file>   YAML/JSON config (or ACP_PROXY_CONFIG)
  --agent <cmd>     quick start: one agent named "default"
  --host, --port    listen address (quick start)
  --token <t>       bearer token (or ACP_PROXY_TOKEN)
  --insecure        accept connections without a token (local development only)
`;

interface Args {
  _: string[];
  [flag: string]: string | boolean | string[];
}

export function parseArgs(argv: string[]): Args {
  const out: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("-") || a === "-") {
      out._.push(a);
      continue;
    }
    const key = a.replace(/^--?/, "");
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("-")) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function homeOf(args: Args): Home {
  return typeof args.home === "string" ? new Home(args.home) : new Home();
}

function say(line = ""): void {
  process.stdout.write(line + "\n");
}

// ── serve (the original mode) ──────────────────────────────────────────────

async function serve(args: Args, log: Logger): Promise<void> {
  let cfg: ProxyConfig;
  const configPath = serveConfigPath(args);
  if (configPath) {
    cfg = loadConfig(configPath);
  } else if (args.agent) {
    const token = (args.token as string) || process.env.ACP_PROXY_TOKEN || "";
    cfg = normalizeConfig({
      listen: { host: (args.host as string) || "127.0.0.1", port: Number(args.port || 8000), path: "/acp" },
      tokens: token ? [token] : [],
      allow_unauthenticated: Boolean(args.insecure),
      agents: { default: { command: String(args.agent) } },
    });
  } else {
    process.stderr.write(USAGE);
    process.exit(2);
  }
  addSentrySecrets(...cfg.tokens, cfg.dial?.token);

  const registry = new ConnectionRegistry(cfg, log);
  const closers: Array<() => Promise<void>> = [];
  if (cfg.listen) {
    const h = await startServer(cfg, log, registry);
    closers.push(h.close);
  }
  if (cfg.dial) {
    const h = startDial(cfg, log, registry);
    closers.push(h.close);
  }

  let stopping = false;
  const stop = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log.info("stopping", { signal: sig });
    const done = await closeWithDeadline(closers, STOP_DEADLINE_MS);
    if (!done) log.error("stop deadline passed; exiting", { deadline_ms: STOP_DEADLINE_MS });
    await flushSentry();
    process.exit(done ? 0 : 1);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));
}

function serveConfigPath(args: Args): string | undefined {
  return (args.config as string) || process.env.ACP_PROXY_CONFIG || undefined;
}

/**
 * Error reporting for the long-running modes, started before anything else:
 * settings from the environment and the `sentry:` block of the config file
 * the mode reads; secrets known up front are registered for redaction.
 */
async function startReporting(cmd: string | undefined, args: Args, log: Logger): Promise<Logger> {
  let block: unknown;
  let mode: string;
  if (cmd === undefined) {
    mode = "serve";
    block = readSentryBlock(serveConfigPath(args));
    addSentrySecrets(typeof args.token === "string" ? args.token : undefined, process.env.ACP_PROXY_TOKEN);
  } else {
    const home = homeOf(args);
    mode = cmd === "run" ? "runner" : "supervisor";
    block = readSentryBlock(home.configFile);
    addSentrySecrets(home.credentials()?.token, home.enrollment()?.poll_token);
  }
  await initSentry(sentrySettings(block), mode, log);
  return reportingLogger(log);
}

// ── install ────────────────────────────────────────────────────────────────

function runSync(argv: string[]): { ok: boolean; out: string } {
  const r = resolveSpawn(argv);
  const res = spawnSync(r.file, r.args, { encoding: "utf8", windowsVerbatimArguments: r.windowsVerbatimArguments, windowsHide: true });
  return { ok: res.status === 0, out: `${res.stdout ?? ""}${res.stderr ?? ""}`.trim() };
}

/**
 * A service needs a path that survives: npx runs from a cache that can be
 * cleaned at any time, so install globally first and point the service there.
 */
function stableCliPath(args: Args): string {
  const self = realpathSync(fileURLToPath(import.meta.url));
  if (!/[\\/]_npx[\\/]/.test(self) || args["no-global"]) return self;
  // `main` is released code; the default branch, staging, is not.
  const spec = process.env.ACP_WEB_PROXY_PACKAGE || "github:comtihon/acp-web-proxy#main";
  say(`Installing acp-web-proxy globally (npm install -g ${spec}) …`);
  const inst = runSync(["npm", "install", "-g", spec]);
  if (!inst.ok) throw new Error(`npm install -g ${spec} failed:\n${inst.out}`);
  const root = runSync(["npm", "root", "-g"]);
  const cli = join(root.out.split(/\r?\n/).pop()!.trim(), "acp-web-proxy", "dist", "cli.js");
  if (!root.ok || !existsSync(cli)) throw new Error(`installed, but ${cli} is missing`);
  return cli;
}

/** `updates:` of the existing config.yaml: a machine's own choice, kept across reinstalls. */
function existingUpdates(home: Home): Record<string, unknown> | undefined {
  try {
    const raw = (parseYaml(readFileSync(home.configFile, "utf8")) ?? {}) as Record<string, unknown>;
    return raw.updates && typeof raw.updates === "object" ? (raw.updates as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function runnerUpdates(previous: Record<string, unknown> | undefined, flag: unknown): Record<string, unknown> {
  const updates: Record<string, unknown> = { mode: "carrier", source: "github:comtihon/acp-web-proxy", ...(previous ?? {}) };
  if (typeof flag === "string") updates.mode = flag;
  updateSettings(updates); // throws on a bad value before anything is written
  return updates;
}

/** `sentry:` of the existing config.yaml: error reporting set up on this machine, kept across reinstalls. */
function existingSentry(home: Home): Record<string, unknown> | undefined {
  try {
    const raw = (parseYaml(readFileSync(home.configFile, "utf8")) ?? {}) as Record<string, unknown>;
    return raw.sentry && typeof raw.sentry === "object" ? (raw.sentry as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** `workspace_autoclean_days` of the existing config.yaml: the owner's choice, above all -1, survives a reinstall. */
function existingAutoclean(home: Home): unknown {
  try {
    return ((parseYaml(readFileSync(home.configFile, "utf8")) ?? {}) as Record<string, unknown>).workspace_autoclean_days ?? undefined;
  } catch {
    return undefined;
  }
}

export function writeRunnerConfig(
  home: Home,
  carrierUrl: string,
  agents: Record<string, { command: string[] }>,
  deviceKey?: string,
  updates?: Record<string, unknown>,
  sentry?: Record<string, unknown>,
): void {
  const names = Object.keys(agents);
  const autoclean = existingAutoclean(home);
  const cfg = {
    // Signs carrier broker requests; created (0600) on first use.
    ...(deviceKey ? { broker: { device_key_file: deviceKey } } : {}),
    carrier: { url: carrierUrl },
    default_agent: names[0],
    // A turn can outlive a short network drop or a carrier restart.
    idle_timeout_s: 3600,
    policy: { allow_launch_env: false, allow_stdio_mcp: false },
    // Each carrier run gets a directory here (unless its agent names another cwd).
    workspace_root: join(homedir(), "carrier-workspaces"),
    ...(autoclean === undefined ? {} : { workspace_autoclean_days: autoclean }),
    // Whether carrier may ask this machine to update acp-web-proxy, and from where.
    // Carrier cannot change this section.
    ...(updates ? { updates } : {}),
    // Opt-in error reporting (see README, "Error reporting"); kept across reinstalls.
    ...(sentry ? { sentry } : {}),
    agents,
  };
  home.ensure();
  writeFileSync(
    home.configFile,
    "# acp-web-proxy runner — written by `acp-web-proxy install`; edit and restart to change.\n" +
      stringifyYaml(cfg) +
      (autoclean === undefined
        ? `# Directories of finished runs in workspace_root are deleted, others ${RUNNER_AUTOCLEAN_DAYS} days after their last use.\n` +
          `# To keep everything: -1. Another number of days works too.\n# workspace_autoclean_days: ${RUNNER_AUTOCLEAN_DAYS}\n`
        : ""),
  );
}

function describe(st: Status | null): string {
  if (!st) return "not installed";
  switch (st.state) {
    case "waiting_for_approval":
      return "waiting for approval";
    case "connected":
      return `connected${st.runner_name ? ` as "${st.runner_name}"` : ""}`;
    default:
      return st.state.replace(/_/g, " ");
  }
}

function approvalInstructions(st: Pick<Status, "code" | "expires_at" | "approve_url">): string[] {
  const expires = st.expires_at ? new Date(st.expires_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  return [
    `  Approval number:  ${formatCode(st.code ?? "")}${expires ? `   (expires ${expires})` : ""}`,
    st.approve_url
      ? `  Open ${st.approve_url} and enter the number.`
      : "  Open carrier's web UI → Runners → Approve device, and enter the number.",
  ];
}

async function install(args: Args): Promise<void> {
  const target = args._[1];
  if (!target) throw new Error("usage: acp-web-proxy install <carrier url>");
  const home = homeOf(args);
  const only = typeof args.agents === "string" ? args.agents.split(",").map((s) => s.trim()).filter(Boolean) : undefined;

  say(`Looking up carrier at ${normalizeUrl(target)} …`);
  const carrier = await discoverCarrier(target);
  say(`  carrier API: ${carrier.api}${carrier.ui ? `\n  carrier UI:  ${carrier.ui}` : ""}`);

  const agents = detectAgents(only);
  if (Object.keys(agents).length === 0) {
    throw new Error(
      "no supported coding agent found on PATH (claude, codex, gemini). Install and log in to one first " +
        "(e.g. `npm i -g @anthropic-ai/claude-code && claude`), or name one with --agents.",
    );
  }
  say(`  agents:      ${Object.entries(agents).map(([n, a]) => `${n} (${a.command.join(" ")})`).join(", ")}`);

  const updates = runnerUpdates(existingUpdates(home), args.updates);
  const cli = stableCliPath(args);
  // Kept across reinstalls unless --device-key names another file.
  const keyFile = typeof args["device-key"] === "string" ? String(args["device-key"]) : deviceKeyFile(home);
  writeRunnerConfig(home, carrier.api, agents, keyFile !== join(home.dir, "device-key.json") ? keyFile : undefined, updates, existingSentry(home));
  // A reinstall picks the version to run: forget versions installed by self-update.
  writeVersions(home, {});
  pruneVersions(home, {});

  const creds = home.credentials();
  const reuse = creds && creds.carrier_url === carrier.api && !args.reenroll;
  if (!reuse) {
    home.remove(home.credentialsFile);
    const key = DeviceKey.loadOrCreate(keyFile);
    const e = await createEnrollment(carrier, enrollmentRequest(Object.keys(agents), Object.keys(agents)[0], key));
    home.writeJson(home.enrollmentFile, e, true);
    home.setStatus({ state: "waiting_for_approval", carrier_url: carrier.api, code: e.code, expires_at: e.expires_at, approve_url: e.approve_url, agents: Object.keys(agents) });
  }

  if (args["no-service"]) {
    say(`\nConfig written to ${home.configFile}. Start the runner with:\n  node ${cli} supervise --home "${home.dir}"`);
  } else {
    const svc = installService(
      { argv: [process.execPath, cli, "supervise", "--home", home.dir], env: { PATH: process.env.PATH ?? "", ACP_WEB_PROXY_HOME: home.dir }, home },
      { background: !!args.background },
    );
    say(`  service:     ${svc.kind}${svc.note ? ` — ${svc.note}` : ""}`);
  }

  const st = home.status();
  say("");
  if (reuse) {
    say(`This machine is already connected to ${carrier.api} as "${creds!.runner_name ?? creds!.runner_id}"; the runner was restarted.`);
    say("Use --reenroll to connect it again under a new approval.");
    return;
  }
  say("Approve this machine in carrier:");
  for (const l of approvalInstructions(st ?? {})) say(l);
  say("  Only a signed-in carrier user allowed to add runners can approve it.");
  if (!args.wait) {
    say("\nThe runner keeps waiting in the background. Check with:  acp-web-proxy status");
    return;
  }
  const deadline = Date.now() + Number(args.timeout || 600) * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const s = home.status();
    if (s && ["connected", "denied", "expired", "revoked", "error"].includes(s.state)) {
      say(`\nRunner ${describe(s)}${s.error ? `: ${s.error}` : ""}.`);
      if (s.state !== "connected") process.exitCode = 1;
      return;
    }
  }
  say("\nStill waiting for approval; check later with `acp-web-proxy status`.");
}

// ── status / logs / uninstall ──────────────────────────────────────────────

function status(args: Args): void {
  const home = homeOf(args);
  const st = home.status();
  const svc = serviceStatus(home);
  if (args.json) {
    say(JSON.stringify({ ...st, home: home.dir, service: svc, log: home.logFile, build: BUILD, versions: readVersions(home) }, null, 2));
    return;
  }
  say(`acp-web-proxy runner (${home.dir})`);
  say(`  state:    ${describe(st)}`);
  if (st && st.state === "waiting_for_approval") for (const l of approvalInstructions(st)) say(l.replace(/^ {2}/, "  "));
  if (st?.carrier_url) say(`  carrier:  ${st.carrier_url}`);
  if (st?.agents?.length) say(`  agents:   ${st.agents.join(", ")}`);
  if (st?.error) say(`  note:     ${st.error}`);
  const v = readVersions(home);
  const running = v.current ? `${v.current.version ?? "?"} (${v.current.sha.slice(0, 12)}, installed by update)` : `${BUILD.version}${BUILD.commit ? ` (${BUILD.commit.slice(0, 12)})` : ""}`;
  say(`  version:  ${running}${v.trial ? `; trying ${v.trial.ref ?? v.trial.sha.slice(0, 12)}` : ""}`);
  try {
    const u = updateSettings(existingUpdates(home));
    say(`  updates:  ${u.mode === "carrier" ? `carrier-managed, from ${u.source}` : "off"}`);
  } catch (err) {
    say(`  updates:  invalid (${(err as Error).message})`);
  }
  say(`  service:  ${svc.kind ?? "not installed"}${svc.kind ? (svc.running ? `, running (pid ${svc.pid})` : ", not running") : ""}${svc.detail ? ` [${svc.detail}]` : ""}`);
  say(`  log:      ${home.logFile}`);
}

function logs(args: Args): void {
  const home = homeOf(args);
  const n = Number(args.n || args.lines || 100);
  let text = "";
  try {
    text = readFileSync(home.logFile, "utf8");
  } catch {
    say(`no log at ${home.logFile}`);
    return;
  }
  say(text.trimEnd().split(/\r?\n/).slice(-n).join("\n"));
}

async function uninstall(args: Args): Promise<void> {
  const home = homeOf(args);
  uninstallService(home);
  say("Runner service removed.");
  if (!args.purge) {
    say(`Kept ${home.dir} (credentials included); --purge also removes it and the runner in carrier.`);
    return;
  }
  const creds = home.credentials();
  if (creds) {
    const ok = await selfRevoke(creds.carrier_url, creds.token);
    say(ok ? "Removed this runner from carrier." : "Could not reach carrier to remove the runner; delete it in carrier's Runners page.");
  }
  rmSync(home.dir, { recursive: true, force: true });
  say(`Removed ${home.dir}.`);
}

// ── runner key ─────────────────────────────────────────────────────────────

/** What `runner key` prints: the public device key and its RFC 7638 thumbprint, never the private half. */
export function runnerKeyInfo(key: DeviceKey): { device_key: PublicJwk; device_key_thumbprint: string } {
  const { kty, crv, x, y } = key.publicJwk;
  return { device_key: { kty, crv, x, y }, device_key_thumbprint: key.thumbprint };
}

/**
 * `runner key`: the public half of the device key the runner uses (created
 * when missing), for an admin to list in a carrier definition repository's
 * runner file so carrier approves this machine's enrollment automatically.
 */
function runnerCommand(args: Args): void {
  const sub = args._[1];
  if (sub !== "key") throw new Error(`usage: acp-web-proxy runner key [--home <dir>] [--device-key <file>]`);
  const home = homeOf(args);
  const file = typeof args["device-key"] === "string" ? String(args["device-key"]) : deviceKeyFile(home);
  say(JSON.stringify(runnerKeyInfo(DeviceKey.loadOrCreate(file)), null, 2));
}

/**
 * git credential helper (set up for agents by the proxy, see gitCredential.ts):
 * read-only GitHub credentials from carrier's broker. Never fails git: a
 * refusal is one line on stderr and no credentials.
 */
async function gitCredential(args: Args): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  try {
    process.stdout.write(await gitCredentialHelper(args._[1], Buffer.concat(chunks).toString("utf8"), process.env));
  } catch (err) {
    process.stderr.write(`acp-web-proxy git-credential: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (args.help || args.h || cmd === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (args.version || cmd === "version") {
    say(BUILD.commit ? `${VERSION} ${BUILD.commit}` : VERSION);
    return;
  }
  const log = cmd === undefined || cmd === "run" || cmd === "supervise" ? await startReporting(cmd, args, createLogger()) : createLogger();
  switch (cmd) {
    case "install":
      return install(args);
    case "run":
      // Started directly (a container's command, a service of 0.4.x) nothing
      // could swap versions, so a runner that takes updates supervises itself.
      if (process.env.ACP_WEB_PROXY_SUPERVISED === "1" || readUpdateSettings(homeOf(args)).mode === "off") return runRunner(homeOf(args), log);
      return supervise(homeOf(args), log, realpathSync(fileURLToPath(import.meta.url)), { failOnCrashes: true });
    case "supervise":
      return supervise(homeOf(args), log, realpathSync(fileURLToPath(import.meta.url)));
    case "status":
      return status(args);
    case "logs":
      return logs(args);
    case "uninstall":
      return uninstall(args);
    case "runner":
      return runnerCommand(args);
    case "git-credential":
      return gitCredential(args);
    case undefined:
      return serve(args, log);
    default:
      throw new Error(`unknown command '${cmd}'\n\n${USAGE}`);
  }
}

// Only when executed, not when imported (tests import parseArgs).
const invokedAs = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (invokedAs && invokedAs === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(async (err) => {
    process.stderr.write(`acp-web-proxy: ${err instanceof Error ? err.message : String(err)}\n`);
    captureError(err);
    await flushSentry();
    process.exit(1);
  });
}

