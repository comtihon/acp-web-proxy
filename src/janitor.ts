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
 *   N>0  delete a directory once its session ended — or it was last
 *        modified — more than N days ago. The end of a session is recorded
 *        as the directory's mtime, so it survives a restart of the proxy.
 *
 * Sweeps run at startup and every hour; a directory that is live is never
 * deleted. Carrier may also remove a directory explicitly when its run
 * ended (`_proxy/remove_workspace` on the control socket); that request is
 * honoured only when clean-up is enabled (not -1), so the machine's owner
 * decides whether anything under `workspace_root` is ever deleted.
 */

import { lstat, readdir, rm, utimes } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Logger } from "./log.js";
import { SYNC_DIR, syncRecordPath } from "./workspace.js";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** The direct child of `root` that `path` is or lies in; null outside `root`, for `root` itself and for dot names. */
export function sessionDirName(root: string, path: string): string | null {
  if (!isAbsolute(path)) return null;
  const rel = relative(resolve(root), resolve(path));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  const first = rel.split(/[\\/]/)[0];
  if (!first || first.startsWith(".")) return null;
  return first;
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
      const when = new Date(this.now());
      try {
        await utimes(join(this.root, name), when, when);
      } catch {
        /* gone already */
      }
    }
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
    const maxAge = this.days * DAY_MS;
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      if (this.live().has(e.name)) continue;
      if (this.days > 0) {
        const modified = await this.lastModified(join(this.root, e.name));
        if (modified === null || this.now() - modified <= maxAge) continue;
      }
      // Checked again right before deleting: a session may have started meanwhile.
      if (this.live().has(e.name)) continue;
      await this.removeName(e.name, this.days === 0 ? "no session" : `older than ${this.days} days`);
    }
  }

  /** The newest mtime of the directory and its direct entries (not followed); null when it is gone. */
  private async lastModified(dir: string): Promise<number | null> {
    let newest: number;
    try {
      newest = (await lstat(dir)).mtimeMs;
    } catch {
      return null;
    }
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return newest;
    }
    for (const name of names) {
      try {
        newest = Math.max(newest, (await lstat(join(dir, name))).mtimeMs);
      } catch {
        /* removed while we looked */
      }
    }
    return newest;
  }

  /**
   * Remove one session directory on request (carrier, when its run ended).
   * `dir` must be a direct child of `workspace_root`; a live one is kept.
   */
  async remove(dir: string): Promise<RemoveResult> {
    if (typeof dir !== "string" || !isAbsolute(dir)) throw new Error("dir must be an absolute path");
    const name = sessionDirName(this.root, dir);
    if (!name || resolve(this.root, name) !== resolve(dir)) {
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
    await this.removeName(name, "requested");
    return { removed: true };
  }

  private async removeName(name: string, reason: string): Promise<void> {
    const dir = join(this.root, name);
    try {
      // rm does not follow a symlink: a link is removed, never its target.
      await rm(dir, { recursive: true, force: true });
      this.log.info("workspace removed", { dir, reason });
    } catch (err) {
      this.log.warn("could not remove workspace", { dir, reason, err: String(err) });
      return;
    }
    await this.removeSyncRecord(name);
  }

  private async removeSyncRecord(name: string): Promise<void> {
    const file = syncRecordPath({ dir: join(this.root, name), root: this.root });
    if (!file || !file.startsWith(join(this.root, SYNC_DIR))) return;
    await rm(file, { force: true }).catch(() => {});
  }
}
