# Live Control Room Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a live, SSE-driven operations view with pulse metrics, a request ticker, session heatmap, configurable alerts, and a notification center.

**Architecture:** Reuse the existing `/api/events` SSE payload and add a `live` block to `buildData`. A new `#/live` view renders from the same snapshot, while `v2.js` owns the SSE connection and client-side alert state. Polling remains as a fallback.

**Tech Stack:** Node 24+, `node:sqlite`, vanilla HTML/CSS/JS, Server-Sent Events, `localStorage`, optional browser Notification API. No dependencies.

**Spec:** `docs/superpowers/specs/2026-11-29-live-control-room-design.md`

## Global Constraints

- Read-only with respect to OpenCode; never write its database.
- No prompt text, tool payloads, files, cookies, or tokens in the live feed.
- No new dependencies, build step, cloud service, or external network calls.
- All quota alerts remain **inferred / upper bound**, never official.
- Session names hidden by default; local toggle only.
- Server remains bound to `127.0.0.1` by default.
- Node 24+; tests via `npm test`.

## Review Focus

- **EventSource unavailable**: Live view must show a clear fallback state and the normal polling must keep working without duplicate renders.
- **Quiet/empty data**: no requests, no sync, no live rows must not throw or show `undefined`; show waiting states.
- **Alert floods**: one condition should not create repeated notifications on every 5s snapshot; cooldown and dedupe are required.
- **Privacy**: ticker/heatmap must not contain prompts or tool content; session names hidden by default.
- **Small screens**: heatmap/ticker/rules must not cause horizontal page overflow.

---

### Task 1: Live snapshot data

**Files:**
- Modify: `server.mjs` (`buildData`, return object)
- Test: `test/smoke.test.mjs`

**Interfaces:**
- Produces `live` on `/api/usage`:
  - `live.generatedAt`
  - `live.rates.{last1m,last5m,last15m,last1h}` → `{ requests, tokens, costUsd }`
  - `live.recentRequests[]` → `{ t, provider, providerName, plan, kind, model, tokens, costUsd, sessionId, sessionTitle }`
  - `live.activeSessions` → number
  - `live.heatmap[]` → 7 entries `{ day, hours: [{ hour, requests, tokens, costUsd }] }`
  - `live.topSessions7d[]` → `{ id, title, requests, tokens, costUsd, lastAt, model }`
  - `live.sync` → `{ configured, lastSyncAt, error, lastItemCount }`
  - `live.alertInputs` → `{ freeServerRequests, freeInferredLimit, freeHeadroom, freeEtaMs, goMeters, spikeActive }`

- [ ] **Step 1: Write failing API assertions**

Add to the smoke test after the existing `usage` assertions:

```js
assert.equal(usage.live.recentRequests.length, 3);
assert.equal(usage.live.rates.last5m.requests, 3);
assert.equal(usage.live.activeSessions, 3);
assert.equal(usage.live.heatmap.length, 7);
assert.equal(usage.live.heatmap[6].hours.length, 24);
assert.equal(usage.live.topSessions7d.length, 3);
assert.equal(usage.live.alertInputs.freeInferredLimit, 512);
assert.equal(typeof usage.live.sync.configured, "boolean");
```

- [ ] **Step 2: Run it and verify it fails**

Run: `npm test`
Expected: FAIL because `usage.live` is undefined.

- [ ] **Step 3: Implement `live` in `buildData`**

After `insights`, derive from `allRows`, `allUsage`, `todayStart`, `consoleData`, and `sessionTitles`:

- rate windows use `sumAllRows(allRows.filter(...))`
- recent requests: last 50 rows ascending, `sessionTitle` from `sessionTitles`
- active sessions: unique sids in last 15 minutes
- heatmap: last 7 UTC days, 24 hour buckets from `allRows`
- top sessions 7d: aggregate by `sid` (requests/tokens/cost/last/model), top 10 by cost then tokens
- sync from `consoleData` and `CONSOLE.cookie`
- alert inputs from `freeQuota.serverWindow/forecast`, `go.meters`, `insights.spike.active`

Add `live` to the returned object.

- [ ] **Step 4: Run tests**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server.mjs test/smoke.test.mjs
git commit -m "feat: expose live control-room snapshot data"
```

### Task 2: SSE stream and polling fallback

**Files:**
- Modify: `server.mjs` (`/api/events`)
- Modify: `public/index.html` (polling interval guard)
- Modify: `public/v2.js` (EventSource connection)
- Test: `test/smoke.test.mjs`

**Interfaces:**
- Server SSE sends `retry: 3000` once, then existing `event: usage` frames.
- `window.ocSseConnected` is set by `v2.js`.
- Main polling calls `load(false)` only when `window.ocSseConnected` is not true.
- `v2.js` calls `window.render(JSON.parse(event.data))` on each `usage` event.

- [ ] **Step 1: Add failing SSE test**

After the dashboard fetch in the smoke test, connect with `fetch('/api/events')`, read the first chunk until `event: usage` and `\n\n`, parse the `data:` line, assert `json.live.recentRequests` exists, then abort.

- [ ] **Step 2: Run it and verify it fails**

Run: `npm test`
Expected: FAIL because the test helper/stream assertion is not implemented.

- [ ] **Step 3: Implement SSE retry and client connection**

- In `/api/events`, write `retry: 3000\n\n` before the first `usage` event.
- In `v2.js`, add `connectLiveStream()`: `new EventSource("/api/events")`, set `window.ocSseConnected = true` on open, call `window.render(JSON.parse(event.data))` on `usage`, set false and close on error, and retry after 5s.
- In `index.html`, change the polling interval callback to `if (!window.ocSseConnected) load(false);`.
- Guard `window.render` existence.

- [ ] **Step 4: Run tests**

Run: `npm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server.mjs public/index.html public/v2.js test/smoke.test.mjs
git commit -m "feat: use SSE for live updates with polling fallback"
```

### Task 3: Live view shell and pulse

**Files:**
- Modify: `public/index.html` (nav, view markup, CSS)
- Modify: `public/v2.js` (`VIEWS`, `VIEW_LABELS`, `renderLive`)
- Test: `test/syntax.test.mjs` and manual browser

**Interfaces:**
- New nav button `data-view="live"` and view section `id="liveSection"`.
- IDs: `liveState`, `liveAge`, `liveReqMin`, `liveTokMin`, `liveCostHour`, `liveActive`, `livePulseChart`, `liveTicker`, `liveTickerSub`.
- `renderLive(data)` runs on every snapshot.

- [ ] **Step 1: Add HTML/CSS/section**

Sidebar Live between Overview/Free. View contains connection strip, 4 pulse tiles, 60-minute chart container, ticker table shell, and a privacy toggle `liveHideSessions` (default checked).

- [ ] **Step 2: Implement `renderLive`**

Show connection state from `window.ocSseConnected`; rates from `live.rates.last1m`, etc.; active sessions; ticker rows last 20 (time, plan, model, tokens, cost, session label or `hidden`). Use `textContent` only. Add pulse chart with last 60 minutes from `live.heatmap` today/`live.rates`; simple SVG/canvas.

- [ ] **Step 3: Verify syntax and manual render**

Run: `npm test`
Expected: PASS. Open `#/live`, confirm no console errors and empty state before data.

- [ ] **Step 4: Commit**

```bash
git add public/index.html public/v2.js
git commit -m "feat: add live view shell and pulse metrics"
```

### Task 4: Alerts, rules, and notification center

**Files:**
- Modify: `public/index.html` (bell, rule cards, notification panel)
- Modify: `public/v2.js` (rule engine, localStorage, notifications)
- Test: manual browser + `npm test`

**Interfaces:**
- Rules: `free` (80/95%), `go5h`, `goWeek`, `goMonth`, `sync`, `spike`.
- localStorage keys: `oc-live-rules`, `oc-live-alerts`, `oc-live-read`, `oc-live-notify`, `oc-live-hide-sessions`.
- Bell `id="liveBell"`, badge `id="liveBellCount"`, panel `id="liveAlerts"`.
- `evaluateLiveAlerts(data)` dedupes by rule id, cooldown 30 min unless severity rises.

- [ ] **Step 1: Add failing/structural assertions**

Assert the dashboard contains `liveBell`, `liveRules`, `liveAlerts`, and the rule input IDs.

- [ ] **Step 2: Implement rules and alert persistence**

Default rules enabled; read/write localStorage defensively (private mode). Build alerts only from `live.alertInputs` and current snapshot. Keep max 50. Bell opens panel; mark read/clear actions.

- [ ] **Step 3: Optional browser notifications**

Only after clicking `Enable browser alerts`; request permission there. Do not request on load. Suppress duplicates with persisted fingerprint.

- [ ] **Step 4: Manual verification**

Force low/high thresholds in localStorage to see one alert, confirm no repeat on next snapshot, mark read, clear. Confirm no prompt text in alert content.

- [ ] **Step 5: Commit**

```bash
git add public/index.html public/v2.js test/smoke.test.mjs
git commit -m "feat: add live alert rules and notification center"
```

### Task 5: Heatmap, top sessions, and privacy toggle

**Files:**
- Modify: `public/index.html` (heatmap/top sessions markup/CSS)
- Modify: `public/v2.js` (`renderLiveHeatmap`, `renderLiveSessions`)
- Test: manual

- [ ] **Step 1: Render 7×24 heatmap**

Use `live.heatmap`; cells with requests/cost, hover title; accessible text summary; no horizontal overflow at 390px.

- [ ] **Step 2: Render top sessions**

Use `live.topSessions7d`; hide titles when `liveHideSessions` is checked; show placeholders. Toggle persists.

- [ ] **Step 3: Verify**

Open Live at 1440, 1024, 390; no overflow, no console errors; toggling session names works.

- [ ] **Step 4: Commit**

```bash
git add public/index.html public/v2.js
git commit -m "feat: add live heatmap and top sessions"
```

### Task 6: Docs, version, and final verification

**Files:**
- Modify: `README.md`, `package.json`, `CONTRIBUTING.md` if needed
- Test: full suite + CI

- [ ] **Step 1: Update README**

Document Live, SSE fallback, rule defaults, localStorage keys, privacy, and new `live` API fields.

- [ ] **Step 2: Bump version**

Set `package.json` to `3.0.0`.

- [ ] **Step 3: Full verification**

Run `npm test`, load `#/live`, check SSE, fallback, alerts, heatmap, mobile, and existing views. No console errors; no secrets in tracked files.

- [ ] **Step 4: Commit and push**

```bash
git add README.md package.json CONTRIBUTING.md
git commit -m "docs: document the live control room"
git push origin main
```

---

## Execution notes

- Task 1 and Task 2 are server/fixture dependent; do them before UI.
- Keep all live alert data client-side; do not add alert endpoints.
- If a task reveals that live data is too large for every 5s snapshot, cap
  `recentRequests` at 50 and heatmap at 7×24; do not stream raw rows.
- If EventSource is unavailable, the live view must still show the last
  snapshot with a clear “Polling fallback” state.
