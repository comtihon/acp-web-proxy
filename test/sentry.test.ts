import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Breadcrumb, ErrorEvent } from "@sentry/node";
import {
  addSentrySecrets,
  captureError,
  flushSentry,
  initSentry,
  readSentryBlock,
  reportableFields,
  reportingLogger,
  resetSentryForTests,
  scrubBreadcrumb,
  scrubEvent,
  scrubText,
  sentryEnabled,
  sentryRelease,
  sentrySettings,
} from "../src/sentry.js";
import { baseEnv } from "../src/connection.js";
import { silentLogger, type Logger } from "../src/log.js";

const TOKEN = "proxy-token-0123456789abcdef";
// A dummy, JWT-shaped value, joined at runtime so secret scanners do not flag the source.
const JWT = ["eyJhbGciOiJFUzI1NiJ9", "eyJzdWIiOiJydW5uZXIifQ", "c2lnbmF0dXJlLXZhbHVl"].join(".");

afterEach(() => resetSentryForTests());

describe("sentry settings", () => {
  it("is off without a DSN", () => {
    expect(sentrySettings(undefined, {})).toBeNull();
    expect(sentrySettings({ environment: "prod" }, {})).toBeNull();
    expect(sentrySettings({ dsn: "" }, { SENTRY_DSN: "" })).toBeNull();
    expect(sentrySettings({ dsn: "   " }, { SENTRY_DSN: "  " })).toBeNull();
  });

  it("takes the config block, and the environment over it", () => {
    expect(sentrySettings({ dsn: "https://k@o1.ingest.sentry.io/1", environment: "gmk" }, {})).toEqual({
      dsn: "https://k@o1.ingest.sentry.io/1",
      environment: "gmk",
      traces_sample_rate: 0,
    });
    expect(
      sentrySettings({ dsn: "https://a@x/1", environment: "a" }, { SENTRY_DSN: "https://b@x/2", SENTRY_ENVIRONMENT: "b", SENTRY_TRACES_SAMPLE_RATE: "0.25" }),
    ).toEqual({ dsn: "https://b@x/2", environment: "b", traces_sample_rate: 0.25 });
  });

  it("falls back to no traces for an invalid sample rate", () => {
    expect(sentrySettings({ dsn: "https://a@x/1", traces_sample_rate: 3 }, {})?.traces_sample_rate).toBe(0);
    expect(sentrySettings(undefined, { SENTRY_DSN: "https://a@x/1", SENTRY_TRACES_SAMPLE_RATE: "lots" })?.traces_sample_rate).toBe(0);
    expect(sentrySettings({ dsn: "https://a@x/1", traces_sample_rate: 0.1 }, {})?.traces_sample_rate).toBe(0.1);
  });

  it("reads the sentry block of a config file with env: references", () => {
    const dir = mkdtempSync(join(tmpdir(), "acpwp-sentry-"));
    const file = join(dir, "config.yaml");
    writeFileSync(file, "sentry:\n  dsn: env:MY_DSN\n  environment: gmk\nagents: {a: {command: [x]}}\n");
    expect(readSentryBlock(file, { MY_DSN: "https://k@x/1" })).toEqual({ dsn: "https://k@x/1", environment: "gmk" });
    expect(readSentryBlock(join(dir, "missing.yaml"))).toBeUndefined();
    expect(readSentryBlock(undefined)).toBeUndefined();
  });

  it("names the release after the version and commit", () => {
    expect(sentryRelease({ version: "1.2.3", commit: "0123456789abcdef0123456789abcdef01234567" })).toBe("acp-web-proxy@1.2.3+0123456789ab");
    expect(sentryRelease({ version: "1.2.3", commit: "" })).toBe("acp-web-proxy@1.2.3");
  });
});

describe("sentry off", () => {
  it("does not start, report or wait without settings", async () => {
    expect(await initSentry(null, "serve", silentLogger)).toBe(false);
    expect(sentryEnabled()).toBe(false);
    captureError(new Error("boom"));
    await flushSentry();
    const lines: string[] = [];
    const inner: Logger = { ...silentLogger, error: (m) => lines.push(m) };
    reportingLogger(inner).error("still logged locally");
    expect(lines).toEqual(["still logged locally"]);
  });

  it("keeps the proxy's SENTRY_* settings away from agents", () => {
    const env = baseEnv({ PATH: "/bin", SENTRY_DSN: "https://k@x/1", SENTRY_ENVIRONMENT: "gmk", ACP_PROXY_TOKEN: "t", OTHER: "1" });
    expect(env).toEqual({ PATH: "/bin", OTHER: "1" });
  });
});

describe("sentry redaction", () => {
  it("removes known secrets, bearer tokens, JWTs, URL queries and the home directory", () => {
    const known = [TOKEN];
    expect(scrubText(`token ${TOKEN} refused`, known)).not.toContain(TOKEN);
    expect(scrubText("Bearer abcdefgh12345678", [])).toBe("Bearer [Filtered]");
    expect(scrubText("Authorization: Basic abcdefgh12345678", [])).not.toContain("abcdefgh12345678");
    expect(scrubText(`proof ${JWT}`, [])).toBe("proof [Filtered]");
    expect(scrubText("GET https://storage.example.com/b/o?X-Goog-Signature=abc123&X-Goog-Credential=me failed", [])).toBe(
      "GET https://storage.example.com/b/o?[Filtered] failed",
    );
    expect(scrubText("wss://user:pw@carrier.example.com/x", [])).toBe("wss://[Filtered]@carrier.example.com/x");
    expect(scrubText('{"poll_token":"pt-secret-value"}', [])).not.toContain("pt-secret-value");
    expect(scrubText(`at ${join(homedir(), "project", "x.js")}:1`, [], homedir())).toBe(`at ${join("~", "project", "x.js")}:1`);
  });

  it("drops long quoted snippets, which JSON parse errors take from the frame", () => {
    const msg = `Unexpected token 'x', "{"jsonrpc":"2.0","method":"session/prompt","params":{"prompt":"my code"}}" is not valid JSON`;
    expect(scrubText(msg, [])).not.toContain("my code");
  });

  it("registered secrets are redacted everywhere in an event", () => {
    addSentrySecrets(TOKEN, "short", undefined);
    const event = {
      message: `refused ${TOKEN}`,
      request: { headers: { authorization: `Bearer ${TOKEN}` }, data: "{frame}" },
      user: { ip_address: "1.2.3.4" },
      server_name: "my-laptop",
      exception: {
        values: [{ type: "Error", value: `bad token ${TOKEN}`, stacktrace: { frames: [{ filename: "x.js", vars: { token: TOKEN, frame: "{...}" } }] } }],
      },
      extra: { token: "abc12345", poll_token: "def67890", Authorization: "Basic xyz", nested: { credential: { token: "t" }, ok: "fine" }, d: "private-jwk-d" },
      tags: { mode: "runner" },
    } as unknown as ErrorEvent;
    const out = scrubEvent(event);
    const json = JSON.stringify(out);
    expect(json).not.toContain(TOKEN);
    expect(json).not.toContain("abc12345");
    expect(json).not.toContain("def67890");
    expect(json).not.toContain("private-jwk-d");
    expect(json).not.toContain("my-laptop");
    expect(json).not.toContain("1.2.3.4");
    expect(json).not.toContain("{frame}");
    expect(out.request).toBeUndefined();
    expect(out.exception?.values?.[0].stacktrace?.frames?.[0].vars).toBeUndefined();
    expect((out.extra as Record<string, unknown>).nested).toEqual({ credential: "[Filtered]", ok: "fine" });
    expect(out.tags).toEqual({ mode: "runner" });
    // The input is not modified.
    expect(event.server_name).toBe("my-laptop");
  });

  it("drops console and network breadcrumbs and scrubs the rest", () => {
    expect(scrubBreadcrumb({ category: "console", message: "frame" } as Breadcrumb, [])).toBeNull();
    expect(scrubBreadcrumb({ category: "http", data: { url: "https://x/?sig=1" } } as Breadcrumb, [])).toBeNull();
    expect(scrubBreadcrumb({ category: "fetch" } as Breadcrumb, [])).toBeNull();
    expect(scrubBreadcrumb({ category: "app", message: `Bearer ${TOKEN}` } as Breadcrumb, [])).toEqual({ category: "app", message: "Bearer [Filtered]" });
  });

  it("reports only allowlisted fields of an error log line", () => {
    const fields = reportableFields({ connection: "c1", code: 1, stderr: "secret output", frame: { a: 1 }, err: "x".repeat(400), dir: "/home/u/w" });
    expect(Object.keys(fields).sort()).toEqual(["code", "connection", "err"]);
    expect(String(fields.err).length).toBeLessThanOrEqual(301);
  });
});

describe("sentry on", () => {
  it("sends errors and error log lines, without secrets, to the DSN", async () => {
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        bodies.push((req.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw).toString("utf8"));
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const S = await import("@sentry/node");
    try {
      const on = await initSentry({ dsn: `http://publickey@127.0.0.1:${port}/1`, environment: "test", traces_sample_rate: 0 }, "serve", silentLogger);
      expect(on).toBe(true);
      addSentrySecrets(TOKEN);
      captureError(new Error(`dial refused for ${TOKEN}`), { connection: "c1", token: TOKEN });
      reportingLogger(silentLogger).error("prepare hook failed", { connection: "c2", stderr: `leaked ${TOKEN} and code` });
      await flushSentry(5000);
      const all = bodies.join("\n");
      expect(all).toContain("dial refused for [Filtered]");
      expect(all).toContain("prepare hook failed");
      expect(all).toContain('"environment":"test"');
      expect(all).toContain("acp-web-proxy@");
      expect(all).not.toContain(TOKEN);
      // Only allowlisted fields of a log line: no stderr.
      expect(all).toContain('"extra":{"connection":"c2"}');
      expect(all).not.toContain('"stderr"');
    } finally {
      await S.close(2000);
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
