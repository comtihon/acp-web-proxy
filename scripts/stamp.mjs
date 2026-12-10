// Writes dist/build-info.json: the package version and the exact commit this
// build came from. A runner reports both to carrier, and the updater checks a
// freshly installed version against the commit carrier asked for.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
let commit = process.env.ACP_WEB_PROXY_COMMIT || "";
if (!commit) {
  try {
    commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    commit = "";
  }
}
if (!/^[0-9a-f]{40}$/.test(commit)) commit = "";
mkdirSync(join(root, "dist"), { recursive: true });
writeFileSync(join(root, "dist", "build-info.json"), JSON.stringify({ version, commit }, null, 2) + "\n");
