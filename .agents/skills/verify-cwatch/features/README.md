# Cwatch verification map

This directory is the maintained source for verifying the user-facing behavior of Cwatch (`apps/web` and `apps/cli`). Read this index before driving the app, then follow the matching feature file for the surface you changed.

## Baseline preconditions

- Run `node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts doctor` and confirm `"ok": true`, Node `>=24.5`, and a resolved browser executable.
- Use isolated disposable runtime state (`artifacts/verify-cwatch/tmp-<runId>/`) and an ephemeral loopback port (`port: 0`) via `verify-cwatch.ts`; never reuse the user's `.runtime/web` or kill processes by name.
- For CLI runs, always pass an isolated `--out artifacts/verify-cwatch/tmp-<runId>/<name>` directory so the per-directory `.lock` never collides with another run.
- Keep `artifacts/verify-cwatch/proof-<runId>/` intact after teardown.

## Driving conventions

- Prefer accessible roles and exact labels (`getByRole('button', { name: '开始调查', exact: true })`, `getByRole('tab', { name: '调查报告', exact: true })`) and explicit `data-*` attributes over CSS layout classes or pixel coordinates.
- Treat every command as literal and keep quoted labels and flags unchanged.
- Exercise the real user flow (UI buttons, forms, downloads, reloads, or CLI subcommands); never mutate internal state directly.
- Label replay/fixture proofs honestly as deterministic fixture runs, not live LLM or live network verification.

## Proof and skip reporting

- Capture the user action, the resulting UI/CLI state, and the persisted side effects (`summary.json`, structured `traces/<runId>.json` with `integrity.valid === true`, exported files, or second-view reload).
- Web UI proofs include full-page PNG screenshots, an ARIA snapshot (`*.aria.txt`), `manifest.json`, and zero `pageerror` events.
- CLI proofs include the exact command, exit code `0`, stdout JSON, and persisted trace/inspect artifacts.
- Report any unreachable path with the attempted command and unmet precondition. Never report a skipped entry point as verified through another path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, followed by exactly four H2 sections in this order:

1. `Sub-features` lists short IDs with one line per behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with <harness>` starts with `Preconditions:` and pairs each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

## Features

- [Web investigation demo and export](./web-investigation-demo.md) covers opening the demo card, running an offline investigation, inspecting claims/evidence, saving to `我的调研`, exporting all 5 draft formats, and reloading to confirm persistence.
- [Web connections and extensions](./web-connections-extensions.md) covers opening `来源与连接`, inspecting sanitized model/search/MCP/skill state, and viewing built-in skill documentation.
- [CLI generic agent](./cli-generic-agent.md) covers running the default generic agent replay task from the terminal and validating its structured trace.
- [CLI investigation lifecycle](./cli-investigation-lifecycle.md) covers running the investigation replay workflow plus `inspect`, `trace`, `replay`, and `recover`.
- [Web and browser regression gates](./web-browser-gates.md) covers running the repository's full Playwright Web UI suite, built-in read-only browser tool suite, and baseline engineering verification gates.
