# Live Control Room — design

Status: proposed (awaiting approval)
Date: 2026-11-29
Project: OpenCode Usage Tracker v3

## Intent

Make the tracker a **live operations console for the work happening now**, not
only a periodic report. The user should be able to see usage moving, identify
the session or model responsible, and get a useful alert before a quota or sync
problem interrupts work.

The existing tracker already has the evidence layer: server-observed free
window, inferred 512 boundary, Quota Lab, runway forecast, efficiency index,
and the Go/all-provider views. The missing level is **time**: a live stream,
per-minute telemetry, session heat, and alerting.

## Why this, why now

- `/api/events` already exists as Server-Sent Events and emits the full usage
  snapshot every refresh. The server half of a live console is already there.
- The local database already contains per-request timestamps, provider/model,
  tokens, cost, and session ids. No new data collection is required.
- Generic trackers show totals and a quota bar. A live operations view with
  evidence-backed alerts and session-level cost heat is meaningfully different.

## Goals

- A **Live** view with connection state, live pulse, request ticker, session
  heatmap, top sessions, and a notification center.
- Use SSE as the primary transport, with polling fallback when EventSource
  fails.
- Configurable alert rules with cooldowns and deduplication:
  free inferred boundary, Go 5h/week/month, sync error, usage spike.
- Optional browser notifications, requested only on an explicit user action.
- Keep everything local, read-only, dependency-free, and privacy-preserving.
- Preserve all existing views and APIs.

## Non-goals

- No remote/team sync, cloud delivery, accounts, or telemetry.
- No prompt text, tool payloads, file contents, or credentials in the live feed.
- No official quota claim. Alerts about 512 remain clearly inferred.
- No IP rotation, proxy evasion, or limit bypass.
- No desktop notification service that requires a background daemon.

## Anti-goals

- A firehose that leaks conversation content.
- Noisy alerts that fire repeatedly for one unchanged condition.
- Another static dashboard with a "live" label.

## Approaches considered

1. **Live Control Room (chosen)** — SSE stream, pulse metrics, request ticker,
   7×24 heatmap, rule-based in-app alerts, optional browser notifications,
   top sessions.
2. **Predictive Quota Intelligence** — deeper per-model boundary modeling,
   confidence intervals, what-if simulation. Useful, but it does not change
   the moment-to-moment experience.
3. **Personal AI CFO** — budgets, monthly projections, provider ROI, scheduled
   digests. Useful later, but more accounting than operations.

The Live Control Room wins because it uses existing data and SSE, gives the
biggest visible change, and is the hardest for a generic tracker to copy.

## Architecture

### Server

Reuse `/api/events` (SSE) and add only derived live fields to `buildData`:

- `live.generatedAt`
- `live.rates`: last 1m / 5m / 15m / 1h requests, tokens, cost, errors
- `live.recentRequests`: last 50 successful requests, ascending, each with
  time, provider, plan, kind, model, tokens, cost, session id/title.
  No prompt or tool content.
- `live.activeSessions`: sessions with a request in the last 15 minutes.
- `live.heatmap`: last 7 UTC days × 24 hours of requests, tokens, and cost.
- `live.topSessions7d`: top sessions by cost, plus tokens/requests/last model.
- `live.sync`: Console sync state, last error, last item count.
- `live.alertInputs`: the exact values rules evaluate (free server count,
  inferred boundary, headroom, runway, Go meters, spike ratio).

SSE changes:

- send `retry: 3000` once so browsers reconnect sensibly
- send a comment heartbeat during quiet periods
- keep the existing `event: usage` payload shape; no client rewrite required

No new mutation endpoints and no database writes.

### Client shell

- Add **Live** to the sidebar between Overview and Free tier.
- `Live` is a new `data-view="live"` section, so hash routing is `#/live`.
- Topbar gains a **notification bell** with unread count. Clicking opens the
  notification center; a settings action controls browser notifications.
- SSE: `EventSource('/api/events')` becomes the primary refresh path.
  On `usage` event, feed the existing render pipeline; on error, fall back to
  the current polling loop and label the state **Polling fallback**.
- Existing views continue to render from the same snapshot object.

### Live view layout

1. **Connection strip** — Live / Reconnecting / Polling fallback, last event
   age, snapshot age, Console sync age.
2. **Pulse tiles** — requests/min, tokens/min, cost/hour, active sessions.
3. **Live pulse chart** — requests/tokens per minute for the last 60 minutes.
4. **Request ticker** — last 50 requests; new rows briefly highlighted:
   time, plan/provider, model, tokens, cost, session label.
   A **Hide session names** toggle is on by default; when off, show titles.
5. **Alert rules** — cards for:
   - free server-observed window vs inferred 512 (warn 80%, critical 95%)
   - Go 5h / week / month (warn 80%, critical 95%)
   - Console sync error (critical)
   - usage spike vs 7-day baseline (warn at 2×)
   Each rule can be enabled/disabled and has a threshold. Defaults are
   conservative; rules persist in `localStorage`.
6. **Notification center** — in-app list of fired rules, severity, time,
   current value, and a link to the relevant view. Mark read / clear.
   Alerts dedupe by rule id and use a 30-minute cooldown unless the severity
   increases.
7. **Session heatmap** — 7 days × 24 hours, requests and cost, with hover
   detail; top sessions table beside/below it.
8. **Evidence link** — “Open Quota Lab” jumps to the evidence view.

### Alerts and notifications

- Rules are evaluated client-side from each snapshot. No server push of alert
  state, no stored server events.
- `localStorage` keys: `oc-live-rules`, `oc-live-alerts`, `oc-live-read`,
  `oc-live-notify`, `oc-live-hide-sessions`.
- Browser notifications are opt-in via a bell/settings button, call
  `Notification.requestPermission()` only on that click, and never ask on load.
- Notification content contains only plan/model/value context, never prompts.
- Maximum 50 retained alerts; older alerts are trimmed.

### Privacy and safety

- The live ticker shows metadata only; no message text, prompts, tool payloads,
  or files.
- Session names are hidden by default and controlled by a local toggle.
- No new outbound calls; SSE is local HTTP.
- No writes to OpenCode's database or files.

## Testing

- Fixture/API: `live.rates`, `recentRequests`, `heatmap`, `topSessions7d`,
  `alertInputs` exist and counts match synthetic rows.
- SSE smoke: connect to `/api/events`, read one `usage` event, parse JSON,
  assert live fields and disconnect.
- UI syntax checks for inline scripts and `v2.js`.
- Browser/manual:
  - Live view connects and updates without a page reload.
  - EventSource failure falls back to polling.
  - Ticker rows appear and session-name toggle works.
  - Each rule fires once, respects cooldown, and appears in the bell.
  - Browser notification permission is only requested on click.
  - Heatmap renders on desktop and mobile; no horizontal overflow.
  - Existing views still function.
- CI runs the same Node tests on push and pull request.

## Rollout

- Version 3.0.0.
- Backward compatible: if `live` is absent, the view shows a waiting state and
  the old polling path still works.
- README: Live view, SSE fallback, alert rules, privacy, API fields.
- Keep `v1.3.0-backup` and existing v2 tags/branches.

## Open decisions

- Exact visual treatment of the ticker/heatmap; implementation will follow the
  existing V2 design language.
- Whether browser notifications are enabled by default: no; opt-in only.
