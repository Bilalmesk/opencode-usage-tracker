import test from "node:test";
import assert from "node:assert/strict";
import "../public/insights.js";

const {
  aggregateLatency,
  cacheDrop,
  parseGitHead,
  parseGitOps,
  protectedBranchOf,
  quantiles,
  recentTurns,
  stepMetrics,
  summarizeCache,
  summarizeGit,
  summarizeGroups,
  summarizePrompts,
  summarizeTurns,
} = globalThis.ocInsights;

function step(overrides = {}) {
  return {
    t: 1_000_000,
    sessionId: "s1",
    provider: "opencode-go",
    model: "deepseek-v4.1-flash",
    variant: "high",
    input: 100,
    output: 50,
    reasoning: 10,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    created: 1_000_000,
    firstToken: 1_000_500,
    streamed: 1_005_000,
    ...overrides,
  };
}

test("quantiles interpolate and round", () => {
  assert.equal(quantiles([]), null);
  assert.deepEqual(quantiles([10, 20, 30, 40]), { n: 4, p50: 25, p90: 37, p99: 39.7, avg: 25, max: 40 });
});

test("stepMetrics derives ttft, decode speed, request speed and stream duration", () => {
  const metrics = stepMetrics(step());
  assert.equal(metrics.ttftMs, 500);
  // 60 produced tokens over 4.5s decode -> 13.3 tps; over 5s request -> 12 rtps.
  assert.ok(Math.abs(metrics.tps - 40 / 3) < 1e-9);
  assert.equal(metrics.rtps, 12);
  assert.equal(metrics.streamMs, 5_000);

  const missing = stepMetrics(step({ firstToken: null, streamed: null }));
  assert.deepEqual(missing, { ttftMs: null, tps: null, rtps: null, streamMs: null });
  assert.deepEqual(stepMetrics(null), { ttftMs: null, tps: null, rtps: null, streamMs: null });
});

test("aggregateLatency groups by provider/model/variant and flags small groups", () => {
  const steps = [
    step(),
    step({ t: 2_000_000, created: 2_000_000, firstToken: 2_001_000, streamed: 2_005_000 }),
    step({ t: 3_000_000, created: 3_000_000, firstToken: 3_000_200, streamed: 3_003_000 }),
    step({ provider: "anthropic", model: "claude", variant: "", created: 4_000_000, firstToken: 4_000_100, streamed: 4_002_000 }),
  ];
  const latency = aggregateLatency(steps);
  assert.equal(latency.minSamples, 3);
  assert.equal(latency.models.length, 2);
  const main = latency.models[0];
  assert.equal(main.steps, 3);
  assert.equal(main.enough, true);
  assert.equal(main.ttft.n, 3);
  assert.equal(main.ttft.p50, 500);
  assert.equal(latency.models[1].enough, false);
  assert.equal(latency.overall.ttft.n, 4);
  assert.equal(aggregateLatency([]).models.length, 0);
});

test("cacheDrop ignores identity switches, gains and OpenAI noise", () => {
  const prev = step({ cacheRead: 10_000, provider: "opencode-go" });
  const cur = step({ cacheRead: 4_000, provider: "opencode-go" });
  assert.equal(cacheDrop(prev, cur), 6_000);
  assert.equal(cacheDrop(prev, step({ cacheRead: 4_000, provider: "anthropic" })), null);
  assert.equal(cacheDrop(prev, step({ cacheRead: 4_000, model: "other" })), null);
  assert.equal(cacheDrop(prev, step({ cacheRead: 4_000, variant: "low" })), null);
  assert.equal(cacheDrop(prev, step({ cacheRead: 12_000 })), null);
  // OpenAI reports small 1024–2048 reads as noise, larger losses still count.
  const oai = step({ provider: "openai", cacheRead: 10_000 });
  assert.equal(cacheDrop(oai, step({ provider: "openai", cacheRead: 8_500 })), null);
  assert.equal(cacheDrop(oai, step({ provider: "openai", cacheRead: 2_000 })), 8_000);
  assert.equal(cacheDrop(null, cur), null);
});

test("summarizeCache reports reuse, drops, idle gaps and per-model drop leaders", () => {
  const steps = [
    step({ t: 1_000_000, sessionId: "a", input: 1_000, cacheRead: 9_000, cacheWrite: 0, streamed: 1_010_000 }),
    step({ t: 1_040_000, sessionId: "a", input: 1_000, cacheRead: 4_000, cacheWrite: 0, streamed: 1_040_000 }),
    step({ t: 1_050_000, sessionId: "b", input: 500, cacheRead: 4_500, cacheWrite: 500, streamed: 1_050_000 }),
  ];
  const cache = summarizeCache(steps);
  assert.equal(cache.steps, 3);
  assert.equal(cache.promptTokens, 20_500);
  assert.equal(cache.readTokens, 17_500);
  assert.equal(cache.reusePct, 85.4);
  assert.equal(cache.drops.events, 1);
  assert.equal(cache.drops.tokens, 5_000);
  assert.equal(cache.drops.avgIdleMin, 0.5);
  assert.equal(cache.drops.byModel[0].tokens, 5_000);
  assert.equal(summarizeCache([]).reusePct, 0);
});

test("summarizeTurns buckets prompt gaps and counts identity switches", () => {
  const prompts = [
    { sessionId: "a", t: 0 },
    { sessionId: "a", t: 30_000 },
    { sessionId: "a", t: 30_000 + 10 * 60_000 },
    { sessionId: "a", t: 30_000 + 10 * 60_000 + 5 * 3_600_000 },
    { sessionId: "b", t: 5_000 },
  ];
  const turns = summarizeTurns([], prompts);
  assert.equal(turns.prompts, 5);
  assert.equal(turns.gaps, 3);
  assert.equal(turns.longGaps, 1);
  assert.equal(turns.buckets.find((b) => b.id === "lt1m").count, 1);
  assert.equal(turns.buckets.find((b) => b.id === "5to15m").count, 1);
  assert.equal(turns.buckets.find((b) => b.id === "gt4h").count, 1);

  const steps = [
    step({ t: 1, sessionId: "a", created: 1 }),
    step({ t: 2, sessionId: "a", created: 2 }),
    step({ t: 3, sessionId: "a", provider: "anthropic", created: 3 }),
    step({ t: 4, sessionId: "a", provider: "anthropic", model: "claude", created: 4 }),
    step({ t: 5, sessionId: "b", created: 5 }),
  ];
  const rhythm = summarizeTurns(steps, []);
  assert.equal(rhythm.transitions, 3);
  assert.equal(rhythm.switches, 2);
  assert.equal(rhythm.providerSwitches, 1);
  assert.equal(rhythm.modelSwitches, 1);
  assert.equal(rhythm.switchRatePct, 66.7);
});

test("recentTurns groups steps per prompt and derives row metrics", () => {
  const prompts = [
    { sessionId: "s1", t: 1_000_000, chars: 120 },
    { sessionId: "s1", t: 1_100_000, chars: 80 },
  ];
  const steps = [
    step({ t: 1_000_100, sessionId: "s1", created: 1_000_100, firstToken: 1_000_600, streamed: 1_002_600, cost: 0.01 }),
    step({ t: 1_010_000, sessionId: "s1", created: 1_010_000, firstToken: 1_010_200, streamed: 1_012_000, cost: 0.02, agent: "plan" }),
    // Second turn: two steps, newest first in the output.
    step({ t: 1_100_200, sessionId: "s1", created: 1_100_200, firstToken: 1_100_700, streamed: 1_103_700 }),
    step({ t: 1_110_000, sessionId: "s1", created: 1_110_000, firstToken: 1_110_050, streamed: 1_111_000, agent: "build" }),
  ];
  const turns = recentTurns(steps, prompts, 10);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].t, 1_100_000);
  assert.equal(turns[0].steps, 2);
  assert.equal(turns[0].promptChars, 80);
  assert.equal(turns[0].gapMs, 100_000);
  assert.equal(turns[0].ttftMs, 500);
  assert.equal(turns[0].agent, "build");
  assert.equal(turns[0].tokens, 320);
  assert.equal(turns[0].cacheRead, 0);
  assert.equal(turns[0].cacheHitPct, 0);
  // Step 1 decode 3.5s + step 2 decode 1s = 4.5s for 120 produced tokens.
  assert.equal(turns[0].streamMs, 4_500);
  assert.equal(turns[0].tps, 26.7);
  assert.equal(turns[1].gapMs, null);
  assert.equal(turns[1].provider, "opencode-go");
  assert.equal(turns[1].costUsd, 0.03);
  assert.equal(recentTurns(steps, prompts, 1).length, 1);
  assert.equal(recentTurns([], [], 10).length, 0);
});

test("summarizeGroups attributes steps by agent or project", () => {
  const steps = [
    step({ agent: "build", sessionId: "a", cost: 0.25 }),
    step({ agent: "build", sessionId: "b", cost: 0.5 }),
    step({ agent: "plan", sessionId: "a" }),
  ];
  const groups = summarizeGroups(steps);
  assert.equal(groups[0].key, "build");
  assert.equal(groups[0].steps, 2);
  assert.equal(groups[0].sessions, 2);
  assert.equal(groups[0].costUsd, 0.75);
  const projects = summarizeGroups(steps, { keyOf: (s) => s.projectKey });
  assert.equal(projects.length, 1);
  assert.equal(projects[0].key, "(unknown)");
  // Server rows carry the money field as `costUsd`; both names count.
  const serverRows = summarizeGroups([{ ...step(), costUsd: 0.4, cost: undefined }]);
  assert.equal(serverRows[0].costUsd, 0.4);
});

test("summarizePrompts reports size statistics only", () => {
  const summary = summarizePrompts([{ chars: 100 }, { chars: 300 }, { chars: 50 }, { chars: 1000 }]);
  assert.equal(summary.count, 4);
  assert.equal(summary.totalChars, 1450);
  assert.equal(summary.p50Chars, 200);
  assert.equal(summary.maxChars, 1000);
  assert.equal(summarizePrompts([]).count, 0);
});

test("parseGitOps finds decorations, compound commands and ignores read-only git", () => {
  assert.deepEqual(parseGitOps("git push origin main").map((m) => m.op), ["push"]);
  assert.deepEqual(parseGitOps("cd repo && git add . && git commit -m 'x'").map((m) => m.op), ["add", "commit"]);
  assert.deepEqual(parseGitOps("sudo git -C /repo status | git diff").map((m) => m.op), []);
  assert.deepEqual(parseGitOps("git.exe push origin main").map((m) => m.op), ["push"]);
  assert.deepEqual(parseGitOps('"C:/Program Files/Git/cmd/git.exe" rebase origin/main').map((m) => m.op), ["rebase"]);
  assert.deepEqual(parseGitOps("git --git-dir=/x reset --hard HEAD~1").map((m) => m.op), ["reset"]);
  assert.deepEqual(parseGitOps("echo git push").map((m) => m.op), []);
  assert.deepEqual(parseGitOps(undefined).map((m) => m.op), []);
});

test("protectedBranchOf only flags mutations that target main or master", () => {
  assert.equal(protectedBranchOf("git push origin main"), "main");
  assert.equal(protectedBranchOf("git push -u upstream MASTER"), "master");
  assert.equal(protectedBranchOf("git merge origin/main"), "main");
  assert.equal(protectedBranchOf("git push origin feat/main-fix"), null);
  assert.equal(protectedBranchOf("git checkout main"), null);
  assert.equal(protectedBranchOf("git commit -m 'merge main later'"), null);
  assert.equal(protectedBranchOf("git reset --hard HEAD~1"), null);
  assert.equal(protectedBranchOf("git push origin feature"), null);
});

test("parseGitHead reads a branch ref and rejects detached or odd values", () => {
  assert.equal(parseGitHead("ref: refs/heads/main\n"), "main");
  assert.equal(parseGitHead("ref: refs/heads/feat/turn-metrics\r\n"), "feat/turn-metrics");
  assert.equal(parseGitHead("a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2\n"), null);
  assert.equal(parseGitHead(""), null);
  assert.equal(parseGitHead(null), null);
  assert.equal(parseGitHead("ref: refs/heads/bad\u001b[31m"), null);
});

test("summarizeGit aggregates ops and repos without leaking commands", () => {
  const items = [
    { t: 1_000, dir: "D:/work/alpha", command: "cd repo && git add . && git commit -m 'secret text'" },
    { t: 2_000, dir: "D:/work/alpha", command: "git push origin main" },
    { t: 2_500, dir: "D:/work/alpha", command: "git push" },
    { t: 3_000, dir: "D:/work/beta", command: "git status && git log" },
    { t: 4_000, dir: "D:/work/beta", command: "git checkout -b feat/x" },
    { t: 5_000, dir: "D:/work/beta", command: "git push origin feat/x" },
  ];
  const git = summarizeGit(items, { branchesByDir: { "D:/work/alpha": "main" } });
  assert.equal(git.shellCommands, 6);
  assert.equal(git.commands, 5);
  assert.equal(git.mutations, 6);
  // `git push origin main` (explicit target) and bare `git push` on main (HEAD).
  assert.equal(git.protectedMutations, 2);
  assert.equal(git.byOp.find((o) => o.op === "commit").count, 1);
  assert.equal(git.repos[0].name, "alpha");
  assert.equal(git.repos[0].branch, "main");
  assert.equal(git.repos[0].protectedMutations, 2);
  assert.equal(git.recent[0].op, "push");
  assert.equal(git.recent[0].protected, false);
  const explicit = git.recent.find((entry) => entry.protected && entry.via === "target");
  const head = git.recent.find((entry) => entry.protected && entry.via === "branch");
  assert.ok(explicit && head);
  assert.doesNotMatch(JSON.stringify(git), /secret text|"cmd"|git add/);
  assert.equal(summarizeGit([]).mutations, 0);
});
