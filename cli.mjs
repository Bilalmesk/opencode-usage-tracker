#!/usr/bin/env node
/**
 * OpenCode Usage Tracker CLI
 *
 *   node cli.mjs report  [--month YYYY-MM | --last N] [--top 8] [--json] [--html out.html] [--open]
 *   node cli.mjs monthly [--last N] [--json] [--html out.html] [--open]
 *   node cli.mjs daily   [--month YYYY-MM | --last N] [--json] [--html out.html] [--open]
 *   node cli.mjs models  [--month YYYY-MM | --last N] [--top 8] [--json]
 *   node cli.mjs mcp
 *
 * Reads OpenCode's local database read-only; nothing leaves the machine.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  buildMonthlySeries,
  buildReport,
  formatUsd,
  renderDailyText,
  renderMonthlyText,
  renderReportHtml,
  renderReportText,
  resolvePeriod,
} from "./lib/usage.mjs";
import { runMcpServer } from "./lib/mcp.mjs";

const PACKAGE_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "package.json"), "utf8"));
    return pkg.version || "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

const HELP = `OpenCode Usage Tracker · command line

Usage:
  node cli.mjs report  [options]   Monthly usage report: token/cost shares, composition, highlights
  node cli.mjs monthly [options]   Usage per calendar month
  node cli.mjs daily   [options]   Usage per UTC day
  node cli.mjs models  [options]   Models ranked by tokens with token and cost shares
  node cli.mjs mcp                 Start the stdio MCP server for agent tool calls

Options:
  --month YYYY-MM   Pick one calendar month (UTC). Default: the current month.
  --last N          Last N calendar months including the current one (1 = this month).
  --top N           How many models to show in the share section (default 8).
  --json            Print JSON instead of the terminal table.
  --html <file>     Also write a self-contained HTML report (dashboard or report).
  --open            Open the HTML report in the default browser (implies --html when missing).
  --db <file>       OpenCode database path (default: OPENCODE_DB or ~/.local/share/opencode/opencode.db).
  --config <file>   tracker.config.json with optional list prices (default: TRACKER_CONFIG or ./tracker.config.json).
  -h, --help        Show this help.
  -v, --version     Print the version.

MCP server:
  node cli.mjs mcp

  Add to opencode.jsonc:
    {
      "mcp": {
        "servers": {
          "opencode-usage": {
            "type": "local",
            "command": ["node", "D:/path/to/opencode-usage-tracker/cli.mjs", "mcp"]
          }
        }
      }
    }

Cost note: recorded cost is OpenCode's own reported cost. Free, Go, and
subscription-covered models can report $0; it is not an invoice.`;

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--json") args.json = true;
    else if (token === "--open") args.open = true;
    else if (token === "-h" || token === "--help") args.help = true;
    else if (token === "-v" || token === "--version") args.version = true;
    else if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[index + 1];
      if (next == null || next.startsWith("--")) {
        args[key] = true;
      } else {
        args[key] = next;
        index += 1;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function fail(message, code = 1) {
  console.error(`error: ${message}`);
  process.exit(code);
}

function reportOptions(args) {
  const options = {};
  if (args.month) options.month = String(args.month);
  if (args.last != null) options.last = Number(args.last);
  if (args.top != null) options.top = Number(args.top);
  if (args.db) options.dbPath = String(args.db);
  if (args.config) options.configPath = String(args.config);
  return options;
}

function defaultHtmlPath(kind, period) {
  const stamp = period && period.month ? period.month : period && period.months && period.months.length
    ? `${period.months[0]}_${period.months[period.months.length - 1]}`
    : "report";
  const base = process.env.USERPROFILE || process.env.HOME || os.tmpdir();
  const desktop = path.join(base, "Desktop");
  const dir = fs.existsSync(desktop) ? desktop : os.tmpdir();
  return path.join(dir, `opencode-${kind}-${stamp}.html`);
}

function writeHtml(filePath, html) {
  const target = path.resolve(filePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, html, "utf8");
  return target;
}

function openFile(target) {
  const command =
    process.platform === "win32"
      ? `start "" "${target}"`
      : process.platform === "darwin"
        ? `open "${target}"`
        : `xdg-open "${target}"`;
  const child = spawn(command, { shell: true, stdio: "ignore", detached: true, windowsHide: true });
  child.unref();
}

function runReport(args) {
  const options = reportOptions(args);
  const report = buildReport(options);
  let htmlPath = null;
  if (args.html || args.open) {
    htmlPath = writeHtml(
      typeof args.html === "string" ? args.html : defaultHtmlPath("report", report.period),
      renderReportHtml(report),
    );
  }
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderReportText(report));
    if (htmlPath) console.log(`\nHTML report: ${htmlPath}`);
  }
  if (args.open && htmlPath) openFile(htmlPath);
}

function runMonthly(args) {
  const options = {};
  if (args.last != null) options.last = Number(args.last);
  if (args.db) options.dbPath = String(args.db);
  const series = buildMonthlySeries(options);
  let htmlPath = null;
  if (args.html || args.open) {
    // A monthly series is shown as a period report over those months.
    const period = resolvePeriod(args.last != null ? { last: Number(args.last) } : { last: 12 });
    const report = buildReport({ ...options, fromMs: period.fromMs, toMs: period.toMs, period });
    htmlPath = writeHtml(
      typeof args.html === "string" ? args.html : defaultHtmlPath("monthly", period),
      renderReportHtml(report),
    );
  }
  if (args.json) {
    console.log(JSON.stringify({ months: series }, null, 2));
  } else {
    console.log(renderMonthlyText(series));
    if (htmlPath) console.log(`\nHTML report: ${htmlPath}`);
  }
  if (args.open && htmlPath) openFile(htmlPath);
}

function runDaily(args) {
  const options = reportOptions(args);
  const report = buildReport(options);
  let htmlPath = null;
  if (args.html || args.open) {
    htmlPath = writeHtml(
      typeof args.html === "string" ? args.html : defaultHtmlPath("daily", report.period),
      renderReportHtml(report),
    );
  }
  if (args.json) {
    console.log(JSON.stringify({ period: report.period, totals: report.totals, days: report.days }, null, 2));
  } else {
    console.log(renderDailyText(report));
    if (htmlPath) console.log(`\nHTML report: ${htmlPath}`);
  }
  if (args.open && htmlPath) openFile(htmlPath);
}

function runModels(args) {
  const options = reportOptions(args);
  const report = buildReport(options);
  if (args.json) {
    console.log(JSON.stringify({ period: report.period, totals: report.totals, models: report.models }, null, 2));
    return;
  }
  console.log(renderReportText(report));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) {
    console.log(PACKAGE_VERSION);
    return;
  }
  const command = args._[0] || (args.help ? "help" : "report");
  if (args.help || command === "help") {
    console.log(HELP);
    return;
  }
  if (command === "mcp") {
    await runMcpServer();
    return;
  }
  try {
    if (command === "report") runReport(args);
    else if (command === "monthly") runMonthly(args);
    else if (command === "daily") runDaily(args);
    else if (command === "models") runModels(args);
    else fail(`unknown command "${command}". Run with --help to see the available commands.`);
  } catch (error) {
    fail(error && error.message ? error.message : String(error));
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
