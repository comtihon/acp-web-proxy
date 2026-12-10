/**
 * The version and commit of this build, from dist/build-info.json (written by
 * scripts/stamp.mjs at build time). npm builds a git dependency from a
 * tarball without .git, so for those the commit comes from the hidden
 * lockfile npm leaves next to the package (node_modules/.package-lock.json),
 * which records the commit it resolved. Running from source (tests) there is
 * no stamp: the version comes from package.json and the commit is unknown.
 */

import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface BuildInfo {
  version: string;
  /** Full 40-character git commit, or "" when the build could not tell. */
  commit: string;
}

const SHA = /^[0-9a-f]{40}$/;

/** The commit npm resolved for the package whose dist/ is `dir`, from npm's hidden lockfile. */
export function npmResolvedCommit(dir: string): string {
  const pkgDir = dirname(dir);
  const modules = dirname(pkgDir);
  if (basename(modules) !== "node_modules") return "";
  try {
    const lock = JSON.parse(readFileSync(join(modules, ".package-lock.json"), "utf8")) as { packages?: Record<string, { resolved?: string }> };
    const entry = lock.packages?.[`node_modules/${basename(pkgDir)}`];
    const m = /#([0-9a-f]{40})$/.exec(entry?.resolved ?? "");
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

/** Build info of the build whose dist/ directory is `dir`. */
export function readBuildInfo(dir: string): BuildInfo | null {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "build-info.json"), "utf8")) as Partial<BuildInfo>;
    if (typeof raw.version !== "string") return null;
    const stamped = typeof raw.commit === "string" && SHA.test(raw.commit) ? raw.commit : "";
    return { version: raw.version, commit: stamped || npmResolvedCommit(dir) };
  } catch {
    return null;
  }
}

function load(): BuildInfo {
  const here = dirname(fileURLToPath(import.meta.url));
  const stamped = readBuildInfo(here);
  if (stamped) return stamped;
  try {
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { version?: string };
    return { version: pkg.version ?? "0.0.0", commit: "" };
  } catch {
    return { version: "0.0.0", commit: "" };
  }
}

export const BUILD: BuildInfo = load();
