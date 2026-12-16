#!/usr/bin/env node
// End-to-end smoke test of a built or installed acp-web-proxy CLI (CI full
// tier, release dry run). Not a vitest file: it drives the real binary as a
// user would.
//
//   node test/smoke.mjs [cli]   cli: path to the installed `acp-web-proxy`
//                               bin, or a .js entry (default dist/cli.js)
//   SMOKE_EXPECT_COMMIT=<sha>   also require `version` to report this commit
//
// --agent splits its command on whitespace, so the fake agent runs as `node`
// from PATH (process.execPath may contain spaces).
//
// Checks: `version` and `--help` work; serve mode with the fake ACP agent
// answers /health, refuses a missing token, relays initialize, session/new and
// a streamed prompt turn over WebSocket, and exits cleanly on SIGTERM.
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(process.argv[2] ?? join(here, "..", "dist", "cli.js"));
const FAKE = join(here, "fixtures", "fake-agent.mjs");
const TOKEN = "smoke-token";
const argv = (args) => (cli.endsWith(".js") ? [process.execPath, [cli, ...args]] : [cli, args]);

function fail(msg) {
  console.error(`smoke: FAIL: ${msg}`);
  process.exit(1);
}

function run(args) {
  const [file, a] = argv(args);
  const r = spawnSync(file, a, { encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0) fail(`${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

async function waitForHealth(port, child) {
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    if (child.exitCode !== null) fail(`server exited early (${child.exitCode})`);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return r.json();
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  fail("server did not answer /health within 15s");
}

function open(port, token) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/acp`, token ? { headers: { authorization: `Bearer ${token}` } } : {});
    ws.once("open", () => res(ws));
    ws.once("unexpected-response", (_req, r) => rej(new Error(`HTTP ${r.statusCode}`)));
    ws.once("error", rej);
  });
}

function session(ws) {
  const frames = [];
  ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
  return {
    frames,
    async call(id, method, params) {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      const end = Date.now() + 10_000;
      for (;;) {
        const r = frames.find((f) => f.id === id && !f.method);
        if (r) return r;
        if (Date.now() > end) fail(`no answer to ${method}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    },
  };
}

// 1. version / help
const version = run(["version"]).trim();
const [ver, commit] = version.split(/\s+/);
if (!/^\d+\.\d+\.\d+/.test(ver ?? "")) fail(`unexpected version output '${version}'`);
const expected = process.env.SMOKE_EXPECT_COMMIT;
if (expected && commit !== expected) fail(`build reports commit '${commit ?? ""}', expected ${expected}`);
if (!run(["--help"]).includes("acp-web-proxy")) fail("--help printed no usage");
console.log(`smoke: version ok (${version})`);

// 2. serve mode with the fake agent
const port = await freePort();
const [file, a] = argv(["--agent", `node ${FAKE}`, "--host", "127.0.0.1", "--port", String(port), "--token", TOKEN]);
const child = spawn(file, a, { stdio: ["ignore", "inherit", "inherit"] });
const killer = setTimeout(() => { child.kill("SIGKILL"); fail("timed out"); }, 60_000);
try {
  const health = await waitForHealth(port, child);
  if (!health.ok || !health.agents?.includes("default")) fail(`unexpected /health ${JSON.stringify(health)}`);

  const refused = await open(port, null).then(() => "opened", (e) => e.message);
  if (!/401/.test(refused)) fail(`connection without a token was not refused (${refused})`);

  const ws = await open(port, TOKEN);
  const s = session(ws);
  const init = await s.call(1, "initialize", { protocolVersion: 1 });
  if (init.result?.agentInfo?.name !== "fake") fail(`initialize: ${JSON.stringify(init)}`);
  const created = await s.call(2, "session/new", { cwd: here, mcpServers: [] });
  if (created.result?.sessionId !== "s1") fail(`session/new: ${JSON.stringify(created)}`);
  const done = await s.call(3, "session/prompt", { sessionId: "s1", prompt: [{ type: "text", text: "chunks=2" }] });
  if (done.result?.stopReason !== "end_turn") fail(`session/prompt: ${JSON.stringify(done)}`);
  const chunks = s.frames.filter((f) => f.method === "session/update").map((f) => f.params.update.content.text);
  if (chunks.join(",") !== "c0,c1") fail(`streamed chunks ${JSON.stringify(chunks)}`);
  ws.close();
  console.log("smoke: ACP turn over WebSocket ok");
} catch (err) {
  child.kill("SIGKILL");
  fail(err instanceof Error ? err.message : String(err));
}

// 3. clean shutdown
const exited = new Promise((r) => child.once("exit", (code, sig) => r({ code, sig })));
child.kill("SIGTERM");
const { code, sig } = await exited;
clearTimeout(killer);
if (code !== 0 && sig !== "SIGTERM") fail(`server exited with ${code ?? sig} on SIGTERM`);
console.log("smoke: passed");
