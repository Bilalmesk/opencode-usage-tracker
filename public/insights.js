/* Pure insight derivations: latency, prompt-cache reuse, turn rhythm, agent
   and project attribution, prompt size, and git activity.

   No host, DOM, or filesystem imports. Loaded by the server, the dashboard,
   and the unit tests (globalThis.ocInsights). Every function takes plain
   objects and never returns prompt text or tool commands. */
(function (root) {
  "use strict";

  const MIN_LATENCY_SAMPLES = 3;
  const NOISE_DROP_PROVIDERS = new Set(["openai"]);
  const GAP_BUCKETS = [
    { id: "lt1m", label: "<1m", max: 60_000 },
    { id: "1to5m", label: "1–5m", max: 5 * 60_000 },
    { id: "5to15m", label: "5–15m", max: 15 * 60_000 },
    { id: "15to60m", label: "15–60m", max: 60 * 60_000 },
    { id: "1to4h", label: "1–4h", max: 4 * 3_600_000 },
    { id: "gt4h", label: "4h+", max: Infinity },
  ];

  // Git mutations from the same op family as a branch guard. Read-only git
  // commands (status, log, diff, fetch, ...) are deliberately absent.
  const GIT_MUTATION_OPS = new Set([
    "add",
    "branch",
    "checkout",
    "cherry-pick",
    "clean",
    "commit",
    "merge",
    "mv",
    "push",
    "rebase",
    "reset",
    "restore",
    "revert",
    "rm",
    "stash",
    "switch",
    "tag",
  ]);
  // Operations that can land work on (or throw away) a protected branch.
  const PROTECTED_OPS = new Set(["push", "merge", "rebase", "reset"]);
  const PROTECTED_BRANCHES = ["main", "master"];
  // Git global flags that consume the next token as their value.
  const GIT_FLAGS_WITH_VALUE = new Set([
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--exec-path",
    "--namespace",
    "--separate-git-dir",
    "--config-env",
  ]);

  function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function round1(value) {
    return Math.round(value * 10) / 10;
  }

  /** Money on a step: the raw host field is `cost`; server rows call it `costUsd`. */
  function stepCost(step) {
    return num(step && (step.costUsd != null ? step.costUsd : step.cost));
  }

  function quantileSorted(sorted, q) {
    if (!sorted.length) return 0;
    if (sorted.length === 1) return sorted[0];
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  /** Summary stats for a list of finite numbers (rounded to 1 decimal). */
  function quantiles(values, digits = 1) {
    const clean = (values || []).map(Number).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    if (!clean.length) return null;
    const f = 10 ** digits;
    const r = (v) => Math.round(v * f) / f;
    const sum = clean.reduce((acc, v) => acc + v, 0);
    return {
      n: clean.length,
      p50: r(quantileSorted(clean, 0.5)),
      p90: r(quantileSorted(clean, 0.9)),
      p99: r(quantileSorted(clean, 0.99)),
      avg: r(sum / clean.length),
      max: r(clean[clean.length - 1]),
    };
  }

  /* ---------------- Latency ---------------- */

  function tokensPerSecond(produced, from, to) {
    const p = num(produced);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || p <= 0) return null;
    return (p / (to - from)) * 1000;
  }

  /**
   * Per-step timing. `ttftMs` is dispatch -> first token, `tps` is
   * output+reasoning over first token -> last streamed chunk, and `rtps` is the
   * same tokens over dispatch -> last chunk (the conservative rate). All three
   * are null when the host did not record the needed timestamps.
   */
  function stepMetrics(step) {
    if (!step) return { ttftMs: null, tps: null, rtps: null, streamMs: null };
    const created = step.created;
    const firstToken = step.firstToken;
    const streamed = step.streamed;
    const produced = num(step.output) + num(step.reasoning);
    const ttftMs =
      Number.isFinite(created) && Number.isFinite(firstToken) && firstToken >= created
        ? firstToken - created
        : null;
    const tps = tokensPerSecond(produced, Number.isFinite(firstToken) ? firstToken : created, streamed);
    const rtps = tokensPerSecond(produced, created, streamed);
    const streamMs =
      Number.isFinite(created) && Number.isFinite(streamed) && streamed > created
        ? streamed - created
        : null;
    return { ttftMs, tps, rtps, streamMs };
  }

  /**
   * Latency percentiles grouped by provider + model + variant. Only steps with
   * a usable sample contribute; groups with fewer than `minSamples` samples are
   * kept but flagged `enough: false` so the UI can say so instead of hiding
   * them. Sorted by sample count.
   */
  function aggregateLatency(steps, options = {}) {
    const minSamples = Math.max(1, Number(options.minSamples) || MIN_LATENCY_SAMPLES);
    const groups = new Map();
    const overall = { ttft: [], tps: [], rtps: [] };
    for (const step of steps || []) {
      if (!step || !step.model) continue;
      const metrics = stepMetrics(step);
      const key = `${step.provider || ""}/${step.model}#${step.variant || ""}`;
      let entry = groups.get(key);
      if (!entry) {
        entry = {
          key,
          provider: step.provider || "",
          model: step.model,
          variant: step.variant || "",
          steps: 0,
          ttft: [],
          tps: [],
          rtps: [],
        };
        groups.set(key, entry);
      }
      entry.steps += 1;
      if (metrics.ttftMs != null) {
        entry.ttft.push(metrics.ttftMs);
        overall.ttft.push(metrics.ttftMs);
      }
      if (metrics.tps != null) {
        entry.tps.push(metrics.tps);
        overall.tps.push(metrics.tps);
      }
      if (metrics.rtps != null) {
        entry.rtps.push(metrics.rtps);
        overall.rtps.push(metrics.rtps);
      }
    }
    const models = [...groups.values()]
      .map((entry) => ({
        key: entry.key,
        provider: entry.provider,
        model: entry.model,
        variant: entry.variant,
        steps: entry.steps,
        enough: entry.steps >= minSamples && entry.ttft.length >= minSamples,
        ttft: quantiles(entry.ttft),
        tps: quantiles(entry.tps),
        rtps: quantiles(entry.rtps),
      }))
      .sort((a, b) => b.steps - a.steps || (b.ttft ? b.ttft.n : 0) - (a.ttft ? a.ttft.n : 0));
    return {
      minSamples,
      overall: {
        steps: (steps || []).length,
        ttft: quantiles(overall.ttft),
        tps: quantiles(overall.tps),
        rtps: quantiles(overall.rtps),
      },
      models,
    };
  }

  /* ---------------- Prompt cache ---------------- */

  function identityOf(step) {
    return `${step.provider || ""}\u0000${step.model || ""}\u0000${step.variant || ""}`;
  }

  /**
   * Tokens of prompt-cache reuse lost between two consecutive settled steps of
   * the same session. Mirrors the host's turn-usage heuristic: the identity
   * (provider, model, variant) must match, the previous step must have read
   * more cache than this one, and OpenAI's small 1024–2048 reads are noise.
   * Returns null when there is no loss worth flagging.
   */
  function cacheDrop(prev, cur) {
    if (!prev || !cur) return null;
    if (identityOf(prev) !== identityOf(cur)) return null;
    if (!prev.provider || !cur.provider) return null;
    const drop = num(prev.cacheRead) - num(cur.cacheRead);
    if (drop <= 0) return null;
    if (NOISE_DROP_PROVIDERS.has(String(cur.provider).toLowerCase()) && drop >= 1024 && drop <= 2048) {
      return null;
    }
    return drop;
  }

  /**
   * Prompt-cache summary across ordered steps. Reuse is cache-read tokens over
   * the whole prompt (fresh input + cache read + cache write). Drops are
   * measured per session against the previous settled step, together with the
   * idle gap since that step's last streamed token.
   */
  function summarizeCache(steps) {
    const ordered = [...(steps || [])].sort((a, b) => num(a.t) - num(b.t));
    let readTokens = 0;
    let writeTokens = 0;
    let promptTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let dropEvents = 0;
    let dropTokens = 0;
    let idleGapSamples = 0;
    let idleGapTotal = 0;
    const byModel = new Map();
    const lastBySession = new Map();
    for (const step of ordered) {
      const input = num(step.input);
      const cacheRead = num(step.cacheRead);
      const cacheWrite = num(step.cacheWrite);
      inputTokens += input;
      outputTokens += num(step.output) + num(step.reasoning);
      writeTokens += cacheWrite;
      readTokens += cacheRead;
      promptTokens += input + cacheRead + cacheWrite;

      const sid = step.sessionId || "";
      const prev = lastBySession.get(sid);
      const drop = cacheDrop(prev, step);
      if (drop != null) {
        dropEvents += 1;
        dropTokens += drop;
        const label = step.model || "unknown";
        const entry = byModel.get(label) || { model: label, events: 0, tokens: 0 };
        entry.events += 1;
        entry.tokens += drop;
        byModel.set(label, entry);
        const prevEnd = Number.isFinite(prev.streamed)
          ? prev.streamed
          : Number.isFinite(prev.t)
            ? prev.t
            : null;
        if (prevEnd != null && Number.isFinite(Number(step.t)) && num(step.t) >= prevEnd) {
          idleGapSamples += 1;
          idleGapTotal += num(step.t) - prevEnd;
        }
      }
      if (step.sessionId) lastBySession.set(sid, step);
    }
    return {
      steps: ordered.length,
      promptTokens,
      inputTokens,
      outputTokens,
      readTokens,
      writeTokens,
      reusePct: promptTokens > 0 ? round1((readTokens / promptTokens) * 100) : 0,
      drops: {
        events: dropEvents,
        tokens: dropTokens,
        sharePct: readTokens + dropTokens > 0 ? round1((dropTokens / (readTokens + dropTokens)) * 100) : 0,
        avgIdleMin: idleGapSamples > 0 ? round1(idleGapTotal / idleGapSamples / 60_000) : null,
        byModel: [...byModel.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 6),
      },
    };
  }

  /* ---------------- Turn rhythm & switches ---------------- */

  function bucketForGap(ms) {
    for (const bucket of GAP_BUCKETS) {
      if (ms < bucket.max) return bucket;
    }
    return GAP_BUCKETS[GAP_BUCKETS.length - 1];
  }

  /**
   * Prompt gaps (time between consecutive user prompts in one session) bucketed
   * into fixed ranges, plus provider/model/variant switch counts between
   * consecutive steps. `prompts` items need `{ sessionId, t }`; `steps` need
   * `{ sessionId, t, provider, model, variant }`.
   */
  function summarizeTurns(steps, prompts) {
    const orderedPrompts = [...(prompts || [])]
      .filter((p) => p && p.sessionId && Number.isFinite(Number(p.t)))
      .sort((a, b) => num(a.t) - num(b.t));
    const buckets = GAP_BUCKETS.map((bucket) => ({ id: bucket.id, label: bucket.label, count: 0 }));
    const lastPrompt = new Map();
    let gaps = 0;
    let gapTotal = 0;
    let gapLong = 0;
    for (const prompt of orderedPrompts) {
      const prev = lastPrompt.get(prompt.sessionId);
      lastPrompt.set(prompt.sessionId, num(prompt.t));
      if (prev == null) continue;
      const gap = num(prompt.t) - prev;
      if (gap < 0) continue;
      gaps += 1;
      gapTotal += gap;
      if (gap >= 60 * 60_000) gapLong += 1;
      const bucket = bucketForGap(gap);
      buckets.find((b) => b.id === bucket.id).count += 1;
    }

    const orderedSteps = [...(steps || [])].sort((a, b) => num(a.t) - num(b.t));
    const lastStep = new Map();
    let switches = 0;
    let providerSwitches = 0;
    let modelSwitches = 0;
    let pairs = 0;
    for (const step of orderedSteps) {
      const sid = step.sessionId || "";
      const prev = lastStep.get(sid);
      lastStep.set(sid, step);
      if (!prev) continue;
      pairs += 1;
      const prevKey = identityOf(prev);
      const curKey = identityOf(step);
      if (prevKey === curKey) continue;
      switches += 1;
      if ((prev.provider || "") !== (step.provider || "")) providerSwitches += 1;
      else modelSwitches += 1;
    }
    return {
      // A turn starts at a user prompt; `gaps` counts the gaps between turns.
      prompts: orderedPrompts.length,
      gaps,
      avgGapMin: gaps > 0 ? round1(gapTotal / gaps / 60_000) : null,
      longGaps: gapLong,
      buckets,
      steps: orderedSteps.length,
      transitions: pairs,
      switches,
      providerSwitches,
      modelSwitches,
      switchRatePct: pairs > 0 ? round1((switches / pairs) * 100) : 0,
    };
  }

  /* ---------------- Recent turns ---------------- */

  function cacheHitPct(input, cacheRead, cacheWrite) {
    const prompt = num(input) + num(cacheRead) + num(cacheWrite);
    return prompt > 0 ? Math.round((num(cacheRead) / prompt) * 1000) / 10 : 0;
  }

  /**
   * One row per turn: a user prompt followed by its assistant steps, with the
   * same shape of numbers the live line shows — provider/model, tokens, cache
   * hit share, first-token wait, decode speed, request speed and cost. Only
   * metadata is returned, never prompt text (sizes are `chars`). Newest first.
   */
  function recentTurns(steps, prompts, limit = 25) {
    const max = Math.max(1, Number(limit) || 25);
    const promptsBySession = new Map();
    for (const prompt of prompts || []) {
      if (!prompt || !prompt.sessionId || !Number.isFinite(Number(prompt.t))) continue;
      let list = promptsBySession.get(prompt.sessionId);
      if (!list) {
        list = [];
        promptsBySession.set(prompt.sessionId, list);
      }
      list.push({ t: num(prompt.t), chars: num(prompt.chars) });
    }
    for (const list of promptsBySession.values()) list.sort((a, b) => a.t - b.t);

    const stepsBySession = new Map();
    for (const step of steps || []) {
      if (!step) continue;
      const sid = step.sessionId || "";
      let list = stepsBySession.get(sid);
      if (!list) {
        list = [];
        stepsBySession.set(sid, list);
      }
      list.push(step);
    }

    const turns = [];
    for (const [sid, list] of stepsBySession) {
      list.sort((a, b) => num(a.t) - num(b.t));
      const sessionPrompts = promptsBySession.get(sid) || [];
      let promptIndex = -1;
      let turn = null;
      const newTurn = (at, prompt) => ({
        steps: 0,
        at,
        atIso: new Date(at).toISOString(),
        promptChars: prompt ? prompt.chars : null,
        gapMs: null,
        provider: "",
        model: "",
        variant: "",
        agent: "",
        input: 0,
        output: 0,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        ttftMs: null,
        decodeMs: 0,
        wallStart: null,
        wallEnd: null,
      });
      const flush = () => {
        if (!turn || turn.steps === 0) return;
        const produced = turn.output + turn.reasoning;
        const decodeMs = turn.decodeMs;
        const wallMs =
          turn.wallStart != null && turn.wallEnd != null && turn.wallEnd > turn.wallStart
            ? turn.wallEnd - turn.wallStart
            : 0;
        turns.push({
          sessionId: sid || null,
          at: turn.atIso,
          t: turn.at,
          provider: turn.provider,
          model: turn.model,
          variant: turn.variant,
          agent: turn.agent,
          steps: turn.steps,
          input: turn.input,
          output: turn.output,
          reasoning: turn.reasoning,
          cacheRead: turn.cacheRead,
          cacheWrite: turn.cacheWrite,
          tokens: turn.input + turn.output + turn.reasoning + turn.cacheRead + turn.cacheWrite,
          cacheHitPct: cacheHitPct(turn.input, turn.cacheRead, turn.cacheWrite),
          costUsd: Math.round(turn.cost * 1e4) / 1e4,
          ttftMs: turn.ttftMs,
          streamMs: decodeMs > 0 ? decodeMs : null,
          tps: decodeMs > 0 && produced > 0 ? Math.round((produced / decodeMs) * 1000 * 10) / 10 : null,
          rtps: wallMs > 0 && produced > 0 ? Math.round((produced / wallMs) * 1000 * 10) / 10 : null,
          gapMs: turn.gapMs,
          promptChars: turn.promptChars,
        });
      };
      for (const step of list) {
        const t = num(step.t);
        while (promptIndex + 1 < sessionPrompts.length && sessionPrompts[promptIndex + 1].t <= t) {
          flush();
          promptIndex += 1;
          const prompt = sessionPrompts[promptIndex];
          const previous = sessionPrompts[promptIndex - 1];
          turn = newTurn(prompt.t, prompt);
          turn.gapMs = previous ? Math.max(0, prompt.t - previous.t) : null;
        }
        if (!turn) turn = newTurn(t, null);
        const metrics = stepMetrics(step);
        if (turn.steps === 0 || turn.ttftMs == null) turn.ttftMs = metrics.ttftMs;
        turn.steps += 1;
        turn.input += num(step.input);
        turn.output += num(step.output);
        turn.reasoning += num(step.reasoning);
        turn.cacheRead += num(step.cacheRead);
        turn.cacheWrite += num(step.cacheWrite);
        turn.cost += stepCost(step);
        if (metrics.streamMs != null) turn.decodeMs += metrics.streamMs;
        const end = Number.isFinite(step.streamed)
          ? step.streamed
          : Number.isFinite(step.t)
            ? step.t
            : null;
        if (Number.isFinite(step.created)) {
          turn.wallStart = turn.wallStart == null ? step.created : Math.min(turn.wallStart, step.created);
        }
        if (end != null) turn.wallEnd = turn.wallEnd == null ? end : Math.max(turn.wallEnd, end);
        turn.provider = step.provider || turn.provider;
        turn.model = step.model || turn.model;
        turn.variant = step.variant || turn.variant;
        turn.agent = step.agent || turn.agent;
      }
      flush();
    }
    return turns.sort((a, b) => b.t - a.t).slice(0, max);
  }

  /* ---------------- Attribution ---------------- */

  /* ---------------- Attribution ---------------- */

  /** Steps grouped by agent or project, richest first. */
  function summarizeGroups(steps, options = {}) {
    const keyOf = options.keyOf || ((step) => step.agent || "(unknown)");
    const limit = Math.max(1, Number(options.limit) || 10);
    const map = new Map();
    for (const step of steps || []) {
      const rawKey = keyOf(step);
      const key = rawKey ? String(rawKey) : "(unknown)";
      let entry = map.get(key);
      if (!entry) {
        entry = { key, steps: 0, tokens: 0, costUsd: 0, sessions: new Set() };
        map.set(key, entry);
      }
      entry.steps += 1;
      entry.tokens += num(step.input) + num(step.output) + num(step.reasoning) + num(step.cacheRead) + num(step.cacheWrite);
      entry.costUsd += stepCost(step);
      if (step.sessionId) entry.sessions.add(step.sessionId);
    }
    return [...map.values()]
      .map((entry) => ({
        key: entry.key,
        steps: entry.steps,
        tokens: entry.tokens,
        costUsd: Math.round(entry.costUsd * 1e4) / 1e4,
        sessions: entry.sessions.size,
      }))
      .sort((a, b) => b.steps - a.steps || b.tokens - a.tokens)
      .slice(0, limit);
  }

  /* ---------------- Prompts ---------------- */

  /** Size statistics only. Text never leaves the database. */
  function summarizePrompts(prompts) {
    const sizes = (prompts || [])
      .map((p) => (typeof p === "number" ? p : p && p.chars))
      .map(Number)
      .filter((v) => Number.isFinite(v) && v >= 0);
    if (!sizes.length) return { count: 0, totalChars: 0, avgChars: 0, p50Chars: 0, p90Chars: 0, maxChars: 0 };
    const sorted = [...sizes].sort((a, b) => a - b);
    const total = sizes.reduce((acc, v) => acc + v, 0);
    return {
      count: sizes.length,
      totalChars: total,
      avgChars: Math.round(total / sizes.length),
      p50Chars: Math.round(quantileSorted(sorted, 0.5)),
      p90Chars: Math.round(quantileSorted(sorted, 0.9)),
      maxChars: sorted[sorted.length - 1],
    };
  }

  /* ---------------- Git activity ---------------- */

  /** Split a shell command into simple segments, respecting quotes. */
  function shellSegments(command) {
    const text = typeof command === "string" ? command : "";
    const segments = [];
    let current = "";
    let quote = null;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (quote) {
        current += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === "\n" || ch === "\r" || ch === ";") {
        segments.push(current);
        current = "";
        continue;
      }
      if ((ch === "&" && text[i + 1] === "&") || (ch === "|" && text[i + 1] === "|")) {
        segments.push(current);
        current = "";
        i += 1;
        continue;
      }
      if (ch === "|") {
        segments.push(current);
        current = "";
        continue;
      }
      current += ch;
    }
    if (current) segments.push(current);
    return segments;
  }

  const LEADING_NOISE = new Set(["sudo", "exec", "command", "time", "env", "nohup", "&", ".", "then", "do", "else", "!"]);
  const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

  function tokensOf(segment) {
    const out = [];
    let current = "";
    let quote = null;
    for (let i = 0; i < segment.length; i += 1) {
      const ch = segment[i];
      if (quote) {
        if (ch === quote) quote = null;
        else current += ch;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (current) {
          out.push(current);
          current = "";
        }
        continue;
      }
      current += ch;
    }
    if (current) out.push(current);
    return out;
  }

  /** First git mutation in one simple shell segment, or null. */
  function gitOpInSegment(segment) {
    const tokens = tokensOf(segment);
    let i = 0;
    while (i < tokens.length) {
      const token = tokens[i];
      if (LEADING_NOISE.has(token) || ENV_ASSIGNMENT.test(token) || token.startsWith("$")) {
        i += 1;
        continue;
      }
      break;
    }
    if (i >= tokens.length) return null;
    const exe = tokens[i].replace(/\\/g, "/").split("/").pop().toLowerCase();
    if (exe !== "git" && exe !== "git.exe") return null;
    i += 1;
    while (i < tokens.length) {
      const token = tokens[i];
      if (!token.startsWith("-")) {
        const op = token.toLowerCase();
        return GIT_MUTATION_OPS.has(op) ? { op, tokens, gitIndex: i } : null;
      }
      if (token.includes("=")) {
        i += 1;
      } else if (GIT_FLAGS_WITH_VALUE.has(token)) {
        i += 2;
      } else {
        i += 1;
      }
    }
    return null;
  }

  /** Every git mutation invoked by a command string (compound commands included). */
  function parseGitOps(command) {
    const found = [];
    for (const segment of shellSegments(command)) {
      const match = gitOpInSegment(segment);
      if (match) found.push(match);
    }
    return found;
  }

  function normalizeRefToken(token, names) {
    const raw = String(token || "").replace(/^["']|["']$/g, "");
    if (!raw || raw.startsWith("-")) return null;
    const candidates = [raw];
    if (raw.includes(":")) candidates.push(raw.slice(raw.lastIndexOf(":") + 1));
    if (/^(origin|upstream|refs\/heads\/|refs\/remotes\/)/i.test(raw) || raw.includes("/")) {
      candidates.push(raw.split("/").pop());
    }
    for (const candidate of candidates) {
      if (candidate && names.includes(candidate.toLowerCase())) return candidate.toLowerCase();
    }
    return null;
  }

  /** Protected branch named as an argument of one parsed mutation, or null. */
  function protectedBranchOfMatch(match, names = PROTECTED_BRANCHES) {
    if (!match || !PROTECTED_OPS.has(match.op)) return null;
    const normalized = names.map((name) => String(name).toLowerCase());
    const args = match.tokens.slice(match.gitIndex + 1);
    for (const arg of args) {
      const hit = normalizeRefToken(arg, normalized);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * True when a mutation explicitly targets a protected branch name (for
   * example `git push origin main`, `git merge origin/main`; `git reset --hard
   * HEAD~1` and `git push origin feat/main-fix` do not). Best effort: git
   * aliases and variables cannot be resolved from a command string alone.
   */
  function protectedBranchOf(command, names = PROTECTED_BRANCHES) {
    for (const match of parseGitOps(command)) {
      const hit = protectedBranchOfMatch(match, names);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * Branch name from the contents of a `.git/HEAD` file:
   * `ref: refs/heads/feat/x` -> `feat/x`; a detached HEAD returns null.
   */
  function parseGitHead(text) {
    const match = /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(String(text || ""));
    if (!match) return null;
    const name = match[1].trim();
    if (!name || name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) return null;
    return name;
  }

  const HEAD_PROTECTED_OPS = new Set(["merge", "rebase", "reset"]);

  /** True when a mutation can land on the current branch's protected HEAD:
   *  merge/rebase/reset always act on HEAD, and a push with no explicit
   *  refspec pushes HEAD. A named argument that is not protected wins. */
  function hitsProtectedHead(match, branch) {
    if (!branch || !PROTECTED_OPS.has(match.op)) return false;
    const args = match.tokens.slice(match.gitIndex + 1).filter((token) => !token.startsWith("-"));
    if (HEAD_PROTECTED_OPS.has(match.op)) return true;
    if (match.op === "push") return args.length <= 1;
    return false;
  }

  /**
   * Summarize git shell activity without returning command text. Input items:
   * `{ t, dir, command }`; `branchesByDir` maps a directory to its current
   * branch name (optional). Output carries op counts, per-repo totals, recent
   * mutations and how many targeted a protected branch — either by naming it
   * (`git push origin main`) or by acting on a protected current branch
   * (`git push` with no refspec, `git merge`, `git rebase`, `git reset`).
   */
  function summarizeGit(items, options = {}) {
    const protectedNames = (options.protectedNames || PROTECTED_BRANCHES).map((n) => String(n).toLowerCase());
    const branchesByDir = options.branchesByDir || {};
    const byOp = new Map();
    const repos = new Map();
    const recent = [];
    let shellCommands = 0;
    let commands = 0;
    let mutations = 0;
    let protectedMutations = 0;
    const scanner = options.opParser || parseGitOps;
    for (const item of items || []) {
      if (!item || typeof item.command !== "string") continue;
      shellCommands += 1;
      const ops = scanner(item.command);
      if (!ops.length) continue;
      commands += 1;
      const dir = item.dir || "";
      const repoName = dir.split(/[\\/]/).filter(Boolean).pop() || "(unknown)";
      const branch = branchesByDir[dir] || null;
      let repo = repos.get(dir);
      if (!repo) {
        repo = {
          name: repoName,
          branch,
          commands: 0,
          mutations: 0,
          protectedMutations: 0,
          ops: new Map(),
          lastAt: 0,
        };
        repos.set(dir, repo);
      }
      repo.commands += 1;
      repo.lastAt = Math.max(repo.lastAt, Number(item.t) || 0);
      if (branch && !repo.branch) repo.branch = branch;
      for (const match of ops) {
        mutations += 1;
        repo.mutations += 1;
        byOp.set(match.op, (byOp.get(match.op) || 0) + 1);
        repo.ops.set(match.op, (repo.ops.get(match.op) || 0) + 1);
        const targetHit = protectedBranchOfMatch(match, protectedNames);
        const headHit = !targetHit && hitsProtectedHead(match, branch);
        if (targetHit || headHit) {
          protectedMutations += 1;
          repo.protectedMutations += 1;
        }
        recent.push({
          t: Number(item.t) || 0,
          op: match.op,
          repo: repoName,
          branch,
          protected: Boolean(targetHit || headHit),
          via: targetHit ? "target" : headHit ? "branch" : null,
        });
      }
    }
    recent.sort((a, b) => b.t - a.t);
    const repoList = [...repos.values()]
      .map((repo) => ({
        name: repo.name,
        branch: repo.branch,
        commands: repo.commands,
        mutations: repo.mutations,
        protectedMutations: repo.protectedMutations,
        lastAt: repo.lastAt ? new Date(repo.lastAt).toISOString() : null,
        topOps: [...repo.ops.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4)
          .map(([op, count]) => ({ op, count })),
      }))
      .sort((a, b) => b.mutations - a.mutations || b.commands - a.commands)
      .slice(0, 8);
    return {
      shellCommands,
      commands,
      mutations,
      protectedMutations,
      byOp: [...byOp.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([op, count]) => ({ op, count })),
      repos: repoList,
      recent: recent.slice(0, 12).map((entry) => ({
        t: entry.t,
        op: entry.op,
        repo: entry.repo,
        branch: entry.branch,
        protected: entry.protected,
        via: entry.via,
      })),
    };
  }

  root.ocInsights = {
    MIN_LATENCY_SAMPLES,
    GAP_BUCKETS,
    GIT_MUTATION_OPS,
    PROTECTED_BRANCHES,
    aggregateLatency,
    cacheDrop,
    parseGitHead,
    parseGitOps,
    protectedBranchOf,
    protectedBranchOfMatch,
    quantiles,
    recentTurns,
    shellSegments,
    stepMetrics,
    summarizeCache,
    summarizeGit,
    summarizeGroups,
    summarizePrompts,
    summarizeTurns,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
