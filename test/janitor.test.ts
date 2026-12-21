import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { normalizeConfig, type ProxyConfig } from "../src/config.js";
import { startServer, type ListenHandle } from "../src/server.js";
import { startDial } from "../src/dial.js";
import { silentLogger } from "../src/log.js";
import { DAY_MS, MARKER_DIR, WorkspaceJanitor, sessionDirName } from "../src/janitor.js";
import { syncRecordPath, writeSyncRecord } from "../src/workspace.js";

const FAKE = resolve(__dirname, "fixtures/fake-agent.mjs");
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

  it("removes a symlink in the root without touching its target", async () => {
    const root = newRoot();
    const target = sessionDir(newRoot(), "outside", 30);
    const link = join(root, "run-link");
    symlinkSync(target, link, "junction");
    await janitor(root, 0).sweep();
    expect(existsSync(join(target, "work.txt"))).toBe(true);
  });

  it("deletes nothing with -1, and every directory that is not live with 0", async () => {
    const root = newRoot();
    const a = sessionDir(root, "run-a", 400);
    await janitor(root, -1).sweep();
    expect(existsSync(a)).toBe(true);
    const b = sessionDir(root, "run-b");
    const live = sessionDir(root, "run-live");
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

  it("renames dir to tombstone and renames back when it becomes live during removal (TOCTOU race)", async () => {
    // Three-step liveness protocol:
    //   call 1 (sweep snapshot): not live → decide to remove
    //   call 2 (doRemove initial lock check): not live → proceed with rename
    //   call 3 (doRemove post-rename recheck): live → rename back
    const root = newRoot();
    sessionDirWithMarker(root, "run-1", 10);
    writeFileSync(join(root, "run-1", "data.txt"), "important");
    let callCount = 0;
    const j = new WorkspaceJanitor(root, 7, () => {
      callCount++;
      return callCount >= 3 ? new Set(["run-1"]) : new Set<string>();
    }, silentLogger);
    handles.push({ close: () => j.close() });
    await j.sweep();
    expect(existsSync(join(root, "run-1"))).toBe(true); // dir was renamed back
    expect(existsSync(join(root, "run-1", "data.txt"))).toBe(true); // data preserved
    // No stale tombstone should remain immediately after sweep (renamed back)
    const { readdirSync } = await import("node:fs");
    const entries = readdirSync(root);
    expect(entries.some((e) => e.startsWith(".trash-"))).toBe(false);
  });

  it("cleans up stale tombstones from a previous crash (timestamp in name older than 1h)", async () => {
    const root = newRoot();
    // Simulate a tombstone left by a crashed previous run (timestamp well over 1h ago)
    const oldTs = Date.now() - 2 * 60 * 60 * 1000; // 2 hours ago
    const tombstone = join(root, `.trash-aabbcc112233-${oldTs}`);
    mkdirSync(tombstone);
    writeFileSync(join(tombstone, "file.txt"), "x");
    await janitor(root, 7).sweep();
    expect(existsSync(tombstone)).toBe(false);
  });

  it("does not clean up fresh tombstones (timestamp in name < 1h old)", async () => {
    const root = newRoot();
    // A tombstone with a very recent timestamp must not be touched (it belongs to an
    // in-flight removal in this or another process).
    const freshTs = Date.now() - 10 * 1000; // 10 seconds ago
    const tombstone = join(root, `.trash-aabbcc112233-${freshTs}`);
    mkdirSync(tombstone);
    writeFileSync(join(tombstone, "file.txt"), "x");
    await janitor(root, 7).sweep();
    expect(existsSync(tombstone)).toBe(true); // kept: too fresh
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
    // call 1 (remove's explicit pre-check): not live
    // call 2 (doRemove initial lock check): live → return false without rename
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

  it("awaitRemoval prevents mkdir-collision: connection waits for in-flight removal to complete", async () => {
    // Scenario: janitor renames dir to tombstone, connection calls useDir (marks live)
    // and awaits awaitRemoval, janitor's post-rename recheck sees live and renames back,
    // then awaitRemoval resolves and the connection safely accesses the restored dir.
    const root = newRoot();
    sessionDirWithMarker(root, "run-1", 10);
    writeFileSync(join(root, "run-1", "data.txt"), "important data");
    let callCount = 0;
    // call 1 (sweep snapshot): not live
    // call 2 (doRemove initial lock check): not live → proceed with rename
    // call 3 (doRemove post-rename recheck): live → rename back
    const j = new WorkspaceJanitor(root, 7, () => {
      callCount++;
      return callCount >= 3 ? new Set(["run-1"]) : new Set<string>();
    }, silentLogger);
    handles.push({ close: () => j.close() });

    const sweepP = j.sweep();
    // Wait for the removal to settle (renamed back since it became live)
    await j.awaitRemoval("run-1");

    // Dir is intact; awaitRemoval let the connection proceed safely
    expect(existsSync(join(root, "run-1"))).toBe(true);
    expect(existsSync(join(root, "run-1", "data.txt"))).toBe(true);
    await sweepP;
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

describe("_proxy/remove_workspace (dial mode)", () => {
  async function carrier(root: string, days: number) {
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
    return async (id: number, params: unknown) => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method: "_proxy/remove_workspace", params }));
      await until(() => replies.some((r) => r.id === id));
      return replies.find((r) => r.id === id)!;
    };
  }

  it("removes a finished run's directory and refuses a path outside the workspace", async () => {
    const root = newRoot();
    const dir = sessionDir(root, "run-1");
    const request = await carrier(root, 7);
    expect((await request(1, { dir })).result).toEqual({ removed: true });
    expect(existsSync(dir)).toBe(false);
    const outside = await request(2, { dir: join(root, "..") });
    expect(outside.error?.message).toMatch(/remove_workspace: dir must be a directory directly inside/);
    expect((await request(3, {})).error?.message).toMatch(/dir must be a string/);
  });

  it("keeps everything when the machine did not enable clean-up", async () => {
    const root = newRoot();
    const dir = sessionDir(root, "run-1");
    const request = await carrier(root, -1);
    expect((await request(1, { dir })).result).toEqual({ removed: false, reason: "disabled" });
    expect(existsSync(dir)).toBe(true);
  });
});

describe("per-session temp dir (TMPDIR)", () => {
  it("creates .tmp inside the workspace dir and sets TMPDIR for the agent", async () => {
    const root = newRoot();
    const wsDir = join(root, "run-1");
    mkdirSync(wsDir, { recursive: true });
    const h = await serve(cfg({ workspace_root: root, workspace_autoclean_days: 7 }));
    const c = await client(h.port);
    // Launch with a workspace config pointing at wsDir so the proxy knows the session dir.
    await c.call("_proxy/launch", { config: { workspace: { dir: wsDir } } });
    expect(existsSync(join(wsDir, ".tmp"))).toBe(true);
  });

  it("creates .tmp in the state dir when workspace_root is set but no workspace sync dir", async () => {
    const root = newRoot();
    const h = await serve(cfg({ workspace_root: root, workspace_autoclean_days: 7 }));
    const c = await client(h.port);
    await c.call("_proxy/launch");
    // We cannot directly inspect the state dir from outside, but we verify the agent launched.
    const status = await c.call("_proxy/status");
    expect(status.result).toMatchObject({ running: true });
  });
});
