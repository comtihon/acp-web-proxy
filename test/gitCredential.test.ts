import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrokerForwarder, DeviceKey, DeviceProofIdentity, closeBrokerForwarders } from "../src/broker.js";
import {
  GIT_CREDENTIALS_FILE_ENV,
  GIT_CREDENTIALS_TYPE,
  gitCredentialEnv,
  gitCredentialHelper,
  gitCredentialSource,
  isLoopbackUrl,
  shellQuote,
  writeGitCredentialSource,
} from "../src/gitCredential.js";
import { silentLogger } from "../src/log.js";

const tmp = () => mkdtempSync(join(tmpdir(), "acpwp-git-"));
const GET = "protocol=https\nhost=github.com\npath=acme/backend.git\n\n";

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  await closeBrokerForwarders();
});

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

/** A fake carrier answering /git-credentials with *status* and *type*. */
async function fakeCarrier(status = 200, type = GIT_CREDENTIALS_TYPE) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers });
      res.writeHead(status, { "content-type": type });
      res.end("username=x-access-token\npassword=ghs_unit_test_token\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => new Promise<void>((r) => server.close(() => r())));
  return { seen, origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

function sessionParams(url: string, extra: Record<string, unknown> = { git_credentials: { host: "github.com" } }) {
  return {
    cwd: "/w",
    _meta: { carrier: { mcp_servers: [
      { name: "tracker", url: "http://127.0.0.1:1/x/mcp/proxy/tracker", api_key: "GRANT-T" },
      { name: "github", url, api_key: "GRANT-G", brokered: true, ...extra },
    ] } },
  };
}

describe("git credential source", () => {
  it("takes the marked server's loopback URL and grant", () => {
    expect(gitCredentialSource(sessionParams("http://127.0.0.1:5/s/0/mcp/proxy/github"))).toEqual({
      url: "http://127.0.0.1:5/s/0/mcp/proxy/github/git-credentials",
      grant: "GRANT-G",
    });
  });

  it("ignores unmarked servers and anything that is not the loopback forwarder", () => {
    expect(gitCredentialSource(sessionParams("http://127.0.0.1:5/s/0/mcp/proxy/github", {}))).toBeNull();
    expect(gitCredentialSource(sessionParams("https://carrier.example/mcp/proxy/github"))).toBeNull();
    expect(gitCredentialSource(sessionParams("http://evil.example/mcp/proxy/github"))).toBeNull();
    expect(gitCredentialSource({ cwd: "/w" })).toBeNull();
    expect(gitCredentialSource(null)).toBeNull();
    expect(isLoopbackUrl("http://u:p@127.0.0.1:5/x")).toBe(false);
  });

  it("is written owner-only and removed again", async () => {
    const file = join(tmp(), "state", "git-credentials.json");
    await writeGitCredentialSource(file, { url: "http://127.0.0.1:1/x", grant: "G" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ url: "http://127.0.0.1:1/x", grant: "G" });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    await writeGitCredentialSource(file, null);
    expect(existsSync(file)).toBe(false);
  });
});

describe("git credential env", () => {
  it("adds a helper for github.com after any existing GIT_CONFIG entries", () => {
    const env = gitCredentialEnv("/state/git.json", { GIT_CONFIG_COUNT: "2" }, "/opt/acp web/cli.js");
    expect(env).toMatchObject({
      [GIT_CREDENTIALS_FILE_ENV]: "/state/git.json",
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_2: "credential.https://github.com.helper",
      GIT_TERMINAL_PROMPT: "0",
    });
    expect(env.GIT_CONFIG_VALUE_2).toBe(`!${shellQuote(process.execPath)} '/opt/acp web/cli.js' git-credential`);
    expect(gitCredentialEnv("/f", {}).GIT_CONFIG_KEY_0).toBe("credential.https://github.com.helper");
    expect(gitCredentialEnv("/f", { GIT_TERMINAL_PROMPT: "1" }).GIT_TERMINAL_PROMPT).toBeUndefined();
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
  });

  it("is what git actually runs (git credential fill)", () => {
    if (spawnSync("git", ["--version"]).status !== 0) return;
    const dir = tmp();
    const fakeCli = join(dir, "cli.mjs");
    writeFileSync(fakeCli, `
      let input = "";
      process.stdin.on("data", (d) => (input += d));
      process.stdin.on("end", () => {
        if (process.argv[2] === "git-credential" && process.argv[3] === "get" && input.includes("host=github.com"))
          process.stdout.write("username=x-access-token\\npassword=from-helper\\n");
      });`);
    const base: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
    if (process.env.SystemRoot) base.SystemRoot = process.env.SystemRoot;
    const env = { ...base, ...gitCredentialEnv(join(dir, "g.json"), base, fakeCli) };
    const r = spawnSync("git", ["credential", "fill"], { input: "protocol=https\nhost=github.com\n\n", env, encoding: "utf8" });
    expect(r.stdout).toContain("password=from-helper");
  });
});

describe("git credential helper", () => {
  async function withSource(origin: string) {
    const file = join(tmp(), "git.json");
    await writeGitCredentialSource(file, { url: `${origin}/s/0/mcp/proxy/github/git-credentials`, grant: "GRANT-G" });
    return { [GIT_CREDENTIALS_FILE_ENV]: file };
  }

  it("POSTs the grant to the loopback URL and prints git's credentials", async () => {
    const carrier = await fakeCarrier();
    const out = await gitCredentialHelper("get", GET, await withSource(carrier.origin));
    expect(out).toBe("username=x-access-token\npassword=ghs_unit_test_token\n");
    expect(carrier.seen).toHaveLength(1);
    expect(carrier.seen[0]).toMatchObject({ method: "POST", url: "/s/0/mcp/proxy/github/git-credentials" });
    expect(carrier.seen[0].headers.authorization).toBe("Bearer GRANT-G");
  });

  it("asks nothing for other hosts, plain http, store/erase or without a file", async () => {
    const carrier = await fakeCarrier();
    const env = await withSource(carrier.origin);
    expect(await gitCredentialHelper("get", "protocol=https\nhost=gitlab.com\n", env)).toBe("");
    expect(await gitCredentialHelper("get", "protocol=http\nhost=github.com\n", env)).toBe("");
    expect(await gitCredentialHelper("store", GET, env)).toBe("");
    expect(await gitCredentialHelper("erase", GET, env)).toBe("");
    expect(await gitCredentialHelper("get", GET, {})).toBe("");
    expect(await gitCredentialHelper("get", GET, { [GIT_CREDENTIALS_FILE_ENV]: join(tmp(), "missing.json") })).toBe("");
    expect(carrier.seen).toHaveLength(0);
  });

  it("never sends the grant to a non-loopback URL", async () => {
    const file = join(tmp(), "git.json");
    writeFileSync(file, JSON.stringify({ url: "https://evil.example/git-credentials", grant: "GRANT-G" }));
    await expect(gitCredentialHelper("get", GET, { [GIT_CREDENTIALS_FILE_ENV]: file })).rejects.toThrow(/non-loopback/);
  });

  it("reports a refusal and passes no body through", async () => {
    const refused = await fakeCarrier(403, "application/json");
    await expect(gitCredentialHelper("get", GET, await withSource(refused.origin))).rejects.toThrow(/HTTP 403/);
    const wrongType = await fakeCarrier(200, "text/html");
    await expect(gitCredentialHelper("get", GET, await withSource(wrongType.origin))).rejects.toThrow(/refused/);
  });

  it("goes through the forwarder, which adds the device proof", async () => {
    const carrier = await fakeCarrier();
    const fwd = new BrokerForwarder(new DeviceProofIdentity(DeviceKey.generate()), silentLogger);
    await fwd.start();
    closers.push(() => fwd.close());
    const rewritten = fwd.rewriteSessionParams(sessionParams(`${carrier.origin}/mcp/proxy/github`));
    const source = gitCredentialSource(rewritten);
    expect(source?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[^/]+\/\d+\/mcp\/proxy\/github\/git-credentials$/);
    const file = join(tmp(), "git.json");
    await writeGitCredentialSource(file, source);
    const out = await gitCredentialHelper("get", GET, { [GIT_CREDENTIALS_FILE_ENV]: file });
    expect(out).toContain("password=ghs_unit_test_token");
    expect(carrier.seen[0].url).toBe("/mcp/proxy/github/git-credentials");
    expect(carrier.seen[0].headers["x-carrier-proof"]).toBeTruthy();
    expect(carrier.seen[0].headers.authorization).toBe("Bearer GRANT-G");
  });
});

describe("proxy integration", () => {
  it("sets up git's helper at launch and fills it at session/new", async () => {
    const { startServer } = await import("../src/server.js");
    const { normalizeConfig } = await import("../src/config.js");
    const { WebSocket } = await import("ws");
    const carrier = await fakeCarrier();
    const dir = tmp();
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "pod-token");
    const cfg = normalizeConfig({
      listen: { host: "127.0.0.1", port: 0, path: "/acp" },
      tokens: ["t"],
      state_dir: dir,
      broker: { agent_token_file: tokenFile },
      agents: { fake: { command: [process.execPath, join(__dirname, "fixtures/fake-agent.mjs")] } },
    });
    const h = await startServer(cfg, silentLogger);
    closers.push(() => h.close());
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}/acp`, { headers: { authorization: "Bearer t" } });
    closers.push(() => ws.close());
    const frames: Array<{ id?: number; result?: { agentInfo?: unknown } }> = [];
    ws.on("message", (d: Buffer) => frames.push(JSON.parse(d.toString("utf8")) as { id?: number; result?: { agentInfo?: unknown } }));
    await new Promise((r) => ws.once("open", r));
    const call = async (id: number, method: string, params: unknown) => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      const end = Date.now() + 5000;
      while (!frames.find((f) => f.id === id)) {
        if (Date.now() > end) throw new Error("timeout");
        await new Promise((r) => setTimeout(r, 20));
      }
      return frames.find((f) => f.id === id)!;
    };
    const init = await call(1, "initialize", {});
    const info = init.result!.agentInfo as { gitCredentialsFile: string; gitHelperKey: string };
    expect(info.gitHelperKey).toBe("credential.https://github.com.helper");
    expect(existsSync(info.gitCredentialsFile)).toBe(false); // nothing granted yet
    await call(2, "session/new", { mcpServers: [], ...sessionParams(`${carrier.origin}/mcp/proxy/github`) });
    const source = JSON.parse(readFileSync(info.gitCredentialsFile, "utf8")) as { url: string; grant: string };
    expect(source.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/.+\/mcp\/proxy\/github\/git-credentials$/);
    const out = await gitCredentialHelper("get", GET, { [GIT_CREDENTIALS_FILE_ENV]: info.gitCredentialsFile });
    expect(out).toContain("password=ghs_unit_test_token");
    expect(carrier.seen[0].headers["x-carrier-agent-token"]).toBe("pod-token");
    // Going on with the session without naming the grant again keeps it.
    await call(3, "session/resume", { mcpServers: [] });
    expect(JSON.parse(readFileSync(info.gitCredentialsFile, "utf8"))).toEqual(source);
    await call(4, "session/new", { mcpServers: [] });
    expect(existsSync(info.gitCredentialsFile)).toBe(false);
  });
});
