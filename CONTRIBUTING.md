# Contributing

Thanks for helping improve the OpenCode Usage Tracker. This project is a
single-process, dependency-free Node app: `server.mjs` reads OpenCode's local
SQLite database and serves a static dashboard.

## Ground rules

- **Never commit credentials or usage data.** `tracker.config.json`,
  `.console-sync.json*`, `*.log`, and anything containing a Console cookie,
  bearer token, organization id, email, or session id must stay out of git
  (they are already in `.gitignore`).
- **Never invent quota.** The free-tier cap is unpublished. Go meters and
  Console activity are exact snapshots; external providers only expose local
  usage. Do not add a "remaining quota" for a provider that has no API.
- **No dependency or build step** unless it is clearly necessary. The app uses
  `node:sqlite`, `node:http`, and vanilla HTML/CSS/JS.
- Keep the tracker **read-only** with respect to OpenCode: open the database
  read-only and never write into `~/.local/share/opencode`.
- Do not add IP rotation, proxy evasion, or other limit-bypass features.

## Requirements

- Node.js 24 or newer (Node 24 LTS recommended).
- No `npm install` is required; there are no runtime dependencies.

## Run it

```bash
node server.mjs --open
# dashboard: http://127.0.0.1:4319
# widget:    http://127.0.0.1:4319/compact
```

For an isolated instance, use env vars:

```bash
PORT=4400 OPENCODE_DB=/path/to/opencode.db node server.mjs
```

## Tests

```bash
npm test
```

The suite has three parts:

- `test/syntax.test.mjs` — `node --check` for the server and browser scripts,
  and compiles both inline page scripts.
- `test/smoke.test.mjs` — builds a temporary synthetic SQLite database
  (`test-support/fixture.mjs`), starts the server on an ephemeral port, and verifies
  the free/Go/external-provider API, live snapshot fields, the SSE `usage`
  event, CSVs, dashboard structure, widget, and that no credential fields
  leak.
- `test/live-rules.test.mjs` — loads `public/live-rules.js` in a VM and tests
  cooldowns, severity escalation, cooldown migration, unconfigured sync
  errors, disabled rules, sub-2× spikes, cost spikes, the visible volume floor,
  the stream watchdog decision, custom peak windows (including wrapping
  windows and weekends), custom peak models, countdown formatting, and empty
  snapshots.
- `test/insights.test.mjs` — loads `public/insights.js` and tests latency
  quantiles and grouping, prompt-cache drops and the OpenAI noise rule, reuse,
  turn gaps and model switches, agent/project attribution, prompt-size
  statistics, recent turns, git command parsing (compound commands, quoted
  paths, read-only commands), protected-branch targeting, current-branch
  protection, `.git/HEAD` parsing, and that command text never appears in the
  result.
- `test/sanitize.test.mjs` — loads `public/sanitize.js` and tests escape,
  control and bidi stripping, surrogate-safe truncation, and the single-line
  variant.

Useful env vars for tests:

- `PORT=0` — the server prints the real port it bound to.
- `TRACKER_CONFIG` — alternate config path.
- `OPENCODE_DB`, `OPENCODE_LOG` — alternate data sources.
- `OPENCODE_CONSOLE_STATE` — alternate `.console-sync.json` path, so tests
  never read your real Console cache.

Please add or update a fixture when you change classification, aggregation, or
an API shape. A bug fix without a regression test is likely to be asked for
one.

## Project map

| Path | Purpose |
| ---- | ------- |
| `server.mjs` | SQLite reader, classification, free/Go/all aggregation, `study` insights, Console sync, HTTP API |
| `cli.mjs` | CLI: `report`, `monthly`, `daily`, `models`, `mcp`; HTML report output |
| `lib/usage.mjs` | Report engine: period resolution, row filtering, fork dedupe, shares, highlights, text/HTML rendering |
| `lib/mcp.mjs` | Dependency-free stdio MCP server exposing the usage tools |
| `public/index.html` | V2 shell, view markup, CSS, and client render functions |
| `public/v2.js` | Sidebar views, command palette, theme, overview charts, Live SSE stream, alert UI, Insights, peak schedule |
| `public/live-rules.js` | Pure alert evaluation and peak schedule/countdown helpers (no DOM/storage/timers), shared with tests |
| `public/insights.js` | Pure latency, cache, turn, attribution, prompt-size, and git derivations, shared with tests |
| `public/sanitize.js` | Display-only sanitizer for labels that come from the database |
| `public/palette.js` | Stable per-provider colors shared by charts and widget |
| `public/compact.html` | Compact widget |
| `test-support/fixture.mjs` | Synthetic OpenCode database |
| `test/smoke.test.mjs` | End-to-end API/UI smoke test |
| `test/insights.test.mjs` | Unit tests for the pure insights module |
| `test/sanitize.test.mjs` | Unit tests for the display sanitizer |
| `test/report.test.mjs` | Unit tests for the report engine (shares, fork dedupe, HTML) |
| `test/mcp.test.mjs` | MCP protocol tests and CLI command tests |
| `test/syntax.test.mjs` | Offline syntax checks |
| `.github/workflows/ci.yml` | CI on pushes and pull requests |

## Adding a provider

Provider ids come from OpenCode's `model.providerID`. Classification lives in
`classify()` in `server.mjs`:

- `opencode` + free model → `free`
- `opencode-go` / `opencode-go-*` → `go`
- `opencode` + paid model → `zen`
- everything else → `external`

For a friendlier name, add an entry to `PROVIDER_NAMES` (for example
`"merge-gateway": "Merge Gateway"`). Unknown ids are title-cased automatically,
so a missing name is cosmetic, not a functional bug.

External providers have **local usage only**. Do not add a fake “remaining
quota”; if a provider exposes a public usage endpoint, add it as a separate,
clearly labelled source.

## Changing the UI

- Both pages are self-contained: inline CSS and a single inline script.
- The dashboard is a view shell. A section belongs to a view with
  `data-view="overview|live|free|go|providers|history|console"`. `public/v2.js`
  hides the other views and keeps the hash, sidebar, and breadcrumb in sync.
- The overview (`#overviewSection`) is rendered by `renderOverview()` in
  `public/v2.js`; the Live view is rendered by `renderLive()`,
  `renderLivePulse()`, `renderLiveHeatmap()`, `renderLiveSessions()`, and
  `renderLiveTicker()`. The detail views reuse the long-standing IDs and
  renderers in the inline script.
- `/api/events` is the SSE source for Live. Keep polling as a fallback:
  `window.ocSseConnected` must be false on stream errors or a silent stream
  watchdog timeout, and the polling loop must skip only while a stream is
  healthy.
- Alert rules and notifications are client-side. Do not add server mutation
  endpoints or persisted alert state. Keep prompt text, tool payloads, files,
  and credentials out of the ticker, heatmap, alerts, and browser
  notifications. Session names stay hidden by default.
- Put rule decisions in `public/live-rules.js`; keep DOM, `localStorage`, and
  notification delivery in `public/v2.js`. A rule change needs a matching
  `test/live-rules.test.mjs` case. Keep the spike rule driven by its configured
  ratio and visible minimum-request floor rather than the server's
  `spikeActive` convenience flag.
- Charts and heatmaps need a text summary or a semantic table alternative.
  New controls need an accessible name and a visible focus state.
- Keep keyboard access working: `Ctrl/Cmd+K` opens the palette, `Escape`
  closes the mobile drawer, and every new button needs a focus-visible state.
- Keep the render functions dependency-free and defensive: API fields may be
  absent when a feature is disabled or a sync has not run yet.
- The **Insights** view is rendered by `renderInsights()` and its per-tab
  renderers in `public/v2.js`. Keep derivations in `public/insights.js` (pure,
  unit-tested) and the server-side extraction in `buildData`'s `study` block.
  Never return prompt text, tool output, shell command text, or file contents
  in `study`; prompts contribute `chars` and shell calls contribute only the
  parsed git subcommand. Every DB-derived label must pass through
  `sanitize.js` before it reaches the DOM (`clean()` in `v2.js`).
- The **peak schedule** (`renderPeakConfigForm`, `applyPeakConfigFromForm`,
  `resetPeakConfig`, `renderPeakPill`) stores custom windows/models in
  `oc-live-rules.peak.config` and badge preferences in `oc-peak-prefs`; the
  compact widget reads the same keys. Keep schedule math in
  `public/live-rules.js` and add a `test/live-rules.test.mjs` case for any
  window or model change.
- Test at narrow widths; the provider tables scroll horizontally and the
  topbar wraps.
- Respect `prefers-reduced-motion` and keep focus-visible styles.
- Prefer `textContent` over `innerHTML`; all data is local but may contain
  arbitrary model/provider names.

## Pull requests

1. Open an issue first for large behaviour changes.
2. Keep the change focused and describe the user-visible effect.
3. Run `npm test` and `npm run check`.
4. Update `README.md` for new endpoints, fields, env vars, or quota sources.
5. Include a screenshot for visual changes when possible.
6. Confirm your diff contains no config, cookie, database, or sync-state file.

CI runs on every pull request with Node 24: syntax check, inline-script
compilation, and the synthetic-database smoke test.

## Reporting a bug

Include:

- tracker version (`package.json`) and Node version
- the **shape** of `/api/usage` with secrets removed (or the failing assertion)
- whether Console sync is configured, and which `providerID`/model is involved
- steps to reproduce, ideally with a synthetic row rather than your real data

Never paste a Console cookie, bearer token, `tracker.config.json`, or
`.console-sync.json` into an issue.
