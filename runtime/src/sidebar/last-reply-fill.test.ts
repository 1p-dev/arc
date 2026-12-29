import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importChats } from "../chat-catalog/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { ensureSessionLastReplyColumns } from "../player-one-db/session-last-reply-schema.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import {
  LAST_REPLY_FILL_CURSOR_META_KEY,
  LAST_REPLY_FILL_DONE_META_KEY,
  runLastReplyFill,
  type TranscriptPathOf,
} from "./last-reply-fill.js";

let root = "";
let opened: string[] = [];

const keyOf = (name: string) => `agent:main:aa:${name}`;
const nameOf = (sessionKey: string) => sessionKey.split(":").at(-1)!;

const transcriptPathOf: TranscriptPathOf = ({ sessionKey }) => {
  opened.push(nameOf(sessionKey));
  return path.join(root, `${nameOf(sessionKey)}.jsonl`);
};

const run = (options: Parameters<typeof runLastReplyFill>[0] = {}) =>
  runLastReplyFill({ transcriptPathOf, batchSize: 1, yieldMs: 0, ...options });

function writeReply(name: string, text: string): void {
  const content = [{ type: "text", text }];
  const message = { role: "assistant", content, provider: "a-provider", timestamp: Date.UTC(2026, 9, 1) };
  fs.writeFileSync(path.join(root, `${name}.jsonl`), `${JSON.stringify({ type: "message", message })}\n`);
}

/** A chat a person last wrote in at `minute`, with one reply in its transcript. */
function chat(name: string, minute: number, options: { written?: boolean } = {}): void {
  const at = new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();
  importChats([
    {
      sessionKey: keyOf(name),
      sessionId: `${name}-id`,
      agentId: "main",
      messageCount: 2,
      unreadAgentCount: 1,
      lastTextAt: at,
      createdAt: at,
      updatedAt: at,
    },
  ]);
  if (options.written !== false) {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
         VALUES ('op-1', ?, ?, ?, 'main')`,
      )
      .run(keyOf(name), at, DEFAULT_PROJECT_ID);
  }
  writeReply(name, `Reply in ${name}`);
}

const row = (name: string) =>
  getPlayerOneDb().prepare("SELECT * FROM session_index WHERE sessionKey = ?").get(keyOf(name)) as Record<
    string,
    unknown
  >;
const meta = (key: string) => getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "last-reply-fill-"));
  opened = [];
  setPlayerOneDbPathForTests(":memory:");
  ensureSessionLastReplyColumns(getPlayerOneDb());
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("runLastReplyFill", () => {
  it("fills the chats people wrote in, newest first, changes nothing else, and runs once", async () => {
    chat("old", 1);
    chat("new", 3);
    chat("middle", 2);
    chat("nobody-wrote", 4, { written: false });
    const before = row("new");

    expect(await run()).toEqual({ status: "done", scanned: 3, filled: 3 });
    expect(opened).toEqual(["new", "middle", "old"]);
    expect(row("new")).toEqual({ ...before, lastReply: "Reply in new", lastReplyAt: "2026-10-01T00:00:00.000Z" });
    expect(row("nobody-wrote").lastReply).toBeNull();
    expect(meta(LAST_REPLY_FILL_DONE_META_KEY)).toBeDefined();
    expect(meta(LAST_REPLY_FILL_CURSOR_META_KEY)).toBeUndefined();

    expect(await run()).toMatchObject({ status: "already-done", scanned: 0 });
    expect(opened).toHaveLength(3);
  });

  it("goes on where it stopped, and also takes a chat written in since", async () => {
    chat("a", 3);
    chat("b", 2);
    chat("c", 1);
    let batches = 0;
    expect(await run({ stopped: () => (batches += 1) > 1 })).toMatchObject({ status: "stopped", scanned: 1 });
    expect(meta(LAST_REPLY_FILL_DONE_META_KEY)).toBeUndefined();

    chat("later", 0);
    getPlayerOneDb()
      .prepare("UPDATE session_operator_last SET last_at = '2999-01-01T00:00:00.000Z' WHERE session_key = ?")
      .run(keyOf("later"));
    expect(await run()).toMatchObject({ status: "done", scanned: 3 });
    expect(opened).toEqual(["a", "later", "b", "c"]);
  });

  it("never replaces what a live reply wrote, before the chat is read or while it is", async () => {
    chat("before", 2);
    chat("during", 1);
    const live = "UPDATE session_index SET lastReply = 'Live', lastReplyAt = ?, updatedAt = ? WHERE sessionKey = ?";
    const now = new Date().toISOString();
    getPlayerOneDb().prepare(live).run(now, now, keyOf("before"));

    await run({
      transcriptPathOf: (ref) => {
        getPlayerOneDb().prepare(live).run(now, now, ref.sessionKey);
        return transcriptPathOf(ref);
      },
    });
    expect(opened).toEqual(["during"]);
    expect([row("before").lastReply, row("during").lastReply]).toEqual(["Live", "Live"]);
  });

  // Each change alone, with `updatedAt` as it was: every guard of the write is needed by itself.
  it.each([
    ["a live reply", "lastReply = 'Live', lastReplyAt = '2026-12-01T00:00:00.000Z'", "Live"],
    ["another conversation", "sessionId = 'another-id'", null],
  ])("keeps %s that came while the chat was read", async (_name, assignment, expected) => {
    chat("one", 1);
    await run({
      transcriptPathOf: (ref) => {
        getPlayerOneDb().prepare(`UPDATE session_index SET ${assignment} WHERE sessionKey = ?`).run(ref.sessionKey);
        return transcriptPathOf(ref);
      },
    });
    expect(opened).toEqual(["one"]);
    expect(row("one").lastReply).toBe(expected);
  });

  it("leaves a chat alone whose messages changed while it was read", async () => {
    chat("edited", 1);
    await run({
      transcriptPathOf: (ref) => {
        getPlayerOneDb()
          .prepare("UPDATE session_index SET updatedAt = '2026-12-01T00:00:00.000Z' WHERE sessionKey = ?")
          .run(ref.sessionKey);
        return transcriptPathOf(ref);
      },
    });
    expect(row("edited").lastReply).toBeNull();
  });

  it("fills a chat that changed after the run began but before it was read", async () => {
    chat("first", 2);
    chat("second", 1);
    await run({
      transcriptPathOf: (ref) => {
        if (ref.sessionKey === keyOf("first")) {
          getPlayerOneDb()
            .prepare("UPDATE session_index SET updatedAt = '2026-12-01T00:00:00.000Z' WHERE sessionKey = ?")
            .run(keyOf("second"));
        }
        return transcriptPathOf(ref);
      },
    });
    expect(row("second").lastReply).toBe("Reply in second");
  });

  it("passes over a chat whose transcript is gone", async () => {
    chat("gone", 2);
    chat("there", 1);
    fs.rmSync(path.join(root, "gone.jsonl"));
    expect(await run()).toEqual({ status: "done", scanned: 2, filled: 1 });
    expect(row("gone").lastReply).toBeNull();
  });
});
