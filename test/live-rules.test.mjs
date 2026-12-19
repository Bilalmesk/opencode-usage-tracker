import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(root, "public/live-rules.js"), "utf8"), sandbox);

const {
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
  RULE_DEFAULTS,
} = sandbox.ocLiveRules;
const MINUTE = 60_000;
const format = {
  int: (value) => String(Math.round(Number(value) || 0)),
  usd: (value) => `$${(Number(value) || 0).toFixed(2)}`,
  pct: (value) => `${(Number(value) || 0).toFixed(1)}%`,
  duration: (ms) => `${Math.round((Number(ms) || 0) / MINUTE)}m`,
};

function rules() {
  return JSON.parse(JSON.stringify(RULE_DEFAULTS));
}

function baseData() {
  return {
    meta: { status: "active" },
    live: {
      alertInputs: {
        freeServerRequests: 100,
        freeInferredLimit: 512,
        freeHeadroom: 412,
        freeEtaMs: null,
        freeResetAt: null,
        goMeters: {},
        syncError: null,
        goError: null,
      },
      sync: {
        configured: true,
        goEnabled: true,
        error: null,
        goError: null,
      },
    },
    insights: {
      spike: {
        today: { requests: 10, costUsd: 0 },
        previous7dAverage: { requests: 10, costUsd: 0 },
        requestRatio: 1,
        costRatio: 1,
      },
    },
  };
}

function evaluate(data, ruleSet = rules(), cooldowns = {}, now = 1_000_000) {
  return evaluateLiveRules({ data, rules: ruleSet, cooldowns, now, format });
}

test("free boundary warn fires and names the inference", () => {
  const data = baseData();
  data.live.alertInputs.freeServerRequests = 420;
  data.live.alertInputs.freeHeadroom = 92;
  const result = evaluate(data);
  assert.equal(result.changed, true);
  assert.equal(result.alerts.length, 1);
  assert.equal(result.alerts[0].rule, "free");
  assert.equal(result.alerts[0].severity, "warn");
  assert.match(result.alerts[0].body, /420 of the inferred 512/);
  assert.match(result.alerts[0].body, /not an official quota/);
});

test("same severity inside the cooldown is suppressed", () => {
  const data = baseData();
  data.live.alertInputs.freeServerRequests = 420;
  const first = evaluate(data);
  const second = evaluate(data, rules(), first.cooldowns, 1_000_000 + MINUTE);
  assert.equal(second.alerts.length, 0);
  assert.equal(second.changed, false);
});

test("a severity increase breaks the cooldown", () => {
  const data = baseData();
  data.live.alertInputs.freeServerRequests = 420;
  const first = evaluate(data);
  data.live.alertInputs.freeServerRequests = 500;
  const second = evaluate(data, rules(), first.cooldowns, 1_000_000 + MINUTE);
  assert.equal(second.alerts.length, 1);
  assert.equal(second.alerts[0].severity, "critical");
});

test("the cooldown expires after 30 minutes", () => {
  const data = baseData();
  data.live.alertInputs.freeServerRequests = 420;
  const first = evaluate(data);
  const later = evaluate(data, rules(), first.cooldowns, 1_000_000 + 31 * MINUTE);
  assert.equal(later.alerts.length, 1);
  assert.equal(later.alerts[0].severity, "warn");
});

test("a local refusal with no server count does not claim zero server requests", () => {
  const data = baseData();
  data.meta.status = "limited";
  data.live.alertInputs.freeServerRequests = 0;
  const result = evaluate(data);
  assert.equal(result.alerts.length, 1);
  assert.match(result.alerts[0].body, /refused locally/);
  assert.doesNotMatch(result.alerts[0].body, /server observed 0/);
});

test("Go meters warn, go critical, and respect disabled rules", () => {
  const data = baseData();
  data.live.alertInputs.goMeters = {
    fiveHour: { percent: 96, usedUsd: 4.8, limitUsd: 5, resetsAt: null },
    month: { percent: 82, usedUsd: 24.6, limitUsd: 30, resetsAt: null },
  };
  const result = evaluate(data);
  const byRule = Object.fromEntries(result.alerts.map((alert) => [alert.rule, alert]));
  assert.equal(byRule.go5h.severity, "critical");
  assert.equal(byRule.goMonth.severity, "warn");
  assert.equal(byRule.go5h.body.includes("$4.80 of $5.00"), true);

  const ruleSet = rules();
  ruleSet.goMonth.enabled = false;
  const disabled = evaluate(data, ruleSet);
  assert.equal(disabled.alerts.some((alert) => alert.rule === "goMonth"), false);
});

test("sync errors are skipped when Console is unconfigured", () => {
  const data = baseData();
  data.live.sync.configured = false;
  data.live.sync.error = "Console export refused the session cookie.";
  const result = evaluate(data);
  assert.equal(result.alerts.length, 0);
});

test("sync errors are deduplicated and Go errors respect goEnabled", () => {
  const data = baseData();
  data.live.sync.error = "Console organization id missing.";
  data.live.sync.goError = "Console organization id missing.";
  const result = evaluate(data);
  assert.equal(result.alerts.length, 1);
  assert.equal(result.alerts[0].body, "Console organization id missing.");

  data.live.sync.error = null;
  data.live.sync.goEnabled = false;
  const goOff = evaluate(data, rules(), result.cooldowns, 1_000_000 + MINUTE);
  assert.equal(goOff.alerts.length, 0);
});

test("spike thresholds below 2x and cost-only spikes are evaluated", () => {
  const data = baseData();
  const ruleSet = rules();
  ruleSet.spike.warn = 1.5;
  data.insights.spike.requestRatio = 1.6;
  data.insights.spike.today.requests = 20;
  data.insights.spike.previous7dAverage.requests = 10;
  const requestSpike = evaluate(data, ruleSet);
  assert.equal(requestSpike.alerts.length, 1);
  assert.equal(requestSpike.alerts[0].title, "Usage spike detected");

  data.insights.spike.requestRatio = 1.2;
  data.insights.spike.costRatio = 1.7;
  data.insights.spike.today.costUsd = 1.7;
  data.insights.spike.previous7dAverage.costUsd = 1;
  const costSpike = evaluate(data, ruleSet);
  assert.equal(costSpike.alerts.length, 1);
  assert.equal(costSpike.alerts[0].title, "Cost spike detected");
  assert.match(costSpike.alerts[0].body, /\$1.70/);
});

test("the spike volume floor is visible and configurable", () => {
  const data = baseData();
  const ruleSet = rules();
  ruleSet.spike.warn = 1.5;
  data.insights.spike.requestRatio = 3;
  data.insights.spike.today.requests = 1;
  data.insights.spike.previous7dAverage.requests = 0.33;
  const floor = evaluate(data, ruleSet);
  assert.equal(floor.alerts.length, 0);

  ruleSet.spike.minRequests = 1;
  const allowed = evaluate(data, ruleSet);
  assert.equal(allowed.alerts.length, 1);
  assert.equal(allowed.alerts[0].title, "Usage spike detected");
});

test("DeepSeek peak windows follow weekdays in UTC", () => {
  const mondayOneThirty = Date.UTC(2026, 11, 14, 1, 30);
  const mondayFour = Date.UTC(2026, 11, 14, 4, 0);
  const mondayFive = Date.UTC(2026, 11, 14, 5, 0);
  const mondaySix = Date.UTC(2026, 11, 14, 6, 0);
  const mondayNineFiftyNine = Date.UTC(2026, 11, 14, 9, 59);
  const mondayTen = Date.UTC(2026, 11, 14, 10, 0);
  const saturdayTwo = Date.UTC(2026, 11, 19, 2, 0);
  const fridayNineFiftyNine = Date.UTC(2026, 11, 18, 9, 59);
  const fridayTen = Date.UTC(2026, 11, 18, 10, 0);

  assert.equal(peakWindowAt(mondayOneThirty).factor, 2);
  assert.equal(peakWindowAt(mondayOneThirty).start, Date.UTC(2026, 11, 14, 1, 0));
  assert.equal(peakWindowAt(mondayOneThirty).end, Date.UTC(2026, 11, 14, 4, 0));
  assert.equal(peakWindowAt(mondayFour), null);
  assert.equal(peakWindowAt(mondayFive), null);
  assert.equal(peakWindowAt(mondaySix).factor, 2);
  assert.equal(peakWindowAt(mondayNineFiftyNine).factor, 2);
  assert.equal(peakWindowAt(mondayTen), null);
  assert.equal(peakWindowAt(saturdayTwo), null);
  assert.equal(peakWindowAt(fridayNineFiftyNine).factor, 2);
  assert.equal(peakWindowAt(fridayTen), null);

  assert.equal(peakModel("deepseek-v4.1-flash").label, "DeepSeek V4.1 Flash");
  assert.equal(peakModel("deepseek-v4.1-flash-fast").label, "DeepSeek V4.1 Flash Fast");
  assert.equal(
    peakModel("deepseek-v4.1-flash-ultra-fast").label,
    "DeepSeek V4.1 Flash Ultra Fast",
  );
  assert.equal(peakModel("deepseek-v4.1-flash-free").label, "DeepSeek V4.1 Flash Free");
  assert.equal(peakModel("opencode-go/deepseek-v4-pro").label, "DeepSeek V4 Pro");
  assert.equal(
    peakModel("deepseek/deepseek-v4.1-flash-1017").label,
    "DeepSeek V4.1 Flash",
  );
  assert.equal(peakModel("claude-sonnet-4-5"), null);
});

test("next peak window skips evenings and weekends", () => {
  const mondayMorning = Date.UTC(2026, 11, 14, 4, 30);
  const mondayEvening = Date.UTC(2026, 11, 14, 10, 30);
  const fridayAfterPeak = Date.UTC(2026, 11, 18, 10, 30);
  const saturday = Date.UTC(2026, 11, 19, 2, 0);

  assert.equal(
    new Date(nextPeakWindow(mondayMorning).start).toISOString(),
    "2026-12-14T06:00:00.000Z",
  );
  assert.equal(
    new Date(nextPeakWindow(mondayEvening).start).toISOString(),
    "2026-12-15T01:00:00.000Z",
  );
  assert.equal(
    new Date(nextPeakWindow(fridayAfterPeak).start).toISOString(),
    "2026-12-21T01:00:00.000Z",
  );
  assert.equal(
    new Date(nextPeakWindow(saturday).start).toISOString(),
    "2026-12-21T01:00:00.000Z",
  );
});

test("peak status counts recent DeepSeek requests across plans", () => {
  const now = Date.UTC(2026, 11, 14, 2, 0);
  const live = {
    recentRequests: [
      { t: now - 5 * MINUTE, model: "deepseek-v4.1-flash-free", kind: "free", plan: "Free tier" },
      { t: now - 10 * MINUTE, model: "deepseek-v4.1-flash", kind: "go", plan: "Go" },
      { t: now - 15 * MINUTE, model: "deepseek-v4-pro", kind: "zen", plan: "Zen" },
      { t: now - 20 * MINUTE, model: "deepseek-v4-pro", kind: "go", plan: "Go" },
      { t: now - 40 * MINUTE, model: "deepseek-v4.1-flash-fast", kind: "go", plan: "Go" },
    ],
  };
  const status = peakStatus(live, now);
  assert.equal(status.peakNow, true);
  assert.equal(status.active, true);
  assert.equal(
    status.models.map((model) => model.id).join(","),
    "deepseek-v4.1-flash-free,deepseek-v4.1-flash,deepseek-v4-pro",
  );
  assert.equal(status.window.end, Date.UTC(2026, 11, 14, 4, 0));

  const freeOnly = {
    recentRequests: [
      { t: now - 5 * MINUTE, model: "deepseek-v4.1-flash-free", kind: "free", plan: "Free tier" },
    ],
  };
  assert.equal(peakStatus(freeOnly, now).active, true);

  const zenOnly = {
    recentRequests: [{ t: now - 5 * MINUTE, model: "deepseek-v4-pro", kind: "zen", plan: "Zen" }],
  };
  assert.equal(peakStatus(zenOnly, now).active, true);
});

test("peak alert fires once per window and stays silent off-peak", () => {
  const now = Date.UTC(2026, 11, 14, 2, 0);
  const data = baseData();
  data.live.recentRequests = [{ t: now - 5 * MINUTE, model: "deepseek-v4.1-flash", kind: "go", plan: "Go" }];

  const first = evaluate(data, rules(), {}, now);
  assert.equal(first.alerts.length, 1);
  assert.equal(first.alerts[0].rule, "peak");
  assert.equal(first.alerts[0].severity, "warn");
  assert.match(first.alerts[0].body, /Off-peak in 2h 0m .*04:00 UTC/);
  assert.match(first.alerts[0].title, /2× allowance per token/);
  assert.match(first.alerts[0].body, /DeepSeek V4\.1 Flash/);

  const sameWindow = evaluate(data, rules(), first.cooldowns, now + MINUTE);
  assert.equal(sameWindow.alerts.length, 0);

  const nextWindowData = baseData();
  const nextWindow = Date.UTC(2026, 11, 14, 6, 5);
  nextWindowData.live.recentRequests = [{ t: nextWindow - 5 * MINUTE, model: "deepseek-v4.1-flash", kind: "go", plan: "Go" }];
  const nextWindowResult = evaluate(nextWindowData, rules(), first.cooldowns, nextWindow);
  assert.equal(nextWindowResult.alerts.length, 1);

  const offPeak = baseData();
  const offPeakNow = Date.UTC(2026, 11, 14, 10, 5);
  offPeak.live.recentRequests = [{ t: offPeakNow - 5 * MINUTE, model: "deepseek-v4.1-flash", kind: "go", plan: "Go" }];
  const offPeakResult = evaluate(offPeak, rules(), {}, offPeakNow);
  assert.equal(offPeakResult.alerts.length, 0);
});

test("advance notice and peak warning each fire once across continuous use", () => {
  const start = Date.UTC(2026, 11, 14, 6);
  const data = baseData();
  function at(minutes, cooldowns = {}) {
    const now = start + minutes * MINUTE;
    data.live.recentRequests = [{ t: now, kind: "go", model: "opencode-go/deepseek-v4-pro" }];
    return evaluate(data, rules(), cooldowns, now);
  }
  assert.equal(at(-16).alerts.length, 0);
  const early = at(-15);
  assert.match(early.alerts[0].body, /2× rate in 15m/);
  assert.equal(at(-1, early.cooldowns).alerts.length, 0);
  const active = at(0, early.cooldowns);
  assert.equal(active.alerts[0].severity, "warn");
  assert.equal(at(90, active.cooldowns).alerts.length, 0);
  assert.equal(at(120, resolveCooldowns({}, active.alerts)).alerts.length, 0);
  assert.equal(at(240, active.cooldowns).alerts.length, 0);
});

test("only recent paid Go activity triggers the pricing banner", () => {
  const now = Date.UTC(2026, 11, 14, 2);
  const data = baseData();
  const request = { t: now, model: "deepseek-v4-pro", kind: "go" };
  data.live.recentRequests = [
    { ...request, kind: "zen" },
    { ...request, kind: "external" },
    { ...request, model: "deepseek-v4.1-flash-free" },
    { ...request, model: "deepseek-v4-pro-unknown" },
    { ...request, t: now - 31 * MINUTE },
  ];
  assert.equal(peakNotice(peakStatus(data.live, now), now), null);
  const info = evaluate(data, rules(), {}, now);
  assert.equal(info.alerts[0].severity, "info");
  data.live.recentRequests.unshift({ ...request, t: now - MINUTE });
  const notice = peakNotice(peakStatus(data.live, now), now);
  assert.match(notice.summary, /DeepSeek V4 Pro · 2× now/);
  assert.doesNotMatch(notice.body, /Flash Free/);
  assert.equal(evaluate(data, rules(), info.cooldowns, now).alerts[0].severity, "warn");
});

test("the peak alert respects its rule toggle and includes free variants", () => {
  const now = Date.UTC(2026, 11, 14, 2, 0);
  const data = baseData();
  data.live.recentRequests = [{ t: now - 5 * MINUTE, model: "deepseek-v4.1-flash", kind: "go", plan: "Go" }];
  const ruleSet = rules();
  ruleSet.peak.enabled = false;
  const result = evaluate(data, ruleSet, {}, now);
  assert.equal(result.alerts.length, 0);

  data.live.recentRequests = [
    { t: now - 5 * MINUTE, model: "deepseek-v4.1-flash-free", kind: "free", plan: "Free tier" },
  ];
  const freeOnly = evaluate(data, rules(), {}, now);
  assert.equal(freeOnly.alerts.length, 1);
  assert.equal(freeOnly.alerts[0].rule, "peak");
  assert.match(freeOnly.alerts[0].body, /DeepSeek V4\.1 Flash Free/);
  assert.match(freeOnly.alerts[0].body, /free variants stay \$0/);
});

test("cooldown memory is seeded from persisted alerts for the upgrade path", () => {
  const alerts = [
    { rule: "free", severity: "warn", at: 100 },
    { rule: "free", severity: "critical", at: 200 },
    { rule: "goMonth", severity: "warn", at: 150 },
  ];
  const seeded = resolveCooldowns(null, alerts);
  assert.equal(seeded.free.at, 200);
  assert.equal(seeded.free.rank, 2);
  assert.equal(seeded.goMonth.at, 150);
  assert.equal(seeded.goMonth.rank, 1);

  const empty = resolveCooldowns({}, alerts);
  assert.equal(empty.free.at, 200);

  const stored = { free: { at: 300, rank: 2 } };
  assert.equal(resolveCooldowns(stored, alerts), stored);

  // Clearing history must not clear the seeded cooldown memory.
  const afterClear = resolveCooldowns(seeded, []);
  assert.equal(afterClear.free.at, 200);
  assert.equal(afterClear.free.rank, 2);
});

test("seeded cooldowns keep only the newest rank per rule", () => {
  const seeded = seedCooldownsFromAlerts([
    { rule: "free", severity: "warn", at: 50 },
    { rule: "free", severity: "warn", at: 150 },
    { rule: "free", severity: "critical", at: 100 },
  ]);
  assert.equal(seeded.free.at, 150);
  assert.equal(seeded.free.rank, 1);
});

test("the stream watchdog drops only after the grace window", () => {
  const now = 1_000_000;
  assert.equal(shouldDropLiveStream(0, now, 5000), false);
  assert.equal(shouldDropLiveStream(now - 14_000, now, 5000), false);
  assert.equal(shouldDropLiveStream(now - 16_000, now, 5000), true);
  assert.equal(shouldDropLiveStream(now - 29_000, now, 10_000), false);
  assert.equal(shouldDropLiveStream(now - 31_000, now, 10_000), true);
});

test("missing live data returns no alerts and keeps cooldown memory", () => {
  const cooldowns = { free: { at: 1_000_000, rank: 1 } };
  const result = evaluateLiveRules({
    data: {},
    rules: rules(),
    cooldowns,
    now: 1_000_000,
    format,
  });
  assert.equal(result.alerts.length, 0);
  assert.equal(result.changed, false);
  assert.equal(result.cooldowns.free.at, cooldowns.free.at);
  assert.equal(result.cooldowns.free.rank, 1);
});

test("custom peak windows replace the defaults and validate entries", () => {
  const config = {
    windows: [{ startHour: 22, endHour: 2 }, { startHour: 30, endHour: 31 }, "x"],
    weekdaysOnly: false,
  };
  const resolved = normalizePeakConfig(config);
  assert.equal(resolved.custom, true);
  assert.equal(resolved.windows.length, 1);
  assert.equal(resolved.weekdaysOnly, false);
  // Wrapping window 22:00–02:00 (weekends included): Saturday 23:00 is peak,
  // Sunday 01:00 is still Saturday's window, and Sunday 03:00 is off.
  assert.ok(peakWindowAt(Date.UTC(2026, 11, 19, 23, 0), config));
  assert.ok(peakWindowAt(Date.UTC(2026, 11, 20, 1, 0), config));
  assert.equal(peakWindowAt(Date.UTC(2026, 11, 20, 3, 0), config), null);
  const wednesdayEarly = peakWindowAt(Date.UTC(2026, 11, 16, 1, 0), config);
  assert.equal(wednesdayEarly.key, "2026-12-15T22:00:00.000Z");
  assert.equal(wednesdayEarly.end, Date.UTC(2026, 11, 16, 2, 0));
  // Weekdays-only wrapping window: Friday's window runs into Saturday 01:00,
  // but Sunday's window does not exist, so Monday 01:00 is off-peak.
  const weekdayWrap = { windows: [{ startHour: 22, endHour: 2 }], weekdaysOnly: true };
  assert.equal(peakWindowAt(Date.UTC(2026, 11, 21, 1, 0), weekdayWrap), null);
  assert.ok(peakWindowAt(Date.UTC(2026, 11, 19, 1, 0), weekdayWrap));
  assert.ok(peakWindowAt(Date.UTC(2026, 11, 15, 1, 0), weekdayWrap));
  // Next peak from Tuesday 03:00 (weekends included) is Tuesday 22:00.
  assert.equal(nextPeakWindow(Date.UTC(2026, 11, 15, 3, 0), config).start, Date.UTC(2026, 11, 15, 22, 0));
  // Invalid config falls back to the defaults.
  const fallback = normalizePeakConfig({ windows: [], models: "nope" });
  assert.equal(fallback.custom, false);
  assert.equal(fallback.windows.length, 2);
});

test("custom peak models match and carry their own labels", () => {
  const config = { models: [{ id: "qwen3.8-flash-next", label: "Qwen 3.8 Flash Next" }] };
  assert.equal(peakModel("opencode-go/Qwen3.8-Flash-Next-1017", normalizePeakConfig(config).models).label, "Qwen 3.8 Flash Next");
  assert.equal(peakModel("deepseek-v4-pro", normalizePeakConfig(config).models), null);
  // With no config the built-in DeepSeek defaults still apply.
  assert.equal(normalizePeakConfig(null).models.some((model) => model.id === "deepseek-v4-pro"), true);
  assert.equal(peakModel("deepseek-v4-pro").id, "deepseek-v4-pro");
  const now = Date.UTC(2026, 11, 14, 2);
  const status = peakStatus({ recentRequests: [{ t: now - MINUTE, model: "qwen3.8-flash-next", kind: "go" }] }, now, config);
  assert.equal(status.models[0].label, "Qwen 3.8 Flash Next");
  assert.equal(status.paidModels.length, 1);
  assert.equal(status.customConfig, true);
});

test("countdown and next badge change follow the configured windows", () => {
  const mondayTwo = Date.UTC(2026, 11, 14, 2, 0);
  assert.equal(formatCountdown(mondayTwo + 45_000, mondayTwo), "<1m");
  assert.equal(formatCountdown(mondayTwo + 45 * MINUTE, mondayTwo), "45m");
  assert.equal(formatCountdown(mondayTwo + 2 * 60 * MINUTE, mondayTwo), "2h");
  assert.equal(formatCountdown(mondayTwo + 135 * MINUTE, mondayTwo), "2h15");
  assert.equal(formatCountdown(mondayTwo + 28 * 60 * MINUTE, mondayTwo), "1d 4h");
  assert.equal(formatCountdown(mondayTwo, mondayTwo), undefined);
  assert.equal(nextBadgeChange(mondayTwo, null), Date.UTC(2026, 11, 14, 4, 0));
  assert.equal(nextBadgeChange(Date.UTC(2026, 11, 14, 4, 30), null), Date.UTC(2026, 11, 14, 6, 0));
  assert.equal(nextBadgeChange(Date.UTC(2026, 11, 18, 10, 30), null), Date.UTC(2026, 11, 21, 1, 0));
  assert.equal(
    nextBadgeChange(Date.UTC(2026, 11, 14, 12, 0), { windows: [{ startHour: 13, endHour: 14 }] }),
    Date.UTC(2026, 11, 14, 13, 0),
  );
});
