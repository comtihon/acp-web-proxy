/**
 * The version and commit of this build, from dist/build-info.json (written by
 * scripts/stamp.mjs at build time). Running from source (tests) there is no
 * stamp: the version comes from package.json and the commit is unknown.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface BuildInfo {
  version: string;
  /** Full 40-character git commit, or "" when the build could not tell. */
  commit: string;
}

export function readBuildInfo(dir: string): BuildInfo | null {
  try {
    const raw = JSON.parse(readFileSync(join(dir, "build-info.json"), "utf8")) as Partial<BuildInfo>;
    if (typeof raw.version !== "string") return null;
    return { version: raw.version, commit: typeof raw.commit === "string" && /^[0-9a-f]{40}$/.test(raw.commit) ? raw.commit : "" };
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
