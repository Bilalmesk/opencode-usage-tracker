/**
 * Usage report engine: read-only monthly/daily/model aggregation from
 * OpenCode's local database, shared by the CLI (`cli.mjs`) and the MCP
 * server (`lib/mcp.mjs`).
 *
 * Rules kept identical to the dashboard's collector:
 *   - assistant rows with an error are failed calls, not usage;
 *   - compaction rows count only when completed and attributable to a model;
 *   - fork sessions do not double-count the parent's copied rows;
 *   - tokens are input + output + reasoning + cache read + cache write;
 *   - recorded cost is what OpenCode wrote in the row; nothing is invented.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = path.resolve(__dirname, "..");
export const DAY_MS = 86_400_000;

const MONTH_LABELS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

export function formatTokens(value) {
  const n = Number(value) || 0;
  const abs = Math.abs(n);
  if (abs >= 1e12) return `${trim(n / 1e12)}T`;
  if (abs >= 1e9) return `${trim(n / 1e9)}B`;
  if (abs >= 1e6) return `${trim(n / 1e6)}M`;
  if (abs >= 1e3) return `${trim(n / 1e3)}K`;
  return String(Math.round(n));
}

function trim(value) {
  const digits = Math.abs(value) >= 100 ? 0 : Math.abs(value) >= 10 ? 1 : 2;
  return value.toFixed(digits).replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
}

export function formatUsd(value) {
  const n = Number(value) || 0;
  if (!(n > 0)) return "$0.00";
  if (n >= 1000) return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.00005) {
    // Sub-dollar amounts keep up to four decimals (trailing zeros trimmed)
    // so a real five-cent charge never reads as a rounded cent.
    return `$${n.toFixed(4).replace(/0+$/, "").replace(/(\.\d)$/, "$10")}`;
  }
  return "<$0.0001";
}

export function formatPct(value, digits = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0.0%";
  return `${n.toFixed(digits)}%`;
}

export function round(value, digits = 2) {
  const f = 10 ** digits;
  const scaled = (Number(value) || 0) * f;
  // Round half away from zero; Math.round(-0.5) and float noise at .xx5
  // otherwise drop a point on shares like 56.945.
  const rounded = Math.sign(scaled) * Math.round(Math.abs(scaled) + Number.EPSILON * Math.abs(scaled));
  return rounded / f;
}

export function escapeHtml(value) {
  return String(value == null ? "" : value).replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
  );
}

/* ------------------------------------------------------------------ */
/* Calendar helpers (UTC, matching the dashboard)                      */
/* ------------------------------------------------------------------ */

export function monthKeyOf(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function dayKeyOf(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function parseMonthKey(key) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(key || "").trim());
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  if (monthIndex < 0 || monthIndex > 11) return null;
  return { year, monthIndex, key: `${match[1]}-${match[2]}` };
}

export function monthLabel(key) {
  const parsed = parseMonthKey(key);
  if (!parsed) return String(key || "");
  return `${MONTH_LABELS[parsed.monthIndex]} ${parsed.year}`;
}

export function monthRange(key) {
  const parsed = parseMonthKey(key);
  if (!parsed) throw new Error(`Invalid month "${key}". Use YYYY-MM, for example 2026-12.`);
  const fromMs = Date.UTC(parsed.year, parsed.monthIndex, 1);
  const toMs = Date.UTC(parsed.year, parsed.monthIndex + 1, 1);
  return { month: parsed.key, fromMs, toMs };
}

/**
 * Resolve the report period. With no options this is the current UTC month
 * up to now. `last: N` covers the last N calendar months including the
 * current one (N=1 is the current month). `month` picks one exact month.
 */
export function resolvePeriod(options = {}, now = Date.now()) {
  const current = parseMonthKey(monthKeyOf(now));
  if (options.month) {
    const range = monthRange(options.month);
    const isCurrent = range.month === current.key;
    return {
      kind: "month",
      month: range.month,
      months: [range.month],
      fromMs: range.fromMs,
      toMs: range.toMs,
      effectiveToMs: isCurrent ? now : range.toMs,
      label: monthLabel(range.month),
      rangeLabel: `${dayKeyOf(range.fromMs)} → ${dayKeyOf(Math.min(now, range.toMs - 1))} UTC`,
    };
  }
  const lastRaw = Number(options.last);
  const last = Number.isFinite(lastRaw) && lastRaw >= 1 ? Math.floor(lastRaw) : 1;
  const startYear = current.year;
  const startMonth = current.monthIndex - (last - 1);
  const fromMs = Date.UTC(startYear, startMonth, 1);
  const toMs = Date.UTC(current.year, current.monthIndex + 1, 1);
  const months = [];
  for (let index = 0; index < last; index += 1) {
    months.push(monthKeyOf(Date.UTC(startYear, startMonth + index, 1)));
  }
  return {
    kind: "range",
    month: last === 1 ? current.key : null,
    months,
    fromMs,
    toMs,
    effectiveToMs: now,
    label: last === 1 ? monthLabel(months[0]) : `${monthLabel(months[0])} – ${monthLabel(months[months.length - 1])}`,
    rangeLabel: `${dayKeyOf(fromMs)} → ${dayKeyOf(now)} UTC`,
  };
}

/* ------------------------------------------------------------------ */
/* Database access                                                     */
/* ------------------------------------------------------------------ */

export function defaultDbPath() {
  return process.env.OPENCODE_DB || path.join(os.homedir(), ".local", "share", "opencode", "opencode.db");
}

export function defaultConfigPath() {
  return process.env.TRACKER_CONFIG || path.join(PACKAGE_ROOT, "tracker.config.json");
}

/** Optional list prices from tracker.config.json: USD per 1M tokens. */
export function loadListPrices(configPath = defaultConfigPath()) {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const prices = raw && typeof raw.prices === "object" && raw.prices ? raw.prices : {};
    const table = new Map();
    for (const [model, price] of Object.entries(prices)) {
      if (!price || typeof price !== "object") continue;
      table.set(String(model).toLowerCase(), {
        input: Number(price.input) || 0,
        output: Number(price.output) || 0,
        cacheRead: Number(price.cacheRead) || 0,
        cacheWrite: Number(price.cacheWrite) || 0,
      });
    }
    return table;
  } catch {
    return new Map();
  }
}

function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
  } catch {
    return new Set();
  }
}

/**
 * Fork sessions copy their parent's history. Only rows after the fork
 * boundary belong to the fork; earlier rows would double-count the parent.
 * Returns `sessionId -> max copied seq` (same rule as OpenCode's own usage).
 */
export function computeForkCutoffs(db) {
  const cutoffs = new Map();
  const sessionColumns = tableColumns(db, "session_v2");
  const messageColumns = tableColumns(db, "session_message");
  for (const column of ["fork_session_id", "fork_boundary"]) {
    if (!sessionColumns.has(column)) return cutoffs;
  }
  for (const column of ["id", "session_id", "seq"]) {
    if (!messageColumns.has(column)) return cutoffs;
  }
  let forks;
  try {
    forks = db
      .prepare(
        "SELECT id, fork_session_id, fork_boundary FROM session_v2 WHERE fork_session_id IS NOT NULL AND fork_boundary IS NOT NULL",
      )
      .all();
  } catch {
    return cutoffs;
  }
  const seqOf = db.prepare("SELECT seq FROM session_message WHERE session_id = ? AND id = ? LIMIT 1");
  const lastBefore = db.prepare("SELECT MAX(seq) AS seq FROM session_message WHERE session_id = ? AND seq < ?");
  for (const fork of forks) {
    let boundary;
    try {
      boundary = JSON.parse(fork.fork_boundary);
    } catch {
      continue;
    }
    const messageId = boundary && boundary.messageID;
    if (!fork.id || !fork.fork_session_id || !messageId) continue;
    const found = seqOf.get(fork.fork_session_id, messageId);
    const boundarySeq = found && found.seq != null ? Number(found.seq) : NaN;
    if (!Number.isFinite(boundarySeq)) continue;
    let cutoff = null;
    if (boundary.type === "through") cutoff = boundarySeq;
    else if (boundary.type === "before") {
      const previous = lastBefore.get(fork.fork_session_id, boundarySeq);
      cutoff = previous && previous.seq != null ? Number(previous.seq) : null;
    }
    if (cutoff != null) cutoffs.set(fork.id, cutoff);
  }
  return cutoffs;
}

/** Usage rows in a time window. `seq` is selected when the schema has it so
 *  fork copies can be excluded; older databases without it still load. */
function rowsQuery(hasSeq) {
  return `
    SELECT
      id,
      session_id AS sid,
      type,
      ${hasSeq ? "seq" : "NULL"} AS seq,
      time_created AS t,
      json_extract(data, '$.model', '$.tokens', '$.cost', '$.error', '$.status') AS extras
    FROM session_message
    WHERE type IN ('assistant', 'compaction') AND time_created >= ? AND time_created < ?
    ORDER BY time_created ASC
  `;
}

/** Flattens one selected row into usage fields, or null when it is not usage. */
export function parseUsageRow(raw, cutoffs = new Map()) {
  const sid = raw.sid || "";
  const seq = raw.seq != null ? Number(raw.seq) : null;
  if (cutoffs.has(sid) && seq != null && seq <= cutoffs.get(sid)) return null;
  let extras;
  try {
    extras = JSON.parse(raw.extras || "null");
  } catch {
    return null;
  }
  if (!Array.isArray(extras)) return null;
  const model = extras[0] && typeof extras[0] === "object" ? extras[0] : null;
  const tokens = extras[1] && typeof extras[1] === "object" ? extras[1] : null;
  const error = extras[3];
  const status = extras[4];
  if (!model || !model.id || !tokens) return null;
  if (raw.type === "assistant" && error) return null;
  if (raw.type === "compaction" && status != null && status !== "completed") return null;
  const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {};
  const input = nonNegative(tokens.input);
  const output = nonNegative(tokens.output);
  const reasoning = nonNegative(tokens.reasoning);
  const cacheRead = nonNegative(cache.read);
  const cacheWrite = nonNegative(cache.write);
  const total = input + output + reasoning + cacheRead + cacheWrite;
  if (total <= 0) return null;
  return {
    id: raw.id || null,
    sessionId: sid,
    type: raw.type,
    t: Number(raw.t),
    provider: String(model.providerID || "unknown"),
    model: String(model.id),
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    total,
    costUsd: nonNegative(extras[2]),
  };
}

function nonNegative(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Load usage rows in [fromMs, toMs) from OpenCode's database (read-only).
 * Throws an Error with `code: "db_missing"` when the file is absent.
 */
export function loadUsageRows(options = {}) {
  const dbPath = options.dbPath || defaultDbPath();
  if (!fs.existsSync(dbPath)) {
    const error = new Error(
      `OpenCode database not found at ${dbPath}. Set OPENCODE_DB to the opencode.db path.`,
    );
    error.code = "db_missing";
    throw error;
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (cause) {
    const error = new Error(`Could not open ${dbPath}: ${cause.message}`);
    error.code = "db_open_failed";
    throw error;
  }
  try {
    const hasSeq = tableColumns(db, "session_message").has("seq");
    const cutoffs = options.dedupeForks === false || !hasSeq ? new Map() : computeForkCutoffs(db);
    const raw = db.prepare(rowsQuery(hasSeq)).all(Number(options.fromMs), Number(options.toMs));
    const rows = [];
    for (const item of raw) {
      const parsed = parseUsageRow(item, cutoffs);
      if (parsed) rows.push(parsed);
    }
    return rows;
  } finally {
    db.close();
  }
}

/* ------------------------------------------------------------------ */
/* Aggregation                                                         */
/* ------------------------------------------------------------------ */

function emptyTokens() {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

function addRowTokens(target, row) {
  target.input += row.input;
  target.output += row.output;
  target.reasoning += row.reasoning;
  target.cacheRead += row.cacheRead;
  target.cacheWrite += row.cacheWrite;
  target.total += row.total;
}

function listCostOf(row, prices) {
  if (!prices || !prices.size) return null;
  const price = prices.get(String(row.model).toLowerCase());
  if (!price) return null;
  const value =
    (row.input * price.input +
      (row.output + row.reasoning) * price.output +
      row.cacheRead * price.cacheRead +
      row.cacheWrite * price.cacheWrite) /
    1_000_000;
  return value;
}

function sharesOf(tokens) {
  const total = tokens.total || 0;
  const pct = (part) => (total > 0 ? round((part / total) * 100, 2) : 0);
  return {
    inputPct: pct(tokens.input),
    outputPct: pct(tokens.output),
    reasoningPct: pct(tokens.reasoning),
    cacheReadPct: pct(tokens.cacheRead),
    cacheWritePct: pct(tokens.cacheWrite),
    generatedPct: pct(tokens.output + tokens.reasoning),
  };
}

/**
 * Aggregate usage rows into a report. Pure: no I/O, safe for tests.
 * Models are grouped case-insensitively so `deepseek-v4.1-flash` and
 * `DeepSeek-V4.1-Flash` are one row; the display label is the most common
 * original spelling.
 */
export function aggregateUsage(rows, options = {}) {
  const topCount = Math.max(1, Math.floor(Number(options.top) || 8));
  const prices = options.prices instanceof Map ? options.prices : new Map();
  const period = options.period || null;
  const generatedAt = options.generatedAt || Date.now();

  const tokens = emptyTokens();
  const modelsMap = new Map();
  const providersMap = new Map();
  const daysMap = new Map();
  const sessionsMap = new Map();
  let requests = 0;
  let recordedCostUsd = 0;
  let listCostUsd = 0;
  let listCostPricedRequests = 0;

  for (const row of rows) {
    requests += 1;
    addRowTokens(tokens, row);
    recordedCostUsd += row.costUsd;
    const listed = listCostOf(row, prices);
    if (listed != null) {
      listCostUsd += listed;
      listCostPricedRequests += 1;
    }

    const modelKey = String(row.model).toLowerCase();
    let model = modelsMap.get(modelKey);
    if (!model) {
      model = {
        modelId: modelKey,
        labelCounts: new Map(),
        tokens: emptyTokens(),
        providers: new Map(),
        requests: 0,
        costUsd: 0,
        listCostUsd: 0,
        listCostPricedRequests: 0,
      };
      modelsMap.set(modelKey, model);
    }
    model.labelCounts.set(row.model, (model.labelCounts.get(row.model) || 0) + 1);
    model.requests += 1;
    addRowTokens(model.tokens, row);
    model.costUsd += row.costUsd;
    model.providers.set(row.provider, (model.providers.get(row.provider) || 0) + 1);
    if (listed != null) {
      model.listCostUsd += listed;
      model.listCostPricedRequests += 1;
    }

    let provider = providersMap.get(row.provider);
    if (!provider) {
      provider = { provider: row.provider, requests: 0, tokens: emptyTokens(), costUsd: 0 };
      providersMap.set(row.provider, provider);
    }
    provider.requests += 1;
    addRowTokens(provider.tokens, row);
    provider.costUsd += row.costUsd;

    const dayKey = dayKeyOf(row.t);
    let day = daysMap.get(dayKey);
    if (!day) {
      day = { day: dayKey, requests: 0, tokens: 0, costUsd: 0 };
      daysMap.set(dayKey, day);
    }
    day.requests += 1;
    day.tokens += row.total;
    day.costUsd += row.costUsd;

    let session = sessionsMap.get(row.sessionId);
    if (!session) {
      session = {
        id: row.sessionId,
        requests: 0,
        tokens: emptyTokens(),
        costUsd: 0,
        lastAt: row.t,
        models: new Map(),
      };
      sessionsMap.set(row.sessionId, session);
    }
    session.requests += 1;
    addRowTokens(session.tokens, row);
    session.costUsd += row.costUsd;
    session.lastAt = Math.max(session.lastAt, row.t);
    session.models.set(modelKey, (session.models.get(modelKey) || 0) + 1);
  }

  const totalTokens = tokens.total || 0;
  const totalCost = recordedCostUsd;

  const models = [...modelsMap.values()]
    .map((entry) => {
      // Display label: the most common original spelling; ties keep the
      // first spelling seen (Map preserves insertion order).
      let label = entry.modelId;
      let best = -1;
      for (const [candidate, count] of entry.labelCounts) {
        if (count > best) {
          label = candidate;
          best = count;
        }
      }
      return {
        model: label,
        modelId: entry.modelId,
        providers: [...entry.providers.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([provider, requests]) => ({ provider, requests })),
        requests: entry.requests,
        tokens: { ...entry.tokens },
        tokenSharePct: totalTokens > 0 ? round((entry.tokens.total / totalTokens) * 100, 2) : 0,
        costUsd: round(entry.costUsd, 4),
        costSharePct: totalCost > 0 ? round((entry.costUsd / totalCost) * 100, 2) : 0,
        listCostUsd: entry.listCostPricedRequests > 0 ? round(entry.listCostUsd, 4) : null,
        pricedByList: entry.listCostPricedRequests > 0,
      };
    })
    .sort((a, b) => b.tokens.total - a.tokens.total || b.costUsd - a.costUsd || a.modelId.localeCompare(b.modelId));

  const providers = [...providersMap.values()]
    .map((entry) => ({
      provider: entry.provider,
      requests: entry.requests,
      tokens: { ...entry.tokens },
      tokenSharePct: totalTokens > 0 ? round((entry.tokens.total / totalTokens) * 100, 2) : 0,
      costUsd: round(entry.costUsd, 4),
      costSharePct: totalCost > 0 ? round((entry.costUsd / totalCost) * 100, 2) : 0,
    }))
    .sort((a, b) => b.tokens.total - a.tokens.total);

  const days = [...daysMap.values()]
    .map((entry) => ({
      day: entry.day,
      requests: entry.requests,
      tokens: entry.tokens,
      costUsd: round(entry.costUsd, 4),
    }))
    .sort((a, b) => a.day.localeCompare(b.day));

  const sessions = [...sessionsMap.values()]
    .map((entry) => ({
      id: entry.id,
      requests: entry.requests,
      tokens: { ...entry.tokens },
      costUsd: round(entry.costUsd, 4),
      lastAt: new Date(entry.lastAt).toISOString(),
      models: [...entry.models.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([model]) => {
          const match = models.find((item) => item.modelId === model);
          return match ? match.model : model;
        }),
    }))
    .sort((a, b) => b.tokens.total - a.tokens.total || b.costUsd - a.costUsd);

  const unpricedModels = models.filter((entry) => entry.costUsd === 0).map((entry) => entry.model);
  const report = {
    generatedAt: new Date(generatedAt).toISOString(),
    period: period
      ? {
          kind: period.kind,
          month: period.month || null,
          months: period.months || [],
          from: new Date(period.fromMs).toISOString(),
          to: new Date(period.effectiveToMs || period.toMs).toISOString(),
          label: period.label,
          rangeLabel: period.rangeLabel || "",
        }
      : null,
    totals: {
      requests,
      sessions: sessionsMap.size,
      modelCount: models.length,
      tokens: { ...tokens },
      shares: sharesOf(tokens),
      recordedCostUsd: round(recordedCostUsd, 4),
      listCostUsd: listCostPricedRequests > 0 ? round(listCostUsd, 4) : null,
      listCostCoverage: { pricedRequests: listCostPricedRequests, requests },
      zeroCostModels: unpricedModels,
    },
    models,
    providers,
    days,
    sessions,
  };
  report.topModels = models.slice(0, topCount);
  report.highlights = buildHighlights(report);
  return report;
}

/** Plain-language observations derived only from the numbers above. */
export function buildHighlights(report) {
  const totals = report.totals || {};
  const shares = totals.shares || {};
  const lines = [];
  const top = report.topModels && report.topModels[0];
  if (!totals.requests) {
    return ["No usage was recorded in this period."];
  }
  if (top) {
    const costText =
      totals.recordedCostUsd > 0
        ? `${formatPct(top.costSharePct)} of recorded cost (${formatUsd(top.costUsd)})`
        : `${formatUsd(top.costUsd)} recorded cost`;
    lines.push(
      `${top.model} used ${formatPct(top.tokenSharePct)} of tokens (${formatTokens(top.tokens.total)}) and ${costText}.`,
    );
  }
  lines.push(
    `${formatPct(shares.cacheReadPct)} of tokens were cache reads. Generated output was ${formatPct(
      shares.generatedPct,
    )} (output ${formatPct(shares.outputPct)} + reasoning ${formatPct(shares.reasoningPct)}).`,
  );
  const topByCost = [...report.models].sort((a, b) => b.costUsd - a.costUsd)[0];
  if (topByCost && totals.recordedCostUsd > 0 && topByCost.costSharePct - topByCost.tokenSharePct >= 10) {
    lines.push(
      `${topByCost.model} accounts for ${formatPct(topByCost.costSharePct)} of cost on ${formatPct(
        topByCost.tokenSharePct,
      )} of tokens.`,
    );
  }
  const freeOrZero = report.models.filter((entry) => entry.costUsd === 0 && entry.tokens.total > 0);
  if (freeOrZero.length) {
    const zeroTokens = freeOrZero.reduce((sum, entry) => sum + entry.tokens.total, 0);
    const topZero = freeOrZero[0];
    lines.push(
      `${freeOrZero.length} model${freeOrZero.length === 1 ? "" : "s"} recorded $0 cost, including ${topZero.model} (${formatTokens(
        topZero.tokens.total,
      )}); together they are ${formatPct(totals.tokens.total > 0 ? (zeroTokens / totals.tokens.total) * 100 : 0)} of tokens.`,
    );
  }
  lines.push(
    `${formatTokens(totals.tokens.total)} tokens across ${totals.modelCount} model${totals.modelCount === 1 ? "" : "s"} and ${formatInt(
      totals.requests,
    )} request${totals.requests === 1 ? "" : "s"}; OpenCode recorded ${formatUsd(totals.recordedCostUsd)} of cost.`,
  );
  return lines;
}

function formatInt(value) {
  return new Intl.NumberFormat("en-US").format(Math.round(Number(value) || 0));
}

/** Run a full report for one period (DB load + aggregate). */
export function buildReport(options = {}) {
  const now = options.now ?? Date.now();
  const period = options.period || resolvePeriod(options, now);
  const dbPath = options.dbPath || defaultDbPath();
  const prices = options.prices || loadListPrices(options.configPath);
  const rows = loadUsageRows({ dbPath, fromMs: period.fromMs, toMs: period.toMs });
  return aggregateUsage(rows, { period, top: options.top, prices, generatedAt: now });
}

/** Per-month totals across every month present in the database (or the last N). */
export function buildMonthlySeries(options = {}) {
  const dbPath = options.dbPath || defaultDbPath();
  const now = options.now ?? Date.now();
  if (!fs.existsSync(dbPath)) {
    const error = new Error(`OpenCode database not found at ${dbPath}. Set OPENCODE_DB to the opencode.db path.`);
    error.code = "db_missing";
    throw error;
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let bounds;
  try {
    bounds = db
      .prepare("SELECT MIN(time_created) AS minT, MAX(time_created) AS maxT FROM session_message WHERE type IN ('assistant','compaction')")
      .get();
    const hasSeq = tableColumns(db, "session_message").has("seq");
    const cutoffs = options.dedupeForks === false || !hasSeq ? new Map() : computeForkCutoffs(db);
    const raw = db.prepare(rowsQuery(hasSeq)).all(Number(options.fromMs ?? -Infinity), Number(options.toMs ?? 8.64e15));
    const rows = [];
    for (const item of raw) {
      const parsed = parseUsageRow(item, cutoffs);
      if (parsed) rows.push(parsed);
    }
    const months = new Map();
    for (const row of rows) {
      const key = monthKeyOf(row.t);
      let entry = months.get(key);
      if (!entry) {
        entry = { month: key, requests: 0, tokens: emptyTokens(), costUsd: 0, models: new Set() };
        months.set(key, entry);
      }
      entry.requests += 1;
      addRowTokens(entry.tokens, row);
      entry.costUsd += row.costUsd;
      entry.models.add(String(row.model).toLowerCase());
    }
    let list = [...months.values()].sort((a, b) => a.month.localeCompare(b.month));
    const lastRaw = Number(options.last);
    if (Number.isFinite(lastRaw) && lastRaw >= 1) list = list.slice(-Math.floor(lastRaw));
    return list.map((entry) => ({
      month: entry.month,
      label: monthLabel(entry.month),
      requests: entry.requests,
      tokens: { ...entry.tokens },
      shares: sharesOf(entry.tokens),
      recordedCostUsd: round(entry.costUsd, 4),
      modelCount: entry.models.size,
    }));
  } finally {
    db.close();
  }
}

/* ------------------------------------------------------------------ */
/* Terminal output                                                     */
/* ------------------------------------------------------------------ */

function padEnd(value, width) {
  const text = String(value);
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function padStart(value, width) {
  const text = String(value);
  return text.length >= width ? text : " ".repeat(width - text.length) + text;
}

function columnWidths(rows, min, max) {
  const widths = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] || min[index] || 0, String(cell).length);
    });
  }
  return widths.map((width, index) => Math.min(Math.max(width, min[index] || 0), max[index] || width));
}

function renderTable(headers, rows, align = []) {
  const widths = columnWidths([headers, ...rows], headers.map((h) => h.length), headers.map(() => 42));
  const line = (cells) =>
    cells
      .map((cell, index) => (align[index] === "right" ? padStart(cell, widths[index]) : padEnd(cell, widths[index])))
      .join("  ")
      .trimEnd();
  return [line(headers), ...rows.map(line)].join("\n");
}

/** Share cards + table for the `report` command. */
export function renderReportText(report) {
  const totals = report.totals;
  const shares = totals.shares;
  const period = report.period || {};
  const out = [];
  out.push(`OpenCode usage · ${period.label || "selected period"}`);
  if (period.rangeLabel) out.push(period.rangeLabel);
  out.push("");
  out.push(
    renderTable(
      ["Total tokens", "Cache read", "Generated output", "Recorded cost", "Models", "Requests", "Sessions"],
      [[
        formatTokens(totals.tokens.total),
        formatPct(shares.cacheReadPct),
        formatPct(shares.generatedPct),
        formatUsd(totals.recordedCostUsd),
        String(totals.modelCount),
        formatInt(totals.requests),
        formatInt(totals.sessions),
      ]],
    ),
  );
  if (totals.listCostUsd != null) {
    out.push(
      `List-price estimate (tracker.config.json prices, ${formatInt(totals.listCostCoverage.pricedRequests)} of ${formatInt(
        totals.listCostCoverage.requests,
      )} requests): ${formatUsd(totals.listCostUsd)}`,
    );
  }
  out.push("");
  out.push(`Share of tokens and share of cost (top ${report.topModels.length} models by tokens)`);
  out.push("");
  out.push(
    renderTable(
      ["Model", "Tokens", "Token share", "Cost", "Cost share", "Requests"],
      report.topModels.map((entry) => [
        entry.model,
        formatTokens(entry.tokens.total),
        formatPct(entry.tokenSharePct),
        formatUsd(entry.costUsd),
        formatPct(entry.costSharePct),
        formatInt(entry.requests),
      ]),
      ["left", "right", "right", "right", "right", "right"],
    ),
  );
  out.push("");
  out.push("Token composition");
  out.push(
    `  input ${formatPct(shares.inputPct)} · output ${formatPct(shares.outputPct)} · reasoning ${formatPct(
      shares.reasoningPct,
    )} · cache read ${formatPct(shares.cacheReadPct)} · cache write ${formatPct(shares.cacheWritePct)}`,
  );
  out.push("");
  out.push("What stood out");
  for (const line of report.highlights) out.push(`  - ${line}`);
  out.push("");
  out.push("Recorded cost is OpenCode's own reported cost (free and subscription-covered models can be $0); it is not an invoice.");
  return out.join("\n");
}

/** Table for `monthly`. */
export function renderMonthlyText(series) {
  if (!series.length) return "No usage recorded in the local database.";
  return [
    renderTable(
      ["Month", "Tokens", "Cache read", "Generated", "Recorded cost", "Models", "Requests"],
      series.map((entry) => [
        entry.month,
        formatTokens(entry.tokens.total),
        formatPct(entry.shares.cacheReadPct),
        formatPct(entry.shares.generatedPct),
        formatUsd(entry.recordedCostUsd),
        String(entry.modelCount),
        formatInt(entry.requests),
      ]),
      ["left", "right", "right", "right", "right", "right", "right"],
    ),
  ].join("\n");
}

/** Table for `daily`. */
export function renderDailyText(report) {
  if (!report.days.length) return `No usage recorded in ${report.period ? report.period.label : "this period"}.`;
  return [
    `OpenCode usage by UTC day · ${report.period ? report.period.label : ""}`.trim(),
    "",
    renderTable(
      ["Day", "Requests", "Tokens", "Recorded cost"],
      report.days.map((day) => [day.day, formatInt(day.requests), formatTokens(day.tokens), formatUsd(day.costUsd)]),
      ["left", "right", "right", "right"],
    ),
  ].join("\n");
}

/* ------------------------------------------------------------------ */
/* Standalone HTML report                                              */
/* ------------------------------------------------------------------ */

const REPORT_CSS = `
:root {
  color-scheme: light dark;
  --paper: #f5f2ea;
  --panel: #fdfbf6;
  --ink: #191712;
  --muted: #5d574c;
  --faint: #8b8475;
  --rule: #dcd5c5;
  --rule-strong: #b9b09b;
  --tok: #0e6b65;
  --tok-soft: #cfe3e0;
  --cost: #9c4f17;
  --cost-soft: #eed9c6;
  --good: #2f6b3c;
  --serif: "Iowan Old Style", "Charter", "Palatino Linotype", "Book Antiqua", Palatino, Georgia, serif;
  --sans: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --mono: ui-monospace, "SF Mono", "Cascadia Mono", "JetBrains Mono", Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --paper: #14130f;
    --panel: #1c1a15;
    --ink: #efe9dc;
    --muted: #aba392;
    --faint: #7f786a;
    --rule: #2e2a23;
    --rule-strong: #4a4438;
    --tok: #62b9b0;
    --tok-soft: #213c3a;
    --cost: #dc965c;
    --cost-soft: #402f22;
    --good: #7fc78e;
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--paper);
  color: var(--ink);
  font-family: var(--sans);
  font-size: 15px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.wrap { max-width: 980px; margin: 0 auto; padding: 48px 28px 72px; }
.eyebrow {
  font-size: 11px;
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: var(--muted);
  font-weight: 650;
  margin: 0 0 14px;
}
h1 {
  font-family: var(--serif);
  font-weight: 600;
  font-size: clamp(2.5rem, 6.2vw, 4.3rem);
  line-height: 1.02;
  letter-spacing: -0.025em;
  margin: 0 0 14px;
  text-wrap: balance;
}
h1 em { font-style: italic; color: var(--muted); font-weight: 500; }
.lede {
  max-width: 62ch;
  color: var(--muted);
  font-size: 17px;
  margin: 0;
}
.lede strong { color: var(--ink); font-weight: 600; }
.kpis {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0;
  margin: 40px 0 0;
  border-top: 1px solid var(--rule-strong);
  border-bottom: 1px solid var(--rule);
}
.kpi { padding: 18px 18px 18px 0; }
.kpi + .kpi { padding-left: 18px; border-left: 1px solid var(--rule); }
.kpi .k {
  display: block;
  font-size: 11px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--muted);
  font-weight: 650;
  margin-bottom: 8px;
}
.kpi .v {
  display: block;
  font-family: var(--serif);
  font-size: clamp(1.7rem, 3vw, 2.3rem);
  line-height: 1.05;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
}
.kpi .s { display: block; color: var(--faint); font-size: 12.5px; margin-top: 6px; }
section { margin-top: 52px; }
.section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 18px; }
h2 {
  font-family: var(--serif);
  font-weight: 600;
  font-size: clamp(1.55rem, 2.6vw, 2rem);
  letter-spacing: -0.015em;
  margin: 0;
  line-height: 1.15;
}
.section-head p { margin: 4px 0 0; color: var(--muted); font-size: 13.5px; max-width: 64ch; }

/* Token composition bar */
.mix {
  display: flex;
  height: 38px;
  border-radius: 6px;
  overflow: hidden;
  background: var(--rule);
  border: 1px solid var(--rule-strong);
}
.mix i { display: block; height: 100%; min-width: 0; }
.mix .seg-input { background: var(--tok); }
.mix .seg-output { background: #3d8f86; }
.mix .seg-reasoning { background: #7fb7ae; }
.mix .seg-cacheRead { background: var(--tok-soft); }
.mix .seg-cacheWrite { background: #e8d7a8; }
.mix-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 22px;
  margin-top: 12px;
  font-size: 13px;
  color: var(--muted);
}
.mix-legend span { display: inline-flex; align-items: center; gap: 7px; }
.mix-legend b { color: var(--ink); font-weight: 600; font-variant-numeric: tabular-nums; }
.dot { width: 9px; height: 9px; border-radius: 2px; display: inline-block; flex: 0 0 auto; }

/* Share cards: tokens vs cost side by side */
.share-legend { display: flex; gap: 18px; align-items: center; font-size: 13px; color: var(--muted); }
.share-legend span { display: inline-flex; align-items: center; gap: 7px; }
.sw { width: 18px; height: 6px; border-radius: 3px; display: inline-block; }
.sw.tok { background: var(--tok); }
.sw.cost { background: var(--cost); }
.share-list { border-top: 1px solid var(--rule-strong); }
.share-row {
  display: grid;
  grid-template-columns: minmax(0, 1.25fr) minmax(0, 1.6fr) auto;
  gap: 10px 26px;
  align-items: center;
  padding: 16px 0;
  border-bottom: 1px solid var(--rule);
}
.share-name { min-width: 0; }
.share-name strong {
  display: block;
  font-size: 15.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
  overflow-wrap: anywhere;
}
.share-name span { display: block; color: var(--faint); font-size: 12.5px; margin-top: 2px; overflow-wrap: anywhere; }
.share-bars { display: grid; gap: 6px; min-width: 0; }
.bar-line { display: grid; grid-template-columns: 1fr 62px; gap: 10px; align-items: center; }
.bar-track { height: 9px; background: var(--rule); border-radius: 3px; overflow: hidden; }
.bar-fill { display: block; height: 100%; border-radius: 3px; min-width: 2px; }
.bar-fill.tok { background: var(--tok); }
.bar-fill.cost { background: var(--cost); }
.bar-num { font: 600 12.5px/1 var(--mono); text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; }
.share-figures { text-align: right; white-space: nowrap; }
.share-figures b { display: block; font: 600 15px/1.2 var(--mono); font-variant-numeric: tabular-nums; }
.share-figures span { display: block; font-size: 12px; color: var(--faint); margin-top: 3px; }
.share-scale { display: flex; justify-content: space-between; color: var(--faint); font-size: 11.5px; margin-top: 8px; }

/* Table */
.table-wrap { overflow-x: auto; border-top: 1px solid var(--rule-strong); }
table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
th {
  text-align: left;
  font-size: 11px;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--muted);
  font-weight: 650;
  padding: 11px 12px 9px 0;
  border-bottom: 1px solid var(--rule);
  white-space: nowrap;
}
td { padding: 10px 12px 10px 0; border-bottom: 1px solid var(--rule); vertical-align: top; }
th.num, td.num { text-align: right; padding-right: 0; padding-left: 12px; font-family: var(--mono); font-variant-numeric: tabular-nums; white-space: nowrap; }
td.model { font-weight: 550; overflow-wrap: anywhere; }
td .sub { display: block; color: var(--faint); font-family: var(--sans); font-size: 12px; font-weight: 400; }

/* Daily chart */
.day-chart { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(6px, 1fr); align-items: end; gap: 3px; height: 132px; padding-top: 8px; border-bottom: 1px solid var(--rule-strong); }
.day-bar { background: var(--tok); border-radius: 2px 2px 0 0; min-height: 2px; opacity: 0.85; }
.day-bar.peak { background: var(--cost); opacity: 1; }
.day-axis { display: flex; justify-content: space-between; color: var(--faint); font-size: 11.5px; margin-top: 7px; }
.facts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 40px; }
.fact { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; padding: 10px 0; border-bottom: 1px solid var(--rule); font-size: 14px; }
.fact span { color: var(--muted); }
.fact strong { font-family: var(--mono); font-weight: 600; font-variant-numeric: tabular-nums; text-align: right; }
ol.highlights { margin: 0; padding: 0; list-style: none; counter-reset: h; display: grid; gap: 0; }
ol.highlights li {
  counter-increment: h;
  display: grid;
  grid-template-columns: 30px 1fr;
  gap: 6px;
  padding: 13px 0;
  border-bottom: 1px solid var(--rule);
  font-size: 15px;
  color: var(--ink);
}
ol.highlights li::before {
  content: counter(h, decimal-leading-zero);
  font: 600 12px/1.9 var(--mono);
  color: var(--faint);
}
.note { color: var(--muted); font-size: 13px; margin: 14px 0 0; max-width: 78ch; }
.note code { font-family: var(--mono); font-size: 12px; background: var(--rule); padding: 1px 5px; border-radius: 4px; overflow-wrap: anywhere; }
footer { margin-top: 64px; padding-top: 18px; border-top: 1px solid var(--rule-strong); color: var(--faint); font-size: 12.5px; display: flex; justify-content: space-between; gap: 18px; flex-wrap: wrap; }
.subhead { margin: 30px 0 12px; font-size: 12px; letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); font-weight: 650; }
@media (max-width: 760px) {
  .wrap { padding: 30px 18px 56px; }
  .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .kpi { padding: 14px 12px 14px 0; }
  .kpi + .kpi { padding-left: 0; border-left: 0; }
  .kpi:nth-child(even) { padding-left: 12px; border-left: 1px solid var(--rule); }
  .kpi:nth-child(n + 3) { border-top: 1px solid var(--rule); }
  .share-row { grid-template-columns: 1fr; gap: 10px; }
  .share-figures { text-align: left; display: flex; gap: 16px; align-items: baseline; }
  .share-figures span { margin-top: 0; }
  .facts { grid-template-columns: 1fr; }
  .bar-line { grid-template-columns: 1fr 54px; }
}
@media print {
  body { background: #fff; color: #000; }
  .wrap { max-width: none; padding: 0; }
  section { break-inside: avoid; }
  .share-row, tr, .fact { break-inside: avoid; }
}
@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; animation: none !important; }
}
`;

function compositionBar(tokens) {
  const total = tokens.total || 1;
  const parts = [
    ["input", tokens.input, "seg-input", "Input"],
    ["output", tokens.output, "seg-output", "Output"],
    ["reasoning", tokens.reasoning, "seg-reasoning", "Reasoning"],
    ["cacheRead", tokens.cacheRead, "seg-cacheRead", "Cache read"],
    ["cacheWrite", tokens.cacheWrite, "seg-cacheWrite", "Cache write"],
  ];
  const segments = parts
    .filter(([, value]) => value > 0)
    .map(([key, value, cls, label]) => {
      const pct = (value / total) * 100;
      return `<i class="${cls}" style="width:${pct.toFixed(3)}%" title="${label}: ${formatTokens(value)} (${pct.toFixed(2)}%)"></i>`;
    })
    .join("");
  const legend = parts
    .map(([, value, cls, label]) => {
      const pct = total > 0 ? (value / total) * 100 : 0;
      const color =
        cls === "seg-input"
          ? "var(--tok)"
          : cls === "seg-output"
            ? "#3d8f86"
            : cls === "seg-reasoning"
              ? "#7fb7ae"
              : cls === "seg-cacheRead"
                ? "var(--tok-soft)"
                : "#e8d7a8";
      return `<span><i class="dot" style="background:${color}"></i>${label} <b>${formatTokens(value)} · ${formatPct(pct)}</b></span>`;
    })
    .join("");
  return `<div class="mix" role="img" aria-label="Token composition: ${escapeHtml(
    parts.map(([, value, , label]) => `${label} ${formatPct((value / total) * 100)}`).join(", "),
  )}">${segments}</div>
        <div class="mix-legend">${legend}</div>`;
}

function shareRows(report) {
  const totals = report.totals;
  const top = report.topModels || [];
  if (!top.length) return `<p class="note">No model usage recorded in this period.</p>`;
  const maxShare = Math.max(
    1,
    ...top.map((entry) => Math.max(entry.tokenSharePct || 0, entry.costSharePct || 0)),
  );
  const width = (value) => `${Math.max(0, Math.min(100, ((Number(value) || 0) / maxShare) * 100)).toFixed(2)}%`;
  const hasCost = totals.recordedCostUsd > 0;
  const rows = top
    .map((entry) => {
      const providers = entry.providers.map((item) => item.provider).join(" + ");
      const tokensBar = `<div class="bar-line">
            <div class="bar-track" role="img" aria-label="${escapeHtml(entry.model)}: ${formatPct(entry.tokenSharePct)} of tokens"><span class="bar-fill tok" style="width:${width(entry.tokenSharePct)}"></span></div>
            <span class="bar-num">${formatPct(entry.tokenSharePct)}</span>
          </div>`;
      const costBar = `<div class="bar-line">
            <div class="bar-track" role="img" aria-label="${escapeHtml(entry.model)}: ${formatPct(entry.costSharePct)} of recorded cost"><span class="bar-fill cost" style="width:${hasCost ? width(entry.costSharePct) : "0%"}"></span></div>
            <span class="bar-num">${formatPct(entry.costSharePct)}</span>
          </div>`;
      return `<div class="share-row">
        <div class="share-name"><strong>${escapeHtml(entry.model)}</strong><span>${escapeHtml(providers)}${
          entry.requests ? ` · ${formatInt(entry.requests)} requests` : ""
        }</span></div>
        <div class="share-bars">${tokensBar}${costBar}</div>
        <div class="share-figures"><b>${formatTokens(entry.tokens.total)}</b><b>${formatUsd(entry.costUsd)}</b></div>
      </div>`;
    })
    .join("\n");
  return `<div class="share-list">${rows}</div>
        <div class="share-scale"><span>0%</span><span>bars scaled to ${formatPct(maxShare)} (largest share shown)</span><span>${formatPct(maxShare)}</span></div>`;
}

function dailyChart(report) {
  if (!report.days.length) return `<p class="note">No daily activity in this period.</p>`;
  const max = Math.max(1, ...report.days.map((day) => day.tokens));
  const peak = report.days.reduce((best, day) => (day.tokens > best.tokens ? day : best), report.days[0]);
  const bars = report.days
    .map((day) => {
      const height = Math.max(2, Math.round((day.tokens / max) * 100));
      const cls = day.day === peak.day ? "day-bar peak" : "day-bar";
      return `<div class="${cls}" style="height:${height}%" title="${day.day}: ${formatTokens(day.tokens)} tokens · ${formatUsd(
        day.costUsd,
      )} · ${formatInt(day.requests)} requests"></div>`;
    })
    .join("");
  const first = report.days[0].day;
  const last = report.days[report.days.length - 1].day;
  const aria = `Daily tokens, ${first} to ${last}. Peak ${peak.day} with ${formatTokens(peak.tokens)} tokens.`;
  return `<div class="day-chart" role="img" aria-label="${escapeHtml(aria)}">${bars}</div>
        <div class="day-axis"><span>${escapeHtml(first)}</span><span>Peak ${escapeHtml(peak.day)} · ${formatTokens(peak.tokens)}</span><span>${escapeHtml(last)}</span></div>`;
}

function modelTable(report) {
  const rows = report.models
    .map((entry) => {
      const providers = entry.providers.map((item) => item.provider).join(" + ");
      return `<tr>
          <td class="model">${escapeHtml(entry.model)}<span class="sub">${escapeHtml(providers)}</span></td>
          <td class="num">${formatTokens(entry.tokens.total)}</td>
          <td class="num">${formatPct(entry.tokenSharePct)}</td>
          <td class="num">${formatUsd(entry.costUsd)}</td>
          <td class="num">${formatPct(entry.costSharePct)}</td>
          <td class="num">${formatInt(entry.requests)}</td>
        </tr>`;
    })
    .join("\n");
  return `<div class="table-wrap">
        <table>
          <thead><tr><th scope="col">Model</th><th scope="col" class="num">Tokens</th><th scope="col" class="num">Token share</th><th scope="col" class="num">Recorded cost</th><th scope="col" class="num">Cost share</th><th scope="col" class="num">Requests</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
}

/**
 * Render a self-contained, dependency-free HTML report. No scripts, no
 * external fonts, no network requests; safe to open offline or print.
 */
export function renderReportHtml(report) {
  const totals = report.totals;
  const shares = totals.shares;
  const period = report.period || {};
  const title = `OpenCode usage · ${period.label || "Usage report"}`;
  const highlights = (report.highlights || [])
    .map((line) => `<li>${escapeHtml(line)}</li>`)
    .join("\n");
  const facts = [
    ["Requests", formatInt(totals.requests)],
    ["Sessions", formatInt(totals.sessions)],
    ["Models", formatInt(totals.modelCount)],
    ["Average tokens per request", formatTokens(totals.requests ? totals.tokens.total / totals.requests : 0)],
    ["Input", `${formatTokens(totals.tokens.input)} · ${formatPct(shares.inputPct)}`],
    ["Output", `${formatTokens(totals.tokens.output)} · ${formatPct(shares.outputPct)}`],
    ["Reasoning", `${formatTokens(totals.tokens.reasoning)} · ${formatPct(shares.reasoningPct)}`],
    ["Cache read", `${formatTokens(totals.tokens.cacheRead)} · ${formatPct(shares.cacheReadPct)}`],
    ["Cache write", `${formatTokens(totals.tokens.cacheWrite)} · ${formatPct(shares.cacheWritePct)}`],
    [
      "Generated output",
      `${formatTokens(totals.tokens.output + totals.tokens.reasoning)} · ${formatPct(shares.generatedPct)}`,
    ],
    [
      "Recorded cost",
      totals.listCostUsd != null
        ? `${formatUsd(totals.recordedCostUsd)} (list estimate ${formatUsd(totals.listCostUsd)})`
        : formatUsd(totals.recordedCostUsd),
    ],
    ["Zero-cost models", totals.zeroCostModels.length ? String(totals.zeroCostModels.length) : "0"],
  ]
    .map(([label, value]) => `<div class="fact"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`)
    .join("\n");
  const providers = report.providers
    .map(
      (entry) => `<tr>
          <td class="model">${escapeHtml(entry.provider)}</td>
          <td class="num">${formatTokens(entry.tokens.total)}</td>
          <td class="num">${formatPct(entry.tokenSharePct)}</td>
          <td class="num">${formatUsd(entry.costUsd)}</td>
          <td class="num">${formatPct(entry.costSharePct)}</td>
          <td class="num">${formatInt(entry.requests)}</td>
        </tr>`,
    )
    .join("\n");
  const costNote =
    totals.listCostUsd != null
      ? `List-price estimate prices ${formatInt(totals.listCostCoverage.pricedRequests)} of ${formatInt(
          totals.listCostCoverage.requests,
        )} requests from <code>tracker.config.json</code>; models without a configured price are not estimated.`
      : "Recorded cost is what OpenCode wrote in its local database. Free, Go, and subscription-covered models can report $0; this is not an invoice.";
  const generated = new Date(report.generatedAt).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<title>${escapeHtml(title)}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<div class="wrap">
  <header>
    <p class="eyebrow">OpenCode usage · ${escapeHtml(period.label || "selected period")}</p>
    <h1>${formatTokens(totals.tokens.total)} tokens<br /><em>across ${formatInt(totals.modelCount)} model${totals.modelCount === 1 ? "" : "s"}.</em></h1>
    <p class="lede"><strong>${formatPct(shares.cacheReadPct)}</strong> of those tokens were cache reads, generated output was <strong>${formatPct(
      shares.generatedPct,
    )}</strong>, and OpenCode recorded <strong>${formatUsd(totals.recordedCostUsd)}</strong> of cost${period.rangeLabel ? ` · ${escapeHtml(period.rangeLabel)}` : ""}.</p>
  </header>

  <div class="kpis">
    <div class="kpi"><span class="k">Total tokens</span><span class="v">${formatTokens(totals.tokens.total)}</span><span class="s">${formatInt(totals.requests)} requests · ${formatInt(totals.sessions)} sessions</span></div>
    <div class="kpi"><span class="k">Cache read</span><span class="v">${formatPct(shares.cacheReadPct)}</span><span class="s">${formatTokens(totals.tokens.cacheRead)} tokens</span></div>
    <div class="kpi"><span class="k">Generated output</span><span class="v">${formatPct(shares.generatedPct)}</span><span class="s">${formatTokens(totals.tokens.output + totals.tokens.reasoning)} tokens</span></div>
    <div class="kpi"><span class="k">Recorded cost</span><span class="v">${formatUsd(totals.recordedCostUsd)}</span><span class="s">${escapeHtml(period.label || "")}</span></div>
  </div>

  <section aria-labelledby="share-title">
    <div class="section-head">
      <div>
        <h2 id="share-title">Share of tokens and share of cost</h2>
        <p>Top ${report.topModels.length} model${report.topModels.length === 1 ? "" : "s"} by tokens. Each card pairs the token share with the recorded-cost share on one scale.</p>
      </div>
      <div class="share-legend" aria-hidden="true"><span><i class="sw tok"></i>Tokens</span><span><i class="sw cost"></i>Recorded cost</span></div>
    </div>
    ${shareRows(report)}
  </section>

  <section aria-labelledby="mix-title">
    <div class="section-head">
      <div>
        <h2 id="mix-title">Where the tokens went</h2>
        <p>Every prompt token by component. Cache reads dominate most coding sessions; reasoning is shown apart from visible output.</p>
      </div>
    </div>
    ${compositionBar(totals.tokens)}
  </section>

  <section aria-labelledby="highlights-title">
    <div class="section-head"><div><h2 id="highlights-title">What stood out</h2></div></div>
    <ol class="highlights">${highlights}</ol>
  </section>

  <section aria-labelledby="daily-title">
    <div class="section-head"><div><h2 id="daily-title">Daily activity</h2><p>Tokens per UTC day in this period. The peak day is marked in the cost color.</p></div></div>
    ${dailyChart(report)}
  </section>

  <section aria-labelledby="models-title">
    <div class="section-head"><div><h2 id="models-title">Every model</h2><p>Grouped by model id regardless of provider or letter case. Costs are OpenCode-reported.</p></div></div>
    ${modelTable(report)}
    <h3 class="subhead">By provider</h3>
    <div class="table-wrap">
      <table>
        <thead><tr><th scope="col">Provider</th><th scope="col" class="num">Tokens</th><th scope="col" class="num">Token share</th><th scope="col" class="num">Recorded cost</th><th scope="col" class="num">Cost share</th><th scope="col" class="num">Requests</th></tr></thead>
        <tbody>${providers}</tbody>
      </table>
    </div>
  </section>

  <section aria-labelledby="facts-title">
    <div class="section-head"><div><h2 id="facts-title">The details</h2></div></div>
    <div class="facts">${facts}</div>
    <p class="note">${costNote}</p>
  </section>

  <footer>
    <span>Generated locally from the OpenCode database · read-only · prompt text never read</span>
    <span>${escapeHtml(generated)}</span>
  </footer>
</div>
</body>
</html>
`;
}

/* ------------------------------------------------------------------ */
/* JSON shapes for machines                                            */
/* ------------------------------------------------------------------ */

/** Compact report for MCP tool responses and `--json`. */
export function reportToJson(report) {
  return report;
}
