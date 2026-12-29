import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as chatStore from "../../chat-catalog/store.js";
import { clearConfigCache } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { resetKnownCredentialsForTests } from "../../infra/exec-output-redaction.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { chatMutationHandlers } from "./chat-mutations.js";

const CHAT = "agent:main:aa:chat";
const SESSION_ID = "session-id";
const SECRET = "sk-platform-0123456789abcdef"; // secret-scan-ok -- fixture

const events = vi.hoisted(() => ({ lines: [] as unknown[], read: (_key: string): unknown => undefined }));

// The line a client finds that reads the row again on the event.
vi.mock("../../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexUpdated: (key: string) => events.lines.push(events.read(key)),
}));

const failing = vi.hoisted(() => ({ updateChat: false }));

vi.mock("../../chat-catalog/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../chat-catalog/store.js")>();
  return {
    ...actual,
    updateChat: (...args: Parameters<typeof actual.updateChat>) => {
      if (failing.updateChat) {
        throw new Error("database is locked");
      }
      return actual.updateChat(...args);
    },
  };
});

let root = "";

const lineOf = (sessionKey = CHAT) =>
  (
    getPlayerOneDb().prepare("SELECT lastReply FROM session_index WHERE sessionKey = ?").get(sessionKey) as
      | { lastReply: string | null }
      | undefined
  )?.lastReply;

function entry(id: string, parentId: string | null, role: string, text: string) {
  const by = role === "assistant" ? { provider: "test", model: "m" } : {};
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-10-08T10:00:00.000Z",
    message: { role, ...by, content: [{ type: "text", text }], timestamp: 1_791_000_000_000 },
  };
}

async function invoke(method: keyof typeof chatMutationHandlers, params: Record<string, unknown>) {
  let response: { ok: boolean; payload: unknown } | undefined;
  await chatMutationHandlers[method]({
    params,
    respond(ok: boolean, payload?: unknown) {
      response = { ok, payload };
    },
  } as never);
  return response;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "chat-last-reply-"));
  const sessionsDir = join(root, "state", "agents", "main", "sessions");
  const transcript = join(sessionsDir, `${SESSION_ID}.jsonl`);
  mkdirSync(sessionsDir, { recursive: true });
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(root, "state"));
  vi.stubEnv("LLM_PROVIDER_PLAYER_ONE_API_KEY", SECRET);
  clearConfigCache();
  resetKnownCredentialsForTests();
  setSessionsDbPathForTests(join(root, "sessions.db"));
  setPlayerOneDbPathForTests(join(root, "1p.db"));
  const lines = [
    { type: "session", version: 3, id: SESSION_ID, playerOneSessionVersion: 1 },
    entry("e1", null, "user", "one"),
    entry("e2", "e1", "assistant", "First answer"),
    entry("e3", "e2", "user", "two"),
    entry("e4", "e3", "assistant", `The key is ${SECRET}`),
  ];
  writeFileSync(transcript, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  const storePath = join(sessionsDir, "sessions.json");
  await SessionStore.upsert(storePath, CHAT, {
    sessionId: SESSION_ID,
    sessionFile: transcript,
    playerOneSessionVersion: 1,
    updatedAt: Date.now(),
  });
  const at = "2026-10-08T10:00:00.000Z";
  // The session record makes no row in the catalogue, and an update of a missing row changes nothing.
  chatStore.importChats([
    { sessionKey: CHAT, sessionId: SESSION_ID, agentId: "main", messageCount: 4, createdAt: at, updatedAt: at },
  ]);
  getPlayerOneDb()
    .prepare("UPDATE session_index SET lastReply = ?, lastReplyAt = ? WHERE sessionKey = ?")
    .run(`The key is ${SECRET}`, at, CHAT);
  // What every case starts from: without it, none of them would say anything about the words that go.
  expect(lineOf()).toBe(`The key is ${SECRET}`);
  events.lines = [];
  events.read = lineOf;
});

afterEach(() => {
  failing.updateChat = false;
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  vi.unstubAllEnvs();
  resetKnownCredentialsForTests();
  clearConfigCache();
  rmSync(root, { recursive: true, force: true });
});

const EDITS = [
  ["chat.deleteMessage", { transcriptSeqs: [4] }, "First answer"],
  ["chat.redactCredentials", { apply: true }, "The key is [REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]"],
  ["chat.rewind", { transcriptSeq: 2 }, "First answer"],
  ["chat.rewind", { transcriptSeq: 0 }, null],
] as const;

describe("a chat's last reply after its transcript is rewritten", () => {
  it.each(EDITS)("%s %o gives the row the line that is left, before the event", async (method, params, line) => {
    expect(await invoke(method, { sessionKey: CHAT, ...params })).toMatchObject({ ok: true });
    expect(lineOf()).toBe(line);
    expect(events.lines).toEqual([line]);
  });

  it.each(EDITS)("%s %o does both when a step after the rewrite fails", async (method, params, line) => {
    failing.updateChat = true;
    expect(await invoke(method, { sessionKey: CHAT, ...params })).toMatchObject({ ok: false });
    expect(lineOf()).toBe(line);
    expect(events.lines).toEqual([line]);
  });

  it("gives a fork the last reply of the part it copied, and leaves the source's", async () => {
    const answer = await invoke("chat.fork", { sourceSessionKey: CHAT, transcriptSeq: 2 });
    expect(answer).toMatchObject({ ok: true });
    const sessionKey = (answer?.payload as { sessionKey: string } | undefined)?.sessionKey;
    expect(lineOf(sessionKey)).toBe("First answer");
    expect(events.lines.at(-1)).toBe("First answer");
    expect(lineOf()).toBe(`The key is ${SECRET}`);
  });
});
