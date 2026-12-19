import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createFixture } from "../test-support/fixture.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function startServer(fixture) {
  const env = { ...process.env };
  delete env.OPENCODE_CONSOLE_COOKIE;
  delete env.OPENCODE_CONSOLE_ORG_ID;
  Object.assign(env, {
    PORT: "0",
    HOST: "127.0.0.1",
    TRACKER_CONFIG: fixture.configPath,
    OPENCODE_DB: fixture.dbPath,
    OPENCODE_LOG: fixture.logPath,
    OPENCODE_CONSOLE_STATE: fixture.statePath,
  });

  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`server did not report a port within 20s:\n${output}`));
    }, 20_000);

    const onData = (chunk) => {
      output += chunk.toString();
      const match = output.match(/Dashboard\s*:\s*http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    };

    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited with code ${code}:\n${output}`));
    });
  });

  return { child, port, output: () => output };
}

async function stopServer(child) {
  if (child.exitCode != null) return;
  child.kill("SIGTERM");
  await Promise.race([
    once(child, "exit"),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
  if (child.exitCode == null) child.kill("SIGKILL");
}

async function get(port, pathname) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  return { res, text };
}

test("server exposes free, Go, and external-provider data", async (t) => {
  const fixture = createFixture();
  const server = await startServer(fixture);
  t.after(async () => {
    await stopServer(server.child);
    fixture.cleanup();
  });

  const health = await get(server.port, "/api/health");
  assert.equal(health.res.status, 200);
  assert.equal(JSON.parse(health.text).ok, true);

  const usage = JSON.parse((await get(server.port, "/api/usage")).text);
  assert.equal(usage.meta.plan, "go");
  assert.equal(usage.meta.goDetected, true);
  assert.equal(usage.meta.paidDetected, true);
  assert.equal(usage.meta.status, "limit-banner");
  assert.equal(usage.meta.resetSource, "server");

  assert.equal(usage.all.providerCount, 3);
  assert.equal(usage.all.tracked.requests, 6);
  assert.deepEqual(
    [...usage.all.kinds].sort(),
    ["external", "free", "go"],
  );

  assert.equal(usage.totals.tracked.requests, 2, "free bucket stays free-only");
  assert.equal(usage.go.local.tracked.requests, 2, "Go rows stay out of free");

  assert.equal(usage.freeQuota.published, false);
  assert.equal(usage.freeQuota.inferred.dailyRequests, 512);
  assert.equal(usage.freeQuota.inferred.newNetworkRequests, 1024);
  assert.equal(usage.freeQuota.serverWindow.requests, 3);
  assert.equal(usage.freeQuota.serverWindow.models.length, 2);
  assert.equal(usage.freeQuota.serverWindow.models[0].model, "deepseek-v4.1-flash-free");
  assert.equal(usage.freeQuota.serverWindow.models[0].requests, 2);
  assert.equal(usage.freeQuota.headroomUpperBound, 509);
  assert.equal(usage.freeQuota.inferred.evidence.serverSuccesses, 3);
  assert.equal(usage.freeQuota.inferred.evidence.strong, false);
  assert.equal(usage.freeQuota.boundaries.length, 1);
  assert.equal(usage.freeQuota.boundaries[0].serverSuccesses, 3);
  assert.equal(usage.freeQuota.forecast.recent6h.requests, 3);
  assert.equal(usage.freeQuota.forecast.remaining, 509);
  assert.equal(usage.insights.rates.last6h.requests, 5);
  assert.equal(usage.insights.spike.active, false);

  assert.equal(usage.live.recentRequests.length, 5);
  assert.equal(usage.live.minutes.length, 60);
  assert.equal(usage.live.minutes.reduce((sum, minute) => sum + minute.requests, 0), 5);
  assert.equal(usage.live.rates.last5m.requests, 5);
  assert.equal(usage.live.rates.last5m.sessions, 4);
  assert.equal(typeof usage.live.rates.last5m.tokens, "number");
  assert.equal(usage.live.heatmap.reduce((sum, day) => sum + day.hours.length, 0), 168);
  assert.equal(
    usage.live.heatmap.reduce(
      (sum, day) => sum + day.hours.reduce((daySum, hour) => daySum + hour.requests, 0),
      0,
    ),
    5,
  );
  assert.equal(usage.live.activeSessions, 4);
  assert.equal(usage.live.heatmap.length, 7);
  assert.equal(usage.live.heatmap[6].hours.length, 24);
  for (let index = 1; index < usage.live.recentRequests.length; index += 1) {
    assert.ok(usage.live.recentRequests[index - 1].t <= usage.live.recentRequests[index].t);
  }
  assert.equal(usage.live.topSessions7d.length, 4);
  assert.equal(usage.live.topSessions7d[0].id, "ses_ext");
  assert.equal(usage.live.topSessions7d[0].requests, 1);
  assert.equal(usage.live.topSessions7d[0].tokens, 45);
  assert.equal(usage.live.topSessions7d[0].costUsd, 0.0123);
  assert.equal(typeof usage.live.topSessions7d[0].modelLabel, "string");
  assert.ok(usage.live.topSessions7d[0].modelLabel.length > 0);
  assert.equal(usage.live.alertInputs.freeInferredLimit, 512);
  assert.equal(typeof usage.live.sync.configured, "boolean");
  assert.equal(typeof usage.live.sync.goEnabled, "boolean");
  assert.doesNotMatch(JSON.stringify(usage.live), /hello|"prompt"|tool/i);

  // Study / insights block: computed from step metadata, never prompt text.
  const study = usage.study;
  assert.ok(study, "study block is present");
  assert.equal(study.windowDays, 30);
  assert.equal(study.steps, 6);
  assert.equal(study.sessions.total, 4);
  assert.equal(study.sessions.childSessions, 1);
  assert.equal(study.sessions.top[0].id, "ses_ext");
  assert.equal(study.sessions.top[0].costUsd, 0.5123);
  assert.equal(study.sessions.top[0].child, false);
  assert.equal(study.sessions.top.find((entry) => entry.id === "ses_child").child, true);
  assert.equal(study.latency.minSamples, 3);
  assert.equal(study.latency.overall.steps, 6);
  assert.equal(study.latency.overall.ttft.n, 5);
  assert.equal(study.latency.overall.ttft.p50, 500);
  assert.equal(study.latency.overall.tps.n, 5);
  assert.equal(study.latency.models.length, 3);
  assert.equal(study.latency.models[0].key, "opencode-go/deepseek-v4.1-flash#max");
  assert.equal(study.latency.models[0].enough, false);
  assert.equal(study.latency.models[0].ttft.p50, 650);
  assert.equal(study.cache.steps, 6);
  assert.equal(study.cache.promptTokens, 325);
  assert.equal(study.cache.readTokens, 150);
  assert.equal(study.cache.reusePct, 46.2);
  assert.equal(study.cache.drops.events, 1);
  assert.equal(study.cache.drops.tokens, 60);
  assert.equal(study.cache.drops.sharePct, 28.6);
  assert.equal(study.cache.drops.avgIdleMin, 0.6);
  assert.equal(study.cache.drops.byModel[0].model, "deepseek-v4.1-flash-free");
  assert.equal(study.turns.prompts, 2);
  assert.equal(study.turns.gaps, 1);
  assert.equal(study.turns.avgGapMin, 0.3);
  assert.equal(study.turns.transitions, 2);
  assert.equal(study.turns.switches, 0);
  assert.equal(study.turns.buckets.find((bucket) => bucket.id === "lt1m").count, 1);
  assert.equal(study.prompts.count, 2);
  assert.equal(study.prompts.totalChars, 48);
  assert.equal(study.prompts.p50Chars, 24);
  assert.equal(study.prompts.p90Chars, 39);
  assert.equal(study.prompts.maxChars, 43);
  assert.equal(study.prompts.textReturned, false);
  assert.deepEqual(study.agents.map((entry) => entry.key), ["build", "plan", "explore"]);
  assert.equal(study.agents[0].steps, 4);
  assert.equal(study.agents[0].tokens, 365);
  assert.equal(study.agents[0].costUsd, 0.5123);
  assert.equal(study.agents[0].sessions, 2);
  assert.deepEqual(study.projects.map((entry) => entry.key), ["beta", "alpha"]);
  assert.equal(study.projects[0].steps, 3);
  assert.equal(study.projects[0].tokens, 215);
  assert.equal(study.turnsRecent.length, 4);
  assert.equal(study.turnsRecent[0].t, study.turnsRecent[0].t);
  assert.equal(study.turnsRecent[0].steps, 2);
  assert.equal(study.turnsRecent[0].tokens, 170);
  assert.equal(study.turnsRecent[0].cacheHitPct, 87.5);
  assert.equal(study.turnsRecent[0].ttftMs, 500);
  assert.equal(study.turnsRecent[0].promptChars, 43);
  assert.equal(study.turnsRecent[0].gapMs, 20_000);
  assert.equal(study.git.days, 14);
  assert.equal(study.git.scannedToolParts, 7);
  assert.equal(study.git.shellCommands, 7);
  assert.equal(study.git.commands, 5);
  assert.equal(study.git.mutations, 6);
  assert.equal(study.git.protectedMutations, 1);
  assert.equal(study.git.repos.length, 1);
  assert.equal(study.git.repos[0].name, "alpha");
  assert.equal(study.git.repos[0].mutations, 6);
  assert.equal(study.git.repos[0].protectedMutations, 1);
  assert.equal(study.git.recent.find((entry) => entry.op === "push").protected, true);
  assert.equal(study.git.recent.find((entry) => entry.op === "checkout").protected, false);
  const studyText = JSON.stringify(study);
  assert.doesNotMatch(studyText, /hello/);
  assert.doesNotMatch(studyText, /second, longer/);
  assert.doesNotMatch(studyText, /secret commit text/);
  assert.doesNotMatch(studyText, /feat\/main-fix/);
  assert.doesNotMatch(studyText, /origin main/);

  const anthropic = usage.all.providers.find((p) => p.provider === "anthropic");
  assert.ok(anthropic, "external provider is detected");
  assert.equal(anthropic.plan, "API");
  assert.equal(anthropic.requests, 2);
  assert.equal(anthropic.costUsd, 0.5123);

  const goProvider = usage.all.providers.find((p) => p.kind === "go");
  assert.equal(goProvider.requests, 2);
  assert.equal(goProvider.costUsd, 0, "Go is subscription-included locally");

  assert.ok(usage.all.plans.includes("API"));
  assert.ok(usage.all.plans.includes("Free tier"));
  assert.ok(usage.all.plans.includes("Go"));

  const allCsv = await get(server.port, "/api/export-all.csv");
  assert.equal(allCsv.res.status, 200);
  assert.match(allCsv.text, /^utc_day,provider,plan,requests,/);
  assert.match(allCsv.text, /anthropic/);
  assert.match(allCsv.text, /API/);

  const goCsv = await get(server.port, "/api/export-go.csv");
  assert.equal(goCsv.res.status, 200);
  assert.match(goCsv.text, /^utc_day,go_requests,go_tokens,go_cost_usd/);

  const freeCsv = await get(server.port, "/api/export.csv");
  assert.equal(freeCsv.res.status, 200);
  assert.match(freeCsv.text, /^utc_day,free_requests,/);

  const dashboard = await get(server.port, "/");
  assert.equal(dashboard.res.status, 200);
  assert.match(dashboard.text, /id="v2Sidebar"/);
  assert.match(dashboard.text, /id="overviewSection"/);
  assert.match(dashboard.text, /id="allSection"/);
  assert.match(dashboard.text, /id="goSection"/);
  assert.match(dashboard.text, /src="\/palette.js"/);
  assert.match(dashboard.text, /src="\/live-rules.js"/);
  assert.match(dashboard.text, /src="\/sanitize.js"/);
  assert.match(dashboard.text, /src="\/insights.js"/);
  assert.match(dashboard.text, /src="\/v2.js"/);
  assert.match(dashboard.text, /id="insightsSection"/);
  assert.match(dashboard.text, /data-view="insights"/);
  assert.match(dashboard.text, /id="insightsTurnsTable"/);
  assert.match(dashboard.text, /id="insightsLatencyTable"/);
  assert.match(dashboard.text, /id="insightsGapBars"/);
  assert.match(dashboard.text, /id="insightsSessionsTable"/);
  assert.match(dashboard.text, /id="insightsGitReposTable"/);
  assert.match(dashboard.text, /id="peakPill"/);
  assert.match(dashboard.text, /id="peakConfigPanel"/);
  assert.match(dashboard.text, /id="peakWindowsInput"/);
  assert.match(dashboard.text, /id="peakApplyBtn"/);
  assert.match(dashboard.text, /id="peakResetBtn"/);
  assert.match(dashboard.text, /id="insightsHideNames" checked/);
  assert.match(dashboard.text, /id="liveSection"/);
  assert.match(dashboard.text, /id="livePulseChart"/);
  assert.match(dashboard.text, /id="liveHideSessions" checked/);
  assert.match(dashboard.text, /data-view="live"/);
  assert.match(dashboard.text, /id="liveAnnouncer"[^>]*aria-live="polite"/);
  assert.match(dashboard.text, /id="liveBell"/);
  assert.match(dashboard.text, /id="liveAlerts"/);
  assert.match(dashboard.text, /id="liveRules"/);
  assert.match(dashboard.text, /id="liveHeatmap"/);
  assert.match(dashboard.text, /id="liveTopSessions"/);
  assert.match(dashboard.text, /id="ruleFreeWarn"/);
  assert.match(dashboard.text, /id="ruleGoMonth"/);
  assert.match(dashboard.text, /id="ruleSpikeWarn"/);
  assert.match(dashboard.text, /id="ruleSpikeMin"/);
  assert.match(dashboard.text, /id="liveNotifyBtn"/);
  assert.doesNotMatch(dashboard.text, /undefined is not a function/);

  const palette = await get(server.port, "/palette.js");
  assert.equal(palette.res.status, 200);
  assert.match(palette.text, /ocProviderColor/);

  const rulesScript = await get(server.port, "/live-rules.js");
  assert.equal(rulesScript.res.status, 200);
  assert.match(rulesScript.text, /evaluateLiveRules/);
  assert.match(rulesScript.text, /shouldDropLiveStream/);

  const robots = await get(server.port, "/robots.txt");
  assert.equal(robots.res.status, 200);
  assert.match(robots.text, /Disallow: \//);

  const shell = await get(server.port, "/v2.js");
  assert.equal(shell.res.status, 200);
  assert.match(shell.text, /window\.v2Render/);

  const widget = await get(server.port, "/compact");
  assert.match(widget.text, /src="\/palette.js"/);

  const sseController = new AbortController();
  const sseTimer = setTimeout(() => sseController.abort(), 8000);
  try {
    const sse = await fetch(`http://127.0.0.1:${server.port}/api/events`, {
      signal: sseController.signal,
    });
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get("content-type"), /text\/event-stream/);
    const reader = sse.body.getReader();
    let raw = "";
    while (!(raw.includes("event: usage") && raw.split("event: usage")[1].includes("\n\n"))) {
      const { done, value } = await reader.read();
      if (done) break;
      raw += new TextDecoder().decode(value);
    }
    await reader.cancel();
    assert.match(raw, /retry: 3000/);
    assert.match(raw, /event: usage/);
    const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
    assert.ok(dataLine, "SSE usage event has a data line");
    const live = JSON.parse(dataLine.slice(6));
    assert.equal(live.live.recentRequests.length, 5);
    assert.equal(live.live.heatmap.length, 7);
    assert.equal(live.study.steps, 6);
  } finally {
    clearTimeout(sseTimer);
    sseController.abort();
  }
  assert.equal(widget.res.status, 200);
  assert.match(widget.text, /renderGoWidget/);
  assert.match(widget.text, /id="peakBadge"/);
  assert.match(widget.text, /src="\/sanitize.js"/);

  const insightsScript = await get(server.port, "/insights.js");
  assert.equal(insightsScript.res.status, 200);
  assert.match(insightsScript.text, /summarizeGit/);
  const sanitizeScript = await get(server.port, "/sanitize.js");
  assert.equal(sanitizeScript.res.status, 200);
  assert.match(sanitizeScript.text, /sanitizeTerminal/);

  const combined =
    health.text + JSON.stringify(usage) + allCsv.text + goCsv.text + freeCsv.text;
  assert.doesNotMatch(combined, /console_session|subscriberUserId|payment_method_/);
});
