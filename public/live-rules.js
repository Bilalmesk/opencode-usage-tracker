/* Pure live alert rules: no DOM, storage, network, or timers.
   Loaded by the dashboard and exercised directly by test/live-rules.test.mjs. */
(function (root) {
  "use strict";

  const ALERT_COOLDOWN_MS = 30 * 60_000;
  const SEVERITY_RANK = { info: 0, warn: 1, critical: 2 };
  const RULE_DEFAULTS = {
    free: { enabled: true, warn: 80 },
    go5h: { enabled: true, warn: 80 },
    goWeek: { enabled: true, warn: 80 },
    goMonth: { enabled: true, warn: 80 },
    sync: { enabled: true },
    spike: { enabled: true, warn: 2, minRequests: 20 },
    peak: { enabled: true },
  };

  // https://opencode.ai/v2/docs/console/go/ lists 2x DeepSeek rates during
  // 01:00-04:00 and 06:00-10:00 UTC, Monday-Friday. Weekends are off-peak.
  // The window also labels free and Zen DeepSeek usage, where the price does
  // not change, so the copy must not claim every plan doubles.
  const PEAK_FACTOR = 2;
  const PEAK_RECENT_MS = 30 * 60_000;
  const PEAK_LEAD_MS = 15 * 60_000;
  const PEAK_WINDOWS = [
    { startHour: 1, endHour: 4 },
    { startHour: 6, endHour: 10 },
  ];
  const PEAK_MODELS = [
    { id: "deepseek-v4-flash-vision-exp", label: "DeepSeek V4 Flash Vision Exp" },
    { id: "deepseek-v4-flash", label: "DeepSeek V4 Flash" },
    { id: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash" },
    { id: "deepseek-v4.1-flash-fast", label: "DeepSeek V4.1 Flash Fast" },
    { id: "deepseek-v4.1-flash-ultra-fast", label: "DeepSeek V4.1 Flash Ultra Fast" },
    { id: "deepseek-v4.1-flash-free", label: "DeepSeek V4.1 Flash Free" },
    { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro" },
  ];

  const defaultFormat = {
    int: (value) => new Intl.NumberFormat().format(Math.round(Number(value) || 0)),
    usd: (value) => {
      const x = Number(value) || 0;
      if (x === 0) return "$0.00";
      if (x >= 1000) return "$" + new Intl.NumberFormat().format(Math.round(x));
      return "$" + (x >= 10 ? x.toFixed(2) : x.toFixed(3));
    },
    pct: (value) => (Number.isFinite(Number(value)) ? `${Number(value).toFixed(1)}%` : "–"),
    duration: (ms) => {
      if (!Number.isFinite(ms) || ms <= 0) return "now";
      const total = Math.floor(ms / 1000);
      const d = Math.floor(total / 86400);
      const h = Math.floor((total % 86400) / 3600);
      const m = Math.floor((total % 3600) / 60);
      if (d > 0) return `${d}d ${h}h`;
      if (h > 0) return `${h}h ${m}m`;
      return `${m}m`;
    },
  };

  function seedCooldownsFromAlerts(alerts) {
    const out = {};
    for (const alert of alerts || []) {
      const at = Number(alert && alert.at);
      if (!Number.isFinite(at)) continue;
      const key = alert.rule === "peak" ? alert.cooldownKey || alert.rule : alert.rule;
      if (!out[key] || at > out[key].at) {
        out[key] = {
          at,
          rank: SEVERITY_RANK[alert.severity] || 0,
        };
      }
    }
    return out;
  }

  function resolveCooldowns(stored, alerts) {
    if (stored && typeof stored === "object" && Object.keys(stored).length) return stored;
    return seedCooldownsFromAlerts(alerts);
  }

  function peakWindowForDay(dayStart, window) {
    const start = dayStart + window.startHour * 3_600_000;
    const wraps = window.endHour <= window.startHour;
    // A wrapping window (end <= start, e.g. 22:00–02:00) ends on the next day.
    const end = dayStart + (window.endHour + (wraps ? 24 : 0)) * 3_600_000;
    return {
      start,
      end,
      factor: PEAK_FACTOR,
      key: new Date(start).toISOString(),
      startHour: window.startHour,
      endHour: window.endHour,
      wraps,
    };
  }

  /* Window / model configuration: either the defaults above or a custom
     object `{ windows: [{ startHour, endHour }], models: [{ id, label }],
     weekdaysOnly }`. Unknown or invalid entries fall back to the defaults so
     a partial settings object never hides the badge. */
  function normalizePeakConfig(config) {
    const source = config && typeof config === "object" ? config : null;
    const windows = [];
    const rawWindows = source && Array.isArray(source.windows) ? source.windows : null;
    for (const entry of rawWindows || []) {
      const startHour = Number(entry && entry.startHour);
      const endHour = Number(entry && entry.endHour);
      if (
        Number.isInteger(startHour) &&
        Number.isInteger(endHour) &&
        startHour >= 0 &&
        startHour <= 24 &&
        endHour >= 0 &&
        endHour <= 24 &&
        startHour !== endHour
      ) {
        windows.push({ startHour, endHour });
      }
    }
    const models = [];
    const rawModels = source && Array.isArray(source.models) ? source.models : null;
    for (const entry of rawModels || []) {
      const id = entry && typeof entry.id === "string" ? entry.id.trim().toLowerCase() : "";
      if (!id) continue;
      const label = entry && typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : id;
      models.push({ id, label });
    }
    return {
      windows: windows.length ? windows : PEAK_WINDOWS,
      models: models.length ? models : PEAK_MODELS,
      weekdaysOnly: source && typeof source.weekdaysOnly === "boolean" ? source.weekdaysOnly : true,
      custom: Boolean((rawWindows && windows.length) || (rawModels && models.length)),
    };
  }

  function peakModel(modelID, models = PEAK_MODELS) {
    let id = String(modelID || "")
      .toLowerCase()
      .trim()
      .replace(/\s+/g, "-");
    if (!id) return null;
    if (id.includes("/")) id = id.split("/").pop();
    if (!id) return null;
    const exact = models.find((model) => model.id === id);
    if (exact) return exact;
    return models.find((model) => model.id === id.replace(/-\d{4}$/, "")) || null;
  }

  function isOffDay(day, resolved) {
    return resolved.weekdaysOnly && (day === 0 || day === 6);
  }

  function peakWindowAt(now, config) {
    const time = Number(now) || Date.now();
    const resolved = normalizePeakConfig(config);
    const date = new Date(time);
    const day = date.getUTCDay();
    const dayStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
    // Wrapping windows (end <= start, e.g. 22:00–02:00) cover the early hours
    // of the following day, so also check yesterday's scheduled windows.
    const offsets = [];
    if (!isOffDay(day, resolved)) offsets.push(0);
    if (!isOffDay((day + 6) % 7, resolved)) offsets.push(-1);
    for (const offset of offsets) {
      const base = dayStart + offset * 86_400_000;
      for (const window of resolved.windows) {
        const current = peakWindowForDay(base, window);
        // Today's window: live from start through end (a wrapping window's
        // end already lands on the next day). Yesterday's wrapping window:
        // live until its end this morning.
        const live =
          offset === 0
            ? time >= current.start && time < current.end
            : current.wraps && time < current.end;
        if (live) return current;
      }
    }
    return null;
  }

  function nextPeakWindow(now, config) {
    const time = Number(now) || Date.now();
    const resolved = normalizePeakConfig(config);
    const date = new Date(time);
    const todayStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
    let best = null;
    for (let offset = -1; offset <= 9; offset += 1) {
      const dayStart = todayStart + offset * 86_400_000;
      const day = new Date(dayStart).getUTCDay();
      if (isOffDay(day, resolved)) continue;
      for (const window of resolved.windows) {
        const current = peakWindowForDay(dayStart, window);
        if (current.start > time && (!best || current.start < best.start)) best = current;
      }
    }
    return best;
  }

  function peakModelsInUse(live, now, models = PEAK_MODELS) {
    const time = Number(now) || Date.now();
    const cutoff = time - PEAK_RECENT_MS;
    const source = live && typeof live === "object" ? live : {};
    const rows = Array.isArray(source.recentRequests)
      ? source.recentRequests
      : Array.isArray(source)
        ? source
        : [];
    const inUse = new Map();
    for (const row of rows) {
      if (!row) continue;
      const at = Number(row.t);
      const rowTime = Number.isFinite(at) ? at : Date.parse(row.at);
      if (!Number.isFinite(rowTime) || rowTime < cutoff || rowTime > time + 60_000) continue;
      const model = peakModel(row.model || row.modelLabel, models);
      if (!model) continue;
      const previous = inUse.get(model.id);
      const paid = row.kind === "go" && !model.id.endsWith("-free");
      inUse.set(model.id, {
        ...model,
        lastAt: Math.max(previous?.lastAt || 0, rowTime),
        paid: paid || Boolean(previous?.paid),
      });
    }
    return [...inUse.values()];
  }

  function peakStatus(live, now, config) {
    const time = Number(now) || Date.now();
    const resolved = normalizePeakConfig(config);
    const window = peakWindowAt(time, resolved);
    const models = peakModelsInUse(live, time, resolved.models);
    const paidModels = models.filter((model) => model.paid);
    const nextWindow = window ? null : nextPeakWindow(time, resolved);
    const soon = Boolean(nextWindow && nextWindow.start - time <= PEAK_LEAD_MS);
    return {
      peakNow: Boolean(window),
      window,
      nextWindow,
      paidModels,
      soon,
      models,
      active: Boolean(window && models.length),
      recentMs: PEAK_RECENT_MS,
      factor: PEAK_FACTOR,
      customConfig: resolved.custom,
    };
  }

  function shouldDropLiveStream(lastEventAt, now, refreshMs) {
    const last = Number(lastEventAt);
    if (!Number.isFinite(last) || last <= 0) return false;
    const interval = Math.max(15_000, Math.max(2000, Number(refreshMs) || 5000) * 3);
    return Number(now) - last > interval;
  }

  /* ---------------- Peak badge helpers ---------------- */

  // Compact remaining-time suffix: `<1m`, `45m`, `2h`, `2h15`, or `1d 4h`.
  function formatCountdown(until, now) {
    const remaining = Number(until) - (Number(now) || Date.now());
    if (!Number.isFinite(remaining) || remaining <= 0) return undefined;
    const minutes = Math.floor(remaining / 60_000);
    if (minutes < 1) return "<1m";
    if (minutes < 60) return `${minutes}m`;
    if (minutes < 1440) {
      const hours = Math.floor(minutes / 60);
      const rest = minutes % 60;
      return rest === 0 ? `${hours}h` : `${hours}h${String(rest).padStart(2, "0")}`;
    }
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    return hours === 0 ? `${days}d` : `${days}d ${hours}h`;
  }

  // Epoch milliseconds of the next peak <-> off-peak transition, when known.
  function nextBadgeChange(now, config) {
    const time = Number(now) || Date.now();
    const resolved = normalizePeakConfig(config);
    const minuteStart = Math.floor(time / 60_000) * 60_000;
    const isPeak = (t) => Boolean(peakWindowAt(t, resolved));
    const current = isPeak(minuteStart);
    let best = null;
    for (let offset = 0; offset <= 8; offset += 1) {
      const dayStart = Date.UTC(
        new Date(minuteStart).getUTCFullYear(),
        new Date(minuteStart).getUTCMonth(),
        new Date(minuteStart).getUTCDate() + offset,
      );
      const candidates = [dayStart];
      for (const window of resolved.windows) {
        candidates.push(dayStart + window.startHour * 3_600_000);
        candidates.push(dayStart + window.endHour * 3_600_000);
      }
      for (const candidate of candidates) {
        if (candidate <= minuteStart) continue;
        if (isPeak(candidate) === current) continue;
        if (best == null || candidate < best) best = candidate;
      }
    }
    return best;
  }

  function peakNotice(status, now) {
    if (!status.paidModels.length || (!status.window && !status.soon)) return null;
    const boundary = status.window ? status.window.end : status.nextWindow.start;
    const minutes = Math.ceil((boundary - now) / 60_000);
    const remaining = minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
    const local = new Date(boundary).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    const utc = new Date(boundary).toISOString().slice(11, 16);
    const models = status.paidModels.map((model) => model.label).join(", ");
    const title = status.window ? "Go peak pricing · 2× allowance per token" : "Go peak pricing starts soon";
    const change = status.window ? "Off-peak" : "2× rate";
    return {
      title,
      summary: `${models} · ${status.window ? "2× now" : "2× soon"} · ${change} in ${remaining}`,
      body: `${models} used on Go in the last 30 minutes. ${change} in ${remaining} at ${local} local (${utc} UTC). The same tokens use twice the allowance during peak hours.`,
    };
  }

  function evaluateLiveRules(options) {
    const { data, rules, cooldowns = {}, now, format } = options || {};
    const time = Number(now) || Date.now();
    const f = { ...defaultFormat, ...(format || {}) };
    const alerts = [];
    const next = { ...cooldowns };
    const live = data && data.live;
    if (!rules || !live) return { alerts, cooldowns: next, changed: false };
    const inputs = live.alertInputs || {};

    const fire = (rule, severity, title, body, action, cooldownKey = rule) => {
      const rank = SEVERITY_RANK[severity] || 0;
      const previous = next[cooldownKey];
      if (previous) {
        const previousRank = Number.isFinite(Number(previous.rank)) ? Number(previous.rank) : -1;
        if (rank <= previousRank && (rule === "peak" || time - Number(previous.at) < ALERT_COOLDOWN_MS)) return;
      }
      next[cooldownKey] = { at: time, rank };
      alerts.push({
        id: `${rule}-${time}`,
        ...(rule === "peak" ? { cooldownKey } : {}),
        rule,
        severity,
        title,
        body,
        at: time,
        view: (action && action.view) || "live",
        scroll: (action && action.scroll) || null,
      });
    };

    if (rules.free && rules.free.enabled) {
      const limit = Math.max(1, Number(inputs.freeInferredLimit) || 512);
      const used = Math.max(0, Number(inputs.freeServerRequests) || 0);
      const headroom = Math.max(0, Number(inputs.freeHeadroom) || 0);
      const percent = (used / limit) * 100;
      const eta = Number(inputs.freeEtaMs);
      const etaText =
        Number.isFinite(eta) && eta > 0
          ? ` Projected to hit the boundary in ${f.duration(eta)}.`
          : "";
      const resetAt = inputs.freeResetAt ? Date.parse(inputs.freeResetAt) : NaN;
      const resetText = Number.isFinite(resetAt)
        ? ` Resets in ${f.duration(resetAt - time)}.`
        : "";
      if (data.meta && data.meta.status === "limited") {
        const source =
          used > 0
            ? `The server observed ${f.int(used)} free requests in the current 24h window.`
            : "A free-model request was refused locally.";
        fire(
          "free",
          "critical",
          "Free tier is refused",
          `${source} Other plans are unaffected.${resetText}${etaText}`,
          { view: "free", scroll: "quotaLabPanel" },
        );
      } else if (percent >= 95) {
        fire(
          "free",
          "critical",
          "Free boundary almost certainly reached",
          `${f.int(used)} of the inferred ${f.int(limit)} requests used · at most ${f.int(
            headroom,
          )} left. This is an inference, not an official quota.${etaText}`,
          { view: "free", scroll: "quotaLabPanel" },
        );
      } else if (percent >= Number(rules.free.warn)) {
        fire(
          "free",
          "warn",
          "Free window is approaching the inferred boundary",
          `${f.int(used)} of the inferred ${f.int(limit)} requests used · ${f.int(
            headroom,
          )} headroom at most. This is an inference, not an official quota.${etaText}`,
          { view: "free", scroll: "quotaLabPanel" },
        );
      }
    }

    const meters = inputs.goMeters || {};
    const goRules = [
      ["fiveHour", "go5h", "5-hour"],
      ["week", "goWeek", "week"],
      ["month", "goMonth", "month"],
    ];
    for (const [key, ruleId, label] of goRules) {
      const rule = rules[ruleId];
      const meter = meters[key];
      if (!rule || !rule.enabled || !meter || meter.percent == null) continue;
      const percent = Number(meter.percent);
      if (!Number.isFinite(percent)) continue;
      const critical = percent >= 95;
      if (!critical && percent < Number(rule.warn)) continue;
      const resetsAt = meter.resetsAt ? Date.parse(meter.resetsAt) : NaN;
      const reset = Number.isFinite(resetsAt)
        ? ` Resets in ${f.duration(resetsAt - time)}.`
        : "";
      fire(
        ruleId,
        critical ? "critical" : "warn",
        `Go ${label} meter ${critical ? "near limit" : "warning"}`,
        `${f.usd(meter.usedUsd)} of ${f.usd(meter.limitUsd)} used (${f.pct(percent)}).${reset}`,
        { view: "go" },
      );
    }

    if (rules.sync && rules.sync.enabled && live.sync && live.sync.configured !== false) {
      const errors = [];
      if (live.sync.error) errors.push(live.sync.error);
      if (live.sync.goEnabled !== false && live.sync.goError) errors.push(live.sync.goError);
      const unique = [...new Set(errors)];
      if (unique.length) {
        fire("sync", "critical", "Console sync needs attention", unique.join(" "), {
          view: "console",
        });
      }
    }

    if (rules.spike && rules.spike.enabled) {
      const spike = data.insights && data.insights.spike;
      if (spike && spike.today && spike.previous7dAverage) {
        const requestValue = Number(spike.requestRatio);
        const costValue = Number(spike.costRatio);
        const requestRatio = Number.isFinite(requestValue) ? requestValue : 0;
        const costRatio = Number.isFinite(costValue) ? costValue : 0;
        const ratio = Math.max(requestRatio, costRatio);
        const costDriven = costRatio > requestRatio;
        let threshold = Number(rules.spike.warn);
        if (!Number.isFinite(threshold) || threshold <= 0) threshold = 2;
        let minRequests = Number(rules.spike.minRequests);
        if (!Number.isFinite(minRequests) || minRequests < 1) minRequests = 20;
        const todayRequests = Number(spike.today.requests) || 0;
        if (todayRequests < minRequests) {
          // Too little volume to call a spike; this floor is visible in the UI.
        } else if (ratio >= threshold) {
          fire(
            "spike",
            "warn",
            costDriven ? "Cost spike detected" : "Usage spike detected",
            costDriven
              ? `${f.usd(spike.today.costUsd)} reported today vs ${f.usd(
                  spike.previous7dAverage.costUsd,
                )} average (${costRatio.toFixed(1)}×).`
              : `${f.int(spike.today.requests)} requests today vs ${f.int(
                  spike.previous7dAverage.requests,
                )} average (${requestRatio.toFixed(1)}×).`,
            { view: "overview" },
          );
        }
      }
    }

    if (rules.peak && rules.peak.enabled) {
      const peak = peakStatus(live, time, rules.peak.config);
      const notice = peakNotice(peak, time);
      if (notice) {
        const key = peak.window ? peak.window.key : `soon:${peak.nextWindow.key}`;
        fire("peak", peak.window ? "warn" : "info", notice.title, notice.body, { view: "go" }, `peak:${key}`);
      } else if (peak.active && peak.window) {
        const names = peak.models.map((model) => model.label).join(" + ");
        const until = new Date(peak.window.end).toISOString().slice(11, 16);
        fire(
          "peak",
          "info",
          "DeepSeek schedule · no paid Go usage detected",
          `${names} used in the last 30 minutes. Go peak pricing ends at ${until} UTC. The Go multiplier does not apply to these requests and free variants stay $0.`,
          { view: "live" },
          `peak:${peak.window.key}`,
        );
      }
    }

    // Peak cooldown keys are per window, so prune them after a week.
    for (const key of Object.keys(next)) {
      if (key.startsWith("peak:") && time - Number(next[key].at) > 7 * 86_400_000) {
        delete next[key];
      }
    }

    return { alerts, cooldowns: next, changed: alerts.length > 0 };
  }

  root.ocLiveRules = {
    ALERT_COOLDOWN_MS,
    SEVERITY_RANK,
    RULE_DEFAULTS,
    evaluateLiveRules,
    formatCountdown,
    nextBadgeChange,
    nextPeakWindow,
    normalizePeakConfig,
    peakModel,
    peakNotice,
    peakStatus,
    peakWindowAt,
    resolveCooldowns,
    seedCooldownsFromAlerts,
    shouldDropLiveStream,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
