import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importChats } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { SESSION_LIST_ROW_SCHEMA_VERSION } from "../player-one-db/schema.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { evaluateVisibleIndexMessage } from "../sessions/unread-visible-text.js";
import { readSidebarChat } from "./chat-row.js";
import {
  LAST_REPLY_FILL_CURSOR_META_KEY,
  LAST_REPLY_FILL_DONE_META_KEY,
  runLastReplyFill,
  SKIP_LAST_REPLY_FILL_ENV,
  startLastReplyFill,
  stopLastReplyFill,
} from "./last-reply-fill.js";
import { recordLastReply } from "./last-reply-store.js";
import { OPERATOR_BACKFILL_DONE_META_KEY } from "./operator-participation-backfill.js";
import { listSidebarChats } from "./store.js";

const AT = "2026-11-01T12:00:00.000Z";
const LATER_AT = "2026-11-01T12:05:00.000Z";
const OPERATOR = "op-1";

let root = "";
let dbPath = "";
let sessionsDir = "";
let storePath = "";

const keyOf = (name: string) => `agent:main:aa:${name}`;
const transcriptOf = (name: string) => path.join(sessionsDir, `${name}-id.jsonl`);

type TranscriptEntry = { role: "user" | "assistant"; text: string; timestamp?: number };

function writeTranscript(name: string, entries: readonly TranscriptEntry[]): void {
  const header = { type: "session", version: 3, id: `${name}-id`, playerOneSessionVersion: 1 };
  const lines = [
    header,
    ...entries.map((item, idx) => ({
      type: "message",
      id: `e${idx + 1}`,
      parentId: idx === 0 ? null : `e${idx}`,
      timestamp: new Date(item.timestamp ?? Date.UTC(2026, 9, 1, 0, idx)).toISOString(),
      message: {
        role: item.role,
        ...(item.role === "assistant" ? { provider: "a-provider", model: "a-model" } : {}),
        content: [{ type: "text", text: item.text }],
        timestamp: item.timestamp ?? Date.UTC(2026, 9, 1, 0, idx),
      },
    })),
  ];
  fs.writeFileSync(transcriptOf(name), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

async function seedChat(
  name: string,
  minute: number,
  entries: readonly TranscriptEntry[],
  options: { written?: boolean; pinned?: boolean; picture?: { kind: string; value: string } } = {},
): Promise<string> {
  const sessionKey = keyOf(name);
  const at = new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();
  writeTranscript(name, entries);
  await SessionStore.upsert(storePath, sessionKey, {
    sessionId: `${name}-id`,
    sessionFile: transcriptOf(name),
    playerOneSessionVersion: 1,
    updatedAt: Date.parse(at),
  });
  importChats([
    {
      sessionKey,
      sessionId: `${name}-id`,
      agentId: "main",
      title: name,
      isPinned: options.pinned,
      messageCount: entries.length,
      unreadAgentCount: 1,
      lastText: entries.at(-1)?.text ?? null,
      lastTextAt: at,
      createdAt: at,
      updatedAt: at,
    },
  ]);
  if (options.picture) {
    getPlayerOneDb()
      .prepare("UPDATE session_index SET avatarKind = ?, avatarValue = ? WHERE sessionKey = ?")
      .run(options.picture.kind, options.picture.value, sessionKey);
  }
  if (options.written !== false) {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
         VALUES (?, ?, ?, ?, 'main')`,
      )
      .run(OPERATOR, sessionKey, at, DEFAULT_PROJECT_ID);
  }
  return sessionKey;
}

function setMeta(key: string, value: string): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value);
}

const metaValue = (key: string): string | undefined =>
  (
    getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key) as
      | { value?: string }
      | undefined
  )?.value;

/**
 * Simulate stepping back to an older build on the same `1p.db` file:
 * the older build leaves the additive `lastReply` columns untouched and
 * writes its own `schema_version` in `player_one_meta`.
 */
function runOnOlderVersion(olderVersion: number, work: (db: DatabaseSync) => void): void {
  closePlayerOneDb();
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      `INSERT INTO player_one_meta (key, value) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(String(olderVersion));
    work(db);
  } finally {
    db.close();
  }
}

function listedReplies(): Map<string, string | null> {
  const { sessions } = listSidebarChats({
    projectId: DEFAULT_PROJECT_ID,
    folder: null,
    includePinned: true,
    limit: 50,
  });
  return new Map(sessions.map((row) => [row.sessionKey, row.lastReply]));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "last-reply-step-back-"));
  const stateDir = path.join(root, "state");
  sessionsDir = path.join(stateDir, "agents", "main", "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  storePath = path.join(sessionsDir, "sessions.json");
  dbPath = path.join(stateDir, "1p.db");
  vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
  clearConfigCache();
  setSessionsDbPathForTests(path.join(root, "sessions.db"));
  setPlayerOneDbPathForTests(dbPath);
  getPlayerOneDb();
  setMeta(OPERATOR_BACKFILL_DONE_META_KEY, AT);
});

afterEach(() => {
  stopLastReplyFill();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  vi.unstubAllEnvs();
  clearConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("last replies after a step back to an older version", () => {
  it("clears stale, deleted, and redacted replies after a step back to 83 and refills them automatically", async () => {
    const replied = await seedChat(
      "replied",
      5,
      [
        { role: "user", text: "question" },
        { role: "assistant", text: "Old reply from 84" },
      ],
      { pinned: true, picture: { kind: "icon", value: "lucide:zap" } },
    );
    const deletedOne = await seedChat("deleted-one", 4, [
      { role: "user", text: "first" },
      { role: "assistant", text: "Earlier safe reply" },
      { role: "user", text: "second" },
      { role: "assistant", text: "Deleted words from 84" },
    ]);
    const deletedAll = await seedChat("deleted-all", 3, [
      { role: "user", text: "prompt" },
      { role: "assistant", text: "Only reply deleted on 83" },
    ]);
    const redacted = await seedChat("redacted", 2, [
      { role: "user", text: "check" },
      { role: "assistant", text: "Sensitive phrase alpha-999" },
    ]);
    const unwritten = await seedChat(
      "unwritten",
      1,
      [
        { role: "user", text: "auto" },
        { role: "assistant", text: "Live reply deleted on 83" },
      ],
      { written: false },
    );

    expect(await runLastReplyFill({ batchSize: 2, yieldMs: 0 })).toEqual({ status: "done", scanned: 4, filled: 4 });
    getPlayerOneDb()
      .prepare("UPDATE session_index SET lastReply = ?, lastReplyAt = ? WHERE sessionKey = ?")
      .run("Live reply deleted on 83", AT, unwritten);

    expect(listedReplies().get(replied)).toBe("Old reply from 84");
    expect(listedReplies().get(deletedOne)).toBe("Deleted words from 84");
    expect(listedReplies().get(deletedAll)).toBe("Only reply deleted on 83");
    expect(listedReplies().get(redacted)).toBe("Sensitive phrase alpha-999");
    expect(listedReplies().get(unwritten)).toBe("Live reply deleted on 83");
    expect(metaValue(LAST_REPLY_FILL_DONE_META_KEY)).toBeDefined();

    // Step back to 83 and change transcripts there without updating `lastReply`.
    runOnOlderVersion(SESSION_LIST_ROW_SCHEMA_VERSION - 1, (db) => {
      writeTranscript("replied", [
        { role: "user", text: "question" },
        { role: "assistant", text: "Old reply from 84", timestamp: Date.UTC(2026, 9, 1, 0, 1) },
        { role: "user", text: "follow-up", timestamp: Date.UTC(2026, 9, 1, 0, 2) },
        { role: "assistant", text: "New reply written on 83", timestamp: Date.UTC(2026, 9, 1, 0, 3) },
      ]);
      db.prepare("UPDATE session_index SET lastText = ?, messageCount = 4, updatedAt = ? WHERE sessionKey = ?").run(
        "New reply written on 83",
        LATER_AT,
        replied,
      );

      writeTranscript("deleted-one", [
        { role: "user", text: "first" },
        { role: "assistant", text: "Earlier safe reply", timestamp: Date.UTC(2026, 9, 1, 0, 1) },
        { role: "user", text: "second", timestamp: Date.UTC(2026, 9, 1, 0, 2) },
      ]);
      db.prepare(
        "UPDATE session_index SET lastText = 'second', messageCount = 3, updatedAt = ? WHERE sessionKey = ?",
      ).run(LATER_AT, deletedOne);

      writeTranscript("deleted-all", [{ role: "user", text: "prompt" }]);
      db.prepare(
        "UPDATE session_index SET lastText = 'prompt', messageCount = 1, updatedAt = ? WHERE sessionKey = ?",
      ).run(LATER_AT, deletedAll);

      writeTranscript("redacted", [
        { role: "user", text: "check" },
        { role: "assistant", text: "Sensitive phrase [REDACTED:DEMO_TOKEN]", timestamp: Date.UTC(2026, 9, 1, 0, 1) },
      ]);
      db.prepare(
        "UPDATE session_index SET lastText = 'Sensitive phrase [REDACTED:DEMO_TOKEN]', updatedAt = ? WHERE sessionKey = ?",
      ).run(LATER_AT, redacted);

      writeTranscript("unwritten", [{ role: "user", text: "auto" }]);
      db.prepare(
        "UPDATE session_index SET lastText = 'auto', messageCount = 1, updatedAt = ? WHERE sessionKey = ?",
      ).run(LATER_AT, unwritten);
    });

    // Reopen on today's code: stale/deleted/unredacted words must already be gone before the fill runs.
    getPlayerOneDb();
    const afterOpen = listedReplies();
    for (const key of [replied, deletedOne, deletedAll, redacted, unwritten]) {
      expect(afterOpen.get(key), key).toBeNull();
      expect(readSidebarChat({ sessionKey: key })?.lastReply, key).toBeNull();
      expect(readSidebarChat({ sessionKey: key })?.lastReplyAt, key).toBeNull();
    }
    expect(metaValue(LAST_REPLY_FILL_DONE_META_KEY)).toBeUndefined();
    expect(metaValue(LAST_REPLY_FILL_CURSOR_META_KEY)).toBeUndefined();

    // The background fill starts on boot and refills every participated chat from its current transcript.
    startLastReplyFill();
    await vi.waitFor(() => expect(metaValue(LAST_REPLY_FILL_DONE_META_KEY)).toBeDefined());

    const afterFill = listedReplies();
    expect(afterFill.get(replied)).toBe("New reply written on 83");
    expect(afterFill.get(deletedOne)).toBe("Earlier safe reply");
    expect(afterFill.get(deletedAll)).toBeNull();
    expect(afterFill.get(redacted)).toBe("Sensitive phrase [REDACTED:DEMO_TOKEN]");
    expect(afterFill.get(unwritten)).toBeNull();

    expect(readSidebarChat({ sessionKey: replied })).toMatchObject({
      lastReply: "New reply written on 83",
      isPinned: true,
      unreadAgentCount: 1,
      avatarKind: "icon",
      avatarValue: "lucide:zap",
    });
  });

  it("drops a mid-fill cursor and refills from the top after a step back to an even older version", async () => {
    const newer = await seedChat("newer", 2, [
      { role: "user", text: "hi" },
      { role: "assistant", text: "Old newer reply" },
    ]);
    const older = await seedChat("older", 1, [
      { role: "user", text: "hi" },
      { role: "assistant", text: "Older reply" },
    ]);

    // Stop after the first chat so only the cursor is stored, not the done marker.
    let batches = 0;
    expect(await runLastReplyFill({ batchSize: 1, yieldMs: 0, stopped: () => (batches += 1) > 1 })).toEqual({
      status: "stopped",
      scanned: 1,
      filled: 1,
    });
    expect(readSidebarChat({ sessionKey: newer })?.lastReply).toBe("Old newer reply");
    expect(metaValue(LAST_REPLY_FILL_DONE_META_KEY)).toBeUndefined();
    expect(metaValue(LAST_REPLY_FILL_CURSOR_META_KEY)).toBeDefined();

    runOnOlderVersion(SESSION_LIST_ROW_SCHEMA_VERSION - 4, (db) => {
      writeTranscript("newer", [
        { role: "user", text: "hi" },
        { role: "assistant", text: "Updated newer reply", timestamp: Date.UTC(2026, 9, 1, 0, 5) },
      ]);
      db.prepare("UPDATE session_index SET lastText = 'Updated newer reply', updatedAt = ? WHERE sessionKey = ?").run(
        LATER_AT,
        newer,
      );
    });

    getPlayerOneDb();
    expect(readSidebarChat({ sessionKey: newer })?.lastReply).toBeNull();
    expect(metaValue(LAST_REPLY_FILL_CURSOR_META_KEY)).toBeUndefined();

    expect(await runLastReplyFill({ batchSize: 1, yieldMs: 0 })).toEqual({ status: "done", scanned: 2, filled: 2 });
    expect(readSidebarChat({ sessionKey: newer })?.lastReply).toBe("Updated newer reply");
    expect(readSidebarChat({ sessionKey: older })?.lastReply).toBe("Older reply");
  });

  it("keeps stored replies and does not re-run the fill on a normal restart at 84", async () => {
    const steady = await seedChat("steady", 1, [
      { role: "user", text: "hi" },
      { role: "assistant", text: "Kept across restart" },
    ]);
    expect(await runLastReplyFill({ batchSize: 1, yieldMs: 0 })).toEqual({ status: "done", scanned: 1, filled: 1 });
    expect(readSidebarChat({ sessionKey: steady })?.lastReply).toBe("Kept across restart");

    // Remove the transcript so only keeping the stored row can preserve the text.
    fs.rmSync(transcriptOf("steady"));
    closePlayerOneDb();
    getPlayerOneDb();

    const opened: string[] = [];
    expect(
      await runLastReplyFill({
        batchSize: 1,
        yieldMs: 0,
        transcriptPathOf: ({ sessionKey }) => {
          opened.push(sessionKey);
          return transcriptOf("steady");
        },
      }),
    ).toEqual({ status: "already-done", scanned: 0, filled: 0 });
    expect(opened).toEqual([]);
    expect(readSidebarChat({ sessionKey: steady })?.lastReply).toBe("Kept across restart");
  });

  it("preserves partial progress and resumes when a post-step-back boot stops midway through the fill", async () => {
    const a = await seedChat("a", 3, [
      { role: "user", text: "u" },
      { role: "assistant", text: "Old A" },
    ]);
    const b = await seedChat("b", 2, [
      { role: "user", text: "u" },
      { role: "assistant", text: "Old B" },
    ]);
    const c = await seedChat("c", 1, [
      { role: "user", text: "u" },
      { role: "assistant", text: "Old C" },
    ]);
    expect(await runLastReplyFill({ batchSize: 3, yieldMs: 0 })).toEqual({ status: "done", scanned: 3, filled: 3 });

    runOnOlderVersion(SESSION_LIST_ROW_SCHEMA_VERSION - 1, () => {
      writeTranscript("a", [
        { role: "user", text: "u" },
        { role: "assistant", text: "Fresh A" },
      ]);
      writeTranscript("b", [
        { role: "user", text: "u" },
        { role: "assistant", text: "Fresh B" },
      ]);
      writeTranscript("c", [
        { role: "user", text: "u" },
        { role: "assistant", text: "Fresh C" },
      ]);
    });

    getPlayerOneDb();
    let batches = 0;
    expect(await runLastReplyFill({ batchSize: 1, yieldMs: 0, stopped: () => (batches += 1) > 1 })).toEqual({
      status: "stopped",
      scanned: 1,
      filled: 1,
    });
    expect(readSidebarChat({ sessionKey: a })?.lastReply).toBe("Fresh A");
    expect(readSidebarChat({ sessionKey: b })?.lastReply).toBeNull();
    expect(readSidebarChat({ sessionKey: c })?.lastReply).toBeNull();
    expect(metaValue(LAST_REPLY_FILL_CURSOR_META_KEY)).toBeDefined();

    // Restart mid-fill: schema is already at 84, so A and the cursor stay, and the resumed fill reads only B and C.
    closePlayerOneDb();
    getPlayerOneDb();
    expect(readSidebarChat({ sessionKey: a })?.lastReply).toBe("Fresh A");
    expect(metaValue(LAST_REPLY_FILL_CURSOR_META_KEY)).toBeDefined();

    const reopened: string[] = [];
    expect(
      await runLastReplyFill({
        batchSize: 1,
        yieldMs: 0,
        transcriptPathOf: ({ sessionKey }) => {
          reopened.push(sessionKey);
          return transcriptOf(sessionKey.split(":").at(-1)!);
        },
      }),
    ).toEqual({ status: "done", scanned: 2, filled: 2 });
    expect(reopened).toEqual([b, c]);
    expect(readSidebarChat({ sessionKey: a })?.lastReply).toBe("Fresh A");
    expect(readSidebarChat({ sessionKey: b })?.lastReply).toBe("Fresh B");
    expect(readSidebarChat({ sessionKey: c })?.lastReply).toBe("Fresh C");
    expect(metaValue(LAST_REPLY_FILL_DONE_META_KEY)).toBeDefined();
  });

  it("clears old words even with PLAYER_ONE_SKIP_LAST_REPLY_FILL=1, showing none until the next live reply", async () => {
    const chatKey = await seedChat("skipped", 1, [
      { role: "user", text: "u" },
      { role: "assistant", text: "Old words before step back" },
    ]);
    expect(await runLastReplyFill({ batchSize: 1, yieldMs: 0 })).toEqual({ status: "done", scanned: 1, filled: 1 });
    expect(readSidebarChat({ sessionKey: chatKey })?.lastReply).toBe("Old words before step back");

    runOnOlderVersion(SESSION_LIST_ROW_SCHEMA_VERSION - 1, () => {
      writeTranscript("skipped", [
        { role: "user", text: "u" },
        { role: "assistant", text: "Reply written on 83" },
      ]);
    });

    vi.stubEnv(SKIP_LAST_REPLY_FILL_ENV, "1");
    getPlayerOneDb();
    startLastReplyFill();

    expect(listedReplies().get(chatKey)).toBeNull();
    expect(readSidebarChat({ sessionKey: chatKey })?.lastReply).toBeNull();
    expect(readSidebarChat({ sessionKey: chatKey })?.lastReplyAt).toBeNull();
    expect(metaValue(LAST_REPLY_FILL_DONE_META_KEY)).toBeUndefined();

    const liveMessage = {
      role: "assistant",
      provider: "a-provider",
      model: "a-model",
      content: [{ type: "text", text: "Next live reply" }],
    };
    const visibility = evaluateVisibleIndexMessage({
      sessionKey: chatKey,
      message: liveMessage,
      hasReadingSurface: () => false,
    });
    recordLastReply({
      sessionKey: chatKey,
      agentId: "main",
      message: liveMessage,
      visibility,
    });

    expect(listedReplies().get(chatKey)).toBe("Next live reply");
    expect(readSidebarChat({ sessionKey: chatKey })?.lastReply).toBe("Next live reply");
  });
});
