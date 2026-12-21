import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import { loadSessionStore, SessionStore } from "../../config/sessions.js";
import { readAlreadyHave, recordHydrated } from "../../search/hydrate/record.runtime.js";
import {
  appendHistoryEntry,
  buildHistoryContext,
  buildHistoryContextFromEntries,
  buildHistoryContextFromMap,
  buildPendingHistoryContextFromMap,
  clearHistoryEntriesIfEnabled,
  HISTORY_CONTEXT_MARKER,
  recordPendingHistoryEntryIfEnabled,
} from "./history.js";
import {
  buildMemoryReminderText,
  DEFAULT_MEMORY_REMINDER_INITIAL_DELAY_MS,
  DEFAULT_MEMORY_REMINDER_REPEAT_INTERVAL_MS,
  DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
  MEMORY_REMINDER_TEXT,
  resolveMemoryReminderDecision,
  resolveMemoryReminderSettings,
} from "./memory-reminder.js";
import { CURRENT_MESSAGE_MARKER } from "./mentions.js";
import { incrementCompactionCount } from "./session-updates.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function seedSessionStore(params: { storePath: string; sessionKey: string; entry: Record<string, unknown> }) {
  await fs.mkdir(path.dirname(params.storePath), { recursive: true });
  await fs.writeFile(params.storePath, JSON.stringify({ [params.sessionKey]: params.entry }, null, 2), "utf-8");
}

async function createCompactionSessionFixture(entry: SessionEntry) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-compact-"));
  tempDirs.push(tmp);
  const storePath = path.join(tmp, "sessions.json");
  const sessionKey = "main";
  const sessionStore: Record<string, SessionEntry> = { [sessionKey]: entry };
  await seedSessionStore({ storePath, sessionKey, entry });
  return { storePath, sessionKey, sessionStore };
}

describe("history helpers", () => {
  function createHistoryMapWithTwoEntries() {
    const historyMap = new Map<string, { sender: string; body: string }[]>();
    historyMap.set("group", [
      { sender: "A", body: "one" },
      { sender: "B", body: "two" },
    ]);
    return historyMap;
  }

  it("returns current message when history is empty", () => {
    const result = buildHistoryContext({
      historyText: "  ",
      currentMessage: "hello",
    });
    expect(result).toBe("hello");
  });

  it("wraps history entries and excludes current by default", () => {
    const result = buildHistoryContextFromEntries({
      entries: [
        { sender: "A", body: "one" },
        { sender: "B", body: "two" },
      ],
      currentMessage: "current",
      formatEntry: (entry) => `${entry.sender}: ${entry.body}`,
    });

    expect(result).toContain(HISTORY_CONTEXT_MARKER);
    expect(result).toContain("A: one");
    expect(result).not.toContain("B: two");
    expect(result).toContain(CURRENT_MESSAGE_MARKER);
    expect(result).toContain("current");
  });

  it("trims history to configured limit", () => {
    const historyMap = new Map<string, { sender: string; body: string }[]>();

    appendHistoryEntry({
      historyMap,
      historyKey: "group",
      limit: 2,
      entry: { sender: "A", body: "one" },
    });
    appendHistoryEntry({
      historyMap,
      historyKey: "group",
      limit: 2,
      entry: { sender: "B", body: "two" },
    });
    appendHistoryEntry({
      historyMap,
      historyKey: "group",
      limit: 2,
      entry: { sender: "C", body: "three" },
    });

    expect(historyMap.get("group")?.map((entry) => entry.body)).toEqual(["two", "three"]);
  });

  it("builds context from map and appends entry", () => {
    const historyMap = createHistoryMapWithTwoEntries();

    const result = buildHistoryContextFromMap({
      historyMap,
      historyKey: "group",
      limit: 3,
      entry: { sender: "C", body: "three" },
      currentMessage: "current",
      formatEntry: (entry) => `${entry.sender}: ${entry.body}`,
    });

    expect(historyMap.get("group")?.map((entry) => entry.body)).toEqual(["one", "two", "three"]);
    expect(result).toContain(HISTORY_CONTEXT_MARKER);
    expect(result).toContain("A: one");
    expect(result).toContain("B: two");
    expect(result).not.toContain("C: three");
  });

  it("builds context from pending map without appending", () => {
    const historyMap = createHistoryMapWithTwoEntries();

    const result = buildPendingHistoryContextFromMap({
      historyMap,
      historyKey: "group",
      limit: 3,
      currentMessage: "current",
      formatEntry: (entry) => `${entry.sender}: ${entry.body}`,
    });

    expect(historyMap.get("group")?.map((entry) => entry.body)).toEqual(["one", "two"]);
    expect(result).toContain(HISTORY_CONTEXT_MARKER);
    expect(result).toContain("A: one");
    expect(result).toContain("B: two");
    expect(result).toContain(CURRENT_MESSAGE_MARKER);
    expect(result).toContain("current");
  });

  it("records pending entries only when enabled", () => {
    const historyMap = new Map<string, { sender: string; body: string }[]>();

    recordPendingHistoryEntryIfEnabled({
      historyMap,
      historyKey: "group",
      limit: 0,
      entry: { sender: "A", body: "one" },
    });
    expect(historyMap.get("group")).toEqual(undefined);

    recordPendingHistoryEntryIfEnabled({
      historyMap,
      historyKey: "group",
      limit: 2,
      entry: null,
    });
    expect(historyMap.get("group")).toEqual(undefined);

    recordPendingHistoryEntryIfEnabled({
      historyMap,
      historyKey: "group",
      limit: 2,
      entry: { sender: "B", body: "two" },
    });
    expect(historyMap.get("group")?.map((entry) => entry.body)).toEqual(["two"]);
  });

  it("clears history entries only when enabled", () => {
    const historyMap = new Map<string, { sender: string; body: string }[]>();
    historyMap.set("group", [
      { sender: "A", body: "one" },
      { sender: "B", body: "two" },
    ]);

    clearHistoryEntriesIfEnabled({ historyMap, historyKey: "group", limit: 0 });
    expect(historyMap.get("group")?.map((entry) => entry.body)).toEqual(["one", "two"]);

    clearHistoryEntriesIfEnabled({ historyMap, historyKey: "group", limit: 2 });
    expect(historyMap.get("group")).toEqual([]);
  });
});

describe("memory reminder", () => {
  const nowMs = 1_000_000;

  it("uses the common reminder marker", () => {
    expect(MEMORY_REMINDER_TEXT).toBe(
      "[system-message] Save any useful durable learning now, then continue the current turn. Remember: this is one of the most important things you do. Remember, or it's lost.",
    );
    expect(buildMemoryReminderText()).toBe(MEMORY_REMINDER_TEXT);
    expect(buildMemoryReminderText([{ label: "arc/small.md", bytes: 4 * 1024 }])).toBe(MEMORY_REMINDER_TEXT);
    expect(buildMemoryReminderText([{ label: "arc/note.md", bytes: 20 * 1024 }])).toBe(
      `${MEMORY_REMINDER_TEXT}\nPinned over 16 KB: arc/note.md (20 KB). If it is yours, trim it in this turn: keep live state, move older material to an archive file beside it, or unpin it and search for it instead. If someone else owns it, tell them.`,
    );
  });

  it("defaults to five completed replies, a five-minute first delay, and 15-minute repeats", () => {
    expect(resolveMemoryReminderSettings()).toEqual({
      initialDelayMs: DEFAULT_MEMORY_REMINDER_INITIAL_DELAY_MS,
      repeatIntervalMs: DEFAULT_MEMORY_REMINDER_REPEAT_INTERVAL_MS,
      replyThreshold: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
    });
    expect(DEFAULT_MEMORY_REMINDER_INITIAL_DELAY_MS).toBe(5 * 60 * 1000);
    expect(DEFAULT_MEMORY_REMINDER_REPEAT_INTERVAL_MS).toBe(15 * 60 * 1000);
    expect(DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD).toBe(5);
  });

  it("schedules the first reminder without injecting it immediately", () => {
    expect(
      resolveMemoryReminderDecision({
        entry: {},
        nowMs,
      }),
    ).toEqual({
      action: "schedule",
      nextAt: nowMs + DEFAULT_MEMORY_REMINDER_INITIAL_DELAY_MS,
    });
  });

  it("does not remind after an idle interval with too few replies", () => {
    expect(
      resolveMemoryReminderDecision({
        entry: {
          memoryReminderNextAt: nowMs,
          memoryReminderReplyCount: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD - 1,
        },
        nowMs,
      }),
    ).toEqual({ action: "none" });
  });

  it("does not remind before the interval even after five replies", () => {
    expect(
      resolveMemoryReminderDecision({
        entry: {
          memoryReminderReplyCount: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
          memoryReminderNextAt: nowMs + DEFAULT_MEMORY_REMINDER_INITIAL_DELAY_MS,
        },
        nowMs,
      }),
    ).toEqual({ action: "none" });
  });

  it("reminds when both the reply and interval gates are met", () => {
    expect(
      resolveMemoryReminderDecision({
        entry: {
          memoryReminderReplyCount: DEFAULT_MEMORY_REMINDER_REPLY_THRESHOLD,
          memoryReminderNextAt: nowMs,
        },
        nowMs,
      }),
    ).toEqual({
      action: "remind",
      nextAt: nowMs + DEFAULT_MEMORY_REMINDER_REPEAT_INTERVAL_MS,
    });
  });
});

describe("incrementCompactionCount", () => {
  it("increments compaction count", async () => {
    const entry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      compactionCount: 2,
    } as SessionEntry;
    const { storePath, sessionKey, sessionStore } = await createCompactionSessionFixture(entry);

    const result = await incrementCompactionCount({
      sessionEntry: entry,
      sessionStore,
      sessionKey,
      storePath,
    });
    expect(result?.count).toBe(3);

    const stored = loadSessionStore(storePath, "test");
    expect(stored[sessionKey].compactionCount).toBe(3);
  });

  it("updates totalTokens when tokensAfter is provided", async () => {
    const entry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      compactionCount: 0,
      totalTokens: 180_000,
      inputTokens: 170_000,
      outputTokens: 10_000,
      lastCallOutputTokens: 2_000,
    } as SessionEntry;
    const { storePath, sessionKey, sessionStore } = await createCompactionSessionFixture(entry);

    await incrementCompactionCount({
      sessionEntry: entry,
      sessionStore,
      sessionKey,
      storePath,
      tokensAfter: 12_000,
    });

    const stored = loadSessionStore(storePath, "test");
    expect(stored[sessionKey].compactionCount).toBe(1);
    expect(stored[sessionKey].totalTokens).toBe(12_000);
    // input/output cleared since we only have the total estimate
    expect(stored[sessionKey].inputTokens).toBeUndefined();
    expect(stored[sessionKey].outputTokens).toBeUndefined();
    expect(stored[sessionKey].lastCallOutputTokens).toBeUndefined();
  });

  it("keeps the final completion after an in-run compaction snapshot", async () => {
    const entry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      compactionCount: 0,
      totalTokens: 180_000,
      outputTokens: 10_000,
      lastCallOutputTokens: 2_000,
    } as SessionEntry;
    const { storePath, sessionKey, sessionStore } = await createCompactionSessionFixture(entry);

    await incrementCompactionCount({
      sessionEntry: entry,
      sessionStore,
      sessionKey,
      storePath,
      tokensAfter: 12_000,
      outputTokensAfterSnapshot: 500,
    });

    const stored = loadSessionStore(storePath, "test");
    expect(stored[sessionKey].totalTokens).toBe(12_000);
    expect(stored[sessionKey].lastCallOutputTokens).toBe(500);
  });

  it("returns merge-aware fields added after the caller captured its map", async () => {
    const entry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      totalTokens: 12_000,
      totalTokensFresh: true,
    } as SessionEntry;
    const { storePath, sessionKey, sessionStore } = await createCompactionSessionFixture(entry);
    loadSessionStore(storePath, "test");
    // Simulate the concurrent tools_load through the partial-update path,
    // which is the path the real writer (loadTools) uses. Since #650 the
    // full-value mutate() path deliberately cannot introduce load-state
    // fields onto an existing live row: the chokepoint auto-preserves the
    // live row's (absent) value, so seeding via mutate() is silently a no-op.
    await SessionStore.update(storePath, sessionKey, async () => ({
      loadedTools: ["context_search"],
    }));

    const result = await incrementCompactionCount({
      sessionEntry: entry,
      sessionStore,
      sessionKey,
      storePath,
      tokensAfter: 4_000,
    });

    expect(result?.entry.loadedTools).toEqual(["context_search"]);
    expect(sessionStore[sessionKey]?.loadedTools).toEqual(["context_search"]);
  });

  it("a compaction makes what a hydrated search recorded read as not had, and the next record replaces it", async () => {
    // The compactor drops skill bodies and note spans from its summary, so the
    // hydration record (search/hydrate/record.ts) is per compaction boundary.
    const entry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      compactionCount: 0,
      loadedTools: ["context_search"],
    } as SessionEntry;
    const { storePath, sessionKey, sessionStore } = await createCompactionSessionFixture(entry);
    const ctx = { agentId: "main", sessionKey };
    await recordHydrated(ctx, { skills: { "skill-a": "d1" }, notes: { "notes/x.md": "h1" } }, { storePath });
    const before = await readAlreadyHave(ctx, { storePath });
    expect(before.skills).toEqual(new Set(["skill-a"]));
    expect(before.notes).toEqual(new Set(["notes/x.md"]));

    const result = await incrementCompactionCount({
      sessionEntry: entry,
      sessionStore,
      sessionKey,
      storePath,
      tokensAfter: 4_000,
    });
    expect(result?.count).toBe(1);

    const after = await readAlreadyHave(ctx, { storePath });
    expect(after.skills.size).toBe(0);
    expect(after.notes.size).toBe(0);
    // The loaded tools are the store's and survive the compaction.
    expect(after.tools).toEqual(new Set(["context_search"]));

    await recordHydrated(ctx, { skills: { "skill-b": "d2" } }, { storePath });
    expect(SessionStore.get(storePath, sessionKey)?.hydrated).toEqual({
      compactionCount: 1,
      skills: { "skill-b": "d2" },
      notes: {},
    });
  });

  it("accepts zero as a known post-compaction snapshot", async () => {
    const entry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      totalTokens: 180_000,
      totalTokensFresh: true,
      inputTokens: 170_000,
      outputTokens: 10_000,
      lastCallOutputTokens: 2_000,
    } as SessionEntry;
    const { storePath, sessionKey, sessionStore } = await createCompactionSessionFixture(entry);

    await incrementCompactionCount({
      sessionEntry: entry,
      sessionStore,
      sessionKey,
      storePath,
      tokensAfter: 0,
    });

    const stored = loadSessionStore(storePath, "test");
    expect(stored[sessionKey].totalTokens).toBe(0);
    expect(stored[sessionKey].totalTokensFresh).toBe(true);
    expect(stored[sessionKey].inputTokens).toBeUndefined();
    expect(stored[sessionKey].lastCallOutputTokens).toBeUndefined();
  });

  it("updates sessionId and sessionFile when compaction rotated transcripts", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-compact-rotate-"));
    tempDirs.push(tmp);
    const storePath = path.join(tmp, "sessions.json");
    const sessionKey = "main";
    const entry = {
      sessionId: "s1",
      sessionFile: path.join(tmp, "s1-topic-456.jsonl"),
      updatedAt: Date.now(),
      compactionCount: 0,
    } as SessionEntry;
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: entry };
    await seedSessionStore({ storePath, sessionKey, entry });

    await incrementCompactionCount({
      sessionEntry: entry,
      sessionStore,
      sessionKey,
      storePath,
      newSessionId: "s2",
    });

    const stored = loadSessionStore(storePath, "test");
    const expectedDir = await fs.realpath(tmp);
    expect(stored[sessionKey].sessionId).toBe("s2");
    expect(stored[sessionKey].sessionFile).toBe(path.join(expectedDir, "s2-topic-456.jsonl"));
  });

  it("preserves fork transcript filenames when compaction rotates transcripts", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-compact-fork-"));
    tempDirs.push(tmp);
    const storePath = path.join(tmp, "sessions.json");
    const sessionKey = "main";
    const entry = {
      sessionId: "s1",
      sessionFile: path.join(tmp, "2026-03-23T12-34-56-789Z_s1.jsonl"),
      updatedAt: Date.now(),
      compactionCount: 0,
    } as SessionEntry;
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: entry };
    await seedSessionStore({ storePath, sessionKey, entry });

    await incrementCompactionCount({
      sessionEntry: entry,
      sessionStore,
      sessionKey,
      storePath,
      newSessionId: "s2",
    });

    const stored = loadSessionStore(storePath, "test");
    const expectedDir = await fs.realpath(tmp);
    expect(stored[sessionKey].sessionId).toBe("s2");
    expect(stored[sessionKey].sessionFile).toBe(path.join(expectedDir, "2026-03-23T12-34-56-789Z_s2.jsonl"));
  });

  it("falls back to the derived transcript path when rewritten absolute sessionFile is unsafe", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-compact-unsafe-"));
    tempDirs.push(tmp);
    const storePath = path.join(tmp, "sessions.json");
    const sessionKey = "main";
    // "Unsafe" means OUTSIDE the sessions directory (a nested subdirectory of it
    // is still contained and is kept as-is), so escape the store dir entirely.
    const unsafePath = path.join(tmp, "..", `${path.basename(tmp)}-outside`, "s1.jsonl");
    const entry = {
      sessionId: "s1",
      sessionFile: unsafePath,
      updatedAt: Date.now(),
      compactionCount: 0,
    } as SessionEntry;
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: entry };
    await seedSessionStore({ storePath, sessionKey, entry });

    await incrementCompactionCount({
      sessionEntry: entry,
      sessionStore,
      sessionKey,
      storePath,
      newSessionId: "s2",
    });

    const stored = loadSessionStore(storePath, "test");
    const expectedDir = await fs.realpath(tmp);
    expect(stored[sessionKey].sessionId).toBe("s2");
    expect(stored[sessionKey].sessionFile).toBe(path.join(expectedDir, "s2.jsonl"));
  });

  it("increments compaction count by an explicit amount", async () => {
    const entry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      compactionCount: 2,
    } as SessionEntry;
    const { storePath, sessionKey, sessionStore } = await createCompactionSessionFixture(entry);

    const result = await incrementCompactionCount({
      sessionEntry: entry,
      sessionStore,
      sessionKey,
      storePath,
      amount: 2,
    });
    expect(result?.count).toBe(4);

    const stored = loadSessionStore(storePath, "test");
    expect(stored[sessionKey].compactionCount).toBe(4);
  });

  it("updates sessionId and sessionFile when newSessionId is provided", async () => {
    const entry = {
      sessionId: "old-session-id",
      sessionFile: "old-session-id.jsonl",
      updatedAt: Date.now(),
      compactionCount: 1,
    } as SessionEntry;
    const { storePath, sessionKey, sessionStore } = await createCompactionSessionFixture(entry);

    await incrementCompactionCount({
      sessionEntry: entry,
      sessionStore,
      sessionKey,
      storePath,
      newSessionId: "new-session-id",
    });

    const stored = loadSessionStore(storePath, "test");
    const expectedSessionDir = await fs.realpath(path.dirname(storePath));
    expect(stored[sessionKey].sessionId).toBe("new-session-id");
    expect(stored[sessionKey].sessionFile).toBe(path.join(expectedSessionDir, "new-session-id.jsonl"));
    expect(stored[sessionKey].compactionCount).toBe(2);
  });

  it("does not update sessionFile when newSessionId matches current sessionId", async () => {
    const entry = {
      sessionId: "same-id",
      sessionFile: "same-id.jsonl",
      updatedAt: Date.now(),
      compactionCount: 0,
    } as SessionEntry;
    const { storePath, sessionKey, sessionStore } = await createCompactionSessionFixture(entry);

    await incrementCompactionCount({
      sessionEntry: entry,
      sessionStore,
      sessionKey,
      storePath,
      newSessionId: "same-id",
    });

    const stored = loadSessionStore(storePath, "test");
    expect(stored[sessionKey].sessionId).toBe("same-id");
    expect(stored[sessionKey].sessionFile).toBe("same-id.jsonl");
    expect(stored[sessionKey].compactionCount).toBe(1);
  });

  it("retains a conservative projection when tokensAfter is not provided", async () => {
    const entry = {
      sessionId: "s1",
      updatedAt: Date.now(),
      compactionCount: 0,
      totalTokens: 180_000,
      totalTokensFresh: true,
      inputTokens: 200_000,
      outputTokens: 10_000,
      lastCallOutputTokens: 2_000,
      cacheRead: 100_000,
      cacheWrite: 5_000,
    } as SessionEntry;
    const { storePath, sessionKey, sessionStore } = await createCompactionSessionFixture(entry);

    await incrementCompactionCount({
      sessionEntry: entry,
      sessionStore,
      sessionKey,
      storePath,
    });

    const stored = loadSessionStore(storePath, "test");
    expect(stored[sessionKey].compactionCount).toBe(1);
    expect(stored[sessionKey].totalTokens).toBeUndefined();
    expect(stored[sessionKey].totalTokensFresh).toBe(false);
    expect(stored[sessionKey].inputTokens).toBe(182_000);
    expect(stored[sessionKey].outputTokens).toBeUndefined();
    expect(stored[sessionKey].lastCallOutputTokens).toBeUndefined();
    expect(stored[sessionKey].cacheRead).toBeUndefined();
    expect(stored[sessionKey].cacheWrite).toBeUndefined();
  });
});
