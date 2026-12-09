# CLI investigation lifecycle

CLI investigation lifecycle lets a user run a competitor investigation from the terminal, generate a cited draft report, inspect execution records, rebuild state from the append-only trace, export structured trace JSON, and run recovery checks.

## Sub-features

- `cli-inv-run` runs `examples/task.json` with `examples/sources.json` in replay mode and writes a draft report.
- `cli-inv-inspect` reads persisted `ExecutionRecord` entries via `inspect`.
- `cli-inv-trace` exports and validates the structured Trace via `trace`.
- `cli-inv-replay` reconstructs `AgentState` from the append-only trace without replaying tools.
- `cli-inv-recover` verifies recovery policy (`unknown; no automatic tool replay`).

## How to get to it (user POV)

- Run `npm run demo` or `npm start -- run --mode replay --task examples/task.json --sources examples/sources.json --out <dir>`.
- Run `npm start -- inspect --out <dir>`, `npm start -- trace --out <dir> --run <runId>`, `npm start -- replay --out <dir> --run <runId>`, and `npm start -- recover --out <dir>`.

## Driving it with verify-cwatch

Preconditions:

- Node.js `>=24.5` is available and `examples/task.json`, `examples/sources.json`, and `fixtures/model-script.json` exist.

- **Run full CLI lifecycle.** Execute `node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts cli-demo --run-id cli-check`. The helper runs `run --mode replay`, checks that the returned `report` path exists on disk, then executes `inspect`, `trace`, `replay`, and `recover` against the same isolated `--out` directory and verifies exit code `0`, `integrity.valid === true`, and `policy === "unknown; no automatic tool replay"`.
- **Inspect proof artifacts.** Check `artifacts/verify-cwatch/proof-cli-check/manifest.json`, `cli-investigation-trace.json`, and `cli-investigation-inspect.json` after cleanup removes `tmp-cli-check`.

## Gotchas

- `run` and `recover` acquire an exclusive `.lock` file inside `--out`. Running two commands against the same `--out` directory concurrently fails; always isolate by `--run-id`.
- If a prior process crashes and leaves `.lock` behind, confirm no active process holds that directory before removing only that `.lock` file and running `recover`.
- Re-running against an existing `--out` compares against previously saved facts; use a fresh directory when testing clean-slate behavior.
