/**
 * A logical connection: one agent process, and the frames it exchanges with
 * whichever WebSocket is currently attached.
 *
 * The connection outlives the socket. Every frame the proxy sends the client
 * gets a sequence number (1, 2, 3 … in send order) and is kept in a ring
 * buffer; a client that reconnects with `Acp-Connection-Id` and
 * `Acp-Last-Seq: N` gets every frame after N again, in order, before anything
 * new. Frames are relayed unmodified — the client only has to count them.
 *
 * Methods under `_proxy/` (ACP reserves the `_` prefix for extensions) are
 * answered by the proxy and never reach the agent:
 *
 *   _proxy/launch   {agent?, config?, env?} → {connection_id, agent, pid, workspace?}
 *   _proxy/status   → {agent, pid, running, exit, stderr_tail}
 *   _proxy/shutdown → {} and the agent is stopped
 *
 * and the proxy may notify `_proxy/agent_exited` {code, signal, stderr_tail} and
 * `_proxy/workspace` {event: "uploaded", dir, bytes, changes} | {event: "unchanged", dir}
 * | {event: "upload_failed", dir, error}.
 *
 * `config.workspace` asks for workspace sync (see ./workspace.ts): the
 * directory is restored before the agent starts and uploaded after every turn.
 */

import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type { AgentSpec, ProxyConfig } from "./config.js";
import { AgentProcess } from "./agentProcess.js";
import { parsePrepareOutput, runHook } from "./hooks.js";
import {
  buildManifest,
  diffManifests,
  parseWorkspaceSync,
  persistWorkspace,
  restoreWorkspace,
  unsafeWorkspacePath,
  writeSyncRecord,
  type Manifest,
  type RestoreResult,
  type WorkspaceSync,
} from "./workspace.js";
import type { Logger } from "./log.js";
import { brokerForwarder } from "./broker.js";
import { sessionDirName, type WorkspaceJanitor } from "./janitor.js";
import { GIT_CREDENTIALS_FILE, gitCredentialEnv, gitCredentialSource, writeGitCredentialSource } from "./gitCredential.js";

export class ReplayGapError extends Error {}

/** Longest shutdown() waits for queued frames (a final upload notification) to reach the outbox. */
export const SHUTDOWN_FLUSH_MS = 60 * 1000;

type Sink = (frame: string, seq: number) => void;

interface JsonRpc {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

function idKey(id: unknown): string {
  return JSON.stringify(id);
}

/** ACP requests that open a session: each takes a `cwd` and MCP servers, so policy, path checks and the broker apply to all. */
const SESSION_OPENERS = new Set(["session/new", "session/load", "session/resume", "session/fork"]);

const opensSession = (method: string | undefined): method is string => method !== undefined && SESSION_OPENERS.has(method);

export class Connection {
  readonly id: string;
  agentName: string | null = null;
  private agent: AgentProcess | null = null;
  private outbox: Array<{ seq: number; frame: string }> = [];
  private nextSeq = 0;
  private sink: Sink | null = null;
  private inbound: Promise<void> = Promise.resolve();
  private outbound: Promise<void> = Promise.resolve();
  /** client → agent requests awaiting a response: id → method */
  private pending = new Map<string, string>();
  private idleTimer: NodeJS.Timeout | null = null;
  private closed = false;
  /** Set to true only after onClose completes, so liveWorkspaceDirs keeps the dir live during shutdown hooks. */
  private released = false;
  private stateDir: string;
  private hookEnv: Record<string, string> = {};
  private workspace: WorkspaceSync | null = null;
  private restored: RestoreResult | null = null;
  /** The workspace as last synced with the archive; a turn's changes are counted against it. */
  private baseline: Manifest = {};
  onClose: (() => void) | null = null;
  /** The agent answered a request that needs a login: a finished turn (true) or "Authentication required" (false). */
  onLogin: ((agent: string, signedIn: boolean) => void) | null = null;
  /** Session directories (direct children of `workspace_root`) this connection works in. */
  private sessionDirs = new Set<string>();
  /** The launch in flight, if any; shutdown() waits for it so no agent is spawned after the kill. */
  private launching: Promise<string | null> | null = null;
  /** Aborted by shutdown(): kills the prepare hook and cancels a restore in flight. */
  private abort = new AbortController();

  constructor(
    private cfg: ProxyConfig,
    private log: Logger,
    id?: string,
    private janitor?: WorkspaceJanitor | null,
    /** Session dir names that OTHER open connections work in. */
    private otherLiveDirs?: () => Set<string>,
  ) {
    this.id = id ?? randomUUID();
    this.stateDir = join(cfg.state_dir, this.id);
  }

  /** Client requests (prompt turns among them) the agent has not answered yet. */
  get inFlight(): number {
    return this.pending.size;
  }

  /** Names of the session directories under `workspace_root` this connection uses. */
  get workspaceDirs(): ReadonlySet<string> {
    return this.sessionDirs;
  }

  /**
   * Mark `dir` as in use while this connection lives, so clean-up leaves it alone.
   * Returns the session dir name (for awaitRemoval callers), or null.
   * No-ops when the connection is already closed/released.
   */
  private async useDir(dir: string): Promise<string | null> {
    if (this.closed || this.released) return null;
    const name = this.cfg.workspace_root ? sessionDirName(this.cfg.workspace_root, dir) : null;
    if (name) {
      this.sessionDirs.add(name); // synchronous: liveness is set before the first await
      // Awaited so the marker cannot land after a removal that ran meanwhile.
      if (this.janitor) await this.janitor.markLive(name).catch(() => {});
    }
    return name;
  }

  /**
   * Why `dir` must not be used when it lies under `workspace_root`, or null
   * (also null outside the root: the callers decide about that). Refused: a
   * reserved dot name, any symlink on the way, and a dir nested inside ANOTHER
   * live session's dir (its agent could swap a component under us).
   */
  private dirProblem(dir: string): string | null {
    const root = this.cfg.workspace_root;
    if (!root) return null;
    const rel = relative(resolve(root), resolve(dir));
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return null;
    const parts = rel.split(/[\\/]/);
    if (parts[0].startsWith(".")) return `${dir}: names starting with '.' are reserved for the proxy`;
    const unsafe = unsafeWorkspacePath(root, dir);
    if (unsafe) return unsafe;
    const name = sessionDirName(root, dir);
    if (name && parts.length > 1 && this.otherLiveDirs?.().has(name)) {
      return `${dir} is inside the directory of another live session (${name})`;
    }
    return null;
  }

  get attached(): boolean {
    return this.sink !== null;
  }

  get lastSeq(): number {
    return this.nextSeq;
  }

  // ── socket attachment ────────────────────────────────────────────────────

  attach(sink: Sink, lastSeq = 0): void {
    if (this.closed) throw new Error("connection is closed");
    const oldest = this.outbox.length ? this.outbox[0].seq : this.nextSeq + 1;
    if (lastSeq < oldest - 1) {
      throw new ReplayGapError(`frames ${lastSeq + 1}..${oldest - 1} are no longer buffered`);
    }
    if (lastSeq > this.nextSeq) {
      throw new ReplayGapError(`client claims frame ${lastSeq}, proxy only sent ${this.nextSeq}`);
    }
    this.clearIdle();
    for (const item of this.outbox) if (item.seq > lastSeq) sink(item.frame, item.seq);
    this.sink = sink;
  }

  detach(sink: Sink): void {
    if (this.sink !== sink) return;
    this.sink = null;
    if (!this.closed) this.armIdle();
  }

  private armIdle(): void {
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      this.log.info("connection idle, shutting down", { connection: this.id });
      void this.shutdown("idle timeout");
    }, this.cfg.idle_timeout_s * 1000);
    this.idleTimer.unref();
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  // ── outbound (to client) ─────────────────────────────────────────────────

  /**
   * Queue a frame to the client; order is preserved across held frames.
   * `before` may return frames to send ahead of this one.
   */
  private emit(frame: string, before?: () => Promise<string[] | void>): void {
    this.outbound = this.outbound.then(async () => {
      const first = (before ? await before() : undefined) ?? [];
      for (const f of [...first, frame]) {
        const seq = ++this.nextSeq;
        this.outbox.push({ seq, frame: f });
        if (this.outbox.length > this.cfg.replay_buffer) this.outbox.splice(0, this.outbox.length - this.cfg.replay_buffer);
        this.sink?.(f, seq);
      }
    }).catch((err) => this.log.error("emit failed", { connection: this.id, err: String(err) }));
  }

  private respond(id: JsonRpc["id"], result: unknown): void {
    this.emit(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  private respondError(id: JsonRpc["id"], code: number, message: string, data?: unknown): void {
    this.emit(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } }));
  }

  private notify(method: string, params: unknown): void {
    this.emit(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  /** `flushed()`, but gives up after SHUTDOWN_FLUSH_MS so a hung upload cannot block shutdown forever. */
  private async flushedBounded(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((r) => {
      timer = setTimeout(r, SHUTDOWN_FLUSH_MS);
      timer.unref();
    });
    try {
      await Promise.race([this.flushed(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Resolves once everything queued so far reached the outbox. */
  flushed(): Promise<void> {
    return this.outbound;
  }

  // ── inbound (from client) ────────────────────────────────────────────────

  handleClientFrame(text: string): void {
    // Serialised: a launch must finish before the frames behind it reach the agent.
    this.inbound = this.inbound.then(() => this.processClientFrame(text)).catch((err) => {
      this.log.error("client frame failed", { connection: this.id, err: String(err) });
    });
  }

  private async processClientFrame(text: string): Promise<void> {
    let msg: JsonRpc;
    try {
      msg = JSON.parse(text);
    } catch {
      this.respondError(null, -32700, "parse error");
      return;
    }
    if (typeof msg !== "object" || msg === null) {
      this.respondError(null, -32600, "invalid request");
      return;
    }
    if (typeof msg.method === "string" && msg.method.startsWith("_proxy/")) {
      await this.handleProxyMethod(msg);
      return;
    }
    if (!this.agent) {
      // A client that skips _proxy/launch gets the default agent, unconfigured.
      const err = await this.launch({});
      if (err) {
        if (msg.id !== undefined && msg.method) this.respondError(msg.id, -32603, err);
        return;
      }
    }
    if (this.agent?.exited) {
      if (msg.id !== undefined && msg.method) this.respondError(msg.id, -32603, "agent process has exited", this.exitInfo());
      return;
    }
    const wsErr = await this.ensureWorkspace(msg);
    if (wsErr) {
      if (msg.id !== undefined && msg.method) this.respondError(msg.id, -32603, wsErr);
      return;
    }
    if (msg.method && msg.id !== undefined && msg.id !== null) this.pending.set(idKey(msg.id), msg.method);
    const policed = this.applyPolicy(msg);
    const sent = this.agent!.send((await this.applyBroker(policed ? (JSON.parse(policed) as JsonRpc) : msg)) ?? policed ?? text);
    if (!sent) {
      // The agent exited meanwhile: nobody will answer, so do not leave the client waiting.
      if (msg.method && msg.id !== undefined && msg.id !== null) {
        this.pending.delete(idKey(msg.id));
        this.respondError(msg.id, -32603, "agent not running", this.exitInfo());
      }
    }
  }

  /** A request that opens a session, with carrier broker URLs routed through the identity forwarder. */
  private async applyBroker(msg: JsonRpc): Promise<string | null> {
    if (!opensSession(msg.method)) return null;
    try {
      const pending = brokerForwarder(this.cfg.broker, this.log);
      if (!pending) return null;
      const params = (await pending).rewriteSessionParams(msg.params);
      await this.updateGitCredentials(msg.method, params);
      return params ? JSON.stringify({ ...msg, params }) : null;
    } catch (err) {
      this.log.error("broker forwarder unavailable; broker URLs passed through", { connection: this.id, err: String(err) });
      return null;
    }
  }

  /** Point the agent's git credential helper at this session's grant (gitCredential.ts), or at nothing. */
  private async updateGitCredentials(method: string, params: Record<string, unknown> | null): Promise<void> {
    const source = params ? gitCredentialSource(params) : null;
    // Going on with a session without naming a grant (a re-attach) keeps the session/new one.
    if (!source && method !== "session/new") return;
    try {
      await writeGitCredentialSource(join(this.stateDir, GIT_CREDENTIALS_FILE), source);
      if (source) this.log.info("git credentials available to the agent", { connection: this.id });
    } catch (err) {
      this.log.warn("could not set up git credentials", { connection: this.id, err: (err as Error).message });
    }
  }

  /**
   * Create a session's working directory when it lies in the runner workspace.
   * Returns an error message when the directory must not be used (a symlink, or
   * a path that leads out of the root), null otherwise.
   */
  private async ensureWorkspace(msg: JsonRpc): Promise<string | null> {
    const root = this.cfg.workspace_root;
    if (!root || !opensSession(msg.method)) return null;
    const cwd = (msg.params as { cwd?: unknown } | undefined)?.cwd;
    if (typeof cwd !== "string" || !isAbsolute(cwd)) return null;
    const rel = relative(resolve(root), resolve(cwd));
    if (!rel || rel === ".." || rel.startsWith(".." + sep) || rel.startsWith("../") || isAbsolute(rel)) return null;
    // Reserved dot names, symlinks and nesting in another live session: refused before it is marked live or created.
    const unsafe = this.dirProblem(cwd);
    if (unsafe) {
      this.log.warn("session cwd refused", { connection: this.id, cwd, reason: unsafe });
      return `session cwd refused: ${unsafe}`;
    }
    // useDir marks this connection live synchronously before we await the lock,
    // so the liveness check in doRemove() sees us and skips the removal.
    const name = await this.useDir(cwd);
    if (name && this.janitor) await this.janitor.awaitRemoval(name);
    if (this.closed) return null; // connection shut down while waiting for removal
    try {
      if (!existsSync(cwd) && msg.method !== "session/new") {
        this.log.warn("session cwd no longer exists (may have been cleaned up); creating empty", { connection: this.id, method: msg.method, cwd });
      }
      mkdirSync(cwd, { recursive: true });
    } catch (err) {
      this.log.warn("could not create session directory", { connection: this.id, cwd, err: String(err) });
    }
    return null;
  }

  /** The frame to send instead of the client's, when policy changes it. */
  private applyPolicy(msg: JsonRpc): string | null {
    if (this.cfg.policy.allow_stdio_mcp) return null;
    if (!opensSession(msg.method)) return null;
    const params = msg.params as { mcpServers?: Array<Record<string, unknown>> } | undefined;
    if (!Array.isArray(params?.mcpServers)) return null;
    // ACP: http/sse servers carry a `type`; stdio servers (a local command) do not.
    const isRemote = (s: Record<string, unknown>) => s.type === "http" || s.type === "sse";
    const dropped = params!.mcpServers.filter((s) => !isRemote(s)).map((s) => String(s.name ?? "?"));
    if (dropped.length === 0) return null;
    this.log.warn("policy: dropped stdio MCP servers", { connection: this.id, servers: dropped });
    return JSON.stringify({ ...msg, params: { ...params, mcpServers: params!.mcpServers.filter(isRemote) } });
  }

  private async handleProxyMethod(msg: JsonRpc): Promise<void> {
    const params = (msg.params ?? {}) as Record<string, unknown>;
    switch (msg.method) {
      case "_proxy/launch": {
        if (this.agent && !this.agent.exited) {
          this.respondError(msg.id, -32600, "agent already launched on this connection");
          return;
        }
        const err = await this.launch(params);
        if (err) this.respondError(msg.id, -32603, err, { stderr_tail: this.agent?.stderrTail });
        else this.respond(msg.id, {
          connection_id: this.id,
          agent: this.agentName,
          pid: this.agent?.pid,
          ...(this.restored ? { workspace: { dir: this.workspace?.dir, restore: this.restored.outcome, files: this.restored.files } } : {}),
        });
        return;
      }
      case "_proxy/status":
        this.respond(msg.id, {
          connection_id: this.id,
          agent: this.agentName,
          pid: this.agent?.pid ?? null,
          running: !!this.agent && !this.agent.exited,
          exit: this.agent?.exited ?? null,
          stderr_tail: this.agent?.stderrTail.slice(-8192) ?? "",
          last_seq: this.nextSeq,
        });
        return;
      case "_proxy/shutdown":
        this.respond(msg.id, {});
        await this.flushedBounded();
        await this.shutdown("client request");
        return;
      default:
        if (msg.id !== undefined) this.respondError(msg.id, -32601, `unknown proxy method ${msg.method}`);
    }
  }

  // ── agent lifecycle ──────────────────────────────────────────────────────

  /** Start the agent; returns an error message or null. The promise is tracked so shutdown() can await it. */
  private launch(params: Record<string, unknown>): Promise<string | null> {
    const p = this.doLaunch(params);
    this.launching = p;
    void p.then(() => undefined, () => undefined).then(() => {
      if (this.launching === p) this.launching = null;
    });
    return p;
  }

  private async doLaunch(params: Record<string, unknown>): Promise<string | null> {
    const name = (params.agent as string | undefined) ?? this.cfg.default_agent;
    const spec: AgentSpec | undefined = this.cfg.agents[name];
    if (!spec) return `unknown agent '${name}' (available: ${Object.keys(this.cfg.agents).join(", ")})`;
    this.agentName = name;

    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const configFile = join(this.stateDir, "launch.json");
    const launchConfig = params.config ?? {};
    writeFileSync(configFile, JSON.stringify(launchConfig), { mode: 0o600 });

    const base = baseEnv();
    this.hookEnv = {
      ...base,
      ...(spec.env ?? {}),
      ACP_PROXY_CONNECTION_ID: this.id,
      ACP_PROXY_AGENT: name,
      ACP_PROXY_STATE_DIR: this.stateDir,
      ACP_PROXY_CONFIG_FILE: configFile,
    };
    let command = [...spec.command];
    let cwd = spec.cwd;
    let extraEnv: Record<string, string> = {};
    let callerEnv = (params.env as Record<string, string> | undefined) ?? {};
    if (!this.cfg.policy.allow_launch_env && Object.keys(callerEnv).length > 0) {
      this.log.warn("policy: ignored launch env", { connection: this.id, keys: Object.keys(callerEnv) });
      callerEnv = {};
    }

    const ws = parseWorkspaceSync((launchConfig as Record<string, unknown>).workspace, this.cfg.workspace_root);
    if (typeof ws === "string") return ws;
    if (ws) {
      // useDir marks this connection live synchronously before the lock await,
      // so the liveness check in doRemove() sees us and skips the removal.
      const wsName = await this.useDir(ws.dir);
      if (wsName && this.janitor) await this.janitor.awaitRemoval(wsName);
      if (this.closed) return "connection was shut down";
      try {
        this.restored = await restoreWorkspace(ws, this.stateDir, this.abort.signal);
      } catch (e) {
        this.log.error("workspace restore failed", { connection: this.id, dir: ws.dir, err: String(e) });
        return `workspace restore failed: ${(e as Error).message}`;
      }
      if (this.closed) return "connection was shut down";
      this.workspace = ws;
      this.baseline = this.restored.baseline;
      this.log.info("workspace ready", { connection: this.id, dir: ws.dir, restore: this.restored.outcome, files: this.restored.files });
    }

    // Per-session temp dir: set TMPDIR/TMP/TEMP to a sibling of the session dir
    // (<workspace_root>/.tmp-<name>/) so agent temp files are removed with the session
    // and never archived as part of the workspace.  Setting this before the prepare
    // hook runs ensures hooks also get the redirected temp dir.
    // With -1 (no clean-up) the sibling is created but never automatically removed;
    // recommend N>0 when TMPDIR relocation is used.
    // Fallback when no workspace sync dir is known: use stateDir/.tmp (removed at
    // connection shutdown; contents may be lost on a proxy crash).
    if (this.cfg.workspace_root) {
      const wsName = ws ? sessionDirName(this.cfg.workspace_root, ws.dir) : null;
      const sessionTmp = wsName
        ? join(this.cfg.workspace_root, `.tmp-${wsName}`)
        : join(this.stateDir, ".tmp");
      try {
        mkdirSync(sessionTmp, { recursive: true, mode: 0o700 });
      } catch {
        /* best effort */
      }
      this.hookEnv.TMPDIR = sessionTmp;
      this.hookEnv.TMP = sessionTmp;
      this.hookEnv.TEMP = sessionTmp;
    }

    // Track spec.cwd as a live workspace dir so clean-up leaves it alone.
    if (cwd) {
      const specCwdName = await this.useDir(cwd);
      if (specCwdName && this.janitor) await this.janitor.awaitRemoval(specCwdName);
      if (this.closed) return "connection was shut down";
    }

    if (spec.hooks?.prepare) {
      const res = await runHook(spec.hooks.prepare, JSON.stringify(launchConfig), { ...this.hookEnv, ...callerEnv }, cwd, this.abort.signal);
      if (this.closed) return "connection was shut down";
      if (res.code !== 0) {
        this.log.error("prepare hook failed", { connection: this.id, code: res.code, stderr: res.stderr.slice(-2000) });
        return `prepare hook failed (exit ${res.code}${res.timedOut ? ", timed out" : ""}): ${res.stderr.slice(-2000)}`;
      }
      try {
        const out = parsePrepareOutput(res.stdout);
        if (out.command?.length) command = out.command;
        if (out.args?.length) command = [...command, ...out.args];
        if (out.cwd) {
          cwd = resolve(out.cwd);
          // The hook's cwd gets the checks a session cwd gets, before it is marked live or used.
          const bad = this.dirProblem(cwd);
          if (bad) {
            this.log.warn("prepare hook cwd refused", { connection: this.id, cwd, reason: bad });
            return `prepare hook cwd refused: ${bad}`;
          }
          const hookCwdName = await this.useDir(cwd);
          if (hookCwdName && this.janitor) await this.janitor.awaitRemoval(hookCwdName);
          if (this.closed) return "connection was shut down";
          // Error if the cwd the hook selected does not exist (the hook is responsible for creating it).
          if (!existsSync(cwd)) return `prepare hook set a cwd that does not exist: ${cwd}`;
        }
        extraEnv = out.env ?? {};
      } catch (e) {
        return String((e as Error).message);
      }
    }

    const env: Record<string, string> = { ...this.hookEnv, ...callerEnv, ...extraEnv };
    if (this.cfg.broker?.device_key_file || this.cfg.broker?.agent_token_file) {
      // git asks the proxy for credentials; the file is filled at session/new.
      Object.assign(env, gitCredentialEnv(join(this.stateDir, GIT_CREDENTIALS_FILE), env));
    }
    if (this.closed) return "connection was shut down";
    this.log.info("launching agent", { connection: this.id, agent: name, command: command[0] });
    const agent = new AgentProcess({ command, env, cwd });
    this.agent = agent;
    agent.on("frame", (frame) => this.onAgentFrame(frame));
    agent.on("exit", (exit) => this.onAgentExit(exit));
    return null;
  }

  private onAgentFrame(frame: string): void {
    let msg: JsonRpc | null = null;
    try {
      msg = JSON.parse(frame);
    } catch {
      this.log.warn("agent wrote a non-JSON line", { connection: this.id, line: frame.slice(0, 200) });
      return;
    }
    const isResponse = msg && !msg.method && msg.id !== undefined && ("result" in msg || "error" in msg);
    if (isResponse) {
      const method = this.pending.get(idKey(msg!.id));
      this.pending.delete(idKey(msg!.id));
      this.noteLogin(method, msg!);
      const hook = this.agentName ? this.cfg.agents[this.agentName]?.hooks?.after_prompt : undefined;
      const ws = this.workspace?.upload_url ? this.workspace : null;
      if (method === "session/prompt" && (hook || ws)) {
        // Hold the end of the turn until the workspace upload and the hook are done.
        this.emit(frame, async () => {
          const first: string[] = [];
          if (ws) first.push(await this.uploadWorkspace(ws));
          if (hook) {
            const res = await runHook(hook, frame, this.hookEnv);
            if (res.code !== 0) {
              this.log.error("after_prompt hook failed", { connection: this.id, code: res.code, stderr: res.stderr.slice(-2000) });
            }
          }
          return first;
        });
        return;
      }
    }
    this.emit(frame);
  }

  /** Tell `onLogin` what a response says about the agent's login, if anything. */
  private noteLogin(method: string | undefined, msg: JsonRpc): void {
    if (!method || !this.agentName) return;
    if (isAuthRequired(msg.error)) this.onLogin?.(this.agentName, false);
    else if (method === "session/prompt" && msg.result) {
      // A cancelled turn may have ended before the provider was asked.
      if ((msg.result as { stopReason?: unknown }).stopReason !== "cancelled") this.onLogin?.(this.agentName, true);
    }
  }

  /** Upload the workspace; the `_proxy/workspace` notification that reports it. */
  private async uploadWorkspace(ws: WorkspaceSync): Promise<string> {
    let params: Record<string, unknown>;
    try {
      const manifest = buildManifest(ws.dir, ws.exclude ?? []);
      const diff = diffManifests(this.baseline, manifest);
      if (diff.added.length + diff.modified.length + diff.deleted.length === 0) {
        this.log.info("workspace unchanged; upload skipped", { connection: this.id, dir: ws.dir });
        params = { event: "unchanged", dir: ws.dir };
      } else {
        const { bytes, version } = await persistWorkspace(ws, this.stateDir);
        this.baseline = manifest;
        try {
          writeSyncRecord(ws, { dir: ws.dir, version, manifest });
        } catch (e) {
          this.log.warn("could not write workspace sync record", { connection: this.id, dir: ws.dir, err: String(e) });
        }
        this.log.info("workspace uploaded", { connection: this.id, dir: ws.dir, bytes });
        params = { event: "uploaded", dir: ws.dir, bytes, changes: changeList(diff) };
      }
    } catch (e) {
      this.log.error("workspace upload failed", { connection: this.id, dir: ws.dir, err: String(e) });
      params = { event: "upload_failed", dir: ws.dir, error: (e as Error).message };
    }
    return JSON.stringify({ jsonrpc: "2.0", method: "_proxy/workspace", params });
  }

  private exitInfo() {
    return { ...(this.agent?.exited ?? {}), stderr_tail: this.agent?.stderrTail.slice(-8192) ?? "" };
  }

  private onAgentExit(exit: { code: number | null; signal: NodeJS.Signals | null }): void {
    this.log.info("agent exited", { connection: this.id, ...exit });
    // Fail every request the agent will now never answer.
    for (const [key, method] of this.pending) {
      this.respondError(JSON.parse(key), -32603, `agent exited before answering ${method}`, this.exitInfo());
    }
    this.pending.clear();
    this.notify("_proxy/agent_exited", this.exitInfo());
  }

  async shutdown(reason: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort(); // kills a running prepare hook and cancels a restore, so the launch ends fast
    this.clearIdle();
    this.log.info("shutting down connection", { connection: this.id, reason });
    const spec = this.agentName ? this.cfg.agents[this.agentName] : undefined;
    try {
      // A launch in flight sees `closed` and aborts before spawning; wait for it so
      // nothing is started after the kill and the dir stays live until it is done.
      await this.launching?.catch(() => undefined);
      // Kill first: a hung upload must not keep the agent alive. Queued frames
      // (e.g. the workspace upload notification) still reach the outbox; the wait
      // for them is bounded.
      try {
        if (this.agent) await this.agent.kill();
      } catch (err) {
        this.log.warn("could not kill agent", { connection: this.id, err: String(err) });
      }
      await this.flushedBounded();
      if (spec?.hooks?.shutdown) {
        const res = await runHook(spec.hooks.shutdown, JSON.stringify({ reason }), this.hookEnv);
        if (res.code !== 0) this.log.error("shutdown hook failed", { connection: this.id, stderr: res.stderr.slice(-2000) });
      }
      try {
        rmSync(this.stateDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    } catch (err) {
      this.log.warn("error during connection shutdown", { connection: this.id, err: String(err) });
    } finally {
      // Mark released before onClose so liveWorkspaceDirs no longer includes this
      // connection's dirs, allowing sessionEnded (called from onClose) to delete them.
      this.released = true;
      this.onClose?.();
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** True after all shutdown work is done and onClose has been notified. */
  get isReleased(): boolean {
    return this.released;
  }
}

const MAX_CHANGES = 500;

/** A diff for `_proxy/workspace`: each list capped at MAX_CHANGES, counts always present. */
function changeList(diff: { added: string[]; modified: string[]; deleted: string[] }) {
  const truncated = diff.added.length > MAX_CHANGES || diff.modified.length > MAX_CHANGES || diff.deleted.length > MAX_CHANGES;
  return {
    added: diff.added.slice(0, MAX_CHANGES),
    modified: diff.modified.slice(0, MAX_CHANGES),
    deleted: diff.deleted.slice(0, MAX_CHANGES),
    added_count: diff.added.length,
    modified_count: diff.modified.length,
    deleted_count: diff.deleted.length,
    ...(truncated ? { truncated: true } : {}),
  };
}

/** Whether an agent's JSON-RPC error says that it is not signed in. */
export function isAuthRequired(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, message, data } = error as { code?: unknown; message?: unknown; data?: unknown };
  if (code === -32000 && typeof message === "string" && /^authentication required/i.test(message)) return true;
  // claude-agent-acp, when the provider refused the login during a turn.
  return typeof data === "object" && data !== null && (data as { errorKind?: unknown }).errorKind === "authentication_failed";
}

const PROXY_SENTRY_ENV = new Set(["SENTRY_DSN", "SENTRY_ENVIRONMENT", "SENTRY_RELEASE", "SENTRY_TRACES_SAMPLE_RATE"]);

/** The proxy's own environment minus its secrets. */
export function baseEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k.startsWith("ACP_PROXY_")) continue;
    // The proxy's own error reporting: an agent's (or its tests') errors must not land in it.
    if (PROXY_SENTRY_ENV.has(k)) continue;
    out[k] = v;
  }
  return out;
}
