---
name: verify-cwatch
description: "Drive the real Cwatch-agent Web workbench (HTTP/SSE + Playwright UI) and CLI end to end with isolated state, capture durable proof artifacts, and clean up without touching user runtime data. Use when verifying Cwatch UI changes, RunService/HTTP/SSE routes, CLI run/inspect/replay/trace/recover flows, or browser/web tool behavior."
---

# Verify Cwatch

This project-local verification skill drives the real Cwatch application (Web workbench and CLI) the way a user does, captures observable proof artifacts that survive teardown, and isolates every run from the user's `.runtime/` and `.cwatch/` state.

Read [`features/README.md`](features/README.md) first to see the maintained feature map, then follow the matching feature recipe for the surface you changed.

## Launch

Cwatch exposes two user-facing surfaces: a **local Web workbench** (`apps/web`) and a **short-lived CLI** (`apps/cli`). No build step is required; Node.js `>=24.5` executes TypeScript directly with `--experimental-transform-types`.

### Web workbench (isolated verification launch — preferred)

Never launch a second `npm run web` against the workspace's default `.runtime/web` directory: `apps/web/src/index.ts` acquires an exclusive `.runtime/web/.host.lock` and exits with `HostLockError` if the user already has a workbench running.

Instead, launch through the helper script in [`scripts/verify-cwatch.ts`](scripts/verify-cwatch.ts), which calls `startWebServer({ root, port: 0, service: new RunService({ root, outputRoot }) })` using a fresh disposable runtime directory (`artifacts/verify-cwatch/tmp-<runId>/`) and an ephemeral `127.0.0.1` port:

```powershell
node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts web-demo --run-id <runId>
```

Ready criteria (all required before driving):
1. `startWebServer` resolves with a `http://127.0.0.1:<port>` origin.
2. `GET /api/bootstrap` returns HTTP `200` with a 64-hex `csrfToken`, `profiles`, and `skills`.
3. Opening the origin in Playwright renders the connection indicator text `本地服务已连接` (meaning bootstrap succeeded and client ESM modules transpiled and loaded cleanly with zero `pageerror` events).

> **Windows sandbox note:** On Windows, a server started in a sandboxed terminal is only reachable from the same command invocation, so keep launch, doctor, drive, proof capture, and teardown inside one `verify-cwatch.ts` invocation. In addition, launching Playwright Chromium (`%LOCALAPPDATA%\ms-playwright\...`) inside a restricted Windows terminal sandbox exits with `3221225506` (`STATUS_ACCESS_DENIED`); run Playwright-backed commands (`web-demo`, `web-connections`, `npm run verify:web`, `npm run verify:browser`) outside the terminal sandbox, while pure Node commands (`doctor`, `cli-demo`, `npm run verify`) run cleanly inside the sandbox.

### CLI (short-lived isolated commands)

The CLI has no daemon to keep alive. Each CLI invocation acquires a single-writer `.lock` inside its `--out` directory, so always pass a disposable `--out artifacts/verify-cwatch/tmp-<runId>/cli-<name>` directory:

```powershell
node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts cli-demo --run-id <runId>
```

### Standard local `npm run web` (only when testing startup/lock UX itself)

Only run `npm run web` directly when specifically testing `apps/web/src/index.ts` startup or `.host.lock` behavior, and only after confirming via `doctor` that `.runtime/web/.host.lock` has no active PID. Ready line on stdout:

```text
Cwatch 工作台已启动：http://127.0.0.1:<port>
```

## Doctor

Run this read-only preflight check before driving or whenever a run behaves unexpectedly:

```powershell
node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts doctor
```

To also verify a live workbench URL:

```powershell
node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts doctor --origin http://127.0.0.1:<port>
```

Doctor checks:
- Node.js version satisfies `>=24.5` (matches `package.json` engines).
- `git rev-parse --short HEAD` (records exact revision being verified).
- Playwright browser executable resolution via `tests/browser-fixture.ts` (`EVAL_BROWSER_EXECUTABLE`, Playwright Chromium, Edge, or Chrome).
- Existence of `scripts/check-structure.ts` and key fixtures (`examples/task.json`, `examples/task-agent.json`, `fixtures/model-script.json`, `fixtures/model-script-agent.json`).
- Whether `.runtime/web/.host.lock` currently holds an active user workbench PID (so you never collide with it).
- When `--origin` is passed: `GET /api/bootstrap` returns `200`, valid 64-hex `csrfToken`, expected CSP header, and non-empty `profiles` / `skills`.

## Drive

Prefer existing repo harnesses first, then the `verify-cwatch.ts` helper for targeted user-POV journeys:

1. **Repo verification gates (baseline harnesses):**
   - Core contract/semantic/integration + structure + typecheck: `npm run verify`
   - Real browser Web workbench suite: `npm run verify:web`
   - Built-in read-only browser tool suite: `npm run verify:browser`
   - Offline eval rules check: `npm run eval:check`
2. **Targeted user-POV journeys (via helper):**
   - Web offline investigation end-to-end (compose → demo card → run → report → save to My Research → export 5 formats → reload persistence check):
     ```powershell
     node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts web-demo --run-id <runId>
     ```
   - Web Connections & Extensions view (navigate to `来源与连接`, inspect models/search/MCP/skills, open built-in skill detail modal):
     ```powershell
     node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts web-connections --run-id <runId>
     ```
   - CLI generic agent + investigation lifecycle (`run --mode replay`, `inspect`, `trace`, `replay`, `recover`):
     ```powershell
     node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts cli-demo --run-id <runId>
     ```
3. **Selector discipline for custom Playwright verification scripts:**
   - Use accessible roles and exact labels from `apps/web/public/index.html` and `tests/web-ui-page.ts` (`getByRole('button', { name: '开始调查', exact: true })`, `getByRole('tab', { name: '调查报告', exact: true })`, `getByRole('button', { name: '保存到我的调研', exact: true })`, `getByRole('button', { name: '我的调研', exact: true })`, `getByRole('button', { name: '来源与连接', exact: true })`).
   - Use `data-*` attributes where exposed (`[data-export-format="md|html|doc|csv|json"]`, `[data-research-run="<id>"]`, `[data-template="web"][data-example-mode="replay"]`).
   - Never rely on pixel coordinates or tab order.

## Evidence

Every verification run writes durable proof artifacts under:

```text
artifacts/verify-cwatch/proof-<runId>/
```

(Ignored by Git via `/artifacts/*` in `.gitignore`, and never removed by cleanup.)

Proof standards:
- **Drive the real user path**: never invoke internal setters, private methods, or test-only endpoints to manufacture state.
- **Record action + result + persistence**:
  - Web UI proofs must capture: `manifest.json` (step log, origin, git HEAD, assertions, zero `pageerror`), full-page PNG screenshots of key states, an ARIA accessibility snapshot (`*.aria.json`), exported file verification (`md`/`html`/`doc`/`csv`/`json`), on-disk side-effect checks (`summary.json` and `traces/<traceRunId>.json` integrity), and a post-reload second view proving persistence.
  - CLI proofs must capture: exact command, exit code, stdout/stderr, generated report path, `inspect` executions output, `trace` structured JSON (`integrity.valid === true`), and `replay` reconstructed state.
- **Honest provenance**: `replay` / `web-demo` / `cli-demo` verify real UI, HTTP/SSE, `RunService`, permission gates, persistence, and Trace integrity using deterministic fixtures. They do **not** touch external networks or prove live LLM reasoning quality. State this boundary whenever reporting a replay proof.
- **Never weaken a journey**: if a precondition or feature path fails, report the failure with the exact command and output and record it under that feature's `Gotchas`.

## Cleanup

- Always tear down only what this run created: call `browser.close()` and `app.close()` inside a `finally` block (never kill `node.exe`, `msedge.exe`, or `chrome.exe` by process name).
- Remove only the disposable runtime scratch directory `artifacts/verify-cwatch/tmp-<runId>/`.
- **Never delete `artifacts/verify-cwatch/proof-<runId>/` during cleanup.** After cleanup completes, verify that `artifacts/verify-cwatch/proof-<runId>/manifest.json` and its captured screenshots/logs still exist on disk.
- If a run fails mid-way, cleanup still executes in `finally` so no server port or `.lock` file is stranded.

## Helpers

[`scripts/verify-cwatch.ts`](scripts/verify-cwatch.ts) is the self-contained verification runner for this skill.

| Command | Purpose |
|---|---|
| `node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts doctor [--origin URL]` | Read-only environment, browser, fixture, lock, and optional live-server preflight check. |
| `node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts web-demo [--run-id ID]` | Launches isolated Web workbench, runs Doctor against it, drives the full offline investigation + save + 5-format export + reload journey in Playwright, verifies on-disk summary/trace, cleans up `tmp-<ID>`, and confirms `proof-<ID>` survives. |
| `node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts web-connections [--run-id ID]` | Launches isolated Web workbench, opens `来源与连接`, verifies models/search/MCP/skills UI and skill detail modal, captures proof, cleans up `tmp-<ID>`, and confirms `proof-<ID>` survives. |
| `node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts cli-demo [--run-id ID]` | Runs CLI `run --mode replay` for both generic agent and investigation templates in isolated `--out` dirs, runs `inspect`, `trace`, `replay`, and `recover`, captures proof, cleans up `tmp-<ID>`, and confirms `proof-<ID>` survives. |
