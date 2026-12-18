/**
 * Read-only git credentials for agents, through carrier's credential broker.
 *
 * Carrier marks a brokered MCP server whose grant may also fetch git
 * credentials with `git_credentials` in `session/new` `_meta.carrier.mcp_servers`
 * (a GitHub App server with `git_read` on, and a step that lists its
 * repositories). The proxy then:
 *
 *   1. at launch, points git's credential helper for https://github.com at
 *      `acp-web-proxy git-credential` via `GIT_CONFIG_COUNT` / `_KEY_n` /
 *      `_VALUE_n` (the agent's own git config is left alone), and names a
 *      per-connection file in `ACP_GIT_CREDENTIALS_FILE`;
 *   2. at `session/new` / `session/load`, writes that file (0600): the
 *      server's *forwarder* URL + `/git-credentials` and its grant;
 *   3. when git asks, the helper POSTs to that loopback URL. The forwarder adds
 *      the machine's identity proof and passes it on to carrier, which answers
 *      with a short-lived, read-only token for the step's repositories.
 *
 * The token goes from carrier straight to git: never into the agent's context,
 * a URL, `.git/config` or a log. The helper only ever sends the grant to the
 * loopback forwarder (http://127.0.0.1), and only for https://github.com.
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const GIT_CREDENTIALS_FILE_ENV = "ACP_GIT_CREDENTIALS_FILE";
export const GIT_CREDENTIALS_FILE = "git-credentials.json";
export const GIT_CREDENTIALS_PATH = "/git-credentials";
export const GIT_CREDENTIALS_TYPE = "application/x-git-credentials";
export const GIT_HOST = "github.com";

const MAX_BODY = 64 * 1024;
const TIMEOUT_MS = 20_000;

export interface GitCredentialSource {
  /** Loopback forwarder URL of carrier's `/mcp/proxy/<server>/git-credentials`. */
  url: string;
  grant: string;
}

/** A forwarder URL: plain HTTP on 127.0.0.1, so the grant never leaves the machine unproven. */
export function isLoopbackUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "http:" && u.hostname === "127.0.0.1" && !u.username && !u.password;
  } catch {
    return false;
  }
}

/**
 * The git credential source in (already forwarder-rewritten) session params:
 * the first carrier MCP server marked `git_credentials` whose URL is the
 * loopback forwarder. Null when there is none.
 */
export function gitCredentialSource(params: unknown): GitCredentialSource | null {
  if (!params || typeof params !== "object") return null;
  const meta = (params as { _meta?: unknown })._meta;
  const carrier = meta && typeof meta === "object" ? (meta as { carrier?: unknown }).carrier : undefined;
  const servers = carrier && typeof carrier === "object" ? (carrier as { mcp_servers?: unknown }).mcp_servers : undefined;
  if (!Array.isArray(servers)) return null;
  for (const s of servers as unknown[]) {
    if (!s || typeof s !== "object") continue;
    const { git_credentials: marker, url, api_key: grant } = s as Record<string, unknown>;
    if (!marker || typeof marker !== "object") continue;
    if (typeof url !== "string" || typeof grant !== "string" || !grant || !isLoopbackUrl(url)) continue;
    const u = new URL(url);
    u.pathname = `${u.pathname.replace(/\/+$/, "")}${GIT_CREDENTIALS_PATH}`;
    return { url: u.toString(), grant };
  }
  return null;
}

/** Write *source* to *file* (0600, atomically), or remove the file when null. */
export async function writeGitCredentialSource(file: string, source: GitCredentialSource | null): Promise<void> {
  if (!source) {
    await rm(file, { force: true });
    return;
  }
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(source), { mode: 0o600 });
  await rename(tmp, file);
}

/** POSIX single quotes, for the `!command` git runs through the shell. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function defaultCli(): string {
  return fileURLToPath(new URL("./cli.js", import.meta.url));
}

/**
 * Env for an agent so that git asks `acp-web-proxy git-credential` for
 * https://github.com credentials. Appends to any `GIT_CONFIG_COUNT` the
 * environment already has; turns off git's terminal prompt (nobody can answer it).
 */
export function gitCredentialEnv(file: string, env: Record<string, string>, cliPath: string = defaultCli()): Record<string, string> {
  const raw = env.GIT_CONFIG_COUNT;
  const n = raw && /^\d+$/.test(raw) ? Number(raw) : 0;
  return {
    [GIT_CREDENTIALS_FILE_ENV]: file,
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: `credential.https://${GIT_HOST}.helper`,
    [`GIT_CONFIG_VALUE_${n}`]: `!${shellQuote(process.execPath)} ${shellQuote(cliPath)} git-credential`,
    ...(env.GIT_TERMINAL_PROMPT === undefined ? { GIT_TERMINAL_PROMPT: "0" } : {}),
  };
}

/** git credential protocol attributes (`key=value` lines). */
export function parseCredentialInput(input: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of input.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).replace(/\r$/, "");
  }
  return out;
}

function readSource(file: string): GitCredentialSource | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const v = JSON.parse(text) as Partial<GitCredentialSource>;
  if (typeof v.url !== "string" || typeof v.grant !== "string" || !v.grant) throw new Error("git credentials file is malformed");
  if (!isLoopbackUrl(v.url)) throw new Error("git credentials file names a non-loopback URL; refusing to send the grant");
  return { url: v.url, grant: v.grant };
}

function post(source: GitCredentialSource): Promise<{ status: number; type: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(source.url, {
      method: "POST",
      headers: { authorization: `Bearer ${source.grant}`, "content-length": "0" },
      timeout: TIMEOUT_MS,
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => {
        body += d;
        if (body.length > MAX_BODY) req.destroy(new Error("git credentials response too large"));
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), body }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("carrier did not answer in time")));
    req.on("error", reject);
    req.end();
  });
}

/**
 * One git credential helper call: *op* is `get`, `store` or `erase`, *input*
 * git's attributes. Returns what to print on stdout ("" = no credentials).
 * Throws with a message for stderr when carrier refuses.
 */
export async function gitCredentialHelper(op: string | undefined, input: string, env: NodeJS.ProcessEnv): Promise<string> {
  if (op !== "get") return "";
  const attrs = parseCredentialInput(input);
  if (attrs.protocol !== "https" || attrs.host !== GIT_HOST) return "";
  const file = env[GIT_CREDENTIALS_FILE_ENV];
  if (!file) return "";
  const source = readSource(file);
  if (!source) return "";
  const res = await post(source);
  if (res.status !== 200 || !res.type.toLowerCase().startsWith(GIT_CREDENTIALS_TYPE)) {
    throw new Error(`carrier refused git credentials (HTTP ${res.status})`);
  }
  const creds = parseCredentialInput(res.body);
  if (!creds.username || !creds.password) throw new Error("carrier sent no git credentials");
  return `username=${creds.username}\npassword=${creds.password}\n`;
}
