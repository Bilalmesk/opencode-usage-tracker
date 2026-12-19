import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Builds a tiny, deterministic OpenCode-shaped database for the smoke test.
 * One free success, one Go success, and two external (Anthropic) successes —
 * one current, one older — plus a free-tier 429. No real account data.
 */
export function createFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-tracker-test-"));
  const dbPath = path.join(dir, "opencode.db");
  const logPath = path.join(dir, "opencode.log");
  const statePath = path.join(dir, "console-sync.json");
  const configPath = path.join(dir, "tracker.config.json");
  const now = Date.now();

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      title TEXT,
      parent_id TEXT,
      directory TEXT,
      agent TEXT
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);

  db.exec(`
    CREATE TABLE session_part (
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      call_id TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (message_id, ordinal)
    );
  `);

  const insertSession = db.prepare(
    "INSERT INTO session_v2 (id, title, parent_id, directory, agent) VALUES (?, ?, ?, ?, ?)",
  );
  insertSession.run("ses_free", "Free session", null, "D:/work/alpha", "build");
  insertSession.run("ses_go", "Go session", null, "D:/work/alpha", "plan");
  insertSession.run("ses_ext", "External session", null, "D:/work/beta", "build");
  insertSession.run("ses_child", "Child session", "ses_go", "D:/work/beta", "explore");

  const insertMessage = db.prepare(
    "INSERT INTO session_message (id, session_id, type, time_created, data) VALUES (?, ?, ?, ?, ?)",
  );

  const assistant = (id, sessionId, at, data) =>
    insertMessage.run(id, sessionId, "assistant", at, JSON.stringify(data));

  assistant("msg_free", "ses_free", now - 60_000, {
    model: { providerID: "opencode", id: "deepseek-v4.1-flash-free", variant: "high" },
    tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 100, write: 0 } },
    cost: 0,
    agent: "build",
    time: { created: now - 60_000, firstToken: now - 59_500, streamed: now - 57_000, completed: now - 56_900 },
  });

  assistant("msg_go", "ses_go", now - 120_000, {
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" },
    tokens: { input: 20, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
    agent: "plan",
    time: { created: now - 120_000, firstToken: now - 119_000, streamed: now - 116_000, completed: now - 115_900 },
  });

  assistant("msg_ext", "ses_ext", now - 180_000, {
    model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
    tokens: { input: 30, output: 15, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0.0123,
    agent: "build",
    time: { created: now - 180_000, firstToken: now - 179_200, streamed: now - 176_000, completed: now - 175_900 },
  });

  assistant("msg_ext_old", "ses_ext", now - 10 * 86_400_000, {
    model: { providerID: "anthropic", id: "claude-sonnet-4-5" },
    tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0.5,
    agent: "build",
  });

  // A second step in ses_free with a prompt-cache drop (100 -> 40 read).
  assistant("msg_free_2", "ses_free", now - 20_000, {
    model: { providerID: "opencode", id: "deepseek-v4.1-flash-free", variant: "high" },
    tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 40, write: 0 } },
    cost: 0,
    agent: "build",
    time: { created: now - 20_000, firstToken: now - 19_600, streamed: now - 17_600, completed: now - 17_500 },
  });

  // A child session step (subagent attribution).
  assistant("msg_child", "ses_child", now - 90_000, {
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" },
    tokens: { input: 5, output: 5, reasoning: 0, cache: { read: 10, write: 0 } },
    cost: 0,
    agent: "explore",
    time: { created: now - 90_000, firstToken: now - 89_700, streamed: now - 88_000, completed: now - 87_900 },
  });

  assistant("msg_limit", "ses_free", now - 30_000, {
    model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" },
    cost: 0,
    error: {
      type: "provider.free-limit",
      status: 429,
      retryAfterMs: 3_600_000,
      message: "Free usage limit reached",
    },
  });

  insertMessage.run(
    "msg_prompt",
    "ses_free",
    "user",
    now - 90_000,
    JSON.stringify({ text: "hello" }),
  );
  insertMessage.run(
    "msg_prompt_2",
    "ses_free",
    "user",
    now - 70_000,
    JSON.stringify({ text: "a second, longer prompt for size statistics" }),
  );

  // Shell tool parts: a read-only command, a compound mutation that pushes to
  // main, a clean command on a protected branch, a read-only call in the other
  // repository, and three feature-branch mutations.
  const insertPart = db.prepare(
    "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const toolPart = (sessionId, ordinal, at, name, command) => {
    const payload = {
      type: "tool",
      id: `call_${sessionId}_${ordinal}`,
      name,
      state: { status: "completed", input: { command } },
      time: { created: at, ran: at + 10 },
    };
    insertPart.run(
      `part_${sessionId}_${ordinal}`,
      sessionId,
      ordinal,
      "tool",
      payload.id,
      at,
      at + 10,
      JSON.stringify(payload),
    );
  };
  toolPart("ses_go", 1, now - 100_000, "shell", "git push origin main");
  toolPart("ses_go", 2, now - 95_000, "shell", "git status && git log --oneline -3");
  toolPart("ses_free", 1, now - 80_000, "shell", "git add . && git commit -m 'secret commit text'");
  toolPart("ses_free", 2, now - 75_000, "shell", "git checkout -b feat/main-fix");
  toolPart("ses_ext", 1, now - 70_000, "shell", "git log -5");
  toolPart("ses_go", 3, now - 65_000, "read", "git show HEAD");
  toolPart("ses_free", 3, now - 55_000, "shell", "git branch backup");
  toolPart("ses_free", 4, now - 50_000, "shell", "git stash");

  db.close();
  // A small persisted Console request-log sample. This exercises the
  // server-observed window and per-model breakdown without a cookie.
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      schema: 6,
      since: now - 86_400_000,
      lastSyncAt: now - 60_000,
      lastError: null,
      lastCount: 3,
      serverSeen: true,
      days: {},
      seen: {},
      rows: [
        {
          t: now - 3_600_000,
          tokens: 1_000,
          listValue: 0,
          model: "deepseek-v4.1-flash-free",
        },
        {
          t: now - 7_200_000,
          tokens: 2_000,
          listValue: 0,
          model: "deepseek-v4.1-flash-free",
        },
        {
          t: now - 10_800_000,
          tokens: 3_000,
          listValue: 0,
          model: "big-pickle",
        },
      ],
      events: [],
      exportDays: {},
      exportAt: now,
    }),
  );

  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        port: 0,
        host: "127.0.0.1",
        refreshMs: 5000,
        historyDays: 120,
        chartDays: 30,
        minHitPointsForEstimate: 3,
        console: {
          baseUrl: "https://opencode.ai",
          cookie: "",
          orgId: "",
          trackGo: true,
          syncIntervalMs: 300000,
          maxPages: 30,
        },
      },
      null,
      2,
    ),
  );

  return {
    dir,
    dbPath,
    logPath,
    statePath,
    configPath,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
