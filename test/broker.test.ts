import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import type { webcrypto } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BrokerForwarder,
  DeviceKey,
  DeviceProofIdentity,
  PodTokenIdentity,
  closeBrokerForwarders,
  isBrokerUrl,
  jwkThumbprint,
} from "../src/broker.js";
import { normalizeConfig } from "../src/config.js";
import { pollEnrollment, registerDeviceKey, RUNNERS_PATH } from "../src/enroll.js";
import { silentLogger } from "../src/log.js";

const VERIFIER = resolve(__dirname, "fixtures/carrier_proof.py");
const python = spawnSync("python3", ["-c", "import jwt, cryptography"]).status === 0;
// The full CI tier sets ACP_PROXY_REQUIRE_PYTHON=1: there a missing verifier
// fails the run instead of silently skipping the cross-check against carrier.
if (!python && process.env.ACP_PROXY_REQUIRE_PYTHON === "1") {
  throw new Error("ACP_PROXY_REQUIRE_PYTHON=1 but python3 with PyJWT and cryptography is not available");
}

/** Verify proofs with carrier's own verification code (Python, PyJWT). */
function carrierVerify(cases: Array<Record<string, unknown>>): Array<{ ok: boolean; thumbprint?: string; error?: string }> {
  const r = spawnSync("python3", ["-I", VERIFIER], { input: JSON.stringify(cases), encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

const tmp = () => mkdtempSync(join(tmpdir(), "acpwp-broker-"));
const b64json = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString());

let closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  await closeBrokerForwarders();
});

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A fake carrier: records requests; /…/sse streams two events. */
async function fakeCarrier() {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      if (req.url!.endsWith("/sse")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: one\n\n");
        setTimeout(() => res.end("data: two\n\n"), 20);
        return;
      }
      res.writeHead(201, { "content-type": "application/json", "x-upstream": "yes" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => new Promise<void>((r) => server.close(() => r())));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { seen, origin };
}

describe("device key", () => {
  it("is created once, owner-only, and reloads to the same key", () => {
    const file = join(tmp(), "sub", "device-key.json");
    const a = DeviceKey.loadOrCreate(file);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const b = DeviceKey.loadOrCreate(file);
    expect(b.thumbprint).toBe(a.thumbprint);
    expect(a.publicJwk).toEqual({ kty: "EC", crv: "P-256", x: expect.any(String), y: expect.any(String) });
    expect(JSON.parse(readFileSync(file, "utf8")).d).toEqual(expect.any(String));
  });

  it("computes the RFC 7638 thumbprint (RFC 7638 §3.1 style canonical JSON)", () => {
    const jwk = { kty: "EC" as const, crv: "P-256" as const, x: "abc", y: "def" };
    const expected = createHash("sha256").update('{"crv":"P-256","kty":"EC","x":"abc","y":"def"}').digest("base64url");
    expect(jwkThumbprint(jwk)).toBe(expected);
  });

  it("signs a DPoP-style proof with the claims carrier checks", () => {
    const key = DeviceKey.generate();
    const proof = key.proof({ method: "post", url: "https://c.example/mcp/proxy/x?y=1", token: "grant", iat: 1700000000, jti: "j1" });
    const [h, p, s] = proof.split(".");
    expect(b64json(h)).toEqual({ typ: "carrier-proof+jwt", alg: "ES256", jwk: key.publicJwk });
    expect(b64json(p)).toEqual({
      htm: "POST",
      htu: "https://c.example/mcp/proxy/x",
      iat: 1700000000,
      jti: "j1",
      ath: createHash("sha256").update("grant").digest("base64url"),
    });
    expect(Buffer.from(s, "base64url").length).toBe(64);
  });

  it.skipIf(!python)("produces proofs carrier's verifier accepts, and only for what they were signed for", () => {
    const key = DeviceKey.generate();
    const other = DeviceKey.generate();
    const url = "https://carrier.example/mcp/proxy/jira";
    const now = Math.floor(Date.now() / 1000);
    const ok = key.proof({ method: "POST", url, token: "grant-1" });
    const base = { token: "grant-1", thumbprints: [key.thumbprint], method: "POST", url, max_age: 300 };
    const results = carrierVerify([
      { ...base, proof: ok },
      { ...base, proof: ok }, // replay
      { ...base, proof: key.proof({ method: "POST", url, token: "grant-1" }), url: `${url}?session=1` },
      { ...base, proof: key.proof({ method: "GET", url, token: "grant-1" }) },
      { ...base, proof: key.proof({ method: "POST", url: "https://carrier.example/mcp/proxy/other", token: "grant-1" }) },
      { ...base, proof: key.proof({ method: "POST", url, token: "grant-2" }) },
      { ...base, proof: other.proof({ method: "POST", url, token: "grant-1" }) },
      { ...base, proof: key.proof({ method: "POST", url, token: "grant-1", iat: now - 3600 }) },
    ]);
    expect(results[0]).toEqual({ ok: true, thumbprint: key.thumbprint });
    expect(results[1]).toMatchObject({ ok: false, error: "proof replayed" });
    expect(results[2]).toMatchObject({ ok: true });
    expect(results[3]).toMatchObject({ ok: false, error: "proof is for another method" });
    expect(results[4]).toMatchObject({ ok: false, error: "proof is for another URL" });
    expect(results[5]).toMatchObject({ ok: false, error: "proof is for another grant" });
    expect(results[6]).toMatchObject({ ok: false, error: "proof key is not the one this grant is bound to" });
    expect(results[7]).toMatchObject({ ok: false, error: "stale proof" });
  });
});

describe("broker forwarder", () => {
  it("recognises carrier broker URLs only", () => {
    expect(isBrokerUrl("https://c.example/mcp/proxy/jira")).toBe(true);
    expect(isBrokerUrl("http://svc:8000/llm-proxy/anthropic")).toBe(true);
    expect(isBrokerUrl("https://c.example/mcp/brain")).toBe(true);
    expect(isBrokerUrl("https://c.example/mcp/brain/")).toBe(true);
    expect(isBrokerUrl("https://c.example/mcp/brainstorm")).toBe(false);
    expect(isBrokerUrl("https://c.example/api/v1/mcp/datasources")).toBe(false);
    expect(isBrokerUrl("https://c.example/mcp/datasources")).toBe(true);
    expect(isBrokerUrl("https://c.example/mcp/datasources/")).toBe(true);
    expect(isBrokerUrl("https://c.example/mcp/datasourcesx")).toBe(false);
    expect(isBrokerUrl("https://c.example/evil/mcp/datasources/")).toBe(false);
    expect(isBrokerUrl("file:///mcp/proxy/x")).toBe(false);
    expect(isBrokerUrl(42)).toBe(false);
  });

  it("pod: sends the token file's current content on every request", async () => {
    const carrier = await fakeCarrier();
    const file = join(tmp(), "token");
    writeFileSync(file, "token-1\n");
    const fwd = new BrokerForwarder(new PodTokenIdentity(file), silentLogger);
    await fwd.start();
    closers.push(() => fwd.close());
    const local = fwd.localUrl(`${carrier.origin}/mcp/proxy/jira?x=1`)!;
    expect(local).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);

    const r1 = await fetch(local, { method: "POST", headers: { authorization: "Bearer g", "x-carrier-agent-token": "forged" }, body: "{}" });
    expect(r1.status).toBe(201);
    expect(r1.headers.get("x-upstream")).toBe("yes");
    writeFileSync(file, "token-2\n"); // kubelet rotation
    await fetch(local, { method: "POST", headers: { authorization: "Bearer g" }, body: "{}" });

    expect(carrier.seen.map((s) => s.url)).toEqual(["/mcp/proxy/jira?x=1", "/mcp/proxy/jira?x=1"]);
    expect(carrier.seen.map((s) => s.headers["x-carrier-agent-token"])).toEqual(["token-1", "token-2"]);
    expect(carrier.seen[0].headers.authorization).toBe("Bearer g");
    expect(carrier.seen[0].body).toBe("{}");
  });

  it("streams responses (SSE) through", async () => {
    const carrier = await fakeCarrier();
    const file = join(tmp(), "token");
    writeFileSync(file, "t");
    const fwd = new BrokerForwarder(new PodTokenIdentity(file), silentLogger);
    await fwd.start();
    closers.push(() => fwd.close());
    const res = await fetch(fwd.localUrl(`${carrier.origin}/llm-proxy/anthropic/sse`)!);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(await res.text()).toBe("data: one\n\ndata: two\n\n");
  });

  it("refuses paths that are not broker paths, unknown origins and a wrong secret", async () => {
    const carrier = await fakeCarrier();
    const fwd = new BrokerForwarder(new PodTokenIdentity(join(tmp(), "none")), silentLogger);
    await fwd.start();
    closers.push(() => fwd.close());
    const local = new URL(fwd.localUrl(`${carrier.origin}/mcp/proxy/a`)!);
    const [, secret] = local.pathname.split("/");
    const at = (path: string) => fetch(`${local.origin}${path}`).then((r) => r.status);
    expect(await at(`/${secret}/0/api/v1/acp/runners/self`)).toBe(404);
    expect(await at(`/${secret}/7/mcp/proxy/a`)).toBe(404);
    expect(await at(`/wrong/0/mcp/proxy/a`)).toBe(404);
    expect(await at(`/${secret}/0/mcp/proxy/a`)).toBe(201);
    // no token file: forwarded without the header
    expect(carrier.seen[0].headers["x-carrier-agent-token"]).toBeUndefined();
  });

  it.skipIf(!python)("runner: signs each request with a proof carrier accepts for the grant it carries", async () => {
    const carrier = await fakeCarrier();
    const key = DeviceKey.generate();
    const fwd = new BrokerForwarder(new DeviceProofIdentity(key), silentLogger);
    await fwd.start();
    closers.push(() => fwd.close());
    await fetch(fwd.localUrl(`${carrier.origin}/mcp/proxy/jira`)!, { method: "POST", headers: { authorization: "Bearer grant-a" }, body: "{}" });
    await fetch(fwd.localUrl(`${carrier.origin}/llm-proxy/anthropic`)! + "/v1/messages?beta=true", { method: "POST", headers: { "x-api-key": "grant-b" }, body: "{}" });
    await fetch(fwd.localUrl(`${carrier.origin}/mcp/proxy/jira`)!); // no grant: no proof
    await fetch(fwd.localUrl(`${carrier.origin}/mcp/brain`)!, { method: "POST", headers: { authorization: "Bearer brg1.grant-c" }, body: "{}" });
    await fetch(fwd.localUrl(`${carrier.origin}/mcp/datasources/`)!, { method: "POST", headers: { authorization: "Bearer dsg1.grant-d" }, body: "{}" });
    expect(carrier.seen[2].headers["x-carrier-proof"]).toBeUndefined();
    expect(carrier.seen[3].url).toBe("/mcp/brain");
    const results = carrierVerify([
      { proof: carrier.seen[0].headers["x-carrier-proof"], token: "grant-a", thumbprints: [key.thumbprint], method: "POST", url: `${carrier.origin}/mcp/proxy/jira` },
      { proof: carrier.seen[1].headers["x-carrier-proof"], token: "grant-b", thumbprints: [key.thumbprint], method: "POST", url: `${carrier.origin}/llm-proxy/anthropic/v1/messages?beta=true` },
      { proof: carrier.seen[3].headers["x-carrier-proof"], token: "brg1.grant-c", thumbprints: [key.thumbprint], method: "POST", url: `${carrier.origin}/mcp/brain` },
      { proof: carrier.seen[4].headers["x-carrier-proof"], token: "dsg1.grant-d", thumbprints: [key.thumbprint], method: "POST", url: `${carrier.origin}/mcp/datasources/` },
    ]);
    expect(carrier.seen[4].url).toBe("/mcp/datasources/");
    expect(results).toEqual([
      { ok: true, thumbprint: key.thumbprint }, { ok: true, thumbprint: key.thumbprint }, { ok: true, thumbprint: key.thumbprint },
      { ok: true, thumbprint: key.thumbprint },
    ]);
  });

  it("rewrites broker URLs in session/new params and leaves the rest alone", async () => {
    const fwd = new BrokerForwarder(new PodTokenIdentity("/nonexistent"), silentLogger);
    await fwd.start();
    closers.push(() => fwd.close());
    const params = {
      cwd: "/w",
      mcpServers: [
        { type: "http", name: "jira", url: "https://c.example/mcp/proxy/jira", headers: [{ name: "Authorization", value: "Bearer g" }] },
        { type: "http", name: "datasources", url: "https://c.example/api/v1/mcp/datasources", headers: [] },
        { name: "local", command: "x", args: [], env: [] },
        { type: "http", name: "brain", url: "https://c.example/mcp/brain", headers: [{ name: "Authorization", value: "Bearer b" }] },
      ],
      _meta: {
        systemPrompt: "keep",
        carrier: {
          credentials: { ANTHROPIC_BASE_URL: "https://c.example/llm-proxy/anthropic", ANTHROPIC_API_KEY: "g" },
          extra: { llm_base_url: "https://c.example/llm-proxy/openrouter", llm_provider: "openrouter" },
          mcp_servers: [{ name: "jira", url: "https://c.example/mcp/proxy/jira", api_key: "g" }],
        },
      },
    };
    const out = fwd.rewriteSessionParams(params) as any;
    expect(out.mcpServers[0].url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[^/]+\/0\/mcp\/proxy\/jira$/);
    expect(out.mcpServers[0].headers).toEqual(params.mcpServers[0].headers);
    expect(out.mcpServers[1]).toEqual(params.mcpServers[1]);
    expect(out.mcpServers[2]).toEqual(params.mcpServers[2]);
    expect(out.mcpServers[3].url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[^/]+\/0\/mcp\/brain$/);
    expect(out.mcpServers[3].headers).toEqual(params.mcpServers[3].headers);
    expect(out._meta.carrier.credentials.ANTHROPIC_BASE_URL).toMatch(/\/0\/llm-proxy\/anthropic$/);
    expect(out._meta.carrier.credentials.ANTHROPIC_API_KEY).toBe("g");
    expect(out._meta.carrier.mcp_servers[0].url).toBe(out.mcpServers[0].url);
    expect(out._meta.carrier.extra.llm_base_url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[^/]+\/0\/llm-proxy\/openrouter$/);
    expect(out._meta.carrier.extra.llm_provider).toBe("openrouter");
    expect(out._meta.systemPrompt).toBe("keep");
    expect(fwd.rewriteSessionParams({ cwd: "/w", mcpServers: [] })).toBeNull();
    // A provider's own address is not carrier's to forward.
    const direct = { _meta: { carrier: { extra: { llm_base_url: "https://openrouter.ai/api/v1" } } } };
    expect(fwd.rewriteSessionParams(direct)).toBeNull();
  });
});

describe("config", () => {
  it("broker is off unless a file is named; env: references may resolve to empty", () => {
    const agents = { a: { command: ["x"] } };
    expect(normalizeConfig({ listen: null, dial: { url: "ws://x", runner_id: "r" }, agents }).broker).toBeNull();
    expect(normalizeConfig({ listen: null, dial: { url: "ws://x", runner_id: "r" }, agents, broker: { agent_token_file: "env:NOPE_UNSET" } }, {}).broker).toBeNull();
    expect(normalizeConfig({ listen: null, dial: { url: "ws://x", runner_id: "r" }, agents, broker: { agent_token_file: "env:T" } }, { T: "/var/run/t" }).broker).toEqual({
      agent_token_file: "/var/run/t",
      device_key_file: undefined,
    });
    expect(() => normalizeConfig({ listen: null, dial: { url: "ws://x", runner_id: "r" }, agents, broker: { agent_token_file: "a", device_key_file: "b" } })).toThrow(/not both/);
  });
});

describe("device key registration", () => {
  async function fakeRunnersApi(status: number, reply: Record<string, unknown> = {}) {
    const seen: Seen[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(reply));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    return { seen, api: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  }

  it("PUTs the public key with a proof over the runner credential", async () => {
    const key = DeviceKey.generate();
    const c = await fakeRunnersApi(200, { runner_id: "rnr-1", device_key_thumbprint: key.thumbprint });
    const r = await registerDeviceKey(c.api, "rnr-1.secret", key);
    expect(r).toEqual({ status: "registered", thumbprint: key.thumbprint });
    const req = c.seen[0];
    expect(req.method).toBe("PUT");
    expect(req.url).toBe(`${RUNNERS_PATH}/self/device-key`);
    expect(req.headers.authorization).toBe("Bearer rnr-1.secret");
    expect(JSON.parse(req.body)).toEqual({ device_key: key.publicJwk });
    expect(JSON.parse(req.body).device_key.d).toBeUndefined();
    if (python) {
      const [v] = carrierVerify([{
        proof: req.headers["x-carrier-proof"], token: "rnr-1.secret", thumbprints: [key.thumbprint],
        method: "PUT", url: `${c.api}${RUNNERS_PATH}/self/device-key`,
      }]);
      expect(v).toEqual({ ok: true, thumbprint: key.thumbprint });
    }
  });

  it("reports an older carrier and a key conflict", async () => {
    const key = DeviceKey.generate();
    expect(await registerDeviceKey((await fakeRunnersApi(404)).api, "t", key)).toEqual({ status: "unsupported" });
    expect(await registerDeviceKey((await fakeRunnersApi(403, { detail: "replacing the device key needs a proof" })).api, "t", key)).toMatchObject({ status: "conflict" });
  });
});

describe("enrollment poll proof", () => {
  async function fakePoll() {
    const seen: Seen[] = [];
    const server = http.createServer((req, res) => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: "" });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "pending" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const api = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const e = { carrier_url: api, enrollment_id: "enr 1", poll_token: "poll-token-dummy", code: "123456", expires_at: "2030-01-01T00:00:00Z", interval_s: 5, approve_url: null };
    return { seen, api, e };
  }

  it("signs the poll with the device key, bound to the poll token and the poll URL", async () => {
    const key = DeviceKey.generate();
    const { seen, api, e } = await fakePoll();
    expect(await pollEnrollment(e, fetch, key)).toEqual({ status: "pending" });
    const req = seen[0];
    expect(req.method).toBe("GET");
    expect(req.headers.authorization).toBe("Bearer poll-token-dummy");
    const proof = String(req.headers["x-carrier-proof"]);
    const [h, c, sig] = proof.split(".");
    const header = b64json(h) as { typ: string; alg: string; jwk: webcrypto.JsonWebKey };
    expect(header).toEqual({ typ: "carrier-proof+jwt", alg: "ES256", jwk: key.publicJwk });
    const claims = b64json(c) as { htm: string; htu: string; iat: number; jti: unknown; ath: string };
    const url = `${api}${RUNNERS_PATH}/enrollments/enr%201/poll`;
    expect(`${api}${req.url}`).toBe(url);
    expect(claims).toMatchObject({ htm: "GET", htu: url, ath: createHash("sha256").update("poll-token-dummy").digest("base64url") });
    expect(typeof claims.jti).toBe("string");
    expect(Math.abs(claims.iat - Date.now() / 1000)).toBeLessThan(60);
    const pub = createPublicKey({ key: header.jwk, format: "jwk" });
    expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"))).toBe(true);
    if (python) {
      const [v] = carrierVerify([{ proof, token: "poll-token-dummy", thumbprints: [key.thumbprint], method: "GET", url }]);
      expect(v).toEqual({ ok: true, thumbprint: key.thumbprint });
    }
  });

  it("polls without a proof when no device key is given", async () => {
    const { seen, e } = await fakePoll();
    expect(await pollEnrollment(e)).toEqual({ status: "pending" });
    expect(seen[0].headers.authorization).toBe("Bearer poll-token-dummy");
    expect(seen[0].headers["x-carrier-proof"]).toBeUndefined();
  });
});

describe("proxy integration", () => {
  it.each(["session/new", "session/load", "session/resume", "session/fork"])("hands the agent forwarder URLs in %s when broker identity is configured", async (method) => {
    const { startServer } = await import("../src/server.js");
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
      agents: { fake: { command: [process.execPath, resolve(__dirname, "fixtures/fake-agent.mjs")] } },
    });
    const h = await startServer(cfg, silentLogger);
    closers.push(() => h.close());
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}/acp`, { headers: { authorization: "Bearer t" } });
    closers.push(() => ws.close());
    const frames: any[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once("open", r));
    const call = async (id: number, method: string, params: unknown) => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      const end = Date.now() + 5000;
      while (!frames.find((f) => f.id === id)) {
        if (Date.now() > end) throw new Error("timeout");
        await new Promise((r) => setTimeout(r, 20));
      }
      return frames.find((f) => f.id === id);
    };
    await call(1, "initialize", {});
    const created = await call(2, method, {
      cwd: dir,
      mcpServers: [{ type: "http", name: "jira", url: `${carrier.origin}/mcp/proxy/jira`, headers: [] }],
      _meta: { carrier: { credentials: { ANTHROPIC_BASE_URL: `${carrier.origin}/llm-proxy/anthropic` } } },
    });
    const [url] = created.result._meta.mcpUrls;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/.+\/mcp\/proxy\/jira$/);
    expect(created.result._meta.carrier.credentials.ANTHROPIC_BASE_URL).toMatch(/\/llm-proxy\/anthropic$/);
    await fetch(url, { method: "POST", body: "{}" });
    expect(carrier.seen[0].headers["x-carrier-agent-token"]).toBe("pod-token");
  });
});

describe("runner device key", () => {
  it("registers the key once, then turns request proofs on", async () => {
    const { Home } = await import("../src/home.js");
    const { ensureDeviceKey } = await import("../src/runner.js");
    let puts = 0;
    let thumb = "";
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        puts++;
        const jwk = JSON.parse(body).device_key;
        thumb = jwkThumbprint(jwk);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ device_key_thumbprint: thumb }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const home = new Home(tmp());
    home.ensure();
    const creds = { carrier_url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, runner_id: "r", token: "r.s" };
    home.writeJson(home.credentialsFile, creds, true);
    const spec = await ensureDeviceKey(home, { ...creds }, silentLogger);
    expect(spec).toEqual({ device_key_file: home.deviceKeyFile });
    expect(home.credentials()!.device_key_thumbprint).toBe(thumb);
    expect(await ensureDeviceKey(home, home.credentials()!, silentLogger)).toEqual(spec);
    expect(puts).toBe(1);
  });

  it("keeps proofs off when carrier does not hold the key", async () => {
    const { Home } = await import("../src/home.js");
    const { ensureDeviceKey } = await import("../src/runner.js");
    const server = http.createServer((_req, res) => res.writeHead(404).end());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const home = new Home(tmp());
    home.ensure();
    const creds = { carrier_url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, runner_id: "r", token: "r.s" };
    expect(await ensureDeviceKey(home, creds, silentLogger)).toBeNull();
  });
});
