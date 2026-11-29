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
  };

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
      if (!out[alert.rule] || at > out[alert.rule].at) {
        out[alert.rule] = {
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

  function shouldDropLiveStream(lastEventAt, now, refreshMs) {
    const last = Number(lastEventAt);
    if (!Number.isFinite(last) || last <= 0) return false;
    const interval = Math.max(15_000, Math.max(2000, Number(refreshMs) || 5000) * 3);
    return Number(now) - last > interval;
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

    const fire = (rule, severity, title, body, action) => {
      const rank = SEVERITY_RANK[severity] || 0;
      const previous = next[rule];
      if (previous) {
        const previousRank = Number.isFinite(Number(previous.rank)) ? Number(previous.rank) : -1;
        if (time - Number(previous.at) < ALERT_COOLDOWN_MS && rank <= previousRank) return;
      }
      next[rule] = { at: time, rank };
      alerts.push({
        id: `${rule}-${time}`,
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

    return { alerts, cooldowns: next, changed: alerts.length > 0 };
  }

  root.ocLiveRules = {
    ALERT_COOLDOWN_MS,
    SEVERITY_RANK,
    RULE_DEFAULTS,
    evaluateLiveRules,
    resolveCooldowns,
    seedCooldownsFromAlerts,
    shouldDropLiveStream,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
