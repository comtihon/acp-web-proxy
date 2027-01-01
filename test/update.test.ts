import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readBuildInfo } from "../src/buildinfo.js";
import { WebSocketServer } from "ws";
import { normalizeConfig } from "../src/config.js";
import { startDial } from "../src/dial.js";
import { Home } from "../src/home.js";
import { silentLogger } from "../src/log.js";
import { runnerUpdates } from "../src/cli.js";
import { connectedFile, supervise } from "../src/supervisor.js";
import {
  checkRequest,
  EXIT_SWITCH,
  inWindow,
  readVersions,
  resultFile,
  Updater,
  updateSettings,
  writeVersions,
  type UpdateState,
} from "../src/update.js";

const FAKE = resolve(__dirname, "fixtures/fake-agent.mjs");
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

let closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

function home(): Home {
  const h = new Home(mkdtempSync(join(tmpdir(), "acpwp-upd-")));
  h.ensure();
  return h;
}

/** A fake installed build at <prefix>/lib/node_modules/acp-web-proxy/dist. */
function fakeBuild(prefix: string, commit: string, script = "process.exit(0)"): string {
  const dist = join(prefix, "lib", "node_modules", "acp-web-proxy", "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "build-info.json"), JSON.stringify({ version: "9.9.9", commit }));
  writeFileSync(join(dist, "cli.js"), script);
  return join(dist, "cli.js");
}

describe("updates config", () => {
  it("defaults to carrier-managed from the GitHub repo", () => {
    const s = updateSettings(undefined);
    expect(s.mode).toBe("carrier");
    expect(s.source).toBe("github:comtihon/acp-web-proxy");
    expect(s.window).toBeNull();
  });

  it("rejects bad values and refs in the source", () => {
    expect(() => updateSettings({ mode: "always" })).toThrow(/mode/);
    expect(() => updateSettings({ source: "github:x/y#main" })).toThrow(/source/);
    expect(() => updateSettings({ window: "25:00-03:00" })).toThrow(/window/);
    expect(() => updateSettings({ idle_wait_s: -1 })).toThrow(/idle_wait_s/);
  });

  it("windows may wrap midnight", () => {
    const w = updateSettings({ window: "22:00-04:00" }).window;
    expect(inWindow(w, new Date(2026, 0, 1, 23, 0))).toBe(true);
    expect(inWindow(w, new Date(2026, 0, 1, 3, 59))).toBe(true);
    expect(inWindow(w, new Date(2026, 0, 1, 12, 0))).toBe(false);
  });

  it("install keeps the machine's own choice and the --updates flag overrides it", () => {
    expect(runnerUpdates(undefined, undefined)).toMatchObject({ mode: "carrier" });
    expect(runnerUpdates({ mode: "off", window: "01:00-05:00" }, undefined)).toMatchObject({ mode: "off", window: "01:00-05:00" });
    expect(runnerUpdates({ mode: "off" }, "carrier")).toMatchObject({ mode: "carrier" });
    expect(() => runnerUpdates(undefined, "sometimes")).toThrow();
  });
});

describe("build info", () => {
  it("takes the commit npm resolved for a git install when the build could not stamp it", () => {
    const prefix = mkdtempSync(join(tmpdir(), "acpwp-npm-"));
    const cli = fakeBuild(prefix, "");
    writeFileSync(
      join(prefix, "lib", "node_modules", ".package-lock.json"),
      JSON.stringify({ packages: { "node_modules/acp-web-proxy": { resolved: `git+ssh://git@github.com/comtihon/acp-web-proxy.git#${SHA_B}` } } }),
    );
    expect(readBuildInfo(dirname(cli))).toEqual({ version: "9.9.9", commit: SHA_B });
  });
});

describe("update requests", () => {
  const ctx = { commit: SHA_A, supervised: true };
  const s = updateSettings(undefined);

  it("accepts a release tag pinned to a full commit", () => {
    expect(checkRequest({ ref: "v0.5.1", sha: SHA_B }, s, ctx)).toEqual({ ok: true, request: { ref: "v0.5.1", sha: SHA_B } });
  });

  it("refuses branches, short shas, updates off and unsupervised runners", () => {
    expect(checkRequest({ ref: "main", sha: SHA_B }, s, ctx).ok).toBe(false);
    expect(checkRequest({ ref: "v0.5.1", sha: "abc123" }, s, ctx).ok).toBe(false);
    expect(checkRequest({ ref: "v0.5.1", sha: SHA_B }, updateSettings({ mode: "off" }), ctx).ok).toBe(false);
    expect(checkRequest({ ref: "v0.5.1", sha: SHA_B }, s, { ...ctx, supervised: false }).ok).toBe(false);
  });
});

function updater(h: Home, over: Partial<ConstructorParameters<typeof Updater>[4]> = {}, settings = updateSettings({ idle_wait_s: 1 })) {
  const reports: Array<{ state: UpdateState; error?: string }> = [];
  let switched = false;
  const installs: string[] = [];
  const u = new Updater(
    h,
    settings,
    { commit: SHA_A, cli: "/old/cli.js", version: "0.5.0" },
    silentLogger,
    {
      isIdle: () => true,
      report: (r) => reports.push(r),
      switchTo: async () => {
        switched = true;
      },
      install: async (spec, prefix) => {
        installs.push(spec);
        fakeBuild(prefix, spec.split("#")[1]);
      },
      probe: () => true,
      sleep: () => new Promise((r) => setTimeout(r, 5)),
      ...over,
    },
    true,
  );
  return { u, reports, installs, switched: () => switched };
}

const settle = async (pred: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("Updater", () => {
  it("installs the pinned commit from the configured source and hands over to the supervisor", async () => {
    const h = home();
    const t = updater(h);
    expect(t.u.handle({ ref: "v0.6.0", sha: SHA_B })).toMatchObject({ accepted: true, state: "accepted" });
    await settle(t.switched);
    expect(t.installs).toEqual([`github:comtihon/acp-web-proxy#${SHA_B}`]);
    expect(t.reports.map((r) => r.state)).toEqual(["waiting", "installing", "restarting"]);
    const v = readVersions(h);
    expect(v.current).toMatchObject({ cli: "/old/cli.js", sha: SHA_A });
    expect(v.trial).toMatchObject({ sha: SHA_B, ref: "v0.6.0", version: "9.9.9" });
    expect(existsSync(v.trial!.cli)).toBe(true);
  });

  it("does nothing for the commit it already runs", () => {
    const t = updater(home());
    expect(t.u.handle({ ref: "v0.5.0", sha: SHA_A })).toMatchObject({ accepted: true, state: "done" });
    expect(t.u.busy).toBe(false);
  });

  it("fails when the installed build is another commit", async () => {
    const t = updater(home(), { install: async (_spec, prefix) => void fakeBuild(prefix, SHA_A) });
    t.u.handle({ ref: "v0.6.0", sha: SHA_B });
    await settle(() => t.reports.some((r) => r.state === "failed"));
    expect(t.reports.at(-1)!.error).toMatch(/not b{40}/);
    expect(t.switched()).toBe(false);
    expect(readVersions(t.u["home"] as Home).trial).toBeUndefined();
  });

  it("fails when the new build does not start", async () => {
    const t = updater(home(), { probe: () => false });
    t.u.handle({ ref: "v0.6.0", sha: SHA_B });
    await settle(() => t.reports.some((r) => r.state === "failed"));
    expect(t.reports.at(-1)!.error).toMatch(/does not start/);
  });

  it("gives up when the runner stays busy", async () => {
    const t = updater(home(), { isIdle: () => false });
    t.u.handle({ ref: "v0.6.0", sha: SHA_B });
    await settle(() => t.reports.some((r) => r.state === "failed"), 4000);
    expect(t.reports.at(-1)!.error).toMatch(/busy/);
    expect(t.installs).toEqual([]);
  });

  it("refuses a second, different update while one is running", () => {
    const t = updater(home(), { isIdle: () => false });
    expect(t.u.handle({ ref: "v0.6.0", sha: SHA_B }).accepted).toBe(true);
    expect(t.u.handle({ ref: "v0.6.0", sha: SHA_B })).toMatchObject({ accepted: true, reason: "already in progress" });
    expect(t.u.handle({ ref: "v0.7.0", sha: "c".repeat(40) }).accepted).toBe(false);
  });
});

/** Fake runners for the supervisor: each start runs the next script with node. */
function runners(h: Home, scripts: string[]) {
  const started: string[] = [];
  return {
    started,
    spawnRunner: (cli: string) => {
      started.push(cli);
      const code = scripts.shift() ?? "process.exit(0)";
      return spawn(process.execPath, ["-e", code], { stdio: "ignore", env: { ...process.env, MARK: connectedFile(h) } });
    },
  };
}

const quick = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 20)));
const connects = "require('fs').writeFileSync(process.env.MARK, 'x'); setTimeout(() => process.exit(0), 50)";

describe("supervisor", () => {
  it("promotes a trial version that connects", async () => {
    const h = home();
    const cli = fakeBuild(join(h.dir, "versions", SHA_B), SHA_B);
    writeVersions(h, { current: { cli: "/own/cli.js", sha: SHA_A }, trial: { cli, sha: SHA_B, ref: "v0.6.0" } });
    const r = runners(h, [connects]);
    await supervise(h, silentLogger, "/own/cli.js", { spawnRunner: r.spawnRunner, sleep: quick, maxStarts: 1 });
    expect(r.started).toEqual([cli]);
    const v = readVersions(h);
    expect(v.trial).toBeUndefined();
    expect(v.current).toMatchObject({ sha: SHA_B, ref: "v0.6.0" });
    expect(v.previous).toMatchObject({ sha: SHA_A });
    expect(h.readJson(resultFile(h))).toMatchObject({ state: "done", sha: SHA_B });
  });

  it("rolls back a trial version that exits before connecting", async () => {
    const h = home();
    const cli = fakeBuild(join(h.dir, "versions", SHA_B), SHA_B);
    writeVersions(h, { current: { cli: "/own/cli.js", sha: SHA_A }, trial: { cli, sha: SHA_B, ref: "v0.6.0" } });
    const r = runners(h, ["process.exit(1)", "process.exit(0)"]);
    await supervise(h, silentLogger, "/own/cli.js", { spawnRunner: r.spawnRunner, sleep: quick, maxStarts: 2 });
    expect(r.started).toEqual([cli, "/own/cli.js"]);
    const v = readVersions(h);
    expect(v.trial).toBeUndefined();
    expect(v.current).toMatchObject({ sha: SHA_A });
    expect(h.readJson(resultFile(h))).toMatchObject({ state: "failed", sha: SHA_B, error: expect.stringMatching(/rolled back/) });
  });

  it("rolls back a trial version that never connects", async () => {
    const h = home();
    writeFileSync(h.configFile, "updates:\n  verify_timeout_s: 0.3\n");
    const cli = fakeBuild(join(h.dir, "versions", SHA_B), SHA_B);
    writeVersions(h, { trial: { cli, sha: SHA_B, ref: "v0.6.0" } });
    const r = runners(h, ["setTimeout(() => {}, 60000)", "process.exit(0)"]);
    await supervise(h, silentLogger, "/own/cli.js", { spawnRunner: r.spawnRunner, sleep: quick, maxStarts: 2 });
    expect(r.started).toEqual([cli, "/own/cli.js"]);
    expect(h.readJson(resultFile(h))).toMatchObject({ state: "failed", error: expect.stringMatching(/did not connect/) });
  });

  it("starts the trial after the runner exits with EXIT_SWITCH", async () => {
    const h = home();
    const cli = fakeBuild(join(h.dir, "versions", SHA_B), SHA_B);
    // The running version stages the trial, then asks to switch.
    const stage = `require('fs').writeFileSync(${JSON.stringify(join(h.dir, "versions.json"))}, JSON.stringify({ trial: { cli: ${JSON.stringify(cli)}, sha: "${SHA_B}" } })); process.exit(${EXIT_SWITCH})`;
    const r = runners(h, [stage, connects]);
    await supervise(h, silentLogger, "/own/cli.js", { spawnRunner: r.spawnRunner, sleep: quick, maxStarts: 2 });
    expect(r.started).toEqual(["/own/cli.js", cli]);
    expect(readVersions(h).current).toMatchObject({ sha: SHA_B });
  });

  it("goes back to the previous version when the current one keeps crashing", async () => {
    const h = home();
    const cur = fakeBuild(join(h.dir, "versions", SHA_B), SHA_B);
    const prev = fakeBuild(join(h.dir, "versions", SHA_A), SHA_A);
    writeVersions(h, { current: { cli: cur, sha: SHA_B, ref: "v0.6.0" }, previous: { cli: prev, sha: SHA_A } });
    const r = runners(h, ["process.exit(1)", "process.exit(1)", "process.exit(1)", "process.exit(0)"]);
    await supervise(h, silentLogger, "/own/cli.js", { spawnRunner: r.spawnRunner, sleep: quick, maxStarts: 4 });
    expect(r.started).toEqual([cur, cur, cur, prev]);
    expect(readVersions(h).current).toMatchObject({ sha: SHA_A });
    expect(h.readJson(resultFile(h))).toMatchObject({ state: "failed", sha: SHA_B });
  });

  it("fails, when asked to, once the only version keeps crashing", async () => {
    const r = runners(home(), ["process.exit(1)", "process.exit(1)", "process.exit(7)"]);
    const deps = { spawnRunner: r.spawnRunner, sleep: quick, maxStarts: 9, failOnCrashes: true };
    await expect(supervise(home(), silentLogger, "/own/cli.js", deps)).rejects.toThrow("keeps crashing on start (exit code 7)");
    expect(r.started).toHaveLength(3);
  });

  // Windows has no signals to stop with.
  it.skipIf(process.platform === "win32")("waits for a runner that takes long to stop", async () => {
    const h = home();
    const runner = join(h.dir, "slow.mjs");
    const done = join(h.dir, "done");
    writeFileSync(
      runner,
      `import { writeFileSync } from "node:fs";
      setInterval(() => {}, 1000);
      process.on("SIGTERM", () => setTimeout(() => { writeFileSync(${JSON.stringify(done)}, ""); process.exit(0); }, 11_000));
      writeFileSync(${JSON.stringify(connectedFile(h))}, "");`,
    );
    writeVersions(h, { current: { cli: runner, sha: SHA_A } });
    const cli = resolve(__dirname, "../dist/cli.js");
    const supervisor = spawn(process.execPath, [cli, "supervise", "--home", h.dir], { stdio: "ignore" });
    const exited = new Promise((resolve) => supervisor.once("exit", resolve));
    await vi.waitFor(() => expect(existsSync(connectedFile(h))).toBe(true), 10_000);
    supervisor.kill("SIGTERM");
    // Stopping a launchd service can signal twice.
    await new Promise((r) => setTimeout(r, 500));
    supervisor.kill("SIGTERM");
    await exited;
    expect(existsSync(done)).toBe(true);
  }, 30_000);
});

describe("dial: carrier asks for an update", () => {
  it("reports version, commit and update settings, and answers _proxy/update", async () => {
    let registered: Record<string, unknown> = {};
    const replies: unknown[] = [];
    const notes: unknown[] = [];
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      ws.on("message", (d) => {
        const msg = JSON.parse(d.toString());
        if (msg.method === "_proxy/register") {
          registered = msg.params;
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { runner_id: "r1", name: "laptop" } }));
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: "u1", method: "_proxy/update", params: { ref: "v0.6.0", sha: SHA_B } }));
        } else if (msg.method === "_proxy/update_status") notes.push(msg.params);
        else replies.push(msg);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    closers.push(() => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(); server.close(() => r()); }));
    const port = (server.address() as { port: number }).port;
    const cfg = normalizeConfig({
      listen: null,
      state_dir: mkdtempSync(join(tmpdir(), "acpwp-")),
      agents: { fake: { command: [process.execPath, FAKE] } },
      dial: { url: `ws://127.0.0.1:${port}/connect`, token: "t", runner_id: "r1" },
    });
    let connected = false;
    const h = startDial(cfg, silentLogger, undefined, {
      register: { updates: { mode: "carrier", source: "github:comtihon/acp-web-proxy", supervised: true } },
      onUpdate: (p) => ({ accepted: true, state: "accepted", echo: p }),
      onState: (s) => {
        if (s === "connected") connected = true;
      },
    });
    closers.push(h.close);
    await settle(() => replies.length > 0 && connected);
    expect(registered).toMatchObject({ version: expect.stringMatching(/^\d+\.\d+\.\d+/), updates: { mode: "carrier", supervised: true } });
    expect(registered).toHaveProperty("commit");
    expect(replies[0]).toMatchObject({ id: "u1", result: { accepted: true, echo: { ref: "v0.6.0", sha: SHA_B } } });
    expect(h.registry.idle).toBe(true);
    expect(h.notify("_proxy/update_status", { state: "done" })).toBe(true);
    await settle(() => notes.length > 0);
    expect(notes[0]).toEqual({ state: "done" });
  });
});
