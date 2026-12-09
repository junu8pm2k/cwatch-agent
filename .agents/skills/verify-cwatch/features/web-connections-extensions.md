# Web connections and extensions

Web connections and extensions lets a user inspect configured model providers, search tooling, built-in and user MCP servers, and available Skills from the `来源与连接` view, with secrets redacted from API responses.

## Sub-features

- `conn-open` opens the `来源与连接` panel from desktop or mobile navigation.
- `conn-extensions-api` returns sanitized search config, built-in sources, custom MCP metadata, and built-in/user skills from `GET /api/extensions`.
- `conn-skill-detail` loads markdown documentation for a skill from `GET /api/extensions/skills/:name`.

## How to get to it (user POV)

- Click `来源与连接` (`#nav-sources`) in the desktop sidebar navigation.
- On narrow viewports, click `连接` (`#mobile-sources`) in the mobile navigation bar.
- Inside the skills list, click a skill entry to view its Markdown specification modal.

## Driving it with verify-cwatch

Preconditions:

- `node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts doctor` reports `"ok": true`.
- Built-in skills exist under `skills/` in the repository root.

- **Open connections panel and verify API.** Run `node --experimental-transform-types .agents/skills/verify-cwatch/scripts/verify-cwatch.ts web-connections --run-id conn-check`. The script waits for `本地服务已连接`, clicks `来源与连接`, waits for `#connections-panel` to become visible, verifies `GET /api/extensions` returns `200` with non-empty `skills`, verifies `GET /api/extensions/skills/<name>` returns non-empty Markdown content, and asserts zero `pageerror` events.
- **Inspect proof artifacts.** Verify `artifacts/verify-cwatch/proof-conn-check/manifest.json`, `01-connections-panel.png`, and `01-connections-panel.aria.txt` survive teardown.

## Gotchas

- `POST /api/extensions/*` mutates `.cwatch/connections.json` or `.cwatch/mcp.json` under the server `root`. Do not issue mutating extension POST requests against the real repository root; point `RunService` at a temporary workspace root copy when testing mutations.
- All `POST` routes require same-origin `Origin`, matching `Host`, `Content-Type: application/json`, and the session's `X-Cwatch-Token` from `/api/bootstrap`.
