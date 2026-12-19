/**
 * Stdio MCP server for OpenCode usage.
 *
 * Implements the newline-delimited JSON-RPC 2.0 transport used by MCP stdio
 * clients (OpenCode, Claude Code, Codex, ...). No SDK dependency: the server
 * only needs initialize, ping, tools/list and tools/call.
 *
 * Every tool is read-only: it opens OpenCode's local database read-only and
 * returns aggregates. Prompt text and tool output are never read or returned.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildMonthlySeries,
  buildReport,
  formatUsd,
  renderReportHtml,
  resolvePeriod,
} from "./usage.mjs";

const SERVER_NAME = "opencode-usage";
const SERVER_VERSION = "3.2.0";
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const PERIOD_PROPERTIES = {
  month: {
    type: "string",
    pattern: "^\\d{4}-\\d{2}$",
    description: "One calendar month in UTC, YYYY-MM (for example 2026-12). Omit to use the current month.",
  },
  last: {
    type: "integer",
    minimum: 1,
    maximum: 60,
    description: "Last N calendar months including the current one (1 = this month). Ignored when month is set.",
  },
  top: {
    type: "integer",
    minimum: 1,
    maximum: 50,
    description: "How many models to include in the share list (default 8).",
  },
};

const TOOLS = [
  {
    name: "usage_report",
    title: "OpenCode usage report",
    description:
      "Monthly (or multi-month) OpenCode usage report read from the local database: total tokens, token composition (input/output/reasoning/cache read/cache write), recorded cost, token and cost share per model, providers, daily activity, highlights, and top sessions. Read-only; prompt text is never read.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { ...PERIOD_PROPERTIES },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "usage_models",
    title: "OpenCode model shares",
    description:
      "Models ranked by tokens for a period, each with total tokens, requests, recorded cost, token share %, and cost share %. Models are grouped case-insensitively across providers.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { ...PERIOD_PROPERTIES },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "usage_monthly",
    title: "OpenCode usage by month",
    description:
      "Usage for each calendar month present in the local OpenCode database (or the last N months): tokens, cache-read share, generated-output share, recorded cost, model count, requests.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { last: PERIOD_PROPERTIES.last },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "usage_daily",
    title: "OpenCode usage by day",
    description:
      "Usage per UTC day for a month or the last N months: requests, tokens, and recorded cost per day.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { month: PERIOD_PROPERTIES.month, last: PERIOD_PROPERTIES.last },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "usage_sessions",
    title: "OpenCode top sessions",
    description:
      "Top sessions in a period by tokens (then cost): id, requests, tokens, recorded cost, last activity time, and models used. Session titles are not included.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        month: PERIOD_PROPERTIES.month,
        last: PERIOD_PROPERTIES.last,
        top: { type: "integer", minimum: 1, maximum: 100, description: "How many sessions to return (default 10)." },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "usage_report_html",
    title: "Write an HTML usage report",
    description:
      "Write a self-contained HTML report for a period (no scripts, no external requests) to a local file and return its path. Useful for opening in a browser or sharing a printable snapshot.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        month: PERIOD_PROPERTIES.month,
        last: PERIOD_PROPERTIES.last,
        top: PERIOD_PROPERTIES.top,
        path: {
          type: "string",
          description: "Output HTML file path. Defaults to a file on the Desktop (or the temp directory).",
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

function periodFromArgs(args = {}) {
  const options = {};
  if (typeof args.month === "string" && args.month.trim()) options.month = args.month.trim();
  else if (Number.isFinite(Number(args.last)) && Number(args.last) >= 1) options.last = Math.floor(Number(args.last));
  if (Number.isFinite(Number(args.top)) && Number(args.top) >= 1) options.top = Math.floor(Number(args.top));
  return options;
}

function htmlDefaultPath(period) {
  const base = process.env.USERPROFILE || process.env.HOME || os.tmpdir();
  const desktop = path.join(base, "Desktop");
  const dir = fs.existsSync(desktop) ? desktop : os.tmpdir();
  const stamp = period && period.month ? period.month : new Date().toISOString().slice(0, 7);
  return path.join(dir, `opencode-usage-${stamp}.html`);
}

/** Runs one tool call and returns the structured result object. */
export function callTool(name, args = {}) {
  const options = periodFromArgs(args);
  if (name === "usage_report") {
    return buildReport(options);
  }
  if (name === "usage_models") {
    const report = buildReport(options);
    return {
      period: report.period,
      totals: {
        tokens: report.totals.tokens,
        recordedCostUsd: report.totals.recordedCostUsd,
        requests: report.totals.requests,
        modelCount: report.totals.modelCount,
        shares: report.totals.shares,
      },
      models: report.models,
      highlights: report.highlights,
    };
  }
  if (name === "usage_monthly") {
    const series = buildMonthlySeries({
      last: Number.isFinite(Number(args.last)) && Number(args.last) >= 1 ? Math.floor(Number(args.last)) : undefined,
    });
    return { months: series };
  }
  if (name === "usage_daily") {
    const report = buildReport(options);
    return {
      period: report.period,
      totals: {
        tokens: report.totals.tokens,
        recordedCostUsd: report.totals.recordedCostUsd,
        requests: report.totals.requests,
      },
      days: report.days,
    };
  }
  if (name === "usage_sessions") {
    const report = buildReport(options);
    const top = Number.isFinite(Number(args.top)) && Number(args.top) >= 1 ? Math.floor(Number(args.top)) : 10;
    return { period: report.period, totalSessions: report.totals.sessions, sessions: report.sessions.slice(0, top) };
  }
  if (name === "usage_report_html") {
    const report = buildReport(options);
    const target = path.resolve(
      typeof args.path === "string" && args.path.trim() ? args.path.trim() : htmlDefaultPath(report.period),
    );
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, renderReportHtml(report), "utf8");
    return {
      path: target,
      period: report.period,
      totals: {
        tokens: report.totals.tokens.total,
        recordedCostUsd: report.totals.recordedCostUsd,
        models: report.totals.modelCount,
      },
      summary: `HTML report written to ${target} (${formatUsd(report.totals.recordedCostUsd)} recorded cost).`,
    };
  }
  throw new Error(`Unknown tool "${name}".`);
}

function textResult(value, isError = false) {
  const result = {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    isError,
  };
  if (!isError && value && typeof value === "object" && !Array.isArray(value)) {
    result.structuredContent = value;
  }
  return result;
}

function toolError(error) {
  const message = error && error.message ? error.message : String(error);
  const hint =
    error && error.code === "db_missing"
      ? " Set OPENCODE_DB in the MCP server environment to the opencode.db path, or start OpenCode once so the database exists."
      : "";
  return { error: message + hint };
}

/** Handles one JSON-RPC message and returns a response object, or null for notifications. */
export function handleMessage(message) {
  if (!message || typeof message !== "object") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;

  if (method === "initialize") {
    const requested = params && typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions:
          "OpenCode usage from the local database (read-only). Call usage_report for a monthly overview with token/cost shares, usage_models for model shares, usage_monthly for trends, usage_daily for per-day numbers, usage_sessions for top sessions, and usage_report_html to write a standalone HTML report. Recorded cost is OpenCode's reported cost; free and subscription-covered models can be $0. Pass month as YYYY-MM or last as a number of months.",
      },
    };
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled" || isNotification) {
    return null;
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })) },
    };
  }
  if (method === "tools/call") {
    const name = params && params.name;
    const args = params && params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    if (!TOOLS.some((tool) => tool.name === name)) {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool "${name}".` } };
    }
    try {
      return { jsonrpc: "2.0", id, result: textResult(callTool(name, args)) };
    } catch (error) {
      return { jsonrpc: "2.0", id, result: textResult(toolError(error), true) };
    }
  }
  if (method === "resources/list") {
    return { jsonrpc: "2.0", id, result: { resources: [] } };
  }
  if (method === "prompts/list") {
    return { jsonrpc: "2.0", id, result: { prompts: [] } };
  }
  return { jsonrpc: "2.0", id: isNotification ? null : id, error: { code: -32601, message: `Method not found: ${method}` } };
}

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/**
 * Serve MCP over stdio: one JSON message per line on stdin, one response per
 * line on stdout. Logs go to stderr so they never corrupt the protocol.
 */
export async function runMcpServer({ input = process.stdin, output = process.stdout } = {}) {
  let buffer = "";
  const write = (payload) => {
    output.write(`${JSON.stringify(payload)}\n`);
  };
  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (Array.isArray(message)) {
      const responses = message.map(handleMessage).filter(Boolean);
      if (responses.length) write(responses);
      return;
    }
    const response = handleMessage(message);
    if (response) write(response);
  };
  return await new Promise((resolve) => {
    input.setEncoding("utf8");
    input.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        handleLine(line);
      }
    });
    input.on("end", () => {
      if (buffer.trim()) handleLine(buffer);
      resolve();
    });
    input.on("error", () => resolve());
    console.error(`[${SERVER_NAME}] MCP server ready on stdio (v${SERVER_VERSION}).`);
  });
}
