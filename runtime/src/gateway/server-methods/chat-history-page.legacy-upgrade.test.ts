import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";

// A legacy chat is upgraded to the current Player One session version when it is
// opened, and its history index is rebuilt at that version, so its assistant
// messages carry the usage ledger derived from the usage each assistant row
// already holds. The transcript and its header are not touched: the entry is
// the version's authority. These tests run the real index against a real
// transcript; only the session store is a map.

const state = vi.hoisted(() => ({
  stored: {} as Record<string, SessionEntry>,
  transcriptPath: "",
  writes: 0,
  /** Holds the store's locked update back, so several opens land before it. */
  gate: Promise.resolve(),
}));

vi.mock("../session-utils.js", () => ({
  // Each read hands out a copy of what the store holds, as a real read does.
  loadSessionEntry: (key: string) => ({
    storePath: "/tmp/legacy-upgrade/sessions.json",
    entry: state.stored[key] ? structuredClone(state.stored[key]) : undefined,
    canonicalKey: key,
  }),
  resolveSessionTranscriptCandidates: () => [state.transcriptPath],
}));

vi.mock("../../config/sessions/store.runtime.js", () => ({
  mutateSessionStoreEntry: async (params: {
    sessionKey: string;
    mutate: (entry: SessionEntry | undefined) => SessionEntry | undefined;
  }) => {
    await state.gate;
    const next = params.mutate(state.stored[params.sessionKey]);
    if (next) {
      state.writes += 1;
      state.stored[params.sessionKey] = next;
    }
    return state.stored[params.sessionKey] ?? null;
  },
}));

const { readHistoryPage } = await import("../chat-history-index.js");
const { readChatHistoryPage } = await import("./chat-history-page.js");

const SESSION = "legacy-session";
const KEY = "agent:main:main";

let tmpDir: string;

type Entry = Record<string, unknown>;
type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };

function msg(id: string, parentId: string | null, role: string, text: string, usage?: Usage): Entry {
  return {
    id,
    parentId,
    type: "message",
    message: {
      role,
      content: [{ type: "text", text }],
      timestamp: "2026-06-01T10:00:00.000Z",
      ...(usage ? { usage } : {}),
    },
  };
}

/** A pre-v1 transcript: its header carries no Player One session version. */
function writeLegacyTranscript(entries: Entry[]): void {
  const header = { type: "session", version: 3, id: SESSION, timestamp: "2026-05-01T10:00:00.000Z" };
  const lines = [header, ...entries].map((entry) => JSON.stringify(entry));
  fs.writeFileSync(state.transcriptPath, `${lines.join("\n")}\n`, "utf8");
}

/** Two epochs: a row without usage, then a compaction that starts a new count. */
function writeLegacyChatWithCompaction(): void {
  writeLegacyTranscript([
    msg("u1", null, "user", "first prompt"),
    msg("a1", "u1", "assistant", "first reply", { input: 100, output: 20, cacheRead: 300, cacheWrite: 40 }),
    msg("u2", "a1", "user", "second prompt"),
    msg("a2", "u2", "assistant", "a reply recorded without usage"),
    msg("u3", "a2", "user", "third prompt"),
    msg("a3", "u3", "assistant", "third reply", { input: 10, output: 5, cacheRead: 20, cacheWrite: 0 }),
    { type: "compaction", id: "compact", parentId: "a3", timestamp: "2026-06-01T10:05:00.000Z", summary: "so far" },
    msg("u4", "compact", "user", "after compaction"),
    msg("a4", "u4", "assistant", "fourth reply", { input: 7, output: 3, cacheRead: 11, cacheWrite: 2 }),
    msg("u5", "a4", "user", "and again"),
    msg("a5", "u5", "assistant", "fifth reply", { input: 1, output: 2, cacheRead: 30, cacheWrite: 4 }),
  ]);
}

const EXPECTED_LEDGERS = [
  { version: 1, epoch: 0, sinceCompaction: { input: 100, output: 20, cacheRead: 300, cacheWrite: 40 } },
  // A row without usage counts as zero: the running count carries through it.
  { version: 1, epoch: 0, sinceCompaction: { input: 100, output: 20, cacheRead: 300, cacheWrite: 40 } },
  { version: 1, epoch: 0, sinceCompaction: { input: 110, output: 25, cacheRead: 320, cacheWrite: 40 } },
  { version: 1, epoch: 1, sinceCompaction: { input: 7, output: 3, cacheRead: 11, cacheWrite: 2 } },
  { version: 1, epoch: 1, sinceCompaction: { input: 8, output: 5, cacheRead: 41, cacheWrite: 6 } },
];

function assistantLedgers(messages: unknown[]): unknown[] {
  return messages
    .filter((message) => (message as { role?: string }).role === "assistant")
    .map((message) => (message as { __playerOne?: { usageLedger?: unknown } }).__playerOne?.usageLedger);
}

function openPage() {
  const result = readChatHistoryPage({ sessionKey: KEY, limit: 100 });
  if (!result.ok) {
    throw new Error(`history page refused: ${result.error.message}`);
  }
  return result.payload;
}

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-upgrade-"));
  setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
  state.transcriptPath = path.join(tmpDir, `${SESSION}.jsonl`);
  state.stored = {};
  state.writes = 0;
  state.gate = Promise.resolve();
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("opening a legacy chat upgrades it to the current Player One session version", () => {
  it("stamps the chat once and rebuilds its index with the usage ledger, epochs included", async () => {
    writeLegacyChatWithCompaction();
    const transcriptBefore = fs.readFileSync(state.transcriptPath, "utf8");
    state.stored[KEY] = { sessionId: SESSION, sessionFile: state.transcriptPath, updatedAt: 1 } as SessionEntry;

    // Before the upgrade the chat was indexed as legacy: no version, no ledger.
    const legacyRead = readHistoryPage(SESSION, state.transcriptPath, { limit: 100, sessionKey: KEY });
    expect(legacyRead).not.toHaveProperty("playerOneSessionVersion");
    expect(assistantLedgers(legacyRead.messages)).toEqual([undefined, undefined, undefined, undefined, undefined]);

    // Opened: this very page is read at v1, from a rebuilt index.
    const opened = openPage();
    expect(opened.playerOneSessionVersion).toBe(1);
    expect(opened.lineage).not.toBe(legacyRead.lineage);
    expect(assistantLedgers(opened.messages)).toEqual(EXPECTED_LEDGERS);

    await vi.waitFor(() => expect(state.stored[KEY].playerOneSessionVersion).toBe(1));
    expect(state.writes).toBe(1);

    // Opened again: the stored entry is v1, the index stays as rebuilt, nothing more is written.
    const reopened = openPage();
    expect(reopened.playerOneSessionVersion).toBe(1);
    expect(reopened.lineage).toBe(opened.lineage);
    expect(assistantLedgers(reopened.messages)).toEqual(EXPECTED_LEDGERS);
    await settle();
    expect(state.writes).toBe(1);

    // The transcript, header included, is not rewritten; the entry is the authority.
    expect(fs.readFileSync(state.transcriptPath, "utf8")).toBe(transcriptBefore);
  });

  it("stamps once when the chat is opened several times before the write lands", async () => {
    writeLegacyChatWithCompaction();
    state.stored[KEY] = { sessionId: SESSION, sessionFile: state.transcriptPath, updatedAt: 1 } as SessionEntry;
    let release!: () => void;
    state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const pages = [openPage(), openPage(), openPage()];
    for (const page of pages) {
      expect(page.playerOneSessionVersion).toBe(1);
      expect(assistantLedgers(page.messages)).toEqual(EXPECTED_LEDGERS);
    }
    // The in-memory stamps agree, so the three reads share one index build.
    expect(new Set(pages.map((page) => page.lineage)).size).toBe(1);
    expect(state.stored[KEY].playerOneSessionVersion).toBeUndefined();

    release();
    await vi.waitFor(() => expect(state.stored[KEY].playerOneSessionVersion).toBe(1));
    await settle();
    expect(state.writes).toBe(1);
  });

  it("leaves a v1 chat untouched", async () => {
    writeLegacyChatWithCompaction();
    const current = {
      sessionId: SESSION,
      sessionFile: state.transcriptPath,
      updatedAt: 1,
      playerOneSessionVersion: 1,
    } as SessionEntry;
    state.stored[KEY] = structuredClone(current);

    const opened = openPage();
    expect(opened.playerOneSessionVersion).toBe(1);
    expect(assistantLedgers(opened.messages)).toEqual(EXPECTED_LEDGERS);

    await settle();
    expect(state.writes).toBe(0);
    expect(state.stored[KEY]).toEqual(current);
  });
});
