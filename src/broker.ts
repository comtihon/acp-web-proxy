/**
 * Caller identity for carrier's credential broker.
 *
 * Carrier hands an agent a grant (a bearer token) plus URLs of its broker —
 * `<base>/mcp/proxy/<server>` for MCP servers and `<base>/llm-proxy/<provider>`
 * as the LLM SDK's base URL. Its shared memory bridge, `<base>/mcp/brain`, and its
 * data sources bridge, `<base>/mcp/datasources`, take a grant too and check the
 * caller the same way. With agent identity on, carrier also wants proof
 * that the request comes from the agent the grant was issued to:
 *
 *   pod     `X-Carrier-Agent-Token: <projected ServiceAccount token>` — the
 *           kubelet rotates the file, so it is read again for every request.
 *   runner  `X-Carrier-Proof: <JWS>` signed with the machine's P-256 device
 *           key, DPoP-style: header {typ: "carrier-proof+jwt", alg: "ES256",
 *           jwk}, claims {htm, htu, iat, jti, ath} with ath = base64url
 *           SHA-256 of the grant.
 *
 * The agent (pi, Claude Code, Codex, …) knows nothing about this. The proxy
 * rewrites broker URLs in `session/new` / `session/load` to a loopback
 * forwarder, which adds the identity header and passes the request on,
 * streaming both ways. Only broker paths are forwarded, and only to origins
 * carrier named in a session; the forwarder's URLs carry a random secret.
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, timingSafeEqual, type KeyObject } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { dirname } from "node:path";
import type { Logger } from "./log.js";

export const AGENT_TOKEN_HEADER = "x-carrier-agent-token";
export const PROOF_HEADER = "x-carrier-proof";
export const PROOF_TYP = "carrier-proof+jwt";
/** Path segments of carrier's broker endpoints. */
export const BROKER_PATH_MARKERS = ["/mcp/proxy/", "/llm-proxy/"];
/** Carrier's shared memory bridge: `<base>/mcp/brain`, with or without a sub-path. */
export const BRAIN_PATH = /\/mcp\/brain(?:\/|$)/;
/** Carrier's data sources bridge: `/mcp/datasources` at the root of carrier's origin, with or without a sub-path. */
export const DATASOURCES_PATH = /^\/mcp\/datasources(?:\/|$)/;

export function b64u(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

export interface PublicJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

/** RFC 7638 thumbprint of an EC public JWK (members in lexicographic order). */
export function jwkThumbprint(jwk: PublicJwk): string {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return b64u(createHash("sha256").update(canonical).digest());
}

/** base64url SHA-256 of a bearer token: the proof's `ath`. */
export function tokenHash(token: string): string {
  return b64u(createHash("sha256").update(token).digest());
}

/** The URL a proof's `htu` names: no query, no fragment. */
export function htuOf(url: string): string {
  const u = new URL(url);
  return `${u.origin}${u.pathname}`;
}

export interface ProofInput {
  method: string;
  url: string;
  /** The bearer token the request carries (the grant, or the runner credential). */
  token: string;
  /** Seconds since the epoch; defaults to now. */
  iat?: number;
  jti?: string;
}

/** The machine's device key: an EC P-256 key pair kept in a 0600 file. */
export class DeviceKey {
  readonly publicJwk: PublicJwk;
  readonly thumbprint: string;

  private constructor(private readonly key: KeyObject) {
    const pub = createPublicKey(key).export({ format: "jwk" }) as { x?: string; y?: string };
    this.publicJwk = { kty: "EC", crv: "P-256", x: String(pub.x), y: String(pub.y) };
    this.thumbprint = jwkThumbprint(this.publicJwk);
  }

  static generate(): DeviceKey {
    return new DeviceKey(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey);
  }

  static fromJwk(jwk: Record<string, unknown>): DeviceKey {
    if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.d !== "string") throw new Error("device key must be a private EC P-256 JWK");
    return new DeviceKey(createPrivateKey({ key: jwk, format: "jwk" }));
  }

  /** Read the key at `file`, or create it there (owner-only) when missing. */
  static loadOrCreate(file: string): DeviceKey {
    let text: string | null = null;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (text !== null) {
      restrict(file);
      return DeviceKey.fromJwk(JSON.parse(text) as Record<string, unknown>);
    }
    const key = DeviceKey.generate();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(key.privateJwk()) + "\n", { mode: 0o600 });
    restrict(tmp);
    renameSync(tmp, file);
    return key;
  }

  private privateJwk(): Record<string, string> {
    const jwk = this.key.export({ format: "jwk" }) as Record<string, string>;
    return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d };
  }

  /** A `X-Carrier-Proof` JWS for one request. */
  proof(input: ProofInput): string {
    const header = { typ: PROOF_TYP, alg: "ES256", jwk: this.publicJwk };
    const claims = {
      htm: input.method.toUpperCase(),
      htu: htuOf(input.url),
      iat: input.iat ?? Math.floor(Date.now() / 1000),
      jti: input.jti ?? randomUUID(),
      ath: tokenHash(input.token),
    };
    const signingInput = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(claims))}`;
    const sig = sign("sha256", Buffer.from(signingInput), { key: this.key, dsaEncoding: "ieee-p1363" });
    return `${signingInput}.${b64u(sig)}`;
  }
}

function restrict(file: string): void {
  try {
    chmodSync(file, 0o600);
  } catch {
    /* Windows: %APPDATA% is already per-user */
  }
}

// ── identities ─────────────────────────────────────────────────────────────

export interface RequestIdentity {
  readonly kind: "pod" | "runner";
  /** Headers proving who sends `method url` with bearer `grant`. */
  headers(req: { method: string; url: string; grant: string | null }): Record<string, string>;
}

/** Pod: the projected ServiceAccount token, read fresh for every request. */
export class PodTokenIdentity implements RequestIdentity {
  readonly kind = "pod" as const;
  private warned = false;

  constructor(private readonly file: string, private readonly log?: Logger) {}

  headers(): Record<string, string> {
    try {
      const token = readFileSync(this.file, "utf8").trim();
      if (token) return { [AGENT_TOKEN_HEADER]: token };
    } catch (err) {
      if (!this.warned) this.log?.warn("agent identity token unreadable", { file: this.file, err: (err as Error).message });
      this.warned = true;
    }
    return {};
  }
}

/** Runner: a fresh signed proof per request (only when the request carries a grant). */
export class DeviceProofIdentity implements RequestIdentity {
  readonly kind = "runner" as const;

  constructor(private readonly key: DeviceKey) {}

  headers(req: { method: string; url: string; grant: string | null }): Record<string, string> {
    if (!req.grant) return {};
    return { [PROOF_HEADER]: this.key.proof({ method: req.method, url: req.url, token: req.grant }) };
  }
}

// ── loopback forwarder ─────────────────────────────────────────────────────

export function isBrokerUrl(value: unknown): value is string {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return false;
  try {
    const path = new URL(value).pathname;
    return BROKER_PATH_MARKERS.some((m) => path.includes(m)) || BRAIN_PATH.test(path) || DATASOURCES_PATH.test(path);
  } catch {
    return false;
  }
}

/** Bearer token of a request: `Authorization: Bearer …` or `x-api-key` (Anthropic SDKs). */
export function grantOf(headers: http.IncomingHttpHeaders): string | null {
  const auth = headers.authorization;
  if (typeof auth === "string" && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim() || null;
  const key = headers["x-api-key"];
  return typeof key === "string" && key.trim() ? key.trim() : null;
}

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
  "te", "trailer", "transfer-encoding", "upgrade", "host",
]);

export class BrokerForwarder {
  private server: http.Server | null = null;
  private port = 0;
  private readonly secret = randomBytes(18).toString("base64url");
  private readonly origins: string[] = [];

  constructor(readonly identity: RequestIdentity, private readonly log: Logger) {}

  get started(): boolean {
    return this.server !== null;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = http.createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.port = (server.address() as { port: number }).port;
    this.server = server;
    this.log.info("broker forwarder listening", { identity: this.identity.kind, port: this.port });
  }

  async close(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (s) await new Promise<void>((r) => { s.closeAllConnections?.(); s.close(() => r()); });
  }

  /** The loopback URL for a broker URL, or null when `url` is not one. */
  localUrl(url: string): string | null {
    if (!this.server || !isBrokerUrl(url)) return null;
    const u = new URL(url);
    let i = this.origins.indexOf(u.origin);
    if (i < 0) i = this.origins.push(u.origin) - 1;
    return `http://127.0.0.1:${this.port}/${this.secret}/${i}${u.pathname}${u.search}`;
  }

  /**
   * `session/new` / `session/load` params with broker URLs pointed at the
   * forwarder: ACP `mcpServers[].url`, and in carrier's `_meta.carrier` the
   * `credentials` (LLM base URLs), `extra.llm_base_url` and `mcp_servers[].url`.
   * Null: nothing to change.
   */
  rewriteSessionParams(params: unknown): Record<string, unknown> | null {
    if (!params || typeof params !== "object") return null;
    const p = params as Record<string, unknown>;
    let changed = false;
    const swap = (v: unknown): unknown => {
      const local = typeof v === "string" ? this.localUrl(v) : null;
      if (local) changed = true;
      return local ?? v;
    };
    const servers = (list: unknown): unknown =>
      Array.isArray(list)
        ? list.map((s) => (s && typeof s === "object" && "url" in s ? { ...(s as object), url: swap((s as { url: unknown }).url) } : s))
        : list;

    const out: Record<string, unknown> = { ...p, mcpServers: servers(p.mcpServers) };
    if (!("mcpServers" in p)) delete out.mcpServers;
    const meta = p._meta as Record<string, unknown> | undefined;
    const carrier = meta?.carrier as Record<string, unknown> | undefined;
    if (meta && carrier && typeof carrier === "object") {
      const c: Record<string, unknown> = { ...carrier };
      if (carrier.credentials && typeof carrier.credentials === "object") {
        c.credentials = Object.fromEntries(Object.entries(carrier.credentials as Record<string, unknown>).map(([k, v]) => [k, swap(v)]));
      }
      const extra = carrier.extra as Record<string, unknown> | null | undefined;
      if (extra && typeof extra === "object" && "llm_base_url" in extra) c.extra = { ...extra, llm_base_url: swap(extra.llm_base_url) };
      if ("mcp_servers" in carrier) c.mcp_servers = servers(carrier.mcp_servers);
      out._meta = { ...meta, carrier: c };
    }
    return changed ? out : null;
  }

  private upstreamFor(rawUrl: string): URL | null {
    const m = /^\/([^/]+)\/(\d+)(\/.*)$/.exec(rawUrl);
    if (!m) return null;
    const a = Buffer.from(m[1]);
    const b = Buffer.from(this.secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    const origin = this.origins[Number(m[2])];
    if (!origin) return null;
    const u = new URL(m[3], origin);
    return u.origin === origin && isBrokerUrl(u.toString()) ? u : null;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const upstream = this.upstreamFor(req.url ?? "");
    if (!upstream) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    const method = req.method ?? "GET";
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP_BY_HOP.has(k) || k === AGENT_TOKEN_HEADER || k === PROOF_HEADER) continue;
      headers[k] = v;
    }
    let identity: Record<string, string> = {};
    try {
      identity = this.identity.headers({ method, url: upstream.toString(), grant: grantOf(req.headers) });
    } catch (err) {
      this.log.warn("could not attach agent identity", { err: (err as Error).message });
    }
    const client = upstream.protocol === "https:" ? https : http;
    const up = client.request(upstream, { method, headers: { ...headers, ...identity } }, (r) => {
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !HOP_BY_HOP.has(k)) out[k] = v;
      res.writeHead(r.statusCode ?? 502, r.statusMessage, out);
      r.pipe(res);
      r.on("error", () => res.destroy());
    });
    up.on("error", (err) => {
      this.log.warn("broker request failed", { host: upstream.host, err: err.message });
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" }).end("carrier unreachable");
      else res.destroy();
    });
    res.on("close", () => {
      if (!res.writableFinished) up.destroy();
    });
    req.pipe(up);
  }
}

/** One forwarder per process and identity source. */
const forwarders = new Map<string, Promise<BrokerForwarder>>();

export interface BrokerSpec {
  /** Pod: projected ServiceAccount token file (audience = carrier's AGENT_IDENTITY_AUDIENCE). */
  agent_token_file?: string;
  /** Runner: private P-256 JWK file (created 0600 when missing). */
  device_key_file?: string;
}

/** The forwarder for `spec`, started on first use; null when `spec` names no identity. */
export function brokerForwarder(spec: BrokerSpec | null | undefined, log: Logger): Promise<BrokerForwarder> | null {
  if (!spec) return null;
  const key = spec.agent_token_file ? `pod:${spec.agent_token_file}` : spec.device_key_file ? `runner:${spec.device_key_file}` : null;
  if (!key) return null;
  let f = forwarders.get(key);
  if (!f) {
    const identity: RequestIdentity = spec.agent_token_file
      ? new PodTokenIdentity(spec.agent_token_file, log)
      : new DeviceProofIdentity(DeviceKey.loadOrCreate(spec.device_key_file!));
    const fwd = new BrokerForwarder(identity, log);
    f = fwd.start().then(() => fwd);
    f.catch(() => forwarders.delete(key));
    forwarders.set(key, f);
  }
  return f;
}

/** Stop every forwarder (tests, shutdown). */
export async function closeBrokerForwarders(): Promise<void> {
  const all = [...forwarders.values()];
  forwarders.clear();
  await Promise.allSettled(all.map(async (f) => (await f).close()));
}
