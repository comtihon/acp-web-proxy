/**
 * Proxy configuration.
 *
 * Loaded from a YAML/JSON file (`--config` or ACP_PROXY_CONFIG). Any string
 * value of the form `env:NAME` is replaced with that environment variable, and
 * `file:PATH` with the trimmed contents of that file, so secrets stay out of
 * the config itself.
 */

import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { BrokerSpec } from "./broker.js";

export interface HookSpec {
  /** argv; the first element is the executable. */
  command: string[];
  /** Seconds before the hook is killed. */
  timeout_s?: number;
}

export interface AgentSpec {
  /** argv of the ACP agent (speaks newline-delimited JSON-RPC on stdio). */
  command: string[];
  env?: Record<string, string>;
  cwd?: string;
  hooks?: {
    /**
     * Runs before the agent starts. Receives the launch config (from
     * `_proxy/launch`) as JSON on stdin and in ACP_PROXY_CONFIG_FILE. May print
     * a JSON object on stdout: {env?, cwd?, args?, command?} merged into the
     * agent's spawn. This is where a deployment turns the caller's config
     * (tools, MCP servers, credentials, workspace restore) into files and env
     * the agent understands.
     */
    prepare?: HookSpec;
    /**
     * Runs after every `session/prompt` turn, *before* the turn's response is
     * forwarded — e.g. to persist the workspace, so the client never sees a
     * finished turn whose files are not saved yet.
     */
    after_prompt?: HookSpec;
    /** Runs when the agent is shut down (idle timeout, `_proxy/shutdown`). */
    shutdown?: HookSpec;
  };
}

export interface DialSpec {
  /** Control endpoint, e.g. wss://carrier.example.com/api/v1/acp/runners/connect */
  url: string;
  token?: string;
  runner_id: string;
  labels?: Record<string, string>;
  /** First delay before reconnecting the control socket; doubles up to reconnect_max_s. */
  reconnect_s?: number;
  reconnect_max_s?: number;
}

/**
 * What a client may decide about the agent's local environment. A runner on a
 * developer machine executes what the remote client asks, so `install` turns
 * both off: the client then cannot pick local commands (stdio MCP servers) or
 * set environment variables (PATH, NODE_OPTIONS, …) for the agent.
 */
export interface PolicySpec {
  /** Honour `env` in `_proxy/launch`. */
  allow_launch_env: boolean;
  /** Pass stdio (local command) MCP servers in the requests that open a session (session/new, load, resume, fork). */
  allow_stdio_mcp: boolean;
}

export interface ProxyConfig {
  listen?: { host: string; port: number; path: string } | null;
  /** Bearer tokens accepted on the WebSocket (listen mode). Empty = no auth (refused unless allow_unauthenticated). */
  tokens: string[];
  allow_unauthenticated: boolean;
  agents: Record<string, AgentSpec>;
  default_agent: string;
  /** Seconds an agent survives with no client attached (reconnect window). */
  idle_timeout_s: number;
  /** Frames kept per connection for replay after a reconnect. */
  replay_buffer: number;
  /** Max WebSocket message size in bytes. */
  max_message_bytes: number;
  /** Directory for launch configs and per-connection state. */
  state_dir: string;
  dial?: DialSpec | null;
  policy: PolicySpec;
  /**
   * Runner workspace: reported to the client on registration, and a session's
   * `cwd` inside it is created when a session is opened.
   */
  workspace_root?: string;
  /**
   * Clean-up of session directories under `workspace_root` (see ./janitor.ts):
   * -1 never (default), 0 as soon as the session ends, N>0 once the session
   * ended (or the directory was last modified) more than N days ago.
   */
  workspace_autoclean_days: number;
  /**
   * `workspace_autoclean_days` is the runner's default, not the owner's choice
   * (runner.ts): the sweep then deletes only what is surely a run's directory
   * that carrier no longer needs (see ./janitor.ts).
   */
  workspace_autoclean_default?: boolean;
  /**
   * Agent identity for carrier's credential broker (see ./broker.ts): broker
   * URLs in session/new go through a loopback forwarder that adds the pod's
   * ServiceAccount token or a request proof signed with the device key.
   * Null/empty: URLs are passed through untouched.
   */
  broker: BrokerSpec | null;
}

export const DEFAULTS: Omit<ProxyConfig, "agents" | "default_agent"> = {
  listen: { host: "127.0.0.1", port: 8000, path: "/acp" },
  tokens: [],
  allow_unauthenticated: false,
  idle_timeout_s: 600,
  replay_buffer: 20000,
  max_message_bytes: 32 * 1024 * 1024,
  state_dir: join(tmpdir(), "acp-web-proxy"),
  dial: null,
  broker: null,
  workspace_autoclean_days: -1,
  policy: { allow_launch_env: true, allow_stdio_mcp: true },
};

/** Replace `env:NAME` / `file:PATH` string values, recursively. */
export function resolveEnv<T>(value: T, env: NodeJS.ProcessEnv): T {
  if (typeof value === "string") {
    if (value.startsWith("env:")) {
      const name = value.slice(4);
      return (env[name] ?? "") as unknown as T;
    }
    if (value.startsWith("file:")) {
      return readFileSync(value.slice(5), "utf8").trim() as unknown as T;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveEnv(v, env)) as unknown as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveEnv(v, env)])) as T;
  }
  return value;
}

function asArgv(v: unknown, where: string): string[] {
  if (typeof v === "string") return v.split(/\s+/).filter(Boolean);
  if (Array.isArray(v) && v.every((x) => typeof x === "string") && v.length > 0) return v as string[];
  throw new Error(`${where}: expected a command (string or non-empty string array)`);
}

function hook(v: unknown, where: string): HookSpec | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string" || Array.isArray(v)) return { command: asArgv(v, where) };
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    return { command: asArgv(o.command, `${where}.command`), timeout_s: typeof o.timeout_s === "number" ? o.timeout_s : undefined };
  }
  throw new Error(`${where}: invalid hook`);
}

export function normalizeConfig(raw: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): ProxyConfig {
  const r = resolveEnv(raw, env);
  const agentsRaw = (r.agents ?? {}) as Record<string, Record<string, unknown>>;
  const agents: Record<string, AgentSpec> = {};
  for (const [name, a] of Object.entries(agentsRaw)) {
    const hooks = (a.hooks ?? {}) as Record<string, unknown>;
    agents[name] = {
      command: asArgv(a.command, `agents.${name}.command`),
      env: (a.env as Record<string, string>) ?? {},
      cwd: a.cwd as string | undefined,
      hooks: {
        prepare: hook(hooks.prepare, `agents.${name}.hooks.prepare`),
        after_prompt: hook(hooks.after_prompt, `agents.${name}.hooks.after_prompt`),
        shutdown: hook(hooks.shutdown, `agents.${name}.hooks.shutdown`),
      },
    };
  }
  const names = Object.keys(agents);
  if (names.length === 0) throw new Error("config: at least one agent is required under `agents`");
  const default_agent = (r.default_agent as string) ?? names[0];
  if (!agents[default_agent]) throw new Error(`config: default_agent '${default_agent}' is not defined`);

  const tokens = ([] as unknown[])
    .concat(r.tokens ?? [], r.token ?? [])
    .map(String)
    .filter((t) => t.length > 0);

  let listen = DEFAULTS.listen;
  if (r.listen === null || r.listen === false) listen = null;
  else if (r.listen && typeof r.listen === "object") listen = { ...DEFAULTS.listen!, ...(r.listen as object) };

  let dial: DialSpec | null = null;
  if (r.dial && typeof r.dial === "object") {
    const d = r.dial as Record<string, unknown>;
    if (!d.url || !d.runner_id) throw new Error("config: dial.url and dial.runner_id are required");
    dial = {
      url: String(d.url),
      token: d.token ? String(d.token) : undefined,
      runner_id: String(d.runner_id),
      labels: (d.labels as Record<string, string>) ?? {},
      reconnect_s: typeof d.reconnect_s === "number" ? d.reconnect_s : 1,
      reconnect_max_s: typeof d.reconnect_max_s === "number" ? d.reconnect_max_s : 60,
    };
  }
  if (!listen && !dial) throw new Error("config: enable `listen`, `dial`, or both");

  const cfg: ProxyConfig = {
    ...DEFAULTS,
    listen,
    tokens,
    allow_unauthenticated: Boolean(r.allow_unauthenticated),
    agents,
    default_agent,
    idle_timeout_s: num(r.idle_timeout_s, DEFAULTS.idle_timeout_s),
    replay_buffer: num(r.replay_buffer, DEFAULTS.replay_buffer),
    max_message_bytes: num(r.max_message_bytes, DEFAULTS.max_message_bytes),
    state_dir: (r.state_dir as string) ?? DEFAULTS.state_dir,
    dial,
    broker: brokerSpec(r.broker),
    workspace_root: typeof r.workspace_root === "string" && r.workspace_root ? r.workspace_root : undefined,
    workspace_autoclean_days: autocleanDays(r.workspace_autoclean_days),
    policy: {
      allow_launch_env: bool((r.policy as Record<string, unknown> | undefined)?.allow_launch_env, true),
      allow_stdio_mcp: bool((r.policy as Record<string, unknown> | undefined)?.allow_stdio_mcp, true),
    },
  };
  if (cfg.listen && cfg.tokens.length === 0 && !cfg.allow_unauthenticated) {
    throw new Error("config: listen mode needs `tokens` (or allow_unauthenticated: true for local development)");
  }
  return cfg;
}

function brokerSpec(v: unknown): BrokerSpec | null {
  if (!v || typeof v !== "object") return null;
  const b = v as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : undefined);
  const spec: BrokerSpec = { agent_token_file: str(b.agent_token_file), device_key_file: str(b.device_key_file) };
  if (spec.agent_token_file && spec.device_key_file) throw new Error("config: broker takes agent_token_file or device_key_file, not both");
  return spec.agent_token_file || spec.device_key_file ? spec : null;
}

function autocleanDays(v: unknown): number {
  if (v === undefined || v === null) return DEFAULTS.workspace_autoclean_days;
  if (typeof v !== "number" || !Number.isFinite(v) || (v < 0 && v !== -1)) {
    throw new Error("config: workspace_autoclean_days must be -1 (never), 0 (when the session ends), or a positive number of days");
  }
  return v;
}

function bool(v: unknown, d: boolean): boolean {
  return typeof v === "boolean" ? v : d;
}

function num(v: unknown, d: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : d;
}

export function loadConfig(path: string, env: NodeJS.ProcessEnv = process.env): ProxyConfig {
  const text = readFileSync(path, "utf8");
  const raw = path.endsWith(".json") ? JSON.parse(text) : parseYaml(text);
  return normalizeConfig(raw ?? {}, env);
}
