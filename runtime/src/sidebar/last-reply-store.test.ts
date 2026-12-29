import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { followChatSessionReset, importChats } from "../chat-catalog/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { ensureSessionLastReplyColumns } from "../player-one-db/session-last-reply-schema.js";
import { evaluateVisibleIndexMessage } from "../sessions/unread-visible-text.js";
import { recordLastReply, refreshLastReply } from "./last-reply-store.js";
import { readLastReplyFromTranscript } from "./last-reply-transcript.js";

const CHAT = "agent:main:aa:chat";
const AT = "2026-11-01T12:00:00.000Z";
let root = "";

const assistant = (text: string, timestamp = Date.parse(AT)) => ({
  type: "message",
  message: { role: "assistant", content: [{ type: "text", text }], provider: "a-provider", timestamp },
});
const toolResult = (bytes: number) => ({
  type: "message",
  message: { role: "toolResult", content: [{ type: "text", text: "x".repeat(bytes) }] },
});

function transcript(...entries: unknown[]): string {
  const file = path.join(root, "chat.jsonl");
  fs.writeFileSync(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return file;
}

function stored() {
  return getPlayerOneDb()
    .prepare("SELECT lastReply, lastReplyAt, updatedAt, unreadAgentCount FROM session_index WHERE sessionKey = ?")
    .get(CHAT);
}

function record(message: unknown): void {
  const visibility = evaluateVisibleIndexMessage({ sessionKey: CHAT, message, hasReadingSurface: () => false });
  recordLastReply({ sessionKey: CHAT, agentId: "main", message, visibility });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "last-reply-"));
  setPlayerOneDbPathForTests(":memory:");
  ensureSessionLastReplyColumns(getPlayerOneDb());
  importChats([{ sessionKey: CHAT, sessionId: "s1", agentId: "main", messageCount: 2, createdAt: AT, updatedAt: AT }]);
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the last-reply columns", () => {
  it("are added once, and a second run changes nothing", () => {
    record(assistant("Kept.").message);
    ensureSessionLastReplyColumns(getPlayerOneDb());
    expect(stored()).toMatchObject({ lastReply: "Kept." });
  });

  it("are cleared when the chat starts over with a new conversation", () => {
    record(assistant("From before.").message);
    const reset = { sessionKey: CHAT, agentId: "main", previousSessionId: "s1", nextSessionId: "s2" };
    expect(followChatSessionReset(reset)).toBe("transitioned");
    expect(stored()).toMatchObject({ lastReply: null, lastReplyAt: null });
  });

  it("are cleared when another chat is imported onto the key, and kept when the same one is saved again", () => {
    record(assistant("From before.").message);
    const row = { sessionKey: CHAT, agentId: "main", messageCount: 2, createdAt: AT, updatedAt: AT };
    importChats([{ ...row, sessionId: "s1", title: "Renamed" }]);
    expect(stored()).toMatchObject({ lastReply: "From before." });
    importChats([{ ...row, sessionId: "s-imported" }]);
    expect(stored()).toMatchObject({ lastReply: null, lastReplyAt: null });
  });

  it("stay when a row is given its first conversation", () => {
    getPlayerOneDb().prepare("UPDATE session_index SET sessionId = '' WHERE sessionKey = ?").run(CHAT);
    record(assistant("Already here.").message);
    getPlayerOneDb().prepare("UPDATE session_index SET sessionId = 's1' WHERE sessionKey = ?").run(CHAT);
    expect(stored()).toMatchObject({ lastReply: "Already here." });
  });
});

describe("recordLastReply", () => {
  it("stores a reply and its time, and touches nothing else on the row", () => {
    record(assistant("**All** set.").message);
    expect(stored()).toEqual({
      lastReply: "All set.",
      lastReplyAt: expect.stringMatching(/^\d{4}-/),
      updatedAt: AT,
      unreadAgentCount: 0,
    });
  });

  it("keeps the last reply when a person writes or the agent stays silent", () => {
    record(assistant("The answer.").message);
    record({ role: "user", content: "thanks" });
    record(assistant("NO_REPLY").message);
    expect(stored()).toMatchObject({ lastReply: "The answer." });
  });
});

describe("readLastReplyFromTranscript", () => {
  const read = (file: string) => readLastReplyFromTranscript({ sessionKey: CHAT, agentId: "main" }, file);

  it("finds the newest readable reply, past people, tools, silence and a torn last line", async () => {
    const file = transcript(
      assistant("Older."),
      assistant("Newest."),
      { type: "message", message: { role: "user", content: "ok" } },
      assistant("NO_REPLY"),
      toolResult(100),
    );
    fs.appendFileSync(file, '{"type":"message","message":{"role":"assistant","content":[{"type":"te');
    expect(await read(file)).toEqual({ line: "Newest.", at: AT });
  });

  it("looks further back when the end is one large tool result, but never past its limit", async () => {
    expect(await read(transcript(assistant("Before it."), toolResult(300_000)))).toMatchObject({ line: "Before it." });
    expect(await read(transcript(assistant("Too far."), toolResult(2_000_000)))).toBeNull();
  });

  it.skipIf(process.platform === "win32")("does not follow a link in the transcript's place", async () => {
    const link = path.join(root, "link.jsonl");
    fs.symlinkSync(transcript(assistant("Elsewhere.")), link);
    await expect(read(link)).rejects.toMatchObject({ code: "ELOOP" });
  });
});

describe("refreshLastReply", () => {
  const refresh = (transcriptPath: string) => refreshLastReply({ sessionKey: CHAT, agentId: "main", transcriptPath });

  it("goes back to the reply that is left after the last one was taken out", async () => {
    record(assistant("Taken out.").message);
    await refresh(transcript(assistant("Still here.")));
    expect(stored()).toMatchObject({ lastReply: "Still here.", lastReplyAt: AT });
  });

  it("clears the line when no reply is left, and when the transcript cannot be read", async () => {
    record(assistant("Taken out.").message);
    await refresh(transcript({ type: "session", id: "s1" }));
    expect(stored()).toMatchObject({ lastReply: null, lastReplyAt: null });

    record(assistant("Taken out too.").message);
    await refresh(path.join(root, "missing.jsonl"));
    expect(stored()).toMatchObject({ lastReply: null, lastReplyAt: null });
  });
});
