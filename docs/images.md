# Container images: Claude Code and Codex

Two Dockerfiles run a coding agent behind acp-web-proxy, for a Kubernetes pod,
Cloud Run, a VM or `docker run`:

| Image | Dockerfile | Agent | ACP adapter |
|---|---|---|---|
| `acp-web-proxy:claude` | [`images/claude/Dockerfile`](../images/claude/Dockerfile) | Claude Code (`@anthropic-ai/claude-code`) | `claude-agent-acp` (`@agentclientprotocol/claude-agent-acp`) |
| `acp-web-proxy:codex` | [`images/codex/Dockerfile`](../images/codex/Dockerfile) | Codex (`@openai/codex`) | `codex-acp` (`@zed-industries/codex-acp`) |

Both build on the `agent-base` target of the root [`Dockerfile`](../Dockerfile):
the proxy built from this checkout, `git`, `openssh-client`, `ripgrep`, and
`tini` as PID 1. They run as `node` (uid 1000) in `/workspace`. Agent versions
are pinned with build args (`CLAUDE_CODE_VERSION`, `CLAUDE_AGENT_ACP_VERSION`,
`CODEX_VERSION`, `CODEX_ACP_VERSION`); they never update
themselves inside a container. The proxy does in runner mode, when carrier asks
([below](#updates)).

## Build

From the repository root:

```bash
docker build --target agent-base \
  --build-arg ACP_WEB_PROXY_COMMIT=$(git rev-parse HEAD) -t acp-web-proxy:agent-base .
docker build -f images/claude/Dockerfile -t acp-web-proxy:claude .
docker build -f images/codex/Dockerfile  -t acp-web-proxy:codex .
```

`BASE_IMAGE` points an agent image at another base (e.g. one pushed to your
registry: `--build-arg BASE_IMAGE=registry.example.com/acp-web-proxy:agent-base`).

## Login

Credentials come in at run time; none are baked into an image.

**Claude Code**

- A Claude subscription: run `claude setup-token` once on any machine, log in
  in the browser, and pass the printed token as `CLAUDE_CODE_OAUTH_TOKEN`. It
  is valid for about a year and allows inference only; renew it with another
  `setup-token`. Do not copy `~/.claude/.credentials.json` into a container:
  its refresh token rotates, so the copy (or your laptop) stops working.
- An API key: `ANTHROPIC_API_KEY`.

When a subscription runs out of quota, carrier parks the step
(`waiting_for_quota`) and continues after the reset
([runners.md](runners.md#usage-limits)).

**Codex**

- An API key: `CODEX_API_KEY` or `OPENAI_API_KEY`.
- A ChatGPT plan: `codex login --device-auth` writes `auth.json` into
  `$CODEX_HOME` (`/home/node/.codex`) and refreshes it itself, so mount a
  writable, persistent volume there and log in once inside the container:
  `docker run -it -v codex-home:/home/node/.codex --entrypoint codex acp-web-proxy:codex login --device-auth`.

Without a login the agent still answers `initialize`; `session/new` (Codex) or
the first prompt (Claude) fails with an authentication error.

## Listen mode (default command)

The image serves its agent at `ws://<host>:8000/acp` with the config in
`images/<agent>/config.yaml`; clients send `Authorization: Bearer $ACP_PROXY_TOKEN`.
This is how a carrier agent pod runs it (carrier generates the token):

```bash
docker run -p 8000:8000 -e ACP_PROXY_TOKEN=$(openssl rand -hex 16) \
  -e CLAUDE_CODE_OAUTH_TOKEN acp-web-proxy:claude
```

Your own config: mount it and pass `--config <file>`.

## Runner mode (dial-out to carrier)

For a host with no inbound access (Cloud Run, a VM behind NAT) the proxy dials
carrier instead ([runners.md](runners.md)). Its config, runner credential and
device key live in `$ACP_WEB_PROXY_HOME` (`/var/lib/acp-web-proxy`), so enroll
once with a persistent volume there, then run:

```bash
# once: prints an approval number; approve it in carrier (Runners → Approve device)
docker run -it -v runner-home:/var/lib/acp-web-proxy acp-web-proxy:claude \
  install https://carrier.example.com --agents claude --no-service --no-global --wait
# then, as long as you like
docker run -d -v runner-home:/var/lib/acp-web-proxy -e CLAUDE_CODE_OAUTH_TOKEN acp-web-proxy:claude run
```

On a platform without volumes (Cloud Run) store the three files
of the enrolled home (`config.yaml`, `credentials.json`, `device-key.json`) as
secrets, mount them at `/var/lib/acp-web-proxy` and enroll with `--updates off`:
an installed version would be lost with the container. The runner holds no
inbound port, but it has to stay up: on Cloud Run use one always-on instance
with CPU always allocated (or a worker pool).

### Updates

The proxy updates itself in a container as on any other machine
([runners.md](runners.md#updates)): carrier names a release, and the proxy
installs it while its agents are idle and rolls back if it does not connect.
This needs:

- the writable volume at `/var/lib/acp-web-proxy`: new versions go to
  `versions/` there and survive a recreated container;
- an image built with `ACP_WEB_PROXY_COMMIT` (see [Build](#build)), so carrier
  can tell which release it runs;
- network access to GitHub and the npm registry, and about 1.3 GB of memory for
  the build at its peak.

The installed version is started even when a later image has a newer proxy; to
prefer the image, delete `versions.json` in the home. The agent CLI and its
adapter still need a new image. To update by new images only, enroll with
`--updates off`; a container enrolled that way earlier changes with
`updates.mode: carrier` in its `config.yaml` and a restart.

Steps run in `~/carrier-workspaces/<run_id>`, which a container loses on
restart: give the agent carrier's `s3` addon so the workspace is restored and
saved after every turn ([runners.md](runners.md#workspace)).
