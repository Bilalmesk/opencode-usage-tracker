import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { callTool, handleMessage, runMcpServer } from "../lib/mcp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Small OpenCode-shaped database with December and November usage. */
function makeDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-mcp-test-"));
  const dbPath = path.join(dir, "opencode.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO session_v2 (id, title) VALUES (?, ?)").run("ses_a", "Test session");
  const insert = db.prepare(
    "INSERT INTO session_message (id, session_id, type, seq, time_created, data) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const t = Date.UTC(2026, 11, 10, 12);
  insert.run("m1", "ses_a", "assistant", 1, t, JSON.stringify({
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    tokens: { input: 1_000_000, output: 100_000, reasoning: 0, cache: { read: 3_000_000, write: 0 } },
    cost: 1.25,
  }));
  insert.run("m2", "ses_a", "assistant", 2, t + 60_000, JSON.stringify({
    model: { providerID: "opencode", id: "glm-5.3-flash-free" },
    tokens: { input: 100_000, output: 20_000, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
  }));
  insert.run("m3", "ses_a", "assistant", 3, t + 120_000, JSON.stringify({
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0.5,
    error: { type: "provider.error", message: "failed call" },
  }));
  insert.run("m4", "ses_a", "assistant", 4, Date.UTC(2026, 10, 5, 12), JSON.stringify({
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    tokens: { input: 500_000, output: 0, reasoning: 0, cache: { read: 500_000, write: 0 } },
    cost: 0.4,
  }));
  db.close();
  return { dir, dbPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("MCP initialize negotiates the protocol and advertises tools", () => {
  const init = handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  assert.equal(init.id, 1);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "opencode-usage");
  assert.equal(init.result.capabilities.tools.listChanged, false);
  assert.match(init.result.instructions, /read-only/i);
  assert.match(init.result.instructions, /usage_report/);

  const unknownVersion = handleMessage({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
  assert.equal(unknownVersion.result.protocolVersion, "2025-11-25");

  assert.equal(handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.deepEqual(handleMessage({ jsonrpc: "2.0", id: 3, method: "ping" }), { jsonrpc: "2.0", id: 3, result: {} });
  assert.equal(handleMessage({ jsonrpc: "2.0", id: 4, method: "nope" }).error.code, -32601);
});

test("MCP tools/list exposes read-only usage tools with schemas", () => {
  const response = handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const names = response.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    "usage_report",
    "usage_models",
    "usage_monthly",
    "usage_daily",
    "usage_sessions",
    "usage_report_html",
  ]);
  for (const tool of response.result.tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(typeof tool.description, "string");
    if (tool.name !== "usage_report_html") {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.openWorldHint, false);
    }
    assert.ok(!("title" in tool) || typeof tool.title === "string");
  }
  const report = response.result.tools.find((tool) => tool.name === "usage_report");
  assert.equal(report.inputSchema.properties.month.pattern, "^\\d{4}-\\d{2}$");
  assert.equal(report.inputSchema.additionalProperties, false);
});

test("MCP tools/call returns structured usage for every tool", () => {
  const fixture = makeDb();
  const previous = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = fixture.dbPath;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-mcp-html-"));
  try {
    const report = callTool("usage_report", { month: "2026-12" });
    assert.equal(report.totals.requests, 2, "failed call excluded");
    // m1: 1M input + 100k output + 3M cache read = 4.1M; m2: 120k -> 4.22M.
    assert.equal(report.totals.tokens.total, 4_220_000);
    assert.equal(report.models.length, 2);
    assert.equal(report.totals.recordedCostUsd, 1.25);
    assert.ok(Array.isArray(report.highlights) && report.highlights.length > 0);

    const models = callTool("usage_models", { month: "2026-12" });
    assert.equal(models.models[0].model, "deepseek-v4.1-flash");
    assert.equal(models.models[1].costSharePct, 0);
    assert.equal(models.totals.tokens.total, 4_220_000);

    const monthly = callTool("usage_monthly", {});
    assert.deepEqual(monthly.months.map((entry) => entry.month), ["2026-11", "2026-12"]);
    assert.equal(monthly.months[0].recordedCostUsd, 0.4);

    const daily = callTool("usage_daily", { month: "2026-12" });
    assert.equal(daily.days.length, 1);
    assert.equal(daily.days[0].day, "2026-12-10");

    const sessions = callTool("usage_sessions", { month: "2026-12", top: 5 });
    assert.equal(sessions.sessions.length, 1);
    assert.equal(sessions.sessions[0].id, "ses_a");
    assert.equal(sessions.totalSessions, 1);

    const outFile = path.join(tmpDir, "report.html");
    const html = callTool("usage_report_html", { month: "2026-12", path: outFile });
    assert.equal(html.path, outFile);
    const text = fs.readFileSync(outFile, "utf8");
    assert.match(text, /Share of tokens and share of cost/);
    assert.doesNotMatch(text, /<script/);

    // Error path: unknown tool via the protocol returns a JSON-RPC error.
    const unknown = handleMessage({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "nope", arguments: {} } });
    assert.equal(unknown.error.code, -32602);

    // Error path: invalid month returns an isError tool result with a hint.
    const badMonth = handleMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "usage_report", arguments: { month: "2026-99" } },
    });
    assert.equal(badMonth.result.isError, true);
    assert.match(badMonth.result.content[0].text, /Invalid month/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (previous == null) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = previous;
    fixture.cleanup();
  }
});

test("MCP tools/call reports a missing database with an actionable hint", () => {
  const previous = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = path.join(os.tmpdir(), "missing-opencode-db-xyz.db");
  try {
    const response = handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "usage_report", arguments: {} },
    });
    assert.equal(response.result.isError, true);
    assert.match(response.result.content[0].text, /OPENCODE_DB/);
  } finally {
    if (previous == null) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = previous;
  }
});

test("stdio MCP server answers newline-delimited requests end to end", async () => {
  const fixture = makeDb();
  const previous = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = fixture.dbPath;
  const input = new PassThrough();
  const output = new PassThrough();
  let raw = "";
  output.setEncoding("utf8");
  output.on("data", (chunk) => {
    raw += chunk;
  });
  try {
    const done = runMcpServer({ input, output });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    input.write("not json at all\n");
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "usage_report", arguments: { month: "2026-12" } },
      })}\n`,
    );
    input.end();
    await done;
  } finally {
    if (previous == null) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = previous;
    fixture.cleanup();
  }
  const lines = raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const byId = new Map(lines.filter((line) => line.id != null).map((line) => [line.id, line]));
  assert.equal(byId.get(1).result.serverInfo.name, "opencode-usage");
  assert.equal(byId.get(2).result.tools.length, 6);
  // Parse error for the malformed line.
  assert.ok(lines.some((line) => line.error && line.error.code === -32700));
  const call = byId.get(3).result;
  assert.equal(call.isError, false);
  assert.equal(call.structuredContent.period.month, "2026-12");
  assert.equal(call.structuredContent.totals.requests, 2);
  assert.equal(call.structuredContent.totals.tokens.total, 4_220_000);
  assert.equal(call.content[0].type, "text");
  assert.equal(JSON.parse(call.content[0].text).totals.requests, 2);
});

test("CLI prints the terminal report and writes HTML, and exposes MCP as a command", async () => {
  const fixture = makeDb();
  const run = (args, input) => {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["cli.mjs", ...args], {
        cwd: root,
        env: { ...process.env, OPENCODE_DB: fixture.dbPath, TRACKER_CONFIG: path.join(fixture.dir, "missing-config.json") },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (err += chunk));
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, out, err }));
      if (input != null) child.stdin.end(input);
      else child.stdin.end();
    });
  };
  try {
    const htmlPath = path.join(fixture.dir, "out", "dec.html");
    const report = await run(["report", "--month", "2026-12", "--html", htmlPath]);
    assert.equal(report.code, 0, report.err);
    assert.match(report.out, /Share of tokens and share of cost/);
    assert.match(report.out, /deepseek-v4\.1-flash/);
    assert.match(report.out, /Recorded cost/);
    assert.ok(fs.existsSync(htmlPath));
    assert.match(fs.readFileSync(htmlPath, "utf8"), /Share of tokens and share of cost/);

    const json = await run(["report", "--month", "2026-12", "--json"]);
    assert.equal(json.code, 0, json.err);
    const parsed = JSON.parse(json.out);
    assert.equal(parsed.totals.requests, 2);
    assert.equal(parsed.period.month, "2026-12");

    const monthly = await run(["monthly"]);
    assert.equal(monthly.code, 0, monthly.err);
    assert.match(monthly.out, /2026-11/);
    assert.match(monthly.out, /2026-12/);

    const monthlyJson = await run(["monthly", "--json"]);
    assert.equal(JSON.parse(monthlyJson.out).months.length, 2);

    const daily = await run(["daily", "--month", "2026-12"]);
    assert.equal(daily.code, 0, daily.err);
    assert.match(daily.out, /2026-12-10/);

    const models = await run(["models", "--month", "2026-12"]);
    assert.equal(models.code, 0, models.err);
    assert.match(models.out, /glm-5\.3-flash-free/);

    const help = await run(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.out, /node cli\.mjs mcp/);
    assert.match(help.out, /"mcp"/);

    const version = await run(["--version"]);
    assert.equal(version.code, 0);
    assert.match(version.out.trim(), /^\d+\.\d+\.\d+$/);

    const unknown = await run(["bogus"]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /unknown command/);

    const mcp = await run(["mcp"], `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    assert.equal(mcp.code, 0, mcp.err);
    const line = mcp.out.split("\n").find((value) => value.startsWith("{"));
    assert.equal(JSON.parse(line).result.tools.length, 6);
  } finally {
    fixture.cleanup();
  }
});
