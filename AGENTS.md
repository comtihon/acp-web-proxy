# AGENTS.md

Working rules for coding agents (Codex, Claude Code, …) in this repository.
This file is canonical; `CLAUDE.md` only imports it. Read `README.md`
(protocol, hooks, workspace sync, policy) and `docs/runners.md` (enrollment,
credentials, updates, isolation) before changing behaviour they describe.

## What this is

acp-web-proxy serves a local ACP (Agent Client Protocol) agent over WebSocket.
It spawns agent processes (codex, claude, pi, …) that speak newline-delimited
JSON-RPC on stdio and relays their frames to a client: in **listen mode** an
HTTP server with `/health` and a bearer-token WebSocket; in **dial mode** a
runner on the user's machine that connects out to carrier's control socket.
It runs agents **on the user's own machine on behalf of a remote
orchestrator**: every input from the socket is untrusted, and every bug is a
potential local code-execution or data-exposure bug.

Stack: Node >= 20, TypeScript (strict, ES2022, `module: NodeNext`, ESM),
runtime deps only `ws` and `yaml`, tests with Vitest. No framework, no bundler.

## Commands

```bash
npm ci                 # also builds (prepare) and stamps dist/build-info.json
npm run lint           # ESLint (typescript-eslint, type-aware); errors fail
npm run typecheck      # tsc over src/ and test/ (tsconfig.test.json)
npm test               # vitest run: unit + in-process integration tests
npm run test:coverage  # same with v8 coverage (CI full tier)
npm run build          # tsc to dist/ + build stamp
npm run smoke          # end-to-end check of dist/cli.js (test/smoke.mjs)
```

The carrier proof cross-check in `test/broker.test.ts` needs `python3` with
PyJWT and cryptography; without them it skips locally (CI's full tier sets
`ACP_PROXY_REQUIRE_PYTHON=1`, which turns the skip into a failure). Some tests
assume POSIX paths and fail on Windows; CI runs on Linux.

## Workflow

- Work on a branch and open a PR against `staging`. Never push to `staging` or
  `main`, never force-push a shared branch, never merge your own PR.
- Small, focused commits in the history's style: Conventional Commits with an
  optional scope (`feat(broker): …`, `fix: …`, `ci: …`, `docs: …`), imperative,
  lower case, a body that says why. Bug fixes found along the way go in their
  own commit.
- One concern per PR. No drive-by refactors, renames or reformatting of code
  you are not otherwise changing.
- Every merge to `staging` makes the pre-release `vX.Y.Z-staging.N`; a pull
  request from `staging` to `main` releases.
- Releases are automatic: every merge to `main` that passes `full-suite` is
  tagged `vX.Y.Z` and published as a GitHub release. `X.Y` comes from
  `package.json`, `Z` is the number of commits on `main`; the tag names a
  release commit next to `main` that has the full version. Do not touch
  `version` for a patch; for a minor or major release set it in the PR. Never
  create, move or delete tags: carrier pins runners to a tag's commit.
- Update `README.md` / `docs/runners.md` in the same PR when protocol, config
  keys, CLI flags or security behaviour change.

## Definition of done

1. `npm run lint`, `npm run typecheck` and `npm test` pass locally (CI's
   `pr-gate` runs exactly these plus actionlint, gitleaks and osv-scanner).
2. New behaviour has tests; a bug fix has a test that failed before it.
3. No new lint warnings. The baseline warnings in `eslint.config.js` are debt:
   touch a line that has one, fix it.
4. If you changed the CLI, packaging, `scripts/`, the build stamp, spawning or
   anything a released install depends on, add the `full-ci` label to the PR:
   it runs `full-suite` (pack, install, smoke test on Node 20 and 22, coverage,
   the carrier verifier cross-check) and the release dry run. `full-suite`
   also runs on every push to `main` and `staging`, before their builds.
5. Docs updated; PR description says what changed, why, and how it was tested.

## TypeScript

- `strict` stays on. No `any` in new code: use `unknown` and narrow, or a
  declared interface (`JsonRpc`, `ProxyConfig`, …). No `@ts-ignore` /
  `@ts-expect-error` / `eslint-disable` without a comment giving the reason.
- ESM with `NodeNext`: relative imports carry the `.js` extension
  (`import { x } from "./config.js"`); Node built-ins use the `node:` prefix;
  type-only imports use `import type`.
- Validate external input at the boundary and turn it into typed values once:
  config goes through `normalizeConfig` (`config.ts`), launch configs and
  workspace requests through their parsers (`parseWorkspaceSync`). Do not
  `String()` an unknown object; check its type first.
- Errors: throw `Error` with a message that names the config key or method.
  Catch only where you can act, log with context (`connection`, `agent`), and
  never swallow silently except the documented cases (EPIPE after exit).
- Keep modules single-purpose (`spawnCommand.ts`, `hooks.ts`, `workspace.ts`,
  …); export pure helpers so they can be unit-tested (`globToRegExp`,
  `diffManifests`, `resolveSpawn`).

## Node runtime patterns

- Async with `async`/`await`; no floating promises. Fire-and-forget only as
  `void promise` with its own `.catch` that logs.
- Per-connection ordering matters: client frames are serialised through the
  `inbound` promise chain, agent frames through `outbound`. Keep that; never
  process two frames of one connection concurrently.
- Every timer and interval is cleared on close, and `unref()`ed when it must
  not keep the process alive. Every child process, socket and server gets a
  close path; tests rely on `close()` returning only after cleanup.
- Logging goes through `Logger` (`log.ts`): one JSON line on stderr, a short
  constant `msg` and structured fields. stdout belongs to the CLI's output.
- Never block the event loop in request paths: no `*Sync` fs or child-process
  calls there (they are fine in CLI commands, install and startup).

## WebSocket and ACP protocol

- Frames are relayed **unmodified** unless policy or the broker must change
  them; the client counts frames for replay (`Acp-Last-Seq`). Anything that
  reorders, drops or duplicates frames breaks reconnect.
- Methods under `_proxy/` are answered by the proxy and never reach the agent.
  New proxy methods and notifications use that prefix and are documented in
  the `connection.ts` header and `README.md`.
- Answer every request that has an `id`: a result or a JSON-RPC error with the
  standard codes (-32700 parse, -32600 invalid, -32601 unknown method, -32603
  internal). Pending requests fail when the agent dies.
- Text frames only, bounded buffers: the replay ring buffer, stderr tails
  (64 KiB) and change lists (500) are capped. Any new buffer gets a cap.
- Dial mode: only accept URLs on the control socket's origin (`sameOrigin`),
  back off with jitter, and stop reconnecting once carrier refuses the token.

## Process spawning and machine security

- Spawn with an argv array through `spawnArgv` / `resolveSpawn`
  (`spawnCommand.ts`), never `shell: true`, `exec` or a string command line.
  On Windows `.cmd` shims go through `cmd.exe` with every argument escaped;
  do not bypass that (CVE-2024-27980).
- Agents run in their own process group and are stopped with `killTree`.
- Respect the local policy: with `allow_launch_env: false` the client cannot
  set environment variables, with `allow_stdio_mcp: false` stdio MCP servers
  (local commands) are dropped from `session/new` / `session/load`. New
  features that let the remote side choose a command, path or env var need an
  equivalent policy switch, off for installed runners.
- Agent environments come from `baseEnv()`, which strips `ACP_PROXY_*`. Never
  pass the proxy's own tokens, the runner credential or the device key to an
  agent or hook.
- Secrets: never log tokens, `Authorization` headers, pre-signed URLs, grant
  tokens or key material (log names and lengths, not values). Compare tokens
  with `timingSafeEqual` (`tokenOk`). Files with secrets are written atomically
  (temp file + rename) with mode `0o600` in `0o700` directories, as `Home` and
  `DeviceKey` do. Never commit real credentials; tests use obvious dummies.
- Filesystem boundaries: client-supplied paths must be absolute and inside
  `workspace_root` (check with `relative(resolve(root), resolve(p))`, reject
  `..` and absolute results), and never inside `.carrier-sync`. Resolve
  symlinks (`realpath`) where a link could lead out of the root. Archives are
  extracted with `tar` via `execFile`, inside the target directory only.
- Updates install only release tags pinned to a full commit sha, from the
  source in the machine's own `config.yaml`, never from a URL carrier sends.

## Tests

- Vitest, files in `test/*.test.ts`, `describe` per feature and `it`
  sentences that state the behaviour ("refuses a directory outside the
  workspace root").
- Test through real boundaries: start the server with `port: 0` on
  `127.0.0.1`, connect a real `ws` client, spawn `test/fixtures/fake-agent.mjs`
  as the agent, use `node:http` servers as carrier or storage stand-ins.
  Extend the fake agent rather than mocking `AgentProcess`.
- Isolate: temp dirs from `mkdtempSync(join(tmpdir(), "acpwp-…"))`, close
  every handle in `afterEach`, no fixed ports, no network beyond localhost,
  `silentLogger` instead of real logs.
- Platform-specific logic takes `platform`/`env` parameters so it is testable
  on any OS (`resolveSpawn(argv, env, "win32")`).
- Wait for conditions with a deadline (`until(pred, ms)`), not fixed sleeps.
- `test/fixtures/carrier_proof.py` is copied from carrier: keep it in sync,
  do not edit it to make a test pass.

## Dependencies

- Runtime dependencies stay minimal (`ws`, `yaml`); prefer Node built-ins.
  Adding one needs a reason in the PR.
- Commit `package-lock.json` changes with the `package.json` change that
  caused them. osv-scanner fails CI on new advisories; fix by upgrading. Only
  pre-existing ones are baselined in `osv-scanner.toml`, each pinned to an
  exact version and expiring 2027-03-31.

## Do not

- Disable, skip or delete tests, or weaken assertions, to get green. A flaky
  test is a bug: fix the cause.
- Disable lint rules, raise warnings to the baseline, or add `osv-scanner.toml`
  / gitleaks exceptions to get past a gate without a reason the reviewer
  can check.
- Edit `.github/workflows/` to skip or soften a check.
- Log secrets, widen file permissions, or add `shell: true`.
- Relax `tokenOk`, `allow_unauthenticated` defaults, the origin check, the
  policy switches or the workspace root checks.
- Bump versions, create tags or publish releases.
- Commit `dist/`, `coverage/` or `node_modules/`.
