# Web and browser regression gates

Web and browser regression gates run the repository's existing end-to-end Playwright and engineering verification suites to confirm changes across RunService, Web UI, built-in read-only browser tools, and workspace contracts.

## Sub-features

- `gate-verify` runs workspace boundary structure checks, TypeScript typecheck, and core contract/semantic/integration tests.
- `gate-web` runs the full Playwright Web workbench suite against real HTTP/SSE and `RunService`.
- `gate-browser` runs the Playwright built-in read-only browser tool suite (rendering, redirect blocking, limits, oversized response protection).
- `gate-eval-check` validates offline DeepEval dataset rules and fixtures without calling external LLM APIs.

## How to get to it (user POV)

- Run `npm run verify` in the repository root.
- Run `npm run verify:web` in the repository root.
- Run `npm run verify:browser` in the repository root.
- Run `npm run eval:check` in the repository root.

## Driving it with npm scripts

Preconditions:

- `node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts doctor` reports `"ok": true`.
- Chromium or Edge is installed (`npm run browser:install` or `EVAL_BROWSER_EXECUTABLE` set).

- **Engineering gate.** Run `npm run verify`. Exit code `0`, JSON output reports `"gate":"PASS"`, and `artifacts/eval/latest.json` records `releaseGate: true`.
- **Web Playwright gate.** Run `npm run verify:web`. Exit code `0`, stdout reports `"releaseGate":true`, and `artifacts/web-eval/latest.json` and `latest.md` record all cases passing.
- **Browser tool Playwright gate.** Run `npm run verify:browser`. Exit code `0`, stdout reports `"releaseGate":true`, and `artifacts/browser-eval/latest.json` records all cases passing.
- **Offline benchmark rules gate.** Run `npm run eval:check`. Exit code `0` confirms deterministic dataset rules and fixtures pass validation.

## Gotchas

- `npm run verify:web` and `npm run verify:browser` overwrite `artifacts/web-eval/` and `artifacts/browser-eval/`; run them sequentially or archive their `latest.json` into `artifacts/verify-cwatch/proof-<runId>/` if you need per-run retention.
- `npm run verify:web` sets up isolated `RunService` harnesses internally; it does not require stopping an unrelated `npm run web` instance, provided no port conflict occurs (the harness uses `port: 0`).
- `npm run eval:ci` / `npm run eval:run` require network access and live API keys (`BENCHMARK_AGENT_API_KEY` / `JUDGE_API_KEY` or `.env`); use `npm run eval:check` for offline verification.
