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
 *    0   delete a directory as soon as the last connection using it ends;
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
 */

import { lstat, mkdir, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Logger } from "./log.js";
import { SYNC_DIR, syncRecordPath } from "./workspace.js";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/**
 * Dot-prefixed directory inside `workspace_root` where activity markers are
 * kept.  One file per session dir, its mtime = time of last recorded activity.
 */
export const MARKER_DIR = ".acp-janitor";

/** The direct child of `root` that `path` is or lies in; null outside `root`, for `root` itself and for dot names. */
export function sessionDirName(root: string, path: string): string | null {
  if (!isAbsolute(path)) return null;
  const rel = relative(resolve(root), resolve(path));
  // Reject empty (root itself), parent traversal, and absolute results.
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || rel.startsWith("../") || isAbsolute(rel)) return null;
  const first = rel.split(/[\\/]/)[0];
  if (!first || first.startsWith(".")) return null;
  // On Windows the filesystem is case-insensitive; normalise to lower-case so
  // names from readdir (which preserves case) and from session params match.
  return process.platform === "win32" ? first.toLowerCase() : first;
}

export type RemoveResult = { removed: true } | { removed: false; reason: "disabled" | "in use" | "absent" };

export class WorkspaceJanitor {
  private timer: NodeJS.Timeout | null = null;
  private sweeping: Promise<void> | null = null;
  readonly root: string;

  constructor(
    root: string,
    /** -1 never, 0 when the session ends, N>0 days after it ended. */
    readonly days: number,
    /** Names of the session directories open connections use right now. */
    private live: () => Set<string>,
    private log: Logger,
    private now: () => number = Date.now,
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
  }

  /** The connections that used `names` ended: delete them (0) or record the end (N>0). */
  async sessionEnded(names: Iterable<string>): Promise<void> {
    if (!this.enabled) return;
    const live = this.live();
    for (const name of names) {
      if (live.has(name)) continue;
      if (this.days === 0) {
        await this.removeName(name, "session ended");
        continue;
      }
      // Record the end of the session in the activity marker; sweep uses its
      // mtime as the directory's age rather than the directory's own mtime.
      await this.touchMarker(name);
    }
  }

  /**
   * Mark `name` as active right now (called when a connection starts or is
   * actively using the directory). Best-effort — errors are silently ignored.
   */
  async markLive(name: string): Promise<void> {
    if (!this.enabled) return;
    await this.touchMarker(name);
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

    // Clean up stale tombstones left by a previous process that crashed mid-removal.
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
        await this.removeName(e.name, "no session");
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

      await this.removeName(e.name, `older than ${this.days} days`);
    }
  }

  /**
   * Remove one session directory on request (carrier, when its run ended).
   * `dir` must be a direct child of `workspace_root`; a live one is kept.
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
    try {
      await lstat(join(this.root, name));
    } catch {
      await this.removeSyncRecord(name);
      return { removed: false, reason: "absent" };
    }
    const removed = await this.removeName(name, "requested");
    // removeName returns false when a race made the dir live after our check.
    return removed ? { removed: true } : { removed: false, reason: "in use" };
  }

  /** Normalise a name for case-insensitive comparison on win32. */
  private caseFold(s: string): string {
    return process.platform === "win32" ? s.toLowerCase() : s;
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
   * Remove one session directory by name; returns true when it was actually
   * deleted.  Uses an atomic rename-to-tombstone plus a liveness recheck to
   * close the TOCTOU window between the caller's liveness snapshot and the
   * actual removal: a new connection that added the dir to its sessionDirs
   * after that snapshot will be seen here, and the directory is restored.
   */
  private async removeName(name: string, reason: string): Promise<boolean> {
    const dir = join(this.root, name);
    // Dot-prefixed tombstone: a concurrent sweep's readdir skips it.
    const tombstone = join(this.root, `.trash-${name}-${this.now()}`);
    try {
      await rename(dir, tombstone);
    } catch {
      return false; // gone already or inaccessible
    }
    // Recheck liveness after the rename: a connection may have added the dir
    // to its sessionDirs after the caller's initial liveness snapshot.
    if (this.live().has(this.caseFold(name))) {
      await rename(tombstone, dir).catch(() => {});
      return false;
    }
    try {
      await rm(tombstone, { recursive: true, force: true });
      this.log.info("workspace removed", { dir, reason });
    } catch (err) {
      this.log.warn("could not remove workspace", { dir, reason, err: String(err) });
      await rename(tombstone, dir).catch(() => {});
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
