/**
 * Workspace clean-up: session directories under `workspace_root` that no
 * live connection uses any more.
 *
 * A session directory is a direct child of `workspace_root` (carrier runs
 * each step in `<workspace_root>/<run_id>`). It is live while an open
 * connection has it as its `session/new` / `session/load` cwd or its
 * `config.workspace.dir` (or anything below it). Names that start with `.`
 * (`.carrier-sync`, `.acp-janitor`, `.tmp-*`, …) and symlinks are never
 * touched by a sweep and are rejected as workspace dirs by parseWorkspaceSync.
 *
 * `workspace_autoclean_days` in the config:
 *
 *   -1   never delete session dirs (the default); per-session TMPDIR siblings
 *        (.tmp-<name>) are still removed when the session ends, and orphan ones
 *        are swept.
 *    0   delete a directory as soon as the last connection using it ends.
 *        The startup sweep uses a 1-hour grace so a restarted proxy does not
 *        immediately delete directories a dial client is about to reconnect to.
 *        Directories with no marker yet are also kept for one grace period.
 *        Note: `sessionEnded()` deletes immediately without grace; the grace
 *        applies only to the hourly sweep, which is a safety net for sessions
 *        that ended without calling sessionEnded (e.g. proxy crash).
 *   N>0  delete a directory once its activity marker is older than N days.
 *        Activity is recorded in `<workspace_root>/.acp-janitor/<name>` on
 *        session start, session end, and each hourly sweep (for live dirs).
 *        Directories with no marker (created before this feature) get one on
 *        the first sweep; the N-day clock starts from then.
 *
 * Runs that wait: a run can wait for a person or a quota longer than N days
 * with no connection open, which the proxy cannot see. Carrier therefore sends
 * the directories its unfinished runs need (`_proxy/keep_workspaces`), on
 * connect and every hour. Those are never swept and their clock starts anew.
 *
 * The runner's own default (`byDefault`, nothing set in config.yaml) is more
 * careful than a value the owner chose. Its sweep deletes a directory only when
 *   - its name contains a UUID, as a run id does: a checkout somebody put into
 *     workspace_root stays; and
 *   - carrier sent its list within KEEP_LIST_MAX_AGE_MS: with a carrier that
 *     does not send one, or while the machine is offline, nothing ages out.
 *
 * Per-session temp dir: each session dir has a sibling
 * `<workspace_root>/.tmp-<name>/` (mode 0700) for the agent's TMPDIR.
 * It is removed when the session ends regardless of workspace_autoclean_days,
 * and together with the session dir by doRemove for days >= 0.
 * Orphaned siblings (session dir already gone) are cleaned up by the sweep.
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
import { SYNC_DIR, pathKey, syncRecordPath } from "./workspace.js";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/**
 * Grace period for the startup sweep with `days=0`: dirs whose marker is newer
 * than this are kept so a restarted proxy does not destroy work a dial client
 * is about to reconnect to.  README workspace_autoclean_days section explains
 * this in user-facing terms.
 */
export const STARTUP_GRACE_MS = 60 * 60 * 1000; // 1 hour

/** With the runner's default, a sweep deletes only this soon after carrier's last list. */
export const KEEP_LIST_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** A name with a UUID in it (dashes optional), as carrier's run ids have. */
const RUN_DIR = /(?:^|[^0-9a-f])[0-9a-f]{8}-?(?:[0-9a-f]{4}-?){3}[0-9a-f]{12}(?:$|[^0-9a-f])/i;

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

export type RemoveResult =
  | { removed: true }
  | { removed: false; reason: "disabled" | "in use" | "absent" | "not a directory" | "error" };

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
  private readonly removals = new Map<string, Promise<RemoveResult>>();
  readonly root: string;
  /** Directory names carrier's unfinished runs need, from its last list. */
  private kept = new Set<string>();
  /** When that list came; null before the first one. */
  private keptAt: number | null = null;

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
    /** `days` is the runner's default, not the owner's choice: see above. */
    private byDefault = false,
  ) {
    this.root = resolve(root);
  }

  get enabled(): boolean {
    return this.days >= 0;
  }

  /** Sweep now and then every hour (with -1 only orphaned `.tmp-*` dirs are swept). */
  start(): void {
    if (this.timer) return;
    if (this.byDefault) {
      this.log.info(
        `workspace clean-up is on by default: directories of runs that ended are deleted, at the latest ${this.days} days after their last use; ` +
          "set workspace_autoclean_days in config.yaml to change this (-1 keeps everything)",
        { root: this.root, days: this.days },
      );
    }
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
   * Also removes the .tmp-<name> sibling (TMPDIR) always, even with days=-1.
   * All day=0 removals are registered synchronously (before any await) so close() drains them.
   */
  async sessionEnded(names: Iterable<string>): Promise<void> {
    const live = this.live();
    const ps: Array<Promise<RemoveResult>> = [];
    for (const name of names) {
      if (live.has(name)) continue;
      if (!this.enabled) {
        // days=-1: session dirs are never deleted, but do clean up the .tmp-<name>
        // sibling (per-session TMPDIR) so scratch dirs don't accumulate.
        ps.push(this.cleanupTmpSibling(name));
        continue;
      }
      if (this.days === 0) {
        // removeName also removes the sibling; register synchronously for close().
        ps.push(this.removeName(name, "session ended"));
      } else {
        // Record end of session in marker; sweep uses mtime for age.
        // Also clean up the sibling so it doesn't outlive the session.
        ps.push(this.cleanupTmpSibling(name));
        await this.touchMarker(name);
      }
    }
    await Promise.all(ps);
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
   * Carrier's list of directories its unfinished runs need, replacing the one
   * before. Paths outside `workspace_root` are ignored. Returns how many lie in it.
   */
  async keep(dirs: string[]): Promise<number> {
    const names = new Set(dirs.map((dir) => sessionDirName(this.root, dir)).filter((name) => name !== null));
    this.kept = names;
    this.keptAt = this.now();
    if (this.enabled) for (const name of names) await this.touchMarker(name);
    return names.size;
  }

  /** Whether a sweep may delete `name` once its time is up. */
  private mayAgeOut(name: string): boolean {
    if (this.kept.has(name)) return false;
    if (!this.byDefault) return true;
    return RUN_DIR.test(name) && this.keptAt !== null && this.now() - this.keptAt <= KEEP_LIST_MAX_AGE_MS;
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

    const live = this.live();
    const maxAge = this.days * DAY_MS;

    // With -1 session dirs are never aged out; only the orphan .tmp-* pass below runs.
    for (const e of this.enabled ? entries : []) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const name = this.caseFold(e.name);

      if (live.has(name) || this.kept.has(name)) {
        // Refresh the activity marker so directories in use never age out.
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
        await this.sweepName(name, "no session");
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

      await this.sweepName(name, `not used for ${this.days} days`);
    }

    // Clean up orphan .tmp-<name> sibling dirs (per-session TMPDIR) whose
    // session dir is gone and whose name is not live.  Run under the per-name
    // lock so this never races with a concurrent useDir + awaitRemoval.
    for (const e of entries) {
      if (!e.isDirectory() || !e.name.startsWith(".tmp-")) continue;
      const sessionName = this.caseFold(e.name.slice(5)); // strip ".tmp-"
      if (!sessionName || sessionName.startsWith(".")) continue;
      if (live.has(sessionName)) continue; // session still live
      await this.serialise(sessionName, async (): Promise<RemoveResult> => {
        // Fresh live check under the lock.
        if (this.live().has(this.caseFold(sessionName))) return { removed: false, reason: "in use" };
        // Skip if session dir came back (e.g. a new session started with the same name).
        try { await lstat(join(this.root, sessionName)); return { removed: false, reason: "absent" }; } catch { /* still gone */ }
        try {
          await this.removeFn(join(this.root, e.name), { recursive: true, force: true });
          return { removed: true };
        } catch (err) {
          this.log.warn("could not remove orphan .tmp sibling", { dir: e.name, err: String(err) });
          return { removed: false, reason: "error" };
        }
      });
    }

    // Prune orphaned markers whose session directory no longer exists.
    // This keeps .acp-janitor/ from growing unboundedly.
    if (!this.enabled) return;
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
   * Liveness (the live set, re-checked under the per-name lock) is the only
   * guard: the caller removes right after its run ended, when the activity
   * marker was just touched, so marker age is deliberately not consulted.
   *
   * Security note: this method is called by the authenticated dial client
   * (carrier) via `_proxy/remove_workspace` and trusts that the caller knows
   * the run ended.  The hourly sweep is what checks marker age.
   *
   * Resolves `{removed: false, reason}` with reason `disabled`, `in use`,
   * `absent`, `not a directory` or `error`; throws for an invalid path or a symlink.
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
    this.kept.delete(name); // carrier says the run is over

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

    return await this.removeName(name, "requested");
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
  private serialise(name: string, fn: () => Promise<RemoveResult>): Promise<RemoveResult> {
    const key = this.caseFold(name);
    const prev = this.removals.get(key) ?? Promise.resolve<RemoveResult>({ removed: false, reason: "absent" });
    const next = prev.then(() => fn(), () => fn());
    this.removals.set(key, next);
    void next.finally(() => {
      if (this.removals.get(key) === next) this.removals.delete(key);
    }).catch(() => {});
    return next;
  }

  /**
   * Remove the .tmp-<name> sibling (per-session TMPDIR) under the per-name lock.
   * Always runs regardless of `days`; best-effort.
   */
  private cleanupTmpSibling(name: string): Promise<RemoveResult> {
    return this.serialise(name, async (): Promise<RemoveResult> => {
      if (this.live().has(this.caseFold(name))) return { removed: false, reason: "in use" };
      const tmpSibling = join(this.root, `.tmp-${name}`);
      try {
        const tst = await lstat(tmpSibling);
        if (tst.isSymbolicLink() || !tst.isDirectory()) return { removed: false, reason: "not a directory" };
        await this.removeFn(tmpSibling, { recursive: true, force: true });
        return { removed: true };
      } catch {
        return { removed: false, reason: "absent" };
      }
    });
  }

  /**
   * Remove one session directory by name; returns a RemoveResult.
   * Always called through serialise() for the per-name lock.
   *
   * Under the lock:
   *   1. Fresh liveness check (catches connections that called useDir+sessionDirs.add
   *      after the caller's snapshot but before the lock was acquired).
   *   2. lstat the dir: absent → clean up orphaned marker/sync record;
   *      symlink or non-dir → log warning, return "not a directory".
   *   3. rm -rf.
   *   4. rm -rf the .tmp-<name> sibling (best effort, lstat-checked).
   *   5. Remove marker + sync record.
   *
   * Connections that call useDir before the lock is acquired will show up as
   * live in step 1 and the removal is aborted.  Connections that arrive after
   * step 1 but before the rm completes call awaitRemoval(), which blocks until
   * this promise settles, then proceed with mkdirSync on a now-absent dir.
   */
  private removeName(name: string, reason: string): Promise<RemoveResult> {
    return this.serialise(name, () => this.doRemove(name, reason));
  }

  /** removeName for a sweep: asks again under the lock whether the directory may go. */
  private sweepName(name: string, reason: string): Promise<RemoveResult> {
    return this.serialise(name, () =>
      this.mayAgeOut(name) ? this.doRemove(name, reason) : Promise.resolve<RemoveResult>({ removed: false, reason: "in use" }),
    );
  }

  private async doRemove(name: string, reason: string): Promise<RemoveResult> {
    // Fresh liveness check under the lock.
    if (this.live().has(this.caseFold(name))) return { removed: false, reason: "in use" };

    const dir = join(this.root, name);
    let st;
    try {
      st = await lstat(dir);
    } catch {
      // Dir is already absent (deleted externally, or previous removal succeeded).
      // Still clean up any orphaned marker and sync record.
      await this.removeSyncRecord(name);
      await rm(this.markerFile(this.caseFold(name)), { force: true }).catch(() => {});
      return { removed: false, reason: "absent" };
    }

    // Refuse symlinks and non-directories; never follow or delete targets.
    if (st.isSymbolicLink() || !st.isDirectory()) {
      this.log.warn("workspace: skipping non-directory entry", { dir, type: st.isSymbolicLink() ? "symlink" : "file" });
      return { removed: false, reason: "not a directory" };
    }

    try {
      await this.removeFn(dir, { recursive: true, force: true });
      this.log.info("workspace removed", { dir, reason });
    } catch (err) {
      this.log.warn("could not remove workspace", { dir, reason, err: String(err) });
      return { removed: false, reason: "error" };
    }

    // Also remove the .tmp-<name> sibling (per-session TMPDIR).
    const tmpSibling = join(this.root, `.tmp-${name}`);
    try {
      const tst = await lstat(tmpSibling);
      if (tst.isSymbolicLink() || !tst.isDirectory()) {
        this.log.warn("workspace: skipping non-directory .tmp sibling", { dir: tmpSibling });
      } else {
        await this.removeFn(tmpSibling, { recursive: true, force: true }).catch((err) => {
          this.log.warn("could not remove .tmp sibling", { dir: tmpSibling, err: String(err) });
        });
      }
    } catch {
      // .tmp-<name> sibling does not exist; nothing to do.
    }

    await this.removeSyncRecord(name);
    await rm(this.markerFile(this.caseFold(name)), { force: true }).catch(() => {});
    return { removed: true };
  }

  /**
   * Remove the sync record for `name`.  The record file name is derived from the
   * resolved (win32: lower-cased) path, so every spelling of the dir finds it.
   */
  private async removeSyncRecord(name: string): Promise<void> {
    const file = syncRecordPath({ dir: join(this.root, name), root: this.root });
    if (!file || pathKey(join(file, "..")) !== pathKey(join(this.root, SYNC_DIR))) return;
    await rm(file, { force: true }).catch(() => {});
  }
}
