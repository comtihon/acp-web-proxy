# Runners: connecting a machine to carrier

A **runner** is an `acp-web-proxy` in dial mode on a machine carrier cannot
reach (a laptop, a VM behind NAT). It dials carrier, announces its local ACP
agents (Claude Code, Codex, …), and carrier drives them in workflow steps.

```
acp-web-proxy (runner) ──control socket──► carrier  /api/v1/acp/runners/connect
                       ──data socket(s)──► carrier  /api/v1/acp/runners/connect/connections/<id>
```

## Install

```bash
npx -y github:comtihon/acp-web-proxy#main install https://carrier.example.com
```

`install`:

1. finds carrier's API (the URL may be the API or the carrier-bridge UI, whose
   `config.js` names the API);
2. detects local agents (`claude` → `claude-agent-acp`, `codex` → `codex-acp`).
   An adapter on PATH is used as it is, otherwise it runs through `npx`
   ([Codex adapter](#codex-adapter));
3. installs itself globally when run from an `npx` cache, so the service has a
   stable path;
4. writes `config.yaml` into the home directory (below) and starts a user
   service (launchd / systemd --user / a Windows logon task) running
   `acp-web-proxy run`;
5. asks carrier for an enrollment and prints the **approval number**; it does
   not wait (the service polls), so an agent running the command is not held
   past its tool timeout.

Other commands: `status [--json]`, `logs [-n N]`, `uninstall [--purge]`,
`runner key` (prints the public device key, below), `run` (what the service
executes).

Home directory (`ACP_WEB_PROXY_HOME` overrides):

| OS | Path |
|---|---|
| macOS | `~/Library/Application Support/acp-web-proxy` |
| Linux | `$XDG_CONFIG_HOME/acp-web-proxy` (`~/.config/acp-web-proxy`) |
| Windows | `%APPDATA%\acp-web-proxy` |

Files: `config.yaml`, `credentials.json` (0600), `enrollment.json`,
`status.json`, `logs/proxy.log`, `state/` (per-connection state).

## Enrollment: approval by number

```
runner                                   carrier                              user (carrier UI)
POST /api/v1/acp/runners/enrollments ──► pending enrollment
  {hostname, os, arch, tz, version,      ◄── {enrollment_id, poll_token, code,
   agents, default_agent, device_key}         expires_at, interval_s, approve_url?}
prints "enter 482 913"
                                                                              opens Runners → Approve device,
                                         POST …/enrollments/lookup {code} ◄── types 482913
                                         ──► {enrollment: hostname, os, agents, ip, …}
                                         POST …/enrollments/{id}/approve ◄── Approve (name, visibility, agents)
                                              {code, name, visibility, team_id, agents}
GET …/enrollments/{id}/poll ─────────►   (Authorization: Bearer <poll_token>,
                                          X-Carrier-Proof: <device-key proof, ath = hash of poll_token>)
  ◄── {status: "approved", runner_id, runner_name, token}   (once; afterwards 410)
```

- The **code** (6 digits) only selects which pending enrollment is approved.
  The credential is released only to the holder of the **poll_token**, which
  never leaves the machine. The code never appears in a URL.
- Codes are unique among pending enrollments, single-use, stored hashed, and
  expire (`ACP_RUNNER_ENROLLMENT_TTL_S`, default 600 s).
- Lookup/approve need a logged-in user with WRITE (and, when
  `ACP_RUNNER_ENROLL_ROLES` is set, one of those roles; super admins always).
  Wrong codes are limited per user (5 per 10 min); enrollment creation per IP.
- The approver owns the runner (private by default) and the agent definitions
  created for it (`default_runtime: "runner"`, `protocol: "acp"`).

Poll statuses: `pending`, `approved` (with token), `denied`, `expired`;
HTTP 410 once the token was handed out, 404 for an unknown enrollment.

### Pre-authorised machines

Carrier approves an enrollment on its own, without the number, when one of
its definition repositories lists this machine's device key in a runner file.
Every poll carries an `X-Carrier-Proof` (see below) signed with the device key
sent as `device_key`, with `htm: GET`, `htu` = the poll URL and `ath` =
base64url SHA-256 of the poll token, so carrier knows the poller holds the
private key. To pre-authorise a machine, run `acp-web-proxy runner key` on it
(`--home` / `--device-key` as for `install`; the key is created when missing)
and paste the output into the runner file. It prints JSON:

```json
{
  "device_key": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" },
  "device_key_thumbprint": "<RFC 7638 thumbprint>"
}
```

It prints only the public key. A carrier without definition repositories
ignores the header and waits for the number as before.

## Runner credential

`token` = `<runner_id>.<secret>`; carrier stores a hash of the secret. Sent as
`Authorization: Bearer <token>` on the control and data sockets and on
`DELETE /api/v1/acp/runners/self` (self-revoke, used by `uninstall --purge`).
Deleting the runner in carrier revokes it: sockets are refused with HTTP 403
(or closed with **4403**), and the proxy stops reconnecting and reports
`revoked`.

## Device key and request proofs

`install` creates a P-256 **device key** (`device-key.json` in the home
directory, 0600; `--device-key <file>` or `ACP_WEB_PROXY_DEVICE_KEY` picks
another path) and sends its public JWK as `device_key` with the enrollment.
`run` makes sure carrier holds it before connecting: if `credentials.json` has
no matching `device_key_thumbprint` (a runner enrolled before device keys, or a
new key file), it calls

```
PUT /api/v1/acp/runners/self/device-key   Authorization: Bearer <token>
  X-Carrier-Proof: <proof signed with the key, ath = hash of the token>
  {"device_key": {kty, crv, x, y}}         ◄── {runner_id, device_key_thumbprint}
```

and records the thumbprint. From then on every request an agent makes to
carrier's credential broker (`/mcp/proxy/…`, `/llm-proxy/…`) goes through a
loopback forwarder that adds `X-Carrier-Proof`: an ES256 JWS with header
`{typ: "carrier-proof+jwt", alg: "ES256", jwk}` and claims `htm` (method),
`htu` (URL without query), `iat`, `jti` (unique), `ath` (base64url SHA-256 of
the grant the request carries). While the key is not registered (an older
carrier: 404; carrier holds another key: 403) requests go without proof, which
carrier accepts until it enforces agent identity. Replacing a key that carrier
already holds needs a proof from the old one: delete the runner and install
again (`--reenroll`).

The same forwarder serves git: agents on a runner get a credential helper for
`https://github.com` that fetches a read-only token from carrier when git
needs one (README, *Read-only git credentials*). The token is minted per
request against the step's grant and is never written to disk.

## Control socket

JSON-RPC 2.0, one frame per text message.

| Direction | Method | Params | Result |
|---|---|---|---|
| runner → carrier | `_proxy/register` | `{runner_id, agents, default_agent, labels, version, commit, hostname, os, arch, tz, workspace?, updates: {mode, source, supervised}, agent_auth}` | `{runner_id, name}` |
| carrier → runner | `_proxy/open` | `{connection_id, last_seq, resume}` | `{connection_id}` |
| carrier → runner | `_proxy/close` | `{connection_id}` | `{}` |
| carrier → runner | `_proxy/ping` | – | `{connections}` |
| carrier → runner | `_proxy/update` | `{ref, sha}` | `{accepted, state, reason?}` (see [Updates](#updates)) |
| runner → carrier | `_proxy/update_status` (notification) | `{state, ref?, sha?, error?}` | – |
| runner → carrier | `_proxy/agent_auth` (notification) | `{agents}` (see [Agent logins](#agent-logins)) | – |

- `_proxy/open` makes the runner dial `<connect url>/connections/<connection_id>`,
  a data socket that behaves exactly like a listen-mode `/acp` socket
  (replay after `last_seq`). With `resume: true` the connection must already
  exist (error otherwise); without it a new connection is created.
- `url` in `_proxy/open` is accepted only on the same origin as the connect URL.
- Both sides ping; the runner reconnects with exponential backoff (1 s … 60 s,
  jitter). HTTP 401/403 or close code 4401/4403 = revoked: no reconnect.
- Carrier keeps one control socket per runner; a new one replaces the old
  (closed with 4000). Live sockets are held in memory, so carrier must run as a
  single replica (or route a runner's sockets to one replica).

## Agent logins

A connected runner can still have an agent nobody signed in to. The runner
finds that out without a model call and tells carrier, as `agent_auth` in
`_proxy/register` and as `agents` in `_proxy/agent_auth`. Both have every
offered agent:

```json
{"claude": {"signed_in": "no", "checked_at": "2026-12-28T15:00:00.000Z"},
 "gemini": {"signed_in": "unknown", "checked_at": null}}
```

`signed_in` is `yes`, `no` or `unknown`. Nothing else is sent: the CLIs also
print the account, which is not sent, logged or stored. A carrier that does not
know the field or the notification ignores it.

- **Check.** Claude: `claude auth status` (Claude Code 2.1.318 or newer; older
  versions could lose the login during this command, or take it for a prompt).
  Codex: `codex login status`. It runs as the runner's user with the agent's
  `env` and `cwd` from `config.yaml`, so with its `CLAUDE_CONFIG_DIR` or
  `CODEX_HOME`: when connecting and every 10 minutes. An answer that takes
  longer than 10 seconds counts as `unknown`; sessions never wait for it.
- **`unknown`**: other agents, a CLI that is missing or too old, an agent with a
  `prepare` hook (its environment is decided per launch), and Codex without a
  stored login but with an API key in its environment or its own
  `model_provider` or `profile`.
- **Real answers win.** The check sees the stored login only; one that was
  revoked on the server still looks fine. So an agent that answered
  "Authentication required" is `no` at once, and stays so (also after a restart
  of the runner; `state/agent-auth.json`) until a turn succeeds or the stored
  login is another one. When the check cannot tell, a refusal counts for 30
  minutes. A successful turn makes an agent `yes` the same way.

To sign in, run `claude auth login` or `codex login` on the machine as the user
that runs acp-web-proxy, with the agent's `CLAUDE_CONFIG_DIR` or `CODEX_HOME`
if `config.yaml` sets one. The next check notices.

## Codex adapter

Codex runs through `@agentclientprotocol/codex-acp`. The package used before,
`@zed-industries/codex-acp`, is deprecated, gets no updates and does not report
the account's quota. Updating acp-web-proxy does **not** change the adapter of an
installed runner: the command is in the machine's `config.yaml`, which only you
change. What to do depends on the `command` of `agents.codex` there:

- `[npx, -y, "@zed-industries/codex-acp"]`: replace the package name with
  `@agentclientprotocol/codex-acp` and restart the service. (Running
  `acp-web-proxy install <url>` again does both, but writes the whole `agents`
  section anew.)
- `[codex-acp]`: the global package decides. Both packages install a command of
  that name, so remove the old one first; the config stays as it is:

  ```bash
  npm ls -g @zed-industries/codex-acp     # is it the old one?
  npm uninstall -g @zed-industries/codex-acp
  npm install -g @agentclientprotocol/codex-acp
  ```

In both cases add this to `agents.codex`, so that you are asked before risky
actions as before (new installs and the image have it):

```yaml
    env: {CODEX_CONFIG: '{"approvals_reviewer":"user"}'}
```

`install` prefers a `codex-acp` on PATH too and cannot tell the two apart by
name: with the old one installed, a new runner uses it until it is replaced.

What is different for a client:

| | `@zed-industries` 0.16.0 | `@agentclientprotocol` 2.18.0 |
|---|---|---|
| Codex | built in (0.137) | its own `@openai/codex` (^0.180.0, a download of several hundred MB at the first start), or the one in `CODEX_PATH` |
| `authenticate` methods | `chatgpt`, `codex-api-key`, `openai-api-key` | `chat-gpt`, `api-key` (`CODEX_API_KEY`, then `OPENAI_API_KEY`); some only for clients that support them |
| Session modes | `read-only`, `auto`, `full-access` | `read-only`, `workspace-write`, `agent`, `agent-full-access`, and permission profiles |
| Config options | `mode`, `model`, `reasoning_effort` | the same, and `fast-mode` |
| Quota | not reported | `quota/status`, `quota/status_update` |
| Usage limit | error `-32603` | error `-32003` ([Usage limits](#usage-limits)) |

Without the `CODEX_CONFIG` above, a new session starts in `agent`, where Codex
reviews actions itself and asks the client less often. With it, a directory
without Codex settings starts in `workspace-write` (the old adapter: `read-only`
until the directory was trusted), and a `sandbox_mode` in your `config.toml`
stays. The value wins over `approvals_reviewer` in `config.toml`: remove it to
let Codex review. `INITIAL_AGENT_MODE` overrides your sandbox setting too.

In a container the adapter comes with the image: unlike an update of
acp-web-proxy, a newer image does change the adapter of an existing runner. The
Codex image sets `CODEX_CONFIG` itself, so this also holds for a `config.yaml`
that does not name it. To let Codex review there, set `CODEX_CONFIG: '{}'` in
the agent's `env`.

## Updates

Carrier decides **which** version of acp-web-proxy a runner runs; the machine
decides **whether** and **from where** it updates. Carrier can only name a
release (tag + commit) over the runner's authenticated control socket; it
cannot change any of the settings below.

```yaml
# config.yaml (written by `install`, kept across reinstalls)
updates:
  mode: carrier          # carrier (default): accept carrier's requests; off: never update
  source: github:comtihon/acp-web-proxy   # npm package spec installed from; no '#ref'
  window: "01:00-05:00"  # optional, local time; may wrap midnight
  idle_wait_s: 21600     # give up when no window/idle moment comes within this
  verify_timeout_s: 120  # a new version must connect to carrier within this
  install_timeout_s: 900
```

`acp-web-proxy install --updates off` (or `carrier`) sets `mode`; edit the file
and restart the runner (`acp-web-proxy install <url>` again) to change the rest.

### What happens

The service runs `acp-web-proxy supervise`, which starts `acp-web-proxy run`
and stays up across updates. When carrier sends `_proxy/update {ref, sha}`:

1. The runner checks the request: `updates.mode` must be `carrier`, `ref` a
   release tag (`vX.Y.Z`), `sha` a full 40-character commit. Branches and short
   shas are refused. Nothing is installed from anywhere but `updates.source`.
2. It waits until no agent is working on a turn (and the window is open), at
   most `idle_wait_s`.
3. It runs `npm install --prefix <home>/versions/<sha> <source>#<sha>` — next
   to, not over, the running version — and checks that the new build is
   exactly that commit (the commit npm resolved, or the one stamped into
   `dist/build-info.json`) and that `--version` runs.
4. It records the build as the *trial* in `<home>/versions.json` and exits
   with code 75. The supervisor starts the trial and keeps it when it
   registers with carrier within `verify_timeout_s`; otherwise it stops it and
   starts the previous version again (rollback). A version that keeps crashing
   right after start is replaced by the one before it the same way.
5. Progress goes to carrier as `_proxy/update_status`: `waiting`,
   `installing`, `restarting`, then `done` or `failed` (with `error`), the last
   one sent by whichever version comes up.

The runner keeps its identity: credentials, device key and config stay in the
home directory, which updates never touch. `<home>/versions/` holds the current
and the previous build; older ones are removed. Running `install` again resets
to the globally installed version.

`acp-web-proxy status` shows the running version and commit and the update
mode. A runner started with `run` directly (not by the supervisor, e.g. a
service installed by 0.4.x) refuses updates: run `install` once more.

### Releases

A release is a git tag `vX.Y.Z` on a commit of `main` whose `package.json` has
version `X.Y.Z`. CI creates it after every merge to `main` whose full suite
passes, together with a GitHub release that names the commit. Merges to `staging`
make pre-releases `vX.Y.Z-staging.N`, which carrier takes only when told to; publishing a
release does not update any runner. Tags are never moved: a runner installs the commit, not
the tag, and checks it got that commit.

## Local policy

`config.yaml` written by `install` sets:

```yaml
policy:
  allow_launch_env: false   # ignore `env` in _proxy/launch
  allow_stdio_mcp: false    # drop stdio (local command) MCP servers from session/new, load, resume and fork
```

A runner executes what carrier asks on the user's machine; these keep carrier
from choosing local commands or environment. Carrier also never sends its own
credentials to a runner: no step `env_vars`, no backend API keys, no tool
secrets. What an agent is granted does travel: a data source grant (scoped to
the run and its ticked operations, valid for `DATASOURCE_GRANT_TTL_SECONDS`)
and the bearer tokens of the HTTP MCP servers its `mcp` addon enables. Agents
still answer permission requests automatically during a run, as they do in
pods: connect a machine only for agents you are happy to let carrier's
workflows drive.

## Error reporting

A runner can report its own crashes and error log lines to Sentry. It is off
unless a DSN is set, either in the service's environment (`SENTRY_DSN`,
`SENTRY_ENVIRONMENT`) or in `config.yaml`:

```yaml
sentry:
  dsn: https://<key>@o0.ingest.sentry.io/<project>
  environment: my-laptop
```

`install` keeps an existing `sentry:` block when it rewrites `config.yaml`.
The supervisor and the runner it starts both report (tagged `mode:
supervisor` / `mode: runner`): rollbacks and crash loops show up as errors,
and queued events are flushed before either exits. The runner credential,
the poll token and the device key never leave the machine: see
[Error reporting](../README.md#error-reporting-sentry-opt-in) for what is
sent and what is scrubbed.

## Isolation between agents on one machine

Carrier scopes grants **per agent definition**: each step gets its own agent
process and only the MCP servers and data source operations of its own
agent's addons in `session/new`. That separation holds inside carrier's
protocol only. On the machine, every agent the runner starts:

- runs as **the same OS user** with a shell, so it can read whatever that user
  can — other runs' directories under `workspace_root`, files an agent wrote
  its tokens to, environment variables of the user's other processes, and the
  user's own credentials (`~/.config/gcloud`, `~/.codex`, `~/.claude`, …);
- loads **the user's own agent configuration**: MCP servers configured locally
  (`~/.claude.json`, `~/.codex/config.toml`, project `.mcp.json`) and
  connectors are available to every agent on the machine, whatever its addons
  in carrier say.

So treat a machine as **one trust domain**: anything granted to one agent on
it — and anything the user has configured locally — is reachable by every
agent that runs there. Put agents that must not share access on different
machines (or OS users). To keep local MCP servers out of runner agents, give
the runner's agents their own configuration directory in `config.yaml`
(`agents.<name>.env`: `CODEX_HOME` holding only `auth.json`, or
`CLAUDE_CONFIG_DIR` with only the login).

## Workspace

`install` sets `workspace_root: ~/carrier-workspaces`; the runner reports it in
`_proxy/register` and creates a session's `cwd` when it lies inside it.
Carrier runs each step in `<workspace>/<run_id>` unless the agent sets
`agent_input.acp_cwd` (e.g. a checkout of your repository).

When the agent has an `s3` addon, carrier passes signed URLs in
`config.workspace` and the runner restores the step directory from the run's
workspace archive before the agent starts and uploads it after every turn
(README, *Workspace sync*) — the same archive a pod agent of that run uses.
Parallel steps of one run share the directory and the archive: the last
upload wins. A turn that changed no files skips the upload
(`_proxy/workspace {event: "unchanged"}`); otherwise the `uploaded` event lists
the added/modified/deleted paths. On relaunch, a non-empty directory is kept
unless the archive's version moved since this runner last synced it (the record
in `<workspace_root>/.carrier-sync/`) — then it is `replaced` by the archive.

The runner frees the disk again:

| Run | Its directory is deleted |
|---|---|
| completed, cancelled, rejected or deleted | at once, when carrier asks for it (`_proxy/remove_workspace`) |
| failed | 7 days after its last use, so it can be retried until then |
| ended while the machine was offline | 7 days after its last use |
| running, or waiting for a person, an agent or a quota | never; carrier tells the runner which ones these are (`_proxy/keep_workspaces`) |

Directories from before the clean-up existed are watched for 7 days first. A
directory whose name has no UUID in it, such as a checkout of yours, stays. So
does everything as long as carrier does not send its list of unfinished runs.

`workspace_autoclean_days` in `config.yaml` changes this: `-1` keeps everything
and refuses carrier's requests, another number sets the days, `0` deletes as soon
as a session ends (not for carrier: a run opens several). A number you set also
applies to directories with other names and without carrier's list. Run
`acp-web-proxy install <url>` again, or restart the service, to apply it. See the
README, *Workspace clean-up*.

What a killed proxy left in `<home>/state` (launch settings and temporary files of
its connections) is removed a day later, at the next start.

## Usage limits

When a subscription agent runs out of quota, carrier parks the step
(`waiting_for_quota`) until the reset and continues in the same session (or
reloads it with `session/load` when the connection is gone). Signals used:

- Claude (`claude-agent-acp`): `usage_update._meta["_claude/rateLimit"]`
  (`status`, `resetsAt`, `rateLimitType`) and the `session/prompt` error
  (`-32603`, message `Internal error: You've hit your limit · resets 3pm (Europe/Berlin)`).
- Codex (`@agentclientprotocol/codex-acp`): `quota/status_update` with every
  window of the account, and the `session/prompt` error `-32003` with Codex's
  text as message and, when known, `data.poolId`, `data.meterId` and
  `data.resetsAt`.
- Codex (the deprecated `@zed-industries/codex-acp`): `session/prompt` error `-32603` with
  `data.codex_error_info: "usage_limit_exceeded"` and `data.message`
  `"… Try again at 3:42 PM."` (runner-local time; the runner reports `tz`).
