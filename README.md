# acp-web-proxy

Serve a local [ACP](https://agentclientprotocol.com) agent over WebSocket.

ACP agents (pi, Claude Code via `claude-agent-acp`, Codex via `codex-acp`, …)
speak JSON-RPC over **stdio**: the client has to spawn them. `acp-web-proxy`
runs next to the agent — in a Kubernetes pod, on a VM, on a laptop — and lets
a remote client (e.g. [ai-agents-carrier](https://github.com/comtihon/ai-agents-carrier))
drive it over a WebSocket, with what a network needs and stdio does not:

- **Reconnect with replay.** The agent outlives the socket. Every frame the
  proxy sends is numbered; a client that reconnects with the connection id and
  the number of frames it saw gets the rest replayed, in order — including
  permission requests still waiting for an answer.
- **Launch hooks.** A `prepare` hook turns the client's launch config (tools,
  MCP servers, credentials, workspace restore) into files and env for the
  agent; `after_prompt` runs after every turn *before* the client sees it end
  (e.g. persist the workspace); `shutdown` runs on teardown.
- **Dial-out runners.** On machines with no inbound access the proxy dials the
  client instead; the data plane is identical.
- **Auth** with bearer tokens (constant-time compare), process-group cleanup,
  idle timeout, `/health`.

Frames are relayed **unmodified**; the proxy only adds methods under the
`_proxy/` prefix (ACP reserves `_`-prefixed methods for extensions).

## Connect your machine to carrier

```bash
npx -y github:comtihon/acp-web-proxy#main install https://carrier.example.com
```

This finds the coding agents installed here (Claude Code, Codex, Gemini CLI),
installs a background service (launchd on macOS, systemd --user on Linux, a
Startup-folder task on Windows) and prints an **approval number**. Enter that
number in carrier's UI (Runners → Approve device); the machine's agents then
show up in carrier and can be used in workflows. Check on it with
`acp-web-proxy status`; remove it with `acp-web-proxy uninstall --purge`.

Asking an agent works too — e.g. tell Claude Code *"install acp-web-proxy and
connect it to https://carrier.example.com"*; it follows [INSTALL.md](INSTALL.md).
How enrollment, revocation and reconnects work: [docs/runners.md](docs/runners.md).

**Pre-authorised machines.** If carrier's definition repository lists this
machine's device key in a runner file, carrier approves the enrollment
automatically, without the number: the runner's enrollment poll proves it holds
that key. `acp-web-proxy runner key` prints the public key (JSON with
`device_key` and `device_key_thumbprint`, never the private half) for an admin
to paste into the runner file. See
[docs/runners.md#pre-authorised-machines](docs/runners.md#pre-authorised-machines).

**Updates.** Carrier can ask a connected runner to move to a release
(`vX.Y.Z`, pinned to its commit); the runner installs it next to the running
version, waits until no agent is busy, switches over and rolls back on its own
if the new version does not connect. The machine stays in charge: `updates:` in
its `config.yaml` (or `install --updates off`) turns this off or restricts the
source and the time window, and carrier cannot change it. See
[docs/runners.md#updates](docs/runners.md#updates).

## Quick start

```bash
npm i -g acp-web-proxy
acp-web-proxy --agent "npx -y @agentclientprotocol/claude-agent-acp" --port 8000 --token "$(openssl rand -hex 16)"
```

or with a config file (`--config proxy.yaml`, or `ACP_PROXY_CONFIG`):

```yaml
listen: {host: 0.0.0.0, port: 8000, path: /acp}
tokens: [env:ACP_PROXY_TOKEN]       # `env:NAME` reads the environment
default_agent: pi
idle_timeout_s: 600                 # agent survives this long without a client
replay_buffer: 20000                # frames kept per connection for replay
agents:
  pi:
    command: [pi-carrier-agent]
    cwd: /workspace
    env: {PI_CODING_AGENT_DIR: /home/agent/.pi}
    hooks:
      prepare: [node, /app/prepare.mjs]          # stdin: launch config JSON
      after_prompt: {command: [/app/upload.sh], timeout_s: 600}
      shutdown: [/app/cleanup.sh]
  claude:
    command: [claude-agent-acp]
```

More in [`examples/`](examples).

**Container images.** [`images/claude`](images/claude/Dockerfile) (Claude Code via
`claude-agent-acp`) and [`images/codex`](images/codex/Dockerfile) (Codex via `codex-acp`)
run an agent behind the proxy in listen or runner mode; build, login and
Cloud Run notes in [docs/images.md](docs/images.md).

## Protocol

### Handshake

```
GET /acp HTTP/1.1
Upgrade: websocket
Authorization: Bearer <token>
Acp-Connection-Id: <id>      # optional: re-attach to an existing connection
Acp-Last-Seq: <n>            # optional: frames already received on it

HTTP/1.1 101 Switching Protocols
Acp-Connection-Id: <id>
```

Then every WebSocket **text** message is one JSON-RPC frame, either direction.

### Reconnecting

Count the frames you receive on a connection (1, 2, 3, …). After a drop,
reconnect with `Acp-Connection-Id` and `Acp-Last-Seq: <count>`: frames after
that are replayed before anything new. If they have fallen out of the buffer
the socket closes with **4409**; an unknown/ended connection id gets **404**.
A connection with no socket attached is shut down after `idle_timeout_s`.

### Proxy methods

| Method | Params | Result |
|---|---|---|
| `_proxy/launch` | `{agent?, config?, env?}` | `{connection_id, agent, pid, workspace?}` — restores `config.workspace` (see [Workspace sync](#workspace-sync)), runs `prepare`, starts the agent. Optional: the first ACP frame auto-launches the default agent with no config. |
| `_proxy/status` | – | `{agent, pid, running, exit, stderr_tail, last_seq}` |
| `_proxy/shutdown` | – | `{}`; stops the agent, runs `shutdown`, ends the connection |

Notifications: `_proxy/agent_exited {code, signal, stderr_tail}`, and
`_proxy/workspace {event: "uploaded", dir, bytes, changes}`, `{event:
"unchanged", dir}` or `{event: "upload_failed", dir, error}` just before each
`session/prompt` response when workspace sync is on. Requests the agent never answered are failed with JSON-RPC error `-32603`
when it exits.

### Workspace sync

A client can have the proxy bring a session's working directory with it — the
same thing a pod's agent does when it restores its workspace from a bucket —
without the machine holding any storage credentials:

```json
{"workspace": {
  "dir": "/home/me/carrier-workspaces/run-42",
  "download_url": "https://storage.example.com/…/workspace.tar.gz?signature=…",
  "upload_url":   "https://storage.example.com/…/workspace.tar.gz?signature=…",
  "upload_headers": {"content-type": "application/gzip"},
  "exclude": ["*.jpg"]
}}
```

passed as `_proxy/launch` `config`. The archive is a gzipped tar of `dir`'s
contents; the URLs are plain HTTP (typically pre-signed object-storage URLs),
so the proxy knows no storage provider.

- **Restore**, before `prepare` and the agent start: `GET download_url` and
  extract into `dir`. A 404 means nothing was uploaded yet and `dir` starts
  empty. A `dir` that already has files is **kept** (a relaunch of the same run
  — its files are at least as new as the last upload) — unless its sync record
  shows the archive's version (`x-goog-generation`, else `ETag`) changed since
  this machine last synced it (another step uploaded): then its contents are
  **replaced** by the archive. The launch result reports `workspace: {dir,
  restore: "restored" | "empty" | "kept" | "replaced", files}`; a failed
  download fails the launch.
- **Upload**, after every turn and before `after_prompt`: compare `dir` (path,
  size, mtime; symlinks by target; minus `exclude`) with the last sync. No
  changes: no upload, `{event: "unchanged"}`. Otherwise tar `dir` (minus
  `exclude` patterns) and `PUT upload_url` with `upload_headers`, then notify
  `{event: "uploaded", bytes, changes: {added, modified, deleted, added_count,
  modified_count, deleted_count, truncated?}}` (sorted relative paths, each list
  capped at 500). The turn's response is held until it is done; a failure is
  reported as `upload_failed`, not as a failed turn, and retried next turn.
- **Sync record**: after each restore and upload the proxy writes
  `<workspace_root>/.carrier-sync/<sha256(dir)[:16]>.json` = `{dir, version,
  manifest}` (atomically). `dir` may not lie inside `.carrier-sync`.
- `dir` must lie inside `workspace_root`; without one, workspace sync is
  refused. Both URLs are optional. Needs `tar` on `PATH` (built into Linux,
  macOS and Windows 10+).

### Hooks

Hooks get `ACP_PROXY_CONNECTION_ID`, `ACP_PROXY_AGENT`, `ACP_PROXY_STATE_DIR`
(private per-connection dir) and `ACP_PROXY_CONFIG_FILE` (the launch config,
mode 0600) in their environment.

- **prepare** — stdin: the launch `config` as JSON. May print (last line) a JSON
  object `{env?, cwd?, args?, command?}` merged into the agent's spawn. Non-zero
  exit fails `_proxy/launch` with the hook's stderr.
- **after_prompt** — stdin: the `session/prompt` response frame. The response
  is held until the hook exits (or times out; default 300 s).
- **shutdown** — stdin: `{reason}`.

The agent inherits the proxy's environment **minus** every `ACP_PROXY_*`
variable, plus `agents.<name>.env`, `_proxy/launch` `env`, and the prepare
hook's `env`.

### Workspace clean-up

```yaml
workspace_autoclean_days: 7   # -1 never (default; installed runners: 7), 0 when the session ends, N days after it ended
```

Session directories are the direct children of `workspace_root` (carrier runs
each step in `<workspace_root>/<run_id>`). One is *live* while an open
connection opened a session (`session/new`, `load`, `resume`, `fork`) with it as
`cwd` (or a path below it) or as `config.workspace.dir`; a live directory is never deleted.

- `-1`: nothing is ever deleted, and `_proxy/remove_workspace` is refused
  (`reason: "disabled"`).
- `0`: a directory is deleted as soon as the last connection using it ends.
  **Warning**: if the same directory is reused across multiple connections —
  for example, carrier reconnects after a network drop or resumes a run across
  `waiting_quota` pauses — `0` deletes the directory after the first connection
  ends, before the next one starts. Use `N > 0` whenever a directory may be
  shared across connections. The startup sweep (and the hourly one) keeps a
  directory for a **1-hour grace period**: one whose activity marker is newer
  than an hour, or that has no marker yet (it gets one and waits an hour), is
  not deleted, so a restarted proxy does not destroy work a client is about to
  reconnect to. Only a connection ending (or `_proxy/remove_workspace`) deletes
  a directory immediately.
- `N > 0`: session activity is tracked in a sidecar marker
  (`<workspace_root>/.acp-janitor/<name>`), written on session start, session
  end, and each hourly sweep for live directories. A directory is deleted once
  its marker is older than `N` days. Directories with no marker (created before
  this feature was enabled) get one on the first sweep; the N-day clock starts
  from then, so no directory is deleted before the proxy has observed it for at
  least `N` days.

**Installed runners** (`acp-web-proxy install`) clean up without this setting:
the default there is 7 days, announced in the log at every start. Listen mode
and a `dial:` config of your own keep the default `-1`. As nobody chose it, the
runner's default deletes less than a `7` in `config.yaml`:

- only directories with a UUID in their name, as carrier's run ids have, so a
  checkout you put into `workspace_root` stays;
- only while carrier sends the directories its unfinished runs need (next
  paragraph), at least once in the last 24 hours. With a carrier that does not,
  or while the machine is offline, nothing ages out.

An explicit value always wins, `-1` included, and `install` keeps it.

**Runs that wait** (for a person, a quota) may have no connection for longer than
`N` days, which the proxy cannot see. Carrier sends the directories such runs
need with `_proxy/keep_workspaces {dirs}`, on connect and every hour. The sweep
spares them with any `N`, and their `N` days start again with every list. With
an explicit `N` and a carrier that does not send the list, a run that waits
longer than `N` days loses its directory.

Names starting with `.` are reserved for the proxy and rejected as workspace
dirs (`.carrier-sync`, `.acp-janitor`, `.tmp-*`). The sweep never ages out a
dot name or a symlink, with one exception: an orphan `.tmp-<name>` (its session
directory is gone and `<name>` is not live) **is** removed by every sweep, with
any `workspace_autoclean_days`, including `-1`, so leftovers of a crashed proxy
do not pile up. A symlink is refused as `config.workspace.dir` and as a
`session/new` / `session/load` `cwd` (also when a path component below the root
is a link, or the path resolves outside the real `workspace_root`), and
`_proxy/remove_workspace` refuses a symlink target with an error. A deleted
directory's sync record goes with it.

When `workspace_root` is configured the proxy sets `TMPDIR`, `TMP` and `TEMP`
for each agent to `<workspace_root>/.tmp-<session-name>/` (a sibling of the
session dir, created with mode 0700) **only when the launch has a
`config.workspace.dir`**. Temp files are isolated from the workspace archive and
are removed when the session ends regardless of `workspace_autoclean_days`.
Without a workspace sync dir there is no sibling: `TMPDIR` is
`<state_dir>/<connection>/.tmp`, which is removed at shutdown.

The `.tmp-<name>` scratch dir is removed on session end **always**, by design:
agents keep resume state in their home directories, not in `TMPDIR`, so nothing
that must survive a session may be put there.

Path checks for the `cwd` of a session that is opened (and a `cwd` chosen by
the prepare hook) under `workspace_root`: a first component starting with `.` is
refused (reserved), every existing component from the root down is `lstat`ed
and any symlink, dangling ones included, is refused, and a `cwd` nested inside
another live session's directory is refused. Remaining limit (TOCTOU): the
check is not a lock, so an agent can still swap a component *inside its own*
session directory for a link between the check and a later use; components
directly under the root cannot be swapped by a session's agent.

On shutdown the proxy waits at most 60 s for queued frames (e.g. a final upload
notification), kills a running prepare hook and cancels a workspace restore in
flight; stopping the process (SIGTERM/SIGINT) exits after 90 s at the latest.

### Dial mode

```yaml
listen: null
dial:
  url: wss://carrier.example.com/api/v1/acp/runners/connect
  token: env:CARRIER_RUNNER_TOKEN
  runner_id: my-laptop
```

The proxy keeps a **control** socket to `url` and announces itself with the
request `_proxy/register {runner_id, agents, default_agent, labels, version,
commit, hostname, os, arch, tz, agent_auth}`. `agent_auth`, and the notification
`_proxy/agent_auth {agents}` when it changes, say which agents are signed in
([docs/runners.md](docs/runners.md#agent-logins)). The client asks for a connection with
`_proxy/open {connection_id?, last_seq?, resume?, url?}`; the proxy then dials
a **data** socket to `<url>/connections/<connection_id>` which behaves exactly
like a listen-mode `/acp` socket (`url`, if given, must be on the same origin;
`resume: true` fails for an unknown connection instead of creating one).
`_proxy/close {connection_id}` ends one. `_proxy/remove_workspace {dir}`
deletes a session directory directly in `workspace_root` once its run ended
(`{removed: true}`, or `{removed: false, reason: "disabled" | "in use" |
"absent" | "not a directory" | "error"}`; an invalid path or a symlink is a
JSON-RPC error); it is honoured only when the machine enabled
[workspace clean-up](#workspace-clean-up), and never for a directory an open
connection still uses (liveness is the only guard). This method trusts the
authenticated dial client (carrier) and removes the directory immediately,
also right after a run ended and its activity marker was just touched; marker
age is only checked by the sweep.
`_proxy/keep_workspaces {dirs}` names every directory on the machine that an
unfinished run needs (`{kept: n}`, those inside `workspace_root`); it replaces
the list before, and the sweep spares them.
The control socket reconnects with
exponential backoff (`reconnect_s` … `reconnect_max_s`, with jitter) and stops
for good when the client refuses the token (HTTP 401/403, close 4401/4403).

### Local policy

```yaml
policy:
  allow_launch_env: false   # ignore `env` in _proxy/launch
  allow_stdio_mcp: false    # drop stdio MCP servers from session/new, load, resume and fork
```

Both default to `true`; `install` turns them off, so a remote client cannot
choose commands or environment variables on your machine. String values may
also be `file:PATH` (the file's trimmed contents).

### Error reporting (Sentry, opt-in)

Off by default. Set a DSN to report the proxy's own crashes and error log
lines to Sentry (listen mode, `run` and `supervise`; other commands never
report):

| Environment | config.yaml | Default |
|---|---|---|
| `SENTRY_DSN` | `sentry.dsn` | empty = off |
| `SENTRY_ENVIRONMENT` | `sentry.environment` | unset |
| `SENTRY_TRACES_SAMPLE_RATE` | `sentry.traces_sample_rate` | `0` (no traces) |

```yaml
sentry:
  dsn: env:ACP_PROXY_SENTRY_DSN   # or the DSN itself; SENTRY_DSN in the environment wins
  environment: home-lab
```

The release is `acp-web-proxy@<version>+<commit>` (the commit stamped at
build, `ACP_WEB_PROXY_COMMIT` in images). Events are flushed before the
proxy, the runner or the supervisor exits, including the runner's exit to
switch versions.

The proxy relays frames with users' code, prompts and secrets, so reporting is
deliberately narrow:

- only uncaught exceptions, unhandled rejections and `error`-level log lines
  (their message and a few structured fields such as `connection`, `agent`,
  `code`, `err`; never `stderr` tails); no console, HTTP or fetch
  breadcrumbs, no performance data unless you set a sample rate;
- no frames, request bodies, headers, cookies, local variables, user data or
  host name (all of the SDK's data collection is off);
- every string is scrubbed before sending: the configured `tokens`, the
  runner credential and poll token, `Bearer …`/`Basic …` values, JWTs, URL
  query strings (pre-signed URLs), credentials in URLs, quoted JSON snippets
  from parse errors and the home directory; values under keys such as
  `token`, `authorization`, `credential`, `password` or `secret` are dropped.

`SENTRY_DSN`, `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE` and
`SENTRY_TRACES_SAMPLE_RATE` are removed from agents' environments, so an
agent (or the tests it runs) does not report into the proxy's project; give an
agent its own under `agents.<name>.env` if it needs one.

### Agent identity (carrier credential broker)

Carrier can give an agent a run-scoped grant and URLs of its broker
(`<carrier>/mcp/proxy/<server>`, `<carrier>/llm-proxy/<provider>`) instead of
credentials, and require proof of which agent sends each request. With
`broker` set, the proxy rewrites those URLs in `session/new`, `load`, `resume` and `fork`
(ACP `mcpServers[].url`, and `_meta.carrier.credentials` /
`_meta.carrier.extra.llm_base_url` / `_meta.carrier.mcp_servers[].url`) to a forwarder on 127.0.0.1 that adds the
proof and streams the request on. The agent needs no changes.

```yaml
broker:
  # In a Kubernetes pod: a projected ServiceAccount token (audience = carrier's
  # AGENT_IDENTITY_AUDIENCE), read again for every request (the kubelet rotates
  # it) and sent as X-Carrier-Agent-Token.
  agent_token_file: env:ACP_PROXY_AGENT_TOKEN_FILE
  # On a runner: a P-256 device key (private JWK, created 0600 when missing);
  # each request carries an X-Carrier-Proof JWS {htm, htu, iat, jti, ath}.
  # device_key_file: /path/to/device-key.json
```

Unset or empty (an `env:` reference to an unset variable): URLs are passed
through untouched. Runners set this up themselves (see docs/runners.md).

#### Read-only git credentials

With `broker` set, the proxy also points git's credential helper for
`https://github.com` at itself (`acp-web-proxy git-credential`, through
`GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` in the agent's
environment, appended to any the environment already has; the agent's own
git config is untouched, and `GIT_TERMINAL_PROMPT=0` unless set). When carrier
marks a brokered server with `git_credentials` in
`_meta.carrier.mcp_servers`, `session/new` writes that server's forwarder URL
and grant to a per-connection file (0600, named in `ACP_GIT_CREDENTIALS_FILE`).
When git needs credentials, the helper POSTs to
`<forwarder>/mcp/proxy/<server>/git-credentials`; the forwarder adds the
identity proof and carrier answers with a short-lived, read-only token for the
step's repositories. So `git clone https://github.com/<owner>/<repo>.git`
works for the agent while the token never enters its context, a URL or
`.git/config`. The helper sends the grant only to the loopback forwarder and
only for `https://github.com`; without a marked server it answers nothing and
git fails as it would without credentials. Pushing is not covered: carrier
hands out read access only.

## Relation to ACP's remote transport

ACP's draft *Streamable HTTP & WebSocket transport* RFD defines `/acp`,
`Acp-Connection-Id` and WebSocket upgrade; this proxy follows those names. Its
v1 drops in-flight messages on reconnect — the proxy's numbered replay is what
fills that gap until the RFD's `Last-Event-ID` resumption lands.

## Development

```bash
npm install
npm run lint      # ESLint (typescript-eslint)
npm run typecheck # src and tests
npm test          # vitest; uses a fake ACP agent (test/fixtures/fake-agent.mjs)
npm run build     # also writes dist/build-info.json (version + git commit)
npm run smoke     # end-to-end check of the built CLI (test/smoke.mjs)
```

Build and typecheck use the native TypeScript 7 compiler installed as
`@typescript/native`. Type-aware ESLint uses the TypeScript 6 compatibility
package installed as `typescript` for its JavaScript compiler API.

CI runs in tiers (`.github/workflows/ci.yml`): `pr-gate` on every PR and push
(lint, typecheck, tests, actionlint, gitleaks, osv-scanner), `full-suite` on
pushes to main and staging, PRs labelled `full-ci`, dispatch and weekly (pack +
install + smoke test on Node 20 and 22, coverage, the carrier proof
cross-check).

Releases are automatic: once the full suite passes on a push to main, CI tags
it `vX.Y.Z`, smoke-tests its packed tarball and publishes a GitHub release.
`X.Y` comes from package.json, `Z` is the number of commits on main; nothing is
pushed to main. For a minor or major release, set `version` in the PR.
Development happens on `staging`: a push there makes the pre-release
`vX.Y.Z-staging.N` the same way.
