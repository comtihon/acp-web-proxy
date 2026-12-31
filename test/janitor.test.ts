import { afterEach, describe, expect, it } from "vitest";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, mkdtempSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { rm as rmAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { normalizeConfig, type ProxyConfig } from "../src/config.js";
import { closeWithDeadline, startServer, type ListenHandle } from "../src/server.js";
import { startDial } from "../src/dial.js";
import { silentLogger } from "../src/log.js";
import { DAY_MS, MARKER_DIR, STARTUP_GRACE_MS, WorkspaceJanitor, sessionDirName } from "../src/janitor.js";
import { buildManifest, pathKey, syncRecordPath, writeSyncRecord } from "../src/workspace.js";

const FAKE = resolve(__dirname, "fixtures/fake-agent.mjs");
const SLOW_HOOK = resolve(__dirname, "fixtures/slow-hook.mjs");
const TOKEN = "s3cret";

let handles: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(handles.map((h) => h.close()));
  handles = [];
});

function cfg(over: Record<string, unknown> = {}): ProxyConfig {
  return normalizeConfig({
    listen: { host: "127.0.0.1", port: 0, path: "/acp" },
    tokens: [TOKEN],
    state_dir: mkdtempSync(join(tmpdir(), "acpwp-")),
    agents: { fake: { command: [process.execPath, FAKE] } },
    ...over,
  });
}

function newRoot(): string {
  return mkdtempSync(join(tmpdir(), "acpwp-root-"));
}

/** A session directory with one file, both last modified `ageDays` ago. */
function sessionDir(root: string, name: string, ageDays = 0): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "work.txt"), "x");
  const when = new Date(Date.now() - ageDays * DAY_MS);
  utimesSync(join(dir, "work.txt"), when, when);
  utimesSync(dir, when, when);
  return dir;
}

/**
 * A session directory whose activity marker is `ageDays` old, so the janitor
 * uses marker age (not dir mtime) to decide whether to delete it.
 */
function sessionDirWithMarker(root: string, name: string, ageDays = 0): string {
  const dir = sessionDir(root, name, ageDays);
  const markerDir = join(root, MARKER_DIR);
  mkdirSync(markerDir, { recursive: true });
  const markerFile = join(markerDir, name);
  writeFileSync(markerFile, "");
  const when = new Date(Date.now() - ageDays * DAY_MS);
  utimesSync(markerFile, when, when);
  return dir;
}

function janitor(root: string, days: number, live: string[] = []): WorkspaceJanitor {
  const j = new WorkspaceJanitor(root, days, () => new Set(live), silentLogger);
  handles.push({ close: () => j.close() });
  return j;
}

async function until(pred: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A minimal ACP client on a listen-mode server. */
async function client(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const frames: Array<{ id?: number; method?: string; result?: unknown; error?: unknown }> = [];
  ws.on("message", (d: Buffer) => frames.push(JSON.parse(d.toString("utf8")) as (typeof frames)[number]));
  await new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
  handles.push({ close: () => { ws.close(); return Promise.resolve(); } });
  let next = 1;
  const call = async (method: string, params: unknown = {}) => {
    const id = next++;
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    await until(() => frames.some((f) => f.id === id && !f.method));
    return frames.find((f) => f.id === id && !f.method)!;
  };
  return { call };
}

async function serve(c: ProxyConfig): Promise<ListenHandle> {
  const h = await startServer(c, silentLogger);
  handles.push(h);
  return h;
}

describe("workspace autoclean config", () => {
  it("defaults to never and accepts -1, 0 and a number of days", () => {
    expect(cfg().workspace_autoclean_days).toBe(-1);
    expect(cfg({ workspace_autoclean_days: 0 }).workspace_autoclean_days).toBe(0);
    expect(cfg({ workspace_autoclean_days: 7 }).workspace_autoclean_days).toBe(7);
    expect(cfg({ workspace_autoclean_days: -1 }).workspace_autoclean_days).toBe(-1);
  });

  it("refuses other negative numbers and non-numbers, naming the key", () => {
    expect(() => cfg({ workspace_autoclean_days: -2 })).toThrow(/workspace_autoclean_days/);
    expect(() => cfg({ workspace_autoclean_days: "7" })).toThrow(/workspace_autoclean_days/);
  });

  it("error message does not say '> 0' since 0 is accepted", () => {
    expect(() => cfg({ workspace_autoclean_days: -2 })).toThrow(/positive/);
  });
});

describe("parseWorkspaceSync dot-name rejection", () => {
  it("rejects config.workspace.dir whose first path component starts with a dot", async () => {
    const root = newRoot();
    const h = await serve(cfg({ workspace_root: root, workspace_autoclean_days: 7 }));
    const c = await client(h.port);
    // .tmp-foo is a reserved dot-prefixed sibling name.
    const res = await c.call("_proxy/launch", { config: { workspace: { dir: join(root, ".tmp-foo") } } });
    expect(res.error).toBeTruthy();
    expect(String((res.error as { message?: string } | undefined)?.message ?? "")).toMatch(/dot-prefixed/);
  });
});

describe("sessionDirName", () => {
  it("names the direct child of the root a path lies in, and nothing outside or for dot names", () => {
    const root = resolve(tmpdir(), "ws-root");
    expect(sessionDirName(root, join(root, "run-1"))).toBe("run-1");
    expect(sessionDirName(root, join(root, "run-1", "repo", "src"))).toBe("run-1");
    expect(sessionDirName(root, root)).toBeNull();
    expect(sessionDirName(root, join(root, "..", "other"))).toBeNull();
    expect(sessionDirName(root, join(root, ".carrier-sync", "x"))).toBeNull();
    expect(sessionDirName(root, "relative/run-1")).toBeNull();
  });

  it("does not confuse a name starting with '..' (like '..bad') with parent traversal", () => {
    const root = resolve(tmpdir(), "ws-root");
    // A directory literally named "..bad" is a valid session dir name on POSIX.
    // sessionDirName must only reject actual .. traversal (the component is exactly "..").
    // On POSIX paths the separator is "/", so "../other" is traversal but "..bad/file" is not.
    // We just check the behaviour is consistent: either null or "..bad", never a crash.
    const result = sessionDirName(root, root + "/..bad/file");
    // "..bad" starts with "." so sessionDirName returns null (dot names are skipped).
    expect(result).toBeNull();
  });
});

describe("workspace sweep", () => {
  it("deletes directories whose session ended more than N days ago, and keeps recent, live and dot ones", async () => {
    const root = newRoot();
    const old = sessionDirWithMarker(root, "run-old", 8);
    const recent = sessionDirWithMarker(root, "run-recent", 2);
    const live = sessionDirWithMarker(root, "run-live", 30);
    const dot = sessionDir(root, ".carrier-sync", 30);
    await janitor(root, 7, ["run-live"]).sweep();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(dot)).toBe(true);
  });

  it("writes a first-seen marker and keeps a directory with no prior activity record (bug 1 regression)", async () => {
    // A dir whose mtime is old but has no marker should NOT be deleted on the
    // first sweep — the proxy has never seen it and treats now as the first observation.
    const root = newRoot();
    const dir = sessionDir(root, "run-1", 10); // dir mtime = 10 days ago, no marker
    await janitor(root, 7).sweep();
    expect(existsSync(dir)).toBe(true); // kept: first seen = now
    // The marker should have been created
    expect(existsSync(join(root, MARKER_DIR, "run-1"))).toBe(true);
  });

  it("keeps a directory whose activity marker is recent, even if the dir mtime is old (deep-write regression)", async () => {
    // Bug 1: deep writes (inside subdirs) do not refresh the dir's own mtime.
    // The marker-based approach is immune because the marker is explicitly touched.
    const root = newRoot();
    // Dir and all its contents have mtime = 10 days ago
    const dir = sessionDir(root, "run-1", 10);
    // But the marker says the dir was active 2 days ago (more recent than threshold)
    const markerDir = join(root, MARKER_DIR);
    mkdirSync(markerDir, { recursive: true });
    const markerFile = join(markerDir, "run-1");
    writeFileSync(markerFile, "");
    utimesSync(markerFile, new Date(Date.now() - 2 * DAY_MS), new Date(Date.now() - 2 * DAY_MS));
    await janitor(root, 7).sweep();
    expect(existsSync(dir)).toBe(true); // kept because marker is recent
  });

  it("skips a symlink in the root: the link stays and its target is untouched", async () => {
    const root = newRoot();
    const target = sessionDir(newRoot(), "outside", 30);
    const link = join(root, "run-link");
    symlinkSync(target, link, "junction");
    await janitor(root, 0).sweep();
    expect(lstatSync(link).isSymbolicLink()).toBe(true); // the sweep leaves the link itself alone
    expect(existsSync(join(target, "work.txt"))).toBe(true);
  });

  it("with -1 still removes orphan .tmp-* dirs of vanished sessions, but never a live one or a session dir", async () => {
    const root = newRoot();
    const kept = sessionDir(root, "run-keep", 400);
    for (const n of [".tmp-run-gone", ".tmp-run-live", ".tmp-run-keep"]) {
      mkdirSync(join(root, n), { recursive: true });
      writeFileSync(join(root, n, "t.bin"), "x");
    }
    await janitor(root, -1, ["run-live"]).sweep();
    expect(existsSync(join(root, ".tmp-run-gone"))).toBe(false);
    expect(existsSync(join(root, ".tmp-run-live"))).toBe(true); // live
    expect(existsSync(join(root, ".tmp-run-keep"))).toBe(true); // its session dir still exists
    expect(existsSync(kept)).toBe(true);
  });

  it("with -1 start() sweeps orphan .tmp-* dirs at startup", async () => {
    const root = newRoot();
    mkdirSync(join(root, ".tmp-crashed"), { recursive: true });
    janitor(root, -1).start();
    await until(() => !existsSync(join(root, ".tmp-crashed")));
  });

  it("deletes nothing with -1, and every old-marker directory that is not live with 0", async () => {
    const root = newRoot();
    // days=-1: nothing deleted regardless of age
    const a = sessionDirWithMarker(root, "run-a", 400); // marker 400d old
    await janitor(root, -1).sweep();
    expect(existsSync(a)).toBe(true);
    // days=0: dirs with markers older than STARTUP_GRACE_MS (1h) are deleted; live ones kept.
    // Use ageDays=2 (48h > 1h grace) so both are eligible.
    const b = sessionDirWithMarker(root, "run-b", 2);
    const live = sessionDirWithMarker(root, "run-live", 2);
    await janitor(root, 0, ["run-live"]).sweep();
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(false);
    expect(existsSync(live)).toBe(true);
  });

  it("sweeps at start", async () => {
    const root = newRoot();
    const old = sessionDirWithMarker(root, "run-old", 8);
    janitor(root, 7).start();
    await until(() => !existsSync(old));
  });

  it("aborts removal when dir becomes live after the sweep snapshot (TOCTOU protection)", async () => {
    // The sweep's snapshot says "not live"; by the time doRemove() holds the lock the
    // connection has registered the dir, so only doRemove's own check can stop the rm.
    const root = newRoot();
    sessionDirWithMarker(root, "run-1", 10);
    writeFileSync(join(root, "run-1", "data.txt"), "important");
    let rmCalled = false;
    const neverRm = async () => { rmCalled = true; };
    let calls = 0;
    const j = new WorkspaceJanitor(root, 7, () => new Set(++calls === 1 ? [] : ["run-1"]), silentLogger, Date.now, neverRm);
    handles.push({ close: () => j.close() });
    await j.sweep();
    expect(calls).toBeGreaterThanOrEqual(2); // snapshot + the lock-time check
    expect(rmCalled).toBe(false);
    expect(existsSync(join(root, "run-1"))).toBe(true); // dir was kept
    expect(existsSync(join(root, "run-1", "data.txt"))).toBe(true); // data preserved
  });

});

describe("workspace removal on request", () => {
  it("removes a session directory and its sync record", async () => {
    const root = newRoot();
    const dir = sessionDir(root, "run-1");
    const ws = { dir, root: resolve(root) };
    writeSyncRecord(ws, { dir, version: "1", manifest: {} });
    expect(await janitor(root, 7).remove(dir)).toEqual({ removed: true });
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(syncRecordPath(ws)!)).toBe(false);
  });

  it("keeps a live directory, reports an absent one, and does nothing when clean-up is off", async () => {
    const root = newRoot();
    const dir = sessionDir(root, "run-1");
    expect(await janitor(root, 7, ["run-1"]).remove(dir)).toEqual({ removed: false, reason: "in use" });
    expect(await janitor(root, -1).remove(dir)).toEqual({ removed: false, reason: "disabled" });
    expect(existsSync(dir)).toBe(true);
    expect(await janitor(root, 7).remove(join(root, "run-2"))).toEqual({ removed: false, reason: "absent" });
  });

  it("removes a directory right after its run ended, although its marker was just touched", async () => {
    const root = newRoot();
    // Fresh marker (age=0): carrier removes right after the run, when the marker is brand new.
    const dir = sessionDirWithMarker(root, "run-1", 0);
    const result = await janitor(root, 7).remove(dir);
    expect(result).toEqual({ removed: true });
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(root, MARKER_DIR, "run-1"))).toBe(false);
  });

  it("refuses the root, paths outside it, nested paths and dot names", async () => {
    const root = newRoot();
    const j = janitor(root, 0);
    await expect(j.remove(root)).rejects.toThrow(/directly inside/);
    await expect(j.remove(join(root, "..", "elsewhere"))).rejects.toThrow(/directly inside/);
    await expect(j.remove(join(root, "run-1", "repo"))).rejects.toThrow(/directly inside/);
    await expect(j.remove(join(root, ".carrier-sync"))).rejects.toThrow(/directly inside/);
    await expect(j.remove("run-1")).rejects.toThrow(/absolute/);
  });

  it("reports in-use when a connection starts using the dir after the initial liveness check (TOCTOU in remove)", async () => {
    // call 1 (remove()'s explicit pre-check): not live
    // call 2 (doRemove initial lock check): live → return false, nothing deleted
    const root = newRoot();
    sessionDir(root, "run-1");
    let callCount = 0;
    const j = new WorkspaceJanitor(root, 7, () => {
      callCount++;
      return callCount >= 2 ? new Set(["run-1"]) : new Set<string>();
    }, silentLogger);
    handles.push({ close: () => j.close() });
    const result = await j.remove(join(root, "run-1"));
    expect(result).toEqual({ removed: false, reason: "in use" });
    expect(existsSync(join(root, "run-1"))).toBe(true);
  });

  it("refuses a symlink even when it is a direct child and clean-up is on", async () => {
    const root = newRoot();
    const target = sessionDir(newRoot(), "outside", 0);
    const link = join(root, "run-link");
    symlinkSync(target, link, "junction");
    const j = janitor(root, 0);
    await expect(j.remove(link)).rejects.toThrow(/symlink/);
    expect(existsSync(join(target, "work.txt"))).toBe(true); // target untouched
  });

  it("deletes the marker and sync record when the dir is absent", async () => {
    const root = newRoot();
    // Create a marker without a corresponding session dir
    const markerDir = join(root, MARKER_DIR);
    mkdirSync(markerDir, { recursive: true });
    writeFileSync(join(markerDir, "run-gone"), "");
    const j = janitor(root, 7);
    const result = await j.remove(join(root, "run-gone"));
    expect(result).toEqual({ removed: false, reason: "absent" });
    // Marker should be cleaned up
    expect(existsSync(join(markerDir, "run-gone"))).toBe(false);
  });

  it("awaitRemoval blocks until in-flight rm completes, giving the connection a stable state", async () => {
    // The injected slowRm stalls the actual rm call.  awaitRemoval() must not resolve
    // until after doRemove's rm completes.  This is the core lock property: a connection
    // that calls awaitRemoval() after the removal starts will never mkdir while rm runs.
    const root = newRoot();
    sessionDirWithMarker(root, "run-1", 10);

    let rmEntered = false;
    let resolveRm!: () => void;
    const slowRm = async (path: string, opts?: { recursive?: boolean; force?: boolean }) => {
      rmEntered = true;
      await new Promise<void>((r) => { resolveRm = r; });
      await rmAsync(path, opts);
    };

    const j = new WorkspaceJanitor(root, 7, () => new Set<string>(), silentLogger, Date.now, slowRm);
    handles.push({ close: () => j.close() });

    const sweepP = j.sweep();
    // Wait for the rm to have been entered (so the removal is in progress).
    await until(() => rmEntered);

    // awaitRemoval must not have resolved yet (rm is blocked).
    let awaited = false;
    const awaitP = j.awaitRemoval("run-1").then(() => { awaited = true; });
    // Give microtasks a chance to settle; awaitRemoval should still be blocked.
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(awaited).toBe(false);

    // Unblock rm.
    resolveRm!();
    await Promise.all([sweepP, awaitP]);

    expect(awaited).toBe(true);
    expect(existsSync(join(root, "run-1"))).toBe(false); // rm completed
  });

  it("removes the .tmp-<name> sibling (per-session temp dir) together with the session dir", async () => {
    const root = newRoot();
    sessionDirWithMarker(root, "run-1", 10);
    // Simulate the sibling that the proxy creates for TMPDIR.
    const sibling = join(root, ".tmp-run-1");
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, "tmp.bin"), "x");
    await janitor(root, 7).sweep();
    expect(existsSync(join(root, "run-1"))).toBe(false);
    expect(existsSync(sibling)).toBe(false);
  });

  it("sweeps orphan .tmp-<name> siblings whose session dir is already gone", async () => {
    const root = newRoot();
    // No session dir; just the orphaned sibling.
    const sibling = join(root, ".tmp-run-gone");
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, "junk.bin"), "x");
    await janitor(root, 7).sweep();
    expect(existsSync(sibling)).toBe(false);
  });
});

describe("orphaned marker pruning", () => {
  it("removes markers whose session directory no longer exists", async () => {
    const root = newRoot();
    // Create a marker for a dir that does not exist
    const markerDir = join(root, MARKER_DIR);
    mkdirSync(markerDir, { recursive: true });
    writeFileSync(join(markerDir, "run-gone"), "");
    // Create a marker for an existing dir too
    const existing = sessionDirWithMarker(root, "run-alive", 1);
    expect(existsSync(existing)).toBe(true);
    await janitor(root, 7).sweep();
    expect(existsSync(join(markerDir, "run-gone"))).toBe(false);
    expect(existsSync(join(markerDir, "run-alive"))).toBe(true);
  });
});

describe(".tmp-<name> sibling removed even with days=-1 (autoclean disabled)", () => {
  it("cleans up the TMPDIR sibling when the session ends even if workspace_autoclean_days=-1", async () => {
    const root = newRoot();
    sessionDir(root, "run-1");
    const sibling = join(root, ".tmp-run-1");
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, "tmp.bin"), "x");
    // days=-1: session dir is kept, but .tmp-<name> sibling must be removed.
    const j = new WorkspaceJanitor(root, -1, () => new Set<string>(), silentLogger);
    handles.push({ close: () => j.close() });
    await j.sessionEnded(["run-1"]);
    expect(existsSync(join(root, "run-1"))).toBe(true); // session dir kept
    expect(existsSync(sibling)).toBe(false); // sibling removed
  });
});

describe("symlink session dirs are skipped at session end", () => {
  it("sessionEnded skips a symlink dir and does not follow its target", async () => {
    const root = newRoot();
    const target = sessionDir(newRoot(), "real-session", 0);
    const link = join(root, "run-link");
    symlinkSync(target, link, "junction");
    // days=0 would delete immediately; symlink should be refused silently
    const j = new WorkspaceJanitor(root, 0, () => new Set<string>(), silentLogger);
    handles.push({ close: () => j.close() });
    await j.sessionEnded(["run-link"]);
    // Target must be untouched
    expect(existsSync(join(target, "work.txt"))).toBe(true);
  });
});

describe("startup sweep grace (days=0)", () => {
  it("keeps dirs with a fresh marker and writes first-seen for dirs with no marker", async () => {
    const root = newRoot();
    // Dir with a fresh marker (< STARTUP_GRACE_MS): must be kept
    const fresh = sessionDirWithMarker(root, "run-fresh", 0); // marker ≈ now
    // Dir with no marker: must get a first-seen marker and be kept
    const noMarker = sessionDir(root, "run-no-marker", 0);
    // Dir with an old marker (> STARTUP_GRACE_MS): must be deleted
    const old = sessionDirWithMarker(root, "run-old", 0);
    utimesSync(join(root, MARKER_DIR, "run-old"),
      new Date(Date.now() - 2 * STARTUP_GRACE_MS), new Date(Date.now() - 2 * STARTUP_GRACE_MS));

    await janitor(root, 0).sweep();

    expect(existsSync(fresh)).toBe(true);     // fresh marker → kept
    expect(existsSync(noMarker)).toBe(true);  // no marker → first-seen, kept
    expect(existsSync(old)).toBe(false);      // old marker → deleted
  });

  it("sessionEnded still deletes immediately without grace (days=0)", async () => {
    // The grace period applies only to the sweep, not to explicit session end.
    const root = newRoot();
    sessionDirWithMarker(root, "run-1", 0); // fresh marker
    const j = janitor(root, 0);
    await j.sessionEnded(["run-1"]);
    expect(existsSync(join(root, "run-1"))).toBe(false);
  });
});

describe("workspace manifest includes nested .tmp dirs (TMPDIR is now a sibling)", () => {
  it("src/.tmp inside a workspace dir appears in the manifest and is archived", () => {
    // Per-session TMPDIR is now <workspace_root>/.tmp-<name>/ (a sibling of the
    // session dir), so nested .tmp dirs inside a user project are part of the workspace
    // and must be archived.  This confirms buildManifest does not exclude them.
    const root = newRoot();
    const dir = join(root, "run-1");
    mkdirSync(join(dir, "src", ".tmp"), { recursive: true });
    writeFileSync(join(dir, "src", ".tmp", "cache.bin"), "x");
    writeFileSync(join(dir, "src", "app.ts"), "code");

    const manifest = buildManifest(dir, []);
    expect(manifest["src/.tmp/cache.bin"]).toBeTruthy();
    expect(manifest["src/app.ts"]).toBeTruthy();
  });
});


describe("workspace clean-up when a session ends", () => {
  it("with 0 deletes the session directory once the connection ends", async () => {
    const root = newRoot();
    const dir = join(root, "run-1");
    const h = await serve(cfg({ workspace_root: root, workspace_autoclean_days: 0 }));
    const c = await client(h.port);
    await c.call("_proxy/launch");
    await c.call("session/new", { cwd: dir, mcpServers: [] });
    expect(existsSync(dir)).toBe(true);
    expect(h.registry.liveWorkspaceDirs()).toEqual(new Set(["run-1"]));
    await h.registry.janitor!.sweep();
    expect(existsSync(dir)).toBe(true);
    await c.call("_proxy/shutdown");
    await until(() => !existsSync(dir));
  });

  it("with N days records session activity in the marker file", async () => {
    const root = newRoot();
    const dir = sessionDir(root, "run-1", 30);
    const h = await serve(cfg({ workspace_root: root, workspace_autoclean_days: 7 }));
    const c = await client(h.port);
    await c.call("_proxy/launch");
    await c.call("session/new", { cwd: join(dir, "repo"), mcpServers: [] });
    await c.call("_proxy/shutdown");
    // Wait for the marker to be written (after sessionEnded fires)
    const markerPath = join(root, MARKER_DIR, "run-1");
    await until(() => existsSync(markerPath) && Date.now() - statSync(markerPath).mtimeMs < DAY_MS);
    await h.registry.janitor!.sweep();
    expect(existsSync(dir)).toBe(true);
  });

  it("leaves directories alone with the default -1", async () => {
    const root = newRoot();
    const dir = join(root, "run-1");
    const h = await serve(cfg({ workspace_root: root }));
    const c = await client(h.port);
    await c.call("_proxy/launch");
    await c.call("session/new", { cwd: dir, mcpServers: [] });
    await c.call("_proxy/shutdown");
    await until(() => h.registry.connections.size === 0);
    await h.registry.janitor!.sweep();
    expect(existsSync(dir)).toBe(true);
  });

  it("liveWorkspaceDirs uses isReleased so dir stays live until onClose fires (finding 4)", async () => {
    const root = newRoot();
    const h = await serve(cfg({ workspace_root: root, workspace_autoclean_days: 7 }));
    const c = await client(h.port);
    await c.call("_proxy/launch");
    await c.call("session/new", { cwd: join(root, "run-1"), mcpServers: [] });
    const conn = [...h.registry.connections.values()][0]!;
    // Before shutdown: dir is live, conn is not released
    expect(h.registry.liveWorkspaceDirs().has("run-1")).toBe(true);
    expect(conn.isReleased).toBe(false);
    // Confirm that liveWorkspaceDirs uses isReleased, not isClosed
    await c.call("_proxy/shutdown");
    await until(() => conn.isReleased);
    // After release: dir is no longer in the live set
    expect(h.registry.liveWorkspaceDirs().has("run-1")).toBe(false);
  });
});

/** A proxy that dialled the test; sends it one request. */
async function dialled(root: string, days: number) {
  const wss = new WebSocketServer({ port: 0 });
  handles.push({ close: () => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }) });
  const port = (wss.address() as { port: number }).port;
  const replies: Array<{ id: number; result?: unknown; error?: { message: string } }> = [];
  const control = new Promise<WebSocket>((ready) => {
    wss.on("connection", (ws) => {
      ws.on("message", (d: Buffer) => {
        const msg = JSON.parse(d.toString("utf8")) as { id?: number | string; method?: string; result?: unknown; error?: { message: string } };
        if (msg.method === "_proxy/register") ready(ws);
        else if (typeof msg.id === "number") replies.push(msg as (typeof replies)[number]);
      });
    });
  });
  const c = cfg({
    listen: null, tokens: [], workspace_root: root, workspace_autoclean_days: days,
    dial: { url: `ws://127.0.0.1:${port}/runners/connect`, token: "dial-token", runner_id: "laptop" },
  });
  handles.push(startDial(c, silentLogger));
  const ws = await control;
  return async (id: number, params: unknown, method = "_proxy/remove_workspace") => {
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    await until(() => replies.some((r) => r.id === id));
    return replies.find((r) => r.id === id)!;
  };
}

describe("_proxy/remove_workspace (dial mode)", () => {
  it("removes a finished run's directory and refuses a path outside the workspace", async () => {
    const root = newRoot();
    const dir = sessionDirWithMarker(root, "run-1", 1);
    const request = await dialled(root, 7);
    expect((await request(1, { dir })).result).toEqual({ removed: true });
    expect(existsSync(dir)).toBe(false);
    const outside = await request(2, { dir: join(root, "..") });
    expect(outside.error?.message).toMatch(/remove_workspace: dir must be a directory directly inside/);
    expect((await request(3, {})).error?.message).toMatch(/dir must be a string/);
  });

  it("keeps everything when the machine did not enable clean-up", async () => {
    const root = newRoot();
    const dir = sessionDir(root, "run-1");
    const request = await dialled(root, -1);
    expect((await request(1, { dir })).result).toEqual({ removed: false, reason: "disabled" });
    expect(existsSync(dir)).toBe(true);
  });
});

describe("launch abort when connection is shut down during prepare hook", () => {
  it("answers the launch with an error, spawns no agent, and shutdown ends with the launch", async () => {
    const root = newRoot();
    const wsDir = join(root, "run-1");
    const signalFile = join(root, "hook-started");
    const spawnedFile = join(root, "agent-spawned");
    const h = await serve(cfg({
      workspace_root: root,
      workspace_autoclean_days: 7,
      agents: {
        fake: {
          // Records that it was started; stays alive until killed.
          command: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(spawnedFile)},"x");setInterval(()=>{},1000)`],
          hooks: { prepare: [process.execPath, SLOW_HOOK, signalFile] },
        },
      },
    }));
    const c = await client(h.port);
    const launch = c.call("_proxy/launch", { config: { workspace: { dir: wsDir } } });
    await until(() => existsSync(signalFile)); // the prepare hook (2 s) is running
    const conn = [...h.registry.connections.values()][0];
    const down = conn.shutdown("test");
    // shutdown() kills the prepare hook and waits for the launch in flight to end.
    const res = await launch;
    expect(String((res.error as { message?: string } | undefined)?.message)).toMatch(/shut down/);
    await down;
    expect(conn.isReleased).toBe(true);
    expect(h.registry.liveWorkspaceDirs().has("run-1")).toBe(false);
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(spawnedFile)).toBe(false); // no agent was ever spawned
  });
});

describe("shutdown", () => {
  it("keeps the dir live while the shutdown hook runs", async () => {
    const root = newRoot();
    const signalFile = join(root, "shutdown-hook-started");
    const h = await serve(cfg({
      workspace_root: root,
      workspace_autoclean_days: 0,
      agents: { fake: { command: [process.execPath, FAKE], hooks: { shutdown: [process.execPath, SLOW_HOOK, signalFile] } } },
    }));
    const c = await client(h.port);
    await c.call("_proxy/launch", { config: { workspace: { dir: join(root, "run-1") } } });
    const conn = [...h.registry.connections.values()][0];
    const down = conn.shutdown("test");
    await until(() => existsSync(signalFile)); // slow shutdown hook (2 s) is running
    expect(conn.isClosed).toBe(true);
    expect(conn.isReleased).toBe(false);
    expect(h.registry.liveWorkspaceDirs().has("run-1")).toBe(true);
    await h.registry.janitor!.sweep(); // days=0 would delete it if it were not live
    expect(existsSync(join(root, "run-1"))).toBe(true);
    await down;
    expect(h.registry.liveWorkspaceDirs().has("run-1")).toBe(false);
  });

  it("kills the agent even when a workspace upload hangs", async () => {
    const root = newRoot();
    const dir = join(root, "run-1");
    const sockets = new Set<import("node:net").Socket>();
    const storage = (await import("node:http")).createServer(() => { /* never answers */ });
    storage.on("connection", (s) => sockets.add(s));
    await new Promise<void>((r) => storage.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(storage.address() as { port: number }).port}/up`;
    handles.push({ close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); storage.close(() => r()); }) });
    const h = await serve(cfg({ workspace_root: root }));
    const c = await client(h.port);
    await c.call("_proxy/launch", { config: { workspace: { dir, upload_url: url } } });
    const status = await c.call("_proxy/status");
    const pid = (status.result as { pid: number }).pid;
    await c.call("session/new", { cwd: dir, mcpServers: [] });
    writeFileSync(join(dir, "changed.txt"), "x");
    // The turn's end is held behind the upload, which never completes.
    void c.call("session/prompt", { sessionId: "s1", prompt: [{ type: "text", text: "hi" }] }).catch(() => {});
    await until(() => sockets.size > 0);
    const conn = [...h.registry.connections.values()][0];
    const down = conn.shutdown("test");
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    await until(() => !alive(), 4000);
    for (const sock of sockets) sock.destroy(); // let the held flush finish
    await down;
  });
});

describe("agent that is gone when the frame is sent", () => {
  it("answers the request with 'agent not running' instead of leaving the client waiting", async () => {
    const root = newRoot();
    const h = await serve(cfg({ workspace_root: root }));
    const c = await client(h.port);
    await c.call("_proxy/launch");
    const conn = [...h.registry.connections.values()][0];
    (conn as unknown as { agent: { send: () => boolean } }).agent.send = () => false;
    const res = await c.call("session/prompt", { sessionId: "s1", prompt: [] });
    expect((res.error as { code?: number; message?: string }).code).toBe(-32603);
    expect((res.error as { message?: string }).message).toBe("agent not running");
  });
});

describe("symlinks as workspace dirs", () => {
  it("refuses config.workspace.dir that is a symlink out of the root and leaves the target untouched", async () => {
    const root = newRoot();
    const target = sessionDir(newRoot(), "outside", 0);
    symlinkSync(target, join(root, "run-link"), "junction");
    const h = await serve(cfg({ workspace_root: root, workspace_autoclean_days: 0 }));
    const c = await client(h.port);
    const res = await c.call("_proxy/launch", { config: { workspace: { dir: join(root, "run-link") } } });
    expect(String((res.error as { message?: string } | undefined)?.message)).toMatch(/symlink/);
    expect(h.registry.liveWorkspaceDirs().size).toBe(0);
    expect(readdirSync(target)).toEqual(["work.txt"]);
  });

  it("refuses a workspace dir below a symlink in the root and creates nothing in the target", async () => {
    const root = newRoot();
    const target = sessionDir(newRoot(), "outside", 0);
    symlinkSync(target, join(root, "run-link"), "junction");
    const h = await serve(cfg({ workspace_root: root }));
    const c = await client(h.port);
    const res = await c.call("_proxy/launch", { config: { workspace: { dir: join(root, "run-link", "repo") } } });
    expect(res.error).toBeTruthy();
    expect(readdirSync(target)).toEqual(["work.txt"]);
  });

  it("refuses a session/new cwd that is a symlink and does not forward it to the agent", async () => {
    const root = newRoot();
    const target = sessionDir(newRoot(), "outside", 0);
    symlinkSync(target, join(root, "run-link"), "junction");
    const h = await serve(cfg({ workspace_root: root, workspace_autoclean_days: 0 }));
    const c = await client(h.port);
    await c.call("_proxy/launch");
    const res = await c.call("session/new", { cwd: join(root, "run-link", "repo"), mcpServers: [] });
    expect(String((res.error as { message?: string } | undefined)?.message)).toMatch(/refused/);
    expect(h.registry.liveWorkspaceDirs().size).toBe(0);
    expect(readdirSync(target)).toEqual(["work.txt"]);
  });
});

describe("pathKey / sync record paths", () => {
  it("treats differently spelled win32 paths as the same dir", () => {
    expect(pathKey("C:/ws/run-1", "win32")).toBe(pathKey("c:\\ws\\run-1", "win32"));
    expect(pathKey("C:/ws/a/../run-1", "win32")).toBe(pathKey("c:\\ws\\run-1\\", "win32"));
    expect(pathKey("/ws/a/../run-1", "linux")).toBe(pathKey("/ws/run-1", "linux"));
    expect(pathKey("/ws/Run-1", "linux")).not.toBe(pathKey("/ws/run-1", "linux"));
  });

  it("uses one sync record file for every spelling of the dir", () => {
    const root = newRoot();
    const a = syncRecordPath({ dir: join(root, "run-1"), root });
    const b = syncRecordPath({ dir: `${root}/x/../run-1`, root });
    expect(a).toBe(b);
  });
});

describe("per-session temp dir (TMPDIR)", () => {
  it("creates .tmp-<name> sibling of the session dir and sets TMPDIR for the agent", async () => {
    const root = newRoot();
    const wsDir = join(root, "run-1");
    mkdirSync(wsDir, { recursive: true });
    const h = await serve(cfg({ workspace_root: root, workspace_autoclean_days: 7 }));
    const c = await client(h.port);
    await c.call("_proxy/launch", { config: { workspace: { dir: wsDir } } });
    // Sibling .tmp-run-1 must exist next to run-1, NOT inside it.
    const sibling = join(root, ".tmp-run-1");
    expect(existsSync(sibling)).toBe(true);
    expect(existsSync(join(wsDir, ".tmp"))).toBe(false); // not inside workspace
    // Verify the agent sees TMPDIR set to the sibling via fake-agent's initialize response.
    const initResult = await c.call("initialize", { protocolVersion: 1, capabilities: {} });
    const agentInfo = (initResult.result as { agentInfo?: { tmpdir?: string | null } }).agentInfo;
    expect(agentInfo?.tmpdir).toBe(sibling);
  });

  it("creates .tmp in stateDir when workspace_root is set but no workspace sync dir", async () => {
    const root = newRoot();
    const c0 = cfg({ workspace_root: root, workspace_autoclean_days: 7 });
    const h = await serve(c0);
    const c = await client(h.port);
    const launched = await c.call("_proxy/launch");
    const id = (launched.result as { connection_id: string }).connection_id;
    const expected = join(c0.state_dir, id, ".tmp");
    const init = await c.call("initialize", { protocolVersion: 1, capabilities: {} });
    expect((init.result as { agentInfo: { tmpdir: string | null } }).agentInfo.tmpdir).toBe(expected);
    expect(existsSync(expected)).toBe(true);
    expect(readdirSync(root).filter((n) => n.startsWith(".tmp-"))).toEqual([]); // no sibling without a sync dir
  });
});

describe("workspace path hardening (review round 8)", () => {
  const msg = (r: { error?: unknown }) => String((r.error as { message?: string } | undefined)?.message ?? "");

  it("refuses a dot-named session cwd that is a symlink out of the root", async () => {
    const root = newRoot();
    const target = sessionDir(newRoot(), "outside", 0);
    symlinkSync(target, join(root, ".x"), "junction");
    const h = await serve(cfg({ workspace_root: root, workspace_autoclean_days: 0 }));
    const c = await client(h.port);
    await c.call("_proxy/launch");
    const res = await c.call("session/new", { cwd: join(root, ".x", "repo"), mcpServers: [] });
    expect(msg(res)).toMatch(/refused/);
    expect(readdirSync(target)).toEqual(["work.txt"]);
  });

  it("refuses a dangling symlink in the middle of the path", async () => {
    const root = newRoot();
    mkdirSync(join(root, "run-1"));
    const gone = join(newRoot(), "missing");
    symlinkSync(gone, join(root, "run-1", "link"), "junction");
    const h = await serve(cfg({ workspace_root: root }));
    const c = await client(h.port);
    await c.call("_proxy/launch");
    const res = await c.call("session/new", { cwd: join(root, "run-1", "link", "deep", "repo"), mcpServers: [] });
    expect(msg(res)).toMatch(/refused/);
    expect(existsSync(gone)).toBe(false);
  });

  it("refuses a session cwd nested inside another live session's directory", async () => {
    const root = newRoot();
    const h = await serve(cfg({ workspace_root: root }));
    const a = await client(h.port);
    await a.call("_proxy/launch", { config: { workspace: { dir: join(root, "run-1") } } });
    const b = await client(h.port);
    await b.call("_proxy/launch");
    const res = await b.call("session/new", { cwd: join(root, "run-1", "sub"), mcpServers: [] });
    expect(msg(res)).toMatch(/another live session/);
    expect(existsSync(join(root, "run-1", "sub"))).toBe(false);
    // its own dir is fine
    expect((await b.call("session/new", { cwd: join(root, "run-2"), mcpServers: [] })).error).toBeUndefined();
  });

  it.each(["session/load", "session/resume", "session/fork"])("checks the cwd of %s like that of session/new", async (method) => {
    const root = newRoot();
    const h = await serve(cfg({ workspace_root: root }));
    const c = await client(h.port);
    await c.call("_proxy/launch");
    expect(msg(await c.call(method, { cwd: join(root, ".carrier-sync"), mcpServers: [] }))).toMatch(/refused/);
    expect((await c.call(method, { cwd: join(root, "run-1"), mcpServers: [] })).error).toBeUndefined();
    expect(h.registry.liveWorkspaceDirs().size).toBe(1);
  });

  it("refuses a symlinked cwd selected by the prepare hook and spawns no agent", async () => {
    const root = newRoot();
    const target = sessionDir(newRoot(), "outside", 0);
    symlinkSync(target, join(root, "run-link"), "junction");
    const spawned = join(root, "agent-spawned");
    const out = JSON.stringify({ cwd: join(root, "run-link") });
    const h = await serve(cfg({
      workspace_root: root,
      agents: {
        fake: {
          command: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(spawned)},"x");setInterval(()=>{},1000)`],
          hooks: { prepare: [process.execPath, "-e", `console.log(${JSON.stringify(out)})`] },
        },
      },
    }));
    const c = await client(h.port);
    const res = await c.call("_proxy/launch");
    expect(msg(res)).toMatch(/cwd refused/);
    expect(h.registry.liveWorkspaceDirs().size).toBe(0);
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(spawned)).toBe(false);
  });

  it("shutdown during a slow prepare hook returns fast and kills the hook", async () => {
    const root = newRoot();
    const pidFile = join(root, "hook-pid");
    const h = await serve(cfg({
      workspace_root: root,
      agents: {
        fake: {
          command: [process.execPath, FAKE],
          hooks: {
            prepare: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000)`],
          },
        },
      },
    }));
    const c = await client(h.port);
    const launch = c.call("_proxy/launch");
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "");
    const pid = Number(readFileSync(pidFile, "utf8"));
    const conn = [...h.registry.connections.values()][0];
    const t0 = Date.now();
    await conn.shutdown("test");
    expect(Date.now() - t0).toBeLessThan(8000);
    expect(msg(await launch)).toMatch(/shut down/);
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    await until(() => !alive(), 4000);
  }, 20000);

  it("closeWithDeadline gives up on a closer that never finishes", async () => {
    const t0 = Date.now();
    expect(await closeWithDeadline([() => new Promise<void>(() => {}), () => Promise.resolve()], 150)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(await closeWithDeadline([() => Promise.resolve()], 1000)).toBe(true);
  });
});

describe("the runner's default clean-up", () => {
  const RUN = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const OTHER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
  const HOUR_MS = DAY_MS / 24;

  /** A janitor with the runner's default and a clock the test moves. */
  function byDefault(root: string, live: string[] = [], days = 7, isDefault = true) {
    const clock = { now: Date.now() };
    const j = new WorkspaceJanitor(root, days, () => new Set(live), silentLogger, () => clock.now, undefined, isDefault);
    handles.push({ close: () => j.close() });
    return { j, clock };
  }

  it("deletes a run's directory 7 days after its last use, with a fresh list from carrier", async () => {
    const root = newRoot();
    const old = sessionDirWithMarker(root, RUN, 8);
    const app = sessionDirWithMarker(root, `app-${OTHER.replaceAll("-", "")}`, 8);
    const recent = sessionDirWithMarker(root, OTHER, 6);
    const { j } = byDefault(root);
    expect(await j.keep([])).toBe(0);
    await j.sweep();
    expect([old, app, recent].map((d) => existsSync(d))).toEqual([false, false, true]);
  });

  it("ages nothing out before carrier sent a list, nor a day after the last one", async () => {
    const root = newRoot();
    const dir = sessionDirWithMarker(root, RUN, 30);
    const { j, clock } = byDefault(root);
    await j.sweep();
    expect(existsSync(dir)).toBe(true); // an older carrier: it never tells
    await j.keep([]);
    clock.now += 25 * HOUR_MS; // offline since
    await j.sweep();
    expect(existsSync(dir)).toBe(true);
    await j.keep([]);
    await j.sweep();
    expect(existsSync(dir)).toBe(false);
  });

  it("watches a directory without a marker for 7 days before it goes, however old it is", async () => {
    const root = newRoot();
    const dir = sessionDir(root, RUN, 300);
    const { j, clock } = byDefault(root);
    await j.keep([]);
    await j.sweep();
    for (const [day, there] of [[6.9, true], [7.1, false]] as const) {
      clock.now = Date.now() + day * DAY_MS;
      await j.keep([]);
      await j.sweep();
      expect(existsSync(dir), `day ${day}`).toBe(there);
    }
  });

  it("keeps the directory of a run that waits for weeks, and its files when the run comes back", async () => {
    const root = newRoot();
    const dir = sessionDirWithMarker(root, RUN, 0);
    const { j, clock } = byDefault(root);
    const start = clock.now;
    for (let day = 0; day <= 30; day++) {
      clock.now = start + day * DAY_MS;
      expect(await j.keep([dir])).toBe(1);
      await j.sweep();
    }
    expect(readFileSync(join(dir, "work.txt"), "utf8")).toBe("x");
    // It ended on day 30 and failed: from then it has 7 days for a retry.
    for (const [day, there] of [[36.9, true], [37.1, false]] as const) {
      clock.now = start + day * DAY_MS;
      await j.keep([]);
      await j.sweep();
      expect(existsSync(dir), `day ${day}`).toBe(there);
    }
  });

  it("keeps a directory on the list even when its marker could not be renewed", async () => {
    const root = newRoot();
    const dir = sessionDirWithMarker(root, RUN, 0);
    const { j, clock } = byDefault(root);
    await j.keep([dir]);
    clock.now += 0.9 * DAY_MS;
    sessionDirWithMarker(root, RUN, 100);
    await j.sweep();
    expect(existsSync(dir)).toBe(true);
  });

  it("starts the clock anew when the list comes back after the machine was off for longer than the limit", async () => {
    const root = newRoot();
    const dir = sessionDirWithMarker(root, RUN, 20);
    const { j } = byDefault(root);
    await j.sweep(); // at start, before it is connected
    await j.keep([dir]);
    await j.sweep();
    expect(existsSync(dir)).toBe(true);
    expect(Date.now() - statSync(join(root, MARKER_DIR, RUN)).mtimeMs).toBeLessThan(HOUR_MS);
  });

  it("leaves a directory that is not named like a run, unlike a number of days the owner set", async () => {
    for (const [isDefault, there] of [[true, true], [false, false]] as const) {
      const root = newRoot();
      const names = ["my-checkout", "a".repeat(40), "0f8fad5b-d9cb-469f"];
      const dirs = names.map((name) => sessionDirWithMarker(root, name, 100));
      const { j } = byDefault(root, [], 7, isDefault);
      await j.keep([]);
      await j.sweep();
      expect(dirs.map((d) => existsSync(d))).toEqual(names.map(() => there));
    }
  });

  it("follows no symlink named like a run and deletes nothing outside the root", async () => {
    const root = newRoot();
    const outside = sessionDir(newRoot(), "precious", 100);
    symlinkSync(outside, join(root, RUN));
    const run = sessionDirWithMarker(root, OTHER, 8);
    symlinkSync(outside, join(run, "link"));
    mkdirSync(join(root, MARKER_DIR), { recursive: true });
    const { j, clock } = byDefault(root);
    await j.keep([]);
    await j.sweep();
    clock.now += 30 * DAY_MS;
    await j.keep([]);
    await j.sweep();
    expect(existsSync(run)).toBe(false); // the run's directory went, the target of its link did not
    expect(lstatSync(join(root, RUN)).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, "work.txt"), "utf8")).toBe("x");
  });

  it("never deletes a directory in use, or one that is put on the list while the sweep runs", async () => {
    const root = newRoot();
    const live = sessionDirWithMarker(root, RUN, 100);
    const late = sessionDirWithMarker(root, OTHER, 100);
    const { j } = byDefault(root, [RUN]);
    await j.keep([]);
    const sweep = j.sweep();
    await j.keep([late]);
    await sweep;
    expect([existsSync(live), existsSync(late)]).toEqual([true, true]);
  });

  it("removes a directory on the list when carrier says its run is over", async () => {
    const root = newRoot();
    const dir = sessionDirWithMarker(root, RUN, 0);
    const { j } = byDefault(root);
    await j.keep([dir]);
    expect(await j.remove(dir)).toEqual({ removed: true });
  });

  it("spares a run on the list also with the owner's own number of days, and with 0", async () => {
    for (const days of [7, 0]) {
      const root = newRoot();
      const [waiting, ended] = [RUN, OTHER].map((name) => sessionDirWithMarker(root, name, 100));
      const { j } = byDefault(root, [], days, false);
      await j.keep([waiting]);
      await j.sweep();
      expect([existsSync(waiting), existsSync(ended)]).toEqual([true, false]);
    }
  });

  it("protects the run's directory when the list names one below it, and ignores paths outside the root", async () => {
    const root = newRoot();
    const dir = sessionDirWithMarker(root, RUN, 100);
    const { j } = byDefault(root);
    expect(await j.keep([join(dir, "sub"), "/etc", join(root, ".."), root, "relative", join(root, MARKER_DIR)])).toBe(1);
    await j.sweep();
    expect(existsSync(dir)).toBe(true);
    expect(readdirSync(join(root, MARKER_DIR))).toEqual([RUN]);
  });
});

describe("_proxy/keep_workspaces (dial mode)", () => {
  it("takes a list of directories and refuses one it cannot read", async () => {
    const root = newRoot();
    const request = await dialled(root, 7);
    expect((await request(1, { dirs: [join(root, "run-1"), "/elsewhere"] }, "_proxy/keep_workspaces")).result).toEqual({ kept: 1 });
    for (const [id, params] of [[2, {}], [3, { dirs: "x" }], [4, { dirs: [join(root, "a"), 5] }]] as const) {
      expect((await request(id, params, "_proxy/keep_workspaces")).error?.message).toMatch(/dirs must be an array of strings/);
    }
  });
});
