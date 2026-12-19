import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  aggregateUsage,
  buildHighlights,
  buildMonthlySeries,
  buildReport,
  computeForkCutoffs,
  formatPct,
  formatTokens,
  formatUsd,
  loadListPrices,
  loadUsageRows,
  monthLabel,
  monthRange,
  parseUsageRow,
  renderReportHtml,
  renderReportText,
  resolvePeriod,
} from "../lib/usage.mjs";

function makeDb({ sessions = [], messages = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-report-test-"));
  const dbPath = path.join(dir, "opencode.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, fork_session_id TEXT, fork_boundary TEXT);
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  const insertSession = db.prepare(
    "INSERT INTO session_v2 (id, title, fork_session_id, fork_boundary) VALUES (?, ?, ?, ?)",
  );
  for (const session of sessions) {
    insertSession.run(session.id, session.title ?? null, session.forkOf ?? null, session.boundary ?? null);
  }
  const insertMessage = db.prepare(
    "INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)",
  );
  let seqBySession = new Map();
  let counter = 0;
  for (const message of messages) {
    counter += 1;
    const seq = message.seq ?? (seqBySession.get(message.sessionId) || 0) + 1;
    seqBySession.set(message.sessionId, seq);
    insertMessage.run(
      message.id || `msg_${counter}`,
      message.sessionId || "ses_a",
      message.type || "assistant",
      seq,
      message.t,
      JSON.stringify(message.data),
    );
  }
  db.close();
  return { dir, dbPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function assistant(overrides = {}) {
  const tokens = overrides.tokens ?? { input: 1000, output: 100, reasoning: 0, cache: { read: 9000, write: 0 } };
  return {
    type: "assistant",
    t: Date.UTC(2026, 11, 10, 12, 0, 0),
    data: {
      model: { providerID: overrides.provider || "opencode-go", id: overrides.model || "deepseek-v4.1-flash" },
      tokens,
      cost: overrides.cost ?? 0,
      ...(overrides.error ? { error: overrides.error } : {}),
    },
    ...(overrides.sessionId ? { sessionId: overrides.sessionId } : {}),
  };
}

test("formatting helpers produce compact, readable numbers", () => {
  assert.equal(formatTokens(520), "520");
  assert.equal(formatTokens(1200), "1.2K");
  assert.equal(formatTokens(3_520_000_000), "3.52B");
  assert.equal(formatTokens(24_300_000_000), "24.3B");
  assert.equal(formatTokens(0), "0");
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(54.65), "$54.65");
  assert.equal(formatUsd(4455.128), "$4,455.13");
  assert.equal(formatUsd(0.0123), "$0.0123");
  assert.equal(formatPct(97.4), "97.4%");
  assert.equal(formatPct(Number.NaN), "0.0%");
});

test("resolvePeriod handles current month, explicit month and last N", () => {
  const now = Date.UTC(2026, 11, 19, 10, 0, 0);
  const current = resolvePeriod({}, now);
  assert.equal(current.month, "2026-12");
  assert.equal(current.label, "December 2026");
  assert.equal(current.fromMs, Date.UTC(2026, 11, 1));
  assert.equal(current.effectiveToMs, now);
  assert.deepEqual(current.months, ["2026-12"]);

  const explicit = resolvePeriod({ month: "2026-11" }, now);
  assert.equal(explicit.month, "2026-11");
  assert.equal(explicit.toMs, Date.UTC(2026, 11, 1));
  assert.equal(explicit.effectiveToMs, Date.UTC(2026, 11, 1));

  const last3 = resolvePeriod({ last: 3 }, now);
  assert.deepEqual(last3.months, ["2026-10", "2026-11", "2026-12"]);
  assert.equal(last3.fromMs, Date.UTC(2026, 9, 1));
  assert.equal(last3.label, "October 2026 – December 2026");

  const january = resolvePeriod({ last: 3 }, Date.UTC(2026, 0, 5));
  assert.deepEqual(january.months, ["2025-11", "2025-12", "2026-01"]);

  assert.throws(() => resolvePeriod({ month: "2026-13" }), /Invalid month/);
  assert.throws(() => resolvePeriod({ month: "nope" }), /Invalid month/);
  assert.equal(monthLabel("2026-12"), "December 2026");
  assert.deepEqual(monthRange("2026-12"), { month: "2026-12", fromMs: Date.UTC(2026, 11, 1), toMs: Date.UTC(2027, 0, 1) });
});

test("parseUsageRow keeps usage rows and skips failures and unattributable rows", () => {
  const base = {
    id: "m1",
    sid: "s1",
    type: "assistant",
    t: 1000,
    extras: JSON.stringify([
      { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
      { input: 10, output: 5, reasoning: 2, cache: { read: 100, write: 3 } },
      0.25,
      null,
      null,
    ]),
  };
  const parsed = parseUsageRow(base);
  assert.equal(parsed.total, 120);
  assert.equal(parsed.cacheRead, 100);
  assert.equal(parsed.costUsd, 0.25);
  assert.equal(parsed.provider, "opencode-go");

  const failed = parseUsageRow({ ...base, extras: JSON.stringify([{ id: "m" }, { input: 10 }, 0, { type: "boom" }, null]) });
  assert.equal(failed, null);
  const noModel = parseUsageRow({ ...base, extras: JSON.stringify([null, { input: 10 }, 0, null, null]) });
  assert.equal(noModel, null);
  const zeroTokens = parseUsageRow({ ...base, extras: JSON.stringify([{ id: "m" }, { input: 0, output: 0 }, 0, null, null]) });
  assert.equal(zeroTokens, null);
  const broken = parseUsageRow({ ...base, extras: "{not json" });
  assert.equal(broken, null);

  const compaction = parseUsageRow({ ...base, type: "compaction", extras: JSON.stringify([{ id: "m" }, { input: 50 }, 0.1, null, "completed"]) });
  assert.equal(compaction.total, 50);
  const runningCompaction = parseUsageRow({ ...base, type: "compaction", extras: JSON.stringify([{ id: "m" }, { input: 50 }, 0.1, null, "running"]) });
  assert.equal(runningCompaction, null);
  const failedCompaction = parseUsageRow({ ...base, type: "compaction", extras: JSON.stringify([null, { input: 50 }, 0.1, null, "completed"]) });
  assert.equal(failedCompaction, null);
});

test("loadUsageRows filters by time and deduplicates fork copies", () => {
  const t0 = Date.UTC(2026, 11, 10);
  const fixture = makeDb({
    sessions: [
      { id: "ses_parent" },
      {
        id: "ses_fork",
        forkOf: "ses_parent",
        boundary: JSON.stringify({ type: "before", messageID: "msg_p2" }),
      },
    ],
    messages: [
      { id: "msg_p1", sessionId: "ses_parent", seq: 1, t: t0, data: assistant().data },
      { id: "msg_p2", sessionId: "ses_parent", seq: 2, t: t0 + 1000, data: assistant().data },
      // Copied into the fork with the same seq: must not count twice.
      { id: "msg_f1", sessionId: "ses_fork", seq: 1, t: t0, data: assistant().data },
      // Fork-local row (seq after the cutoff).
      { id: "msg_f2", sessionId: "ses_fork", seq: 3, t: t0 + 5000, data: assistant({ tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }).data },
    ],
  });
  try {
    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    const cutoffs = computeForkCutoffs(db);
    db.close();
    assert.equal(cutoffs.get("ses_fork"), 1);

    const rows = loadUsageRows({ dbPath: fixture.dbPath, fromMs: t0 - 1, toMs: t0 + 10_000 });
    assert.equal(rows.length, 3, "parent rows plus fork-local row, not the copied one");
    const withForks = loadUsageRows({ dbPath: fixture.dbPath, fromMs: t0 - 1, toMs: t0 + 10_000, dedupeForks: false });
    assert.equal(withForks.length, 4);
    const windowed = loadUsageRows({ dbPath: fixture.dbPath, fromMs: t0 + 2000, toMs: t0 + 10_000 });
    assert.equal(windowed.length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("loadUsageRows throws a typed error when the database is missing", () => {
  assert.throws(
    () => loadUsageRows({ dbPath: path.join(os.tmpdir(), "definitely-missing-opencode-x.db"), fromMs: 0, toMs: 1 }),
    (error) => error.code === "db_missing",
  );
});

test("aggregateUsage computes token and cost shares, merged model labels and composition", () => {
  const rows = [
    {
      sessionId: "s1", t: Date.UTC(2026, 11, 2, 10), provider: "opencode-go", model: "deepseek-v4.1-flash",
      input: 1_000_000, output: 100_000, reasoning: 50_000, cacheRead: 3_000_000, cacheWrite: 0, total: 4_150_000, costUsd: 10,
    },
    {
      sessionId: "s1", t: Date.UTC(2026, 11, 3, 10), provider: "opencode-go", model: "DeepSeek-V4.1-Flash",
      input: 500_000, output: 50_000, reasoning: 0, cacheRead: 1_000_000, cacheWrite: 0, total: 1_550_000, costUsd: 5,
    },
    {
      sessionId: "s2", t: Date.UTC(2026, 11, 3, 12), provider: "anthropic", model: "claude-opus-5-5",
      input: 2_000_000, output: 200_000, reasoning: 0, cacheRead: 2_000_000, cacheWrite: 0, total: 4_200_000, costUsd: 85,
    },
    {
      sessionId: "s2", t: Date.UTC(2026, 11, 4, 9), provider: "opencode", model: "subq-savant-1.4-free",
      input: 100_000, output: 10_000, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 110_000, costUsd: 0,
    },
  ];
  const report = aggregateUsage(rows, {
    period: resolvePeriod({ month: "2026-12" }, Date.UTC(2026, 11, 19)),
    top: 3,
    prices: new Map([["deepseek-v4.1-flash", { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 }]]),
    generatedAt: Date.UTC(2026, 11, 19),
  });

  assert.equal(report.totals.requests, 4);
  assert.equal(report.totals.sessions, 2);
  assert.equal(report.totals.modelCount, 3);
  assert.equal(report.totals.tokens.total, 10_010_000);
  assert.equal(report.totals.recordedCostUsd, 100);
  assert.deepEqual(report.models.map((entry) => entry.model), ["deepseek-v4.1-flash", "claude-opus-5-5", "subq-savant-1.4-free"]);

  const deepseek = report.models[0];
  assert.equal(deepseek.requests, 2, "letter-case variants merge into one model");
  // 5.7M / 10.01M = 56.94%
  assert.equal(deepseek.tokenSharePct, 56.94);
  assert.equal(deepseek.costSharePct, 15);
  assert.equal(deepseek.tokens.total, 5_700_000);
  const opus = report.models[1];
  assert.equal(opus.tokenSharePct, 41.96);
  assert.equal(opus.costSharePct, 85);
  const free = report.models[2];
  assert.equal(free.costUsd, 0);
  assert.equal(free.costSharePct, 0);

  // List-price estimate only for the configured model, and only its requests:
  // row 1 = (1M*1 + 100k*2 + 50k*2 + 3M*0.1)/1e6 = 1.5; row 2 = 0.8 -> 2.3.
  assert.equal(report.totals.listCostUsd, 2.3);
  assert.equal(report.totals.listCostCoverage.pricedRequests, 2);
  assert.equal(report.totals.listCostCoverage.requests, 4);
  assert.equal(deepseek.listCostUsd, 2.3);
  assert.equal(opus.listCostUsd, null);
  assert.deepEqual(report.totals.zeroCostModels, ["subq-savant-1.4-free"]);

  assert.equal(report.totals.shares.cacheReadPct, 59.94);
  assert.equal(report.totals.shares.outputPct, 3.6);
  assert.equal(report.totals.shares.reasoningPct, 0.5);
  assert.equal(report.totals.shares.generatedPct, 4.1);
  assert.equal(report.topModels.length, 3);
  assert.equal(report.days.length, 3);
  assert.equal(report.days[1].day, "2026-12-03");
  assert.equal(report.days[1].requests, 2);
  assert.equal(report.providers[0].provider, "opencode-go");
  assert.equal(report.sessions[0].id, "s1");
  assert.deepEqual(report.sessions.find((s) => s.id === "s1").models, ["deepseek-v4.1-flash"]);
});

test("highlights are plain-language and derived from the report", () => {
  const report = aggregateUsage(
    [
      { sessionId: "s1", t: 1, provider: "anthropic", model: "claude-opus-5-5", input: 500, output: 100, reasoning: 0, cacheRead: 400, cacheWrite: 0, total: 1000, costUsd: 99 },
      { sessionId: "s2", t: 2, provider: "opencode", model: "subq-savant-1.4-free", input: 100, output: 50, reasoning: 0, cacheRead: 850, cacheWrite: 0, total: 1000, costUsd: 0 },
    ],
    { period: resolvePeriod({ month: "2026-12" }), top: 2 },
  );
  const text = report.highlights.join("\n");
  assert.match(text, /claude-opus-5-5 used 50\.0% of tokens/);
  assert.match(text, /\$0 cost, including subq-savant-1\.4-free/);
  assert.match(text, /2 models and 2 requests/);
  assert.match(text, /\$99\.00 of cost/);
  assert.deepEqual(buildHighlights({ totals: { requests: 0 }, topModels: [] }), ["No usage was recorded in this period."]);
});

test("buildReport and buildMonthlySeries read a real SQLite database", () => {
  const t0 = Date.UTC(2026, 11, 5, 9);
  const fixture = makeDb({
    sessions: [{ id: "ses_a" }],
    messages: [
      { id: "m1", sessionId: "ses_a", seq: 1, t: t0, data: assistant({ cost: 1.5 }).data },
      { id: "m2", sessionId: "ses_a", seq: 2, t: t0 + 60_000, data: assistant({ model: "glm-5.3-flash-free", provider: "opencode", tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 }).data },
      { id: "m3", sessionId: "ses_a", seq: 3, t: Date.UTC(2026, 10, 20, 9), data: assistant({ cost: 0.5 }).data },
      // failed call: excluded
      { id: "m4", sessionId: "ses_a", seq: 4, t: t0 + 120_000, data: assistant({ error: { type: "x" } }).data },
      // completed compaction: included
      { id: "m5", sessionId: "ses_a", seq: 5, t: t0 + 180_000, type: "compaction", data: { model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" }, tokens: { input: 500, output: 50, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.25, status: "completed" } },
    ],
  });
  try {
    const now = Date.UTC(2026, 11, 19);
    const december = buildReport({ dbPath: fixture.dbPath, month: "2026-12", now });
    assert.equal(december.period.month, "2026-12");
    assert.equal(december.totals.requests, 3);
    // Two assistant rows (10,100 each) plus one compaction row (550).
    assert.equal(december.totals.tokens.total, 10_100 + 120 + 550);
    assert.equal(december.totals.recordedCostUsd, 1.75);
    assert.equal(december.models.length, 2);
    assert.equal(december.models.find((entry) => entry.modelId === "deepseek-v4.1-flash").requests, 2);

    const november = buildReport({ dbPath: fixture.dbPath, month: "2026-11", now });
    assert.equal(november.totals.requests, 1);
    assert.equal(november.totals.recordedCostUsd, 0.5);

    const series = buildMonthlySeries({ dbPath: fixture.dbPath });
    assert.deepEqual(series.map((entry) => entry.month), ["2026-11", "2026-12"]);
    assert.equal(series[1].requests, 3);
    assert.equal(series[0].recordedCostUsd, 0.5);
    assert.equal(buildMonthlySeries({ dbPath: fixture.dbPath, last: 1 }).length, 1);
    assert.equal(buildMonthlySeries({ dbPath: fixture.dbPath, last: 1 })[0].month, "2026-12");

    // A configured price produces a list estimate alongside recorded cost.
    const configPath = path.join(fixture.dir, "tracker.config.json");
    fs.writeFileSync(configPath, JSON.stringify({ prices: { "deepseek-v4.1-flash": { input: 1, output: 2, cacheRead: 0.1 } } }));
    assert.equal(loadListPrices(configPath).get("deepseek-v4.1-flash").input, 1);
    const priced = buildReport({ dbPath: fixture.dbPath, month: "2026-12", now, configPath });
    // 1 full assistant row (1000*1 + 100*2 + 9000*0.1)/1e6 = 0.0021, the small
    // deepseek-free row (not priced, different id), and the compaction
    // (500*1 + 50*2)/1e6 = 0.0006 -> 0.0027.
    assert.ok(Math.abs(priced.totals.listCostUsd - 0.0027) < 1e-9, String(priced.totals.listCostUsd));
    assert.equal(priced.totals.listCostCoverage.pricedRequests, 2);
  } finally {
    fixture.cleanup();
  }
});

test("renderReportText and renderReportHtml include the key numbers and escape labels", () => {
  const report = aggregateUsage(
    [
      { sessionId: "s1", t: Date.UTC(2026, 11, 2), provider: "opencode-go", model: "<script>alert(1)</script>", input: 1_000_000, output: 1_000_000, reasoning: 0, cacheRead: 8_000_000, cacheWrite: 0, total: 10_000_000, costUsd: 10 },
      { sessionId: "s1", t: Date.UTC(2026, 11, 3), provider: "opencode", model: "glm-5.3-flash-free", input: 500_000, output: 100_000, reasoning: 0, cacheRead: 400_000, cacheWrite: 0, total: 1_000_000, costUsd: 0 },
    ],
    { period: resolvePeriod({ month: "2026-12" }, Date.UTC(2026, 11, 19)), top: 8, generatedAt: Date.UTC(2026, 11, 19) },
  );
  const text = renderReportText(report);
  assert.match(text, /OpenCode usage · December 2026/);
  assert.match(text, /Share of tokens and share of cost/);
  assert.match(text, /glm-5\.3-flash-free/);
  assert.match(text, /76\.4%/); // cache read share: 8.4M of 11M
  assert.match(text, /10\.0%/); // generated output share: 1.1M of 11M
  assert.match(text, /What stood out/);

  const html = renderReportHtml(report);
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /Share of tokens and share of cost/);
  assert.match(html, /Where the tokens went/);
  assert.match(html, /What stood out/);
  assert.match(html, /Every model/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script/);
  assert.doesNotMatch(html, /https?:\/\//, "self-contained, no external requests");
  assert.match(html, /aria-label="Daily tokens/);
  assert.match(html, /role="img"/);
  assert.match(html, /@media print/);
});
