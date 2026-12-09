# CLI generic agent

CLI generic agent lets a user run the default `general-agent` task workflow from the terminal, persist its answer and audit events to an output directory, and export a verified structured Trace.

## Sub-features

- `cli-agent-replay` executes `examples/task-agent.json` in deterministic replay mode with an isolated `--out` directory.
- `cli-agent-trace` exports `cwatch.structured-trace.v1` JSON for the completed run and verifies `integrity.valid === true`.

## How to get to it (user POV)

- Run `npm run demo:agent` for the default demo output under `artifacts/agent-demo`.
- Run `npm start -- run --mode replay --task examples/task-agent.json --out <dir>` for an isolated output directory.
- Run `npm start -- trace --out <dir> --run <runId>` to inspect the structured Trace.

## Driving it with verify-cwatch

Preconditions:

- Node.js `>=24.5` is available and `examples/task-agent.json` and `fixtures/model-script-agent.json` exist.

- **Run isolated CLI replay and trace check.** Execute `node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts cli-demo --run-id cli-check`. The helper invokes `apps/cli/src/index.ts run --mode replay --task examples/task-agent.json --out artifacts/verify-cwatch/tmp-cli-check/cli-agent`, asserts exit code `0` and `status === "complete"`, and runs `trace --out ... --run <runId>` asserting `integrity.valid === true`.
- **Inspect proof artifacts.** Check `artifacts/verify-cwatch/proof-cli-check/manifest.json` and `cli-agent-trace.json` after cleanup removes `tmp-cli-check`.

## Gotchas

- Running `npm run demo:agent` directly writes to `artifacts/agent-demo` and reuses prior state on repeated runs; pass a fresh `--out` directory for isolated verification.
- `--chat` mode requires `--mode live` and an interactive TTY; do not use `--chat` in non-interactive automated verification.
- Node prints an `ExperimentalWarning` for `--experimental-transform-types` on stderr; parse JSON from stdout rather than treating warnings on stderr as failures.
