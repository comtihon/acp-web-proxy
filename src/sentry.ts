/**
 * Opt-in error reporting to Sentry.
 *
 * Off unless a DSN is configured: `SENTRY_DSN` in the environment, or a
 * `sentry: {dsn, environment, traces_sample_rate}` block in the proxy's or the
 * runner's config.yaml (the environment wins). When off, @sentry/node is not
 * even loaded.
 *
 * The proxy relays agent frames that carry users' code, prompts and secrets,
 * and it holds bearer tokens, the runner credential and the device key. So
 * only exceptions and error-level log lines are reported, never frames:
 *
 * - no default integrations: no console, http or fetch breadcrumbs, no local
 *   variables, no request data, no module list; only the uncaught-exception,
 *   unhandled-rejection, linked-errors, dedupe and context integrations;
 * - no default PII (`dataCollection` all off, SDK 11's `sendDefaultPii: false`),
 *   no server name, no user, no request;
 * - every string of every event and breadcrumb goes through `scrubText`:
 *   known secrets (configured tokens, the runner credential, poll tokens),
 *   `Bearer …`, JWT-shaped strings, URL query strings (pre-signed URLs),
 *   long quoted snippets (JSON parse errors quote their input) and the home
 *   directory are replaced; values of secret-looking keys (`token`,
 *   `authorization`, `credential`, `password`, …) are dropped entirely;
 * - error log lines keep only an allowlist of structured fields.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { parse as parseYaml } from "yaml";
import type * as SentryNode from "@sentry/node";
import { BUILD } from "./buildinfo.js";
import { resolveEnv } from "./config.js";
import type { Logger } from "./log.js";

export interface SentrySettings {
  dsn: string;
  environment?: string;
  /** 0 (default) sends no performance traces. */
  traces_sample_rate: number;
}

const FILTERED = "[Filtered]";

/** Keys whose values are never sent, whatever they hold. */
const SECRET_KEY = /(^|[_-])(token|tokens|poll_token|authorization|auth|cookie|set-cookie|credential|credentials|secret|password|passwd|private_key|device_key|api_key|apikey|dsn|d)$|^(x-carrier-proof|proxy-authorization)$/i;

/** Error-log fields that may be reported (everything else stays in the local log). */
const LOG_FIELDS = new Set(["connection", "agent", "code", "signal", "status", "state", "reason", "why", "ref", "sha", "to", "crashes", "err", "error", "method"]);

let sentry: typeof SentryNode | null = null;
const secrets = new Set<string>();

/** Settings from a config `sentry:` block (already `env:`-resolved) and the environment; null when off. */
export function sentrySettings(block: unknown, env: NodeJS.ProcessEnv = process.env): SentrySettings | null {
  const b = block && typeof block === "object" ? (block as Record<string, unknown>) : {};
  const str = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : undefined);
  const dsn = str(env.SENTRY_DSN) ?? str(b.dsn);
  if (!dsn) return null;
  const environment = str(env.SENTRY_ENVIRONMENT) ?? str(b.environment);
  const rateRaw = str(env.SENTRY_TRACES_SAMPLE_RATE) ?? b.traces_sample_rate;
  const rate = typeof rateRaw === "number" ? rateRaw : Number(rateRaw ?? 0);
  return { dsn, environment, traces_sample_rate: Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : 0 };
}

/** The `sentry:` block of a YAML/JSON config file, `env:`/`file:` resolved; undefined when absent or unreadable. */
export function readSentryBlock(file: string | undefined, env: NodeJS.ProcessEnv = process.env): unknown {
  if (!file) return undefined;
  try {
    const text = readFileSync(file, "utf8");
    const raw = (file.endsWith(".json") ? JSON.parse(text) : parseYaml(text)) as Record<string, unknown> | null;
    return raw?.sentry === undefined ? undefined : resolveEnv(raw.sentry, env);
  } catch {
    return undefined;
  }
}

/** The release name: `acp-web-proxy@<version>` plus `+<commit>` when the build knows it. */
export function sentryRelease(build = BUILD): string {
  return `acp-web-proxy@${build.version}${build.commit ? `+${build.commit.slice(0, 12)}` : ""}`;
}

/** Values to redact wherever they appear (tokens, credentials). Ignores short values. */
export function addSentrySecrets(...values: Array<string | undefined | null>): void {
  for (const v of values) if (typeof v === "string" && v.length >= 8) secrets.add(v);
}

export function sentryEnabled(): boolean {
  return sentry !== null;
}

/** Redact secrets and user content from one string. */
export function scrubText(s: string, known: Iterable<string> = secrets, home: string = homedir()): string {
  let out = s;
  for (const v of known) if (v) out = out.split(v).join(FILTERED);
  out = out
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${FILTERED}`)
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, FILTERED)
    .replace(/((?:https?|wss?):\/\/[^\s?#"'<>]+)\?[^\s"'<>]*/gi, `$1?${FILTERED}`)
    .replace(/((?:https?|wss?):\/\/)[^\s/@"'<>]+@/gi, `$1${FILTERED}@`)
    .replace(/"[\s\S]*" is not valid JSON/g, `"${FILTERED}" is not valid JSON`)
    .replace(/"[^"\n]{41,}"/g, `"${FILTERED}"`)
    .replace(/("?(?:token|poll_token|password|secret|authorization|credential)"?\s*[:=]\s*)"?[^\s",}]{4,}"?/gi, `$1${FILTERED}`);
  if (home && home.length > 1) out = out.split(home).join("~");
  return out;
}

/** Deep copy of `value` with secret-looking keys dropped and every string scrubbed. */
export function scrubValue(value: unknown, known: Iterable<string> = secrets, depth = 0): unknown {
  if (typeof value === "string") return scrubText(value, known);
  if (depth > 12 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, known, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY.test(k) && v !== null && v !== undefined && v !== "" ? FILTERED : scrubValue(v, known, depth + 1);
  }
  return out;
}

type SentryEvent = SentryNode.ErrorEvent;
type SentryBreadcrumb = SentryNode.Breadcrumb;

/** beforeSend: drop request/user/host data and frame locals, scrub everything else. */
export function scrubEvent(event: SentryEvent, known: Iterable<string> = secrets): SentryEvent {
  const e = { ...event };
  delete e.request;
  delete e.user;
  delete e.server_name;
  if (e.exception?.values) {
    for (const ex of e.exception.values) {
      for (const frame of ex.stacktrace?.frames ?? []) delete frame.vars;
    }
  }
  return scrubValue(e, known) as SentryEvent;
}

/** beforeBreadcrumb: no console output or network breadcrumbs (they carry frames and URLs); scrub the rest. */
export function scrubBreadcrumb(crumb: SentryBreadcrumb, known: Iterable<string> = secrets): SentryBreadcrumb | null {
  const cat = crumb.category ?? "";
  if (cat === "console" || cat === "http" || cat === "fetch" || cat === "xhr" || cat.startsWith("child_process")) return null;
  return scrubValue(crumb, known) as SentryBreadcrumb;
}

/** Fields of an error log line that may go to Sentry. */
export function reportableFields(fields: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields ?? {})) {
    if (!LOG_FIELDS.has(k)) continue;
    if (typeof v === "string") out[k] = v.length > 300 ? `${v.slice(0, 300)}…` : v;
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
  }
  return scrubValue(out) as Record<string, unknown>;
}

/**
 * Start Sentry when settings are given; resolves to whether it is on. Never
 * throws: reporting must not keep the proxy or the runner from starting.
 */
export async function initSentry(settings: SentrySettings | null, mode: string, log: Logger): Promise<boolean> {
  if (!settings || sentry) return sentry !== null;
  try {
    const S = await import("@sentry/node");
    S.init({
      dsn: settings.dsn,
      environment: settings.environment,
      release: sentryRelease(),
      // SDK 11's replacement for `sendDefaultPii: false`, everything off.
      dataCollection: {
        userInfo: false,
        cookies: false,
        httpHeaders: false,
        httpBodies: [],
        urlQueryParams: false,
        graphQL: { document: false, variables: false },
        genAI: { inputs: false, outputs: false },
        mcp: { inputs: false, outputs: false },
        databaseQueryData: false,
        queues: false,
        stackFrameVariables: false,
      },
      tracesSampleRate: settings.traces_sample_rate,
      defaultIntegrations: false,
      integrations: [
        S.onUncaughtExceptionIntegration(),
        // Like Node's default: an unhandled rejection still ends the process.
        S.onUnhandledRejectionIntegration({ mode: "strict" }),
        S.linkedErrorsIntegration(),
        S.dedupeIntegration(),
        S.functionToStringIntegration(),
        S.eventFiltersIntegration(),
        S.nodeContextIntegration(),
        S.contextLinesIntegration(),
      ],
      maxBreadcrumbs: 30,
      beforeSend: (event) => scrubEvent(event),
      beforeBreadcrumb: (crumb) => scrubBreadcrumb(crumb),
      initialScope: { tags: { mode } },
    });
    sentry = S;
    log.info("sentry error reporting on", { environment: settings.environment ?? "", release: sentryRelease() });
    return true;
  } catch (err) {
    log.warn("sentry unavailable; error reporting off", { err: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

/** Report an exception (no-op when off). */
export function captureError(err: unknown, context?: Record<string, unknown>): void {
  if (!sentry) return;
  sentry.captureException(err, context ? { extra: reportableFields(context) } : undefined);
}

/** Send what is queued; call before process.exit. Resolves at once when off. */
export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (!sentry) return;
  try {
    await sentry.flush(timeoutMs);
  } catch {
    /* exiting anyway */
  }
}

/** `process.exit(code)` after flushing queued events. */
export function exitAfterFlush(code: number, timeoutMs = 2000): void {
  void flushSentry(timeoutMs).finally(() => process.exit(code));
}

/** A logger that also reports error-level lines (message + allowlisted fields) to Sentry when it is on. */
export function reportingLogger(log: Logger): Logger {
  return {
    debug: (m, f) => log.debug(m, f),
    info: (m, f) => log.info(m, f),
    warn: (m, f) => log.warn(m, f),
    error: (m, f) => {
      log.error(m, f);
      if (sentry) sentry.captureMessage(m, { level: "error", extra: reportableFields(f) });
    },
  };
}

/** Tests only: forget registered secrets and the loaded SDK. */
export function resetSentryForTests(): void {
  secrets.clear();
  sentry = null;
}
