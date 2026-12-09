# Web investigation demo and export

Web investigation demo lets a user start the full offline investigation flow from the workbench home screen, review the generated report and evidence rail, save the report to `我的调研`, export the draft in 5 formats, and reopen the saved run after a browser reload.

## Sub-features

- `web-demo-open` opens the prefilled confirmation view from the home example card.
- `web-demo-run` executes the offline investigation through HTTP/SSE and transitions to the completed report view with evidence rail.
- `web-demo-save` archives the draft into `我的调研`.
- `web-demo-export` opens the export modal and downloads valid `.md`, `.html`, `.doc`, `.csv`, and `.json` files.
- `web-demo-reload` reloads the page and reopens the saved investigation from `我的调研`.

## How to get to it (user POV)

- Open the workbench home view and click the example card `演示完整调查流程`.
- Alternatively, leave the home prompt empty and click `发送任务` (`#task-next`) to open `确认调查`, then click `开始调查`.
- After completion, switch to the `调查报告` tab, click `保存到我的调研`, click `导出草稿` (`#export-run`), and reopen from sidebar `我的调研`.

## Driving it with verify-cwatch

Preconditions:

- `node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts doctor` reports `"ok": true`.
- The isolated workbench helper launches cleanly on an ephemeral `127.0.0.1` port with a fresh `outputRoot`.

- **Run end-to-end journey.** Execute `node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts web-demo --run-id demo-check`. The script probes `/api/bootstrap`, waits for `本地服务已连接`, clicks `button[name=/演示完整调查流程/]`, clicks `开始调查`, waits for `已完成 / 离线演示`, opens tab `调查报告`, verifies `#evidence-rail` is visible, clicks `保存到我的调研`, downloads and pattern-checks all 5 formats (`md`, `html`, `doc`, `csv`, `json`), checks `summary.json` and structured trace integrity (`integrity.valid === true`), reloads the page, reopens the run from `我的调研`, and asserts zero horizontal overflow at `390x844` and zero `pageerror` events.
- **Inspect proof artifacts.** Read `artifacts/verify-cwatch/proof-demo-check/manifest.json` and verify `01-confirm-investigation.png`, `02-completed-report.png`, `02-completed-report.aria.txt`, `03-export-modal.png`, and `04-reloaded-saved-run.png` all exist after `tmp-demo-check` is removed.

## Gotchas

- `npm run web` locks `.runtime/web/.host.lock`; never run a second `npm run web` against the repo root while another workbench is active. Always use the isolated `verify-cwatch.ts` helper.
- `web-demo` uses deterministic fixture replay (`webSignalFixture` + `ReplayModel`). It proves UI, HTTP/SSE, `RunService`, persistence, export sanitization, and Trace integrity, not live LLM quality or external web reachability.
- `我的调研` (`#nav-research`) starts disabled when no saved reports exist and enables only after `保存到我的调研` succeeds.
- In headless Chromium on restricted CI/Linux sandboxes, set `EVAL_BROWSER_NO_SANDBOX=1` if browser launch fails on user namespaces.
- On Windows under a restricted agent terminal sandbox, Playwright Chromium launch fails with exit code `3221225506` (`STATUS_ACCESS_DENIED`). Run `web-demo` outside the sandbox (the helper's `finally` block still cleans `tmp-<runId>` if launch fails).
