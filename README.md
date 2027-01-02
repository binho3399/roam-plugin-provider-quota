# Provider Quota

Tracks and displays quota, credit balance, reset windows, and health status for AI model providers in Pi Roam.

## Features

- **Title Bar status chip & Popover**: Compact chip in the Pi Roam Title Bar showing aggregate status (green / amber `< 20%` / red `0%` or error / gray unknown). Clicking opens a popover with per-provider progress bars, reset windows, balances, refresh actions, and an inline Settings view.
- **Supported Adapters (v1)**:
  - `openai` (OAuth, API key, or Admin key): OAuth (`chatgpt.com/backend-api/wham/usage` for 5h/Daily/Weekly windows and plan tier badge) auto-detects local Codex / Pi credentials on demand from `~/.pi/agent/auth.json` and `~/.codex/auth.json` (preferring non-expired and newer files, forwarding `chatgpt-account-id` when present, or using a saved `pi.secrets` override); API key (`api.openai.com/v1/dashboard/billing/subscription` + `/usage`); and Admin key (`api.openai.com/v1/organization/costs` for month-to-date USD spend).
  - `anthropic`: Claude / Anthropic OAuth usage adapter (defaults to `https://api.anthropic.com`, polling `GET /api/oauth/usage` with `anthropic-beta: oauth-2025-04-20` for 5h, Weekly, OAuth, Opus, Sonnet, and Extra usage windows). Auto-detects local OAuth credentials (`sk-ant-oat*`) on demand from `~/.pi/agent/auth.json`, `~/.claude/.credentials.json`, and macOS Keychain (`Claude Code-credentials`), preferring non-expired and freshest entries, or uses an optional encrypted `pi.secrets` override.
  - `radius`: Configurable gateway (defaults to `https://api.radius.dev`) balance/usage polling.
  - `gemini-web2api`: Dedicated multi-account adapter for `gemini-web2api-go` (defaults to `http://127.0.0.1:18990`). Reads the admin bearer token on demand from `~/.gemini-web2api-go/admin-token.txt` (or an encrypted `pi.secrets` override), enforces loopback-only `http://` / remote `https://`, parses per-account 5h/Weekly/overage credits windows and plan tiers (`Free`/`Pro`/`Ultra`/`Workspace`), treats Workspace 1007 errors as healthy, and formats actionable session-expired and proxy-cooling errors.
  - `gemini-app2api`: Dedicated multi-account adapter for Gemini App2API (defaults to `http://127.0.0.1:18989`). Uses loopback cookie auto-bootstrap via `GET /admin/api/session` (keeping `gateway_admin` strictly in-memory per request), supports an optional admin password stored encrypted in `pi.secrets` for `POST /admin/api/login`, redacts email local-parts in account labels, and surfaces tier summaries, model chips, and compact telemetry inside the 390px popover.
  - `antigravity-acp`: Local adapter (`local://antigravity-acp`, no URL or API key required) that proactively polls `agy usage --json` (checking `~/.local/bin/agy` then `PATH`) for per-group 5h/Weekly remaining quota and merges live 429 / exhaustion / tier signals from `~/.pi/agent/antigravity-acp-provider/live-quota-signal.json` (respecting `PI_CODING_AGENT_DIR`).
  - `open-design`: OpenDesign Cloud quota & wallet adapter (`https://amr-api.open-design.ai`, or paste a dashboard URL with `?workspaceId=...`). Auto-reads macOS Chromium session cookies (Chrome, Arc, Brave, Edge; requires Full Disk Access + Keychain Allow) when Secret is left blank, or uses an encrypted `Cookie` header override in `pi.secrets`. Resolves `/api/v1/workspaces/current` when needed and parses `codingPlan.windows` credit windows, plan tier, and workspace USD balance from `GET /api/v1/workspaces/:workspaceId/credits/me`.
  - `custom-health`: Liveness (`GET /`) and optional quota (`GET /admin/api/quota`) for generic local proxies (`http://127.0.0.1:8083`).
- **Encrypted Secrets**: Provider credentials are stored encrypted via `pi.secrets` bound to this plugin's vault anchor thing and are never persisted in plaintext or returned to the client.
- **Commands**: Registers **Open Provider Quota** and **Refresh Provider Quota** in Cmd+K.

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```

`npm run test:page` runs the Title Bar chip and popover in a real browser (`CHROMIUM_BIN` can specify a browser binary if needed).
