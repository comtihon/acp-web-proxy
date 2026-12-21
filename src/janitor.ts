/**
 * Workspace clean-up: session directories under `workspace_root` that no
 * live connection uses any more.
 *
 * A session directory is a direct child of `workspace_root` (carrier runs
 * each step in `<workspace_root>/<run_id>`). It is live while an open
 * connection has it as its `session/new` / `session/load` cwd or its
 * `config.workspace.dir` (or anything below it). Names that start with `.`
 * (`.carrier-sync` and the like) and symlinks are never touched by a sweep.
 *
 * `workspace_autoclean_days` in the config:
 *
 *   -1   never delete (the default);
 *    0   delete a directory as soon as the last connection using it ends.
 *        The startup sweep uses a 1-hour grace so a restarted proxy does not
 *        immediately delete directories a dial client is about to reconnect to.
 *        Directories with no marker yet are also kept for one grace period.
 *   N>0  delete a directory once its activity marker is older than N days.
 *        Activity is recorded in `<workspace_root>/.acp-janitor/<name>` on
 *        session start, session end, and each hourly sweep (for live dirs).
 *        Directories with no marker (created before this feature) get one on
 *        the first sweep; the N-day clock starts from then.
 *
 * Sweeps run at startup and every hour; a directory that is live is never
 * deleted. Carrier may also remove a directory explicitly when its run
 * ended (`_proxy/remove_workspace` on the control socket); that request is
 * honoured only when clean-up is enabled (not -1), so the machine's owner
 * decides whether anything under `workspace_root` is ever deleted.
 *
 * TOCTOU protection: removals hold a per-name in-process lock (a serialised
 * promise chain in `removals`).  Connections call awaitRemoval() after
 * sessionDirs.add() but before mkdirSync/restoreWorkspace; the lock ensures
 * they never access a directory while a removal is in progress for that name.
 * Since every user is in-process, no rename dance is needed: the removal does
 * a fresh liveness check under the lock, then rm -rf directly.  A connection
 * arriving during the rm waits via awaitRemoval() and gets a fresh empty dir.
 */

import { lstat, mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Logger } from "./log.js";
import { SYNC_DIR, syncRecordPath } from "./workspace.js";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/**
 * Grace period for the startup sweep with `days=0`: dirs whose marker is newer
 * than this are kept so a restarted proxy does not destroy work a dial client
 * is about to reconnect to.
 */
export const STARTUP_GRACE_MS = 60 * 60 * 1000; // 1 hour

/**
 * Dot-prefixed directory inside `workspace_root` where activity markers are
 * kept.  One file per session dir, its mtime = time of last recorded activity.
 */
export const MARKER_DIR = ".acp-janitor";

/**
 * Normalise a session directory name for consistent comparison.
 * On Windows the filesystem is case-insensitive; we lower-case names and strip
 * trailing dots and spaces (Windows silently ignores them in paths).
 */
function normaliseName(name: string): string {
  if (process.platform !== "win32") return name;
  return name.toLowerCase().replace(/[. ]+$/, "");
}

/** The direct child of `root` that `path` is or lies in; null outside `root`, for `root` itself and for dot names. */
export function sessionDirName(root: string, path: string): string | null {
  if (!isAbsolute(path)) return null;
  const rel = relative(resolve(root), resolve(path));
  // Reject empty (root itself), parent traversal, and absolute results.
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || rel.startsWith("../") || isAbsolute(rel)) return null;
  const first = rel.split(/[\\/]/)[0];
  if (!first || first.startsWith(".")) return null;
  const normalised = normaliseName(first);
  if (!normalised) return null; // empty after trailing-dot strip (win32)
  if (process.platform === "win32" && normalised.includes(":")) return null; // drive letter in name
  return normalised;
}

export type RemoveResult = { removed: true } | { removed: false; reason: "disabled" | "in use" | "absent" };

/** Injectable rm function signature (matches node:fs/promises rm). */
type RmFn = (path: string, options?: { recursive?: boolean; force?: boolean }) => Promise<void>;

export class WorkspaceJanitor {
  private timer: NodeJS.Timeout | null = null;
  private sweeping: Promise<void> | null = null;
  /**
   * Per-name in-process lock: each entry is the Promise for the most recent
   * removal of that name.  New removals chain onto the previous one so they
   * execute serially, closing the TOCTOU window between liveness check and rm.
   */
  private readonly removals = new Map<string, Promise<boolean>>();
  readonly root: string;

  constructor(
    root: string,
    /** -1 never, 0 when the session ends (with startup grace), N>0 days after it ended. */
    readonly days: number,
    /** Names of the session directories open connections use right now. */
    private live: () => Set<string>,
    private log: Logger,
    private now: () => number = Date.now,
    /** Injectable rm function; override in tests to inject slow or observing rm. */
    private removeFn: RmFn = rm,
  ) {
    this.root = resolve(root);
  }

  get enabled(): boolean {
    return this.days >= 0;
  }

  /** Sweep now and then every hour, when enabled. */
  start(): void {
    if (!this.enabled || this.timer) return;
    void this.sweep().catch((err) => this.log.warn("workspace sweep failed", { root: this.root, err: String(err) }));
    this.timer = setInterval(() => {
      void this.sweep().catch((err) => this.log.warn("workspace sweep failed", { root: this.root, err: String(err) }));
    }, SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.sweeping?.catch(() => {});
    // Drain any removals triggered outside sweep (sessionEnded, remove()).
    await Promise.all([...this.removals.values()].map((p) => p.catch(() => {})));
  }

  /**
   * The connections that used `names` ended: delete them (0) or record the end (N>0).
   * All day=0 removals are registered synchronously (before any await) so close() drains them.
   */
  async sessionEnded(names: Iterable<string>): Promise<void> {
    if (!this.enabled) return;
    const live = this.live();
    const removePs: Array<Promise<boolean>> = [];
    for (const name of names) {
      if (live.has(name)) continue;
      if (this.days === 0) {
        // Register synchronously; await all at the end.
        removePs.push(this.removeName(name, "session ended"));
      } else {
        // Record end of session in marker; sweep uses mtime for age.
        await this.touchMarker(name);
      }
    }
    await Promise.all(removePs);
  }

  /**
   * Mark `name` as active right now (called when a connection starts or is
   * actively using the directory). Best-effort — errors are silently ignored.
   */
  async markLive(name: string): Promise<void> {
    if (!this.enabled) return;
    await this.touchMarker(name);
  }

  /**
   * Wait for any in-flight removal of `name` to settle before the caller
   * creates or accesses the directory.  Connections call this after
   * sessionDirs.add(name) so the liveness check in doRemove() always sees
   * the connection and skips the removal.
   */
  async awaitRemoval(name: string): Promise<void> {
    await this.removals.get(this.caseFold(name))?.catch(() => {});
  }

  /** Delete every session directory that is not live and whose time is up; one sweep at a time. */
  sweep(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    if (!this.sweeping) {
      this.sweeping = this.sweepOnce().finally(() => {
        this.sweeping = null;
      });
    }
    return this.sweeping;
  }

  private async sweepOnce(): Promise<void> {
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch {
      return; // no workspace yet
    }

    // Clean up leftover tombstone dirs from a previous version that used rename-to-tombstone.
    // These are safe to delete: they were already invisible to new session readdir() calls.
    for (const e of entries) {
      if (e.isDirectory() && e.name.startsWith(".trash-")) {
        await rm(join(this.root, e.name), { recursive: true, force: true }).catch(() => {});
      }
    }

    const live = this.live();
    const maxAge = this.days * DAY_MS;

    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const name = this.caseFold(e.name);

      if (live.has(name)) {
        // Refresh the activity marker so live directories never age out.
        await this.touchMarker(name);
        continue;
      }

      if (this.days === 0) {
        // Grace period: keep dirs whose marker is newer than STARTUP_GRACE_MS.
        // This protects dirs from being deleted at startup when a dial client is
        // about to reconnect to them.  sessionEnded() deletes dirs immediately
        // when a connection explicitly ends; the sweep is a safety net.
        let markerMtime: number;
        try {
          markerMtime = (await lstat(this.markerFile(name))).mtimeMs;
        } catch {
          await this.touchMarker(name);
          continue; // first-seen: give it one grace period
        }
        if (this.now() - markerMtime <= STARTUP_GRACE_MS) continue;
        await this.removeName(name, "no session");
        continue;
      }

      // N > 0: age is the time since the last activity marker.
      // If no marker exists yet, record this sweep as the first observation
      // and defer deletion until the dir has been quiet for a full N days.
      let markerMtime: number;
      try {
        markerMtime = (await lstat(this.markerFile(name))).mtimeMs;
      } catch {
        await this.touchMarker(name);
        continue; // will be eligible after N more days of inactivity
      }

      if (this.now() - markerMtime <= maxAge) continue;

      await this.removeName(name, `older than ${this.days} days`);
    }

    // Prune orphaned markers whose session directory no longer exists.
    // This keeps .acp-janitor/ from growing unboundedly.
    try {
      const markerFiles = await readdir(join(this.root, MARKER_DIR));
      const dirNames = new Set(entries.filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => this.caseFold(e.name)));
      for (const markerName of markerFiles) {
        if (!dirNames.has(markerName)) {
          await rm(this.markerFile(markerName), { force: true }).catch(() => {});
        }
      }
    } catch {
      // .acp-janitor/ does not exist yet — nothing to prune.
    }
  }

  /**
   * Remove one session directory on request (carrier, when its run ended).
   * `dir` must be a direct child of `workspace_root`; a live one is kept.
   *
   * Security note: this method is called by the authenticated dial client
   * (carrier) via `_proxy/remove_workspace` and trusts that the caller knows
   * the run ended.  It removes the directory immediately without checking the
   * activity marker; the hourly sweep is what checks marker age.
   */
  async remove(dir: string): Promise<RemoveResult> {
    if (typeof dir !== "string" || !isAbsolute(dir)) throw new Error("dir must be an absolute path");
    const name = sessionDirName(this.root, dir);
    // Case-insensitive comparison on win32 (sessionDirName returns lowercase there).
    if (!name || this.caseFold(resolve(this.root, name)) !== this.caseFold(resolve(dir))) {
      throw new Error(`dir must be a directory directly inside ${this.root} (not a dot name)`);
    }
    // The machine's owner opts in with workspace_autoclean_days; -1 keeps everything.
    if (!this.enabled) return { removed: false, reason: "disabled" };
    if (this.live().has(name)) return { removed: false, reason: "in use" };

    let st;
    try {
      st = await lstat(join(this.root, name));
    } catch {
      // Dir absent: go through the lock anyway to serialise marker/record cleanup.
      await this.removeName(name, "absent, clean up");
      return { removed: false, reason: "absent" };
    }
    // Refuse symlinks — never follow them, and never delete their targets.
    if (st.isSymbolicLink()) {
      throw new Error(`dir is a symlink, not a session directory: ${dir}`);
    }

    const removed = await this.removeName(name, "requested");
    // removeName returns false when doRemove found the dir live under the lock.
    return removed ? { removed: true } : { removed: false, reason: "in use" };
  }

  /** Normalise a name for case-insensitive / case-preserving comparison. */
  private caseFold(s: string): string {
    return normaliseName(s);
  }

  private markerFile(name: string): string {
    return join(this.root, MARKER_DIR, name);
  }

  private async touchMarker(name: string): Promise<void> {
    const markerDir = join(this.root, MARKER_DIR);
    const file = join(markerDir, name);
    try {
      await mkdir(markerDir, { recursive: true });
      await writeFile(file, "");
      const when = new Date(this.now());
      await utimes(file, when, when);
    } catch {
      /* best effort */
    }
  }

  /**
   * Serialise removal for `name`: the new `fn` starts only after any previous
   * removal for the same name has completed.  This is the per-name in-process
   * lock that closes the TOCTOU window between liveness check and rm.
   */
  private serialise(name: string, fn: () => Promise<boolean>): Promise<boolean> {
    const key = this.caseFold(name);
    const prev = this.removals.get(key) ?? Promise.resolve(false);
    const next = prev.then(() => fn(), () => fn());
    this.removals.set(key, next);
    void next.finally(() => {
      if (this.removals.get(key) === next) this.removals.delete(key);
    }).catch(() => {});
    return next;
  }

  /**
   * Remove one session directory by name; returns true when it was actually
   * deleted.  Always called through serialise() for the per-name lock.
   *
   * Under the lock:
   *   1. Fresh liveness check (catches connections that called useDir+sessionDirs.add
   *      after the caller's snapshot but before the lock was acquired).
   *   2. lstat the dir: absent → clean up orphaned marker/sync record, return false;
   *      symlink or non-dir → log warning, return false (do not follow/delete targets).
   *   3. rm -rf.
   *   4. Remove marker + sync record.
   *
   * Connections that call useDir before the lock is acquired will show up as
   * live in step 1 and the removal is aborted.  Connections that arrive after
   * step 1 but before the rm completes call awaitRemoval(), which blocks until
   * this promise settles, then proceed with mkdirSync on a now-absent dir.
   */
  private removeName(name: string, reason: string): Promise<boolean> {
    return this.serialise(name, () => this.doRemove(name, reason));
  }

  private async doRemove(name: string, reason: string): Promise<boolean> {
    // Fresh liveness check under the lock.
    if (this.live().has(this.caseFold(name))) return false;

    const dir = join(this.root, name);
    let st;
    try {
      st = await lstat(dir);
    } catch {
      // Dir is already absent (deleted externally, or previous removal succeeded).
      // Still clean up any orphaned marker and sync record.
      await this.removeSyncRecord(name);
      await rm(this.markerFile(this.caseFold(name)), { force: true }).catch(() => {});
      return false;
    }

    // Refuse symlinks and non-directories; never follow or delete targets.
    if (st.isSymbolicLink() || !st.isDirectory()) {
      this.log.warn("workspace: skipping non-directory entry", { dir, type: st.isSymbolicLink() ? "symlink" : "file" });
      return false;
    }

    try {
      await this.removeFn(dir, { recursive: true, force: true });
      this.log.info("workspace removed", { dir, reason });
    } catch (err) {
      this.log.warn("could not remove workspace", { dir, reason, err: String(err) });
      return false;
    }
    await this.removeSyncRecord(name);
    await rm(this.markerFile(this.caseFold(name)), { force: true }).catch(() => {});
    return true;
  }

  private async removeSyncRecord(name: string): Promise<void> {
    const file = syncRecordPath({ dir: join(this.root, name), root: this.root });
    if (!file || !file.startsWith(join(this.root, SYNC_DIR))) return;
    await rm(file, { force: true }).catch(() => {});
  }
}
