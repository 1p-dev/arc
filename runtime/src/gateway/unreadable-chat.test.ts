/**
 * A chat whose stored row could not be read is not a new chat: the message is refused, and the row keeps the id that
 * leads to its messages. The session store is real, in a temp state directory; only its reads are made to fail.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({
  /** Lookups of a chat's row so far. */
  count: 0,
  /** Which of them fail: from the first to the last, counted from 1. */
  failFrom: Number.POSITIVE_INFINITY,
  failTo: Number.POSITIVE_INFINITY,
  /** The read a bounded write starts from fails too. */
  writeReadFails: false,
  /** Only the read of a chat's other spellings fails, which comes before that one. */
  spellingsReadFails: false,
}));
const agentRuns = vi.hoisted(() => vi.fn());
/** What happens between the message's own look at the chat and its write. */
const beforeWrite = vi.hoisted(() => ({ run: undefined as (() => Promise<void>) | undefined }));

vi.mock("../config/sessions/sessions-db.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions/sessions-db.js")>();
  return {
    ...actual,
    dbReadEntry: (...args: Parameters<typeof actual.dbReadEntry>) => {
      reads.count += 1;
      if (reads.count >= reads.failFrom && reads.count <= reads.failTo) {
        throw new Error("disk I/O error");
      }
      return actual.dbReadEntry(...args);
    },
    dbReadEntryStrict: (...args: Parameters<typeof actual.dbReadEntryStrict>) =>
      reads.count >= reads.failFrom && reads.count < reads.failTo
        ? { state: "unavailable" as const }
        : actual.dbReadEntryStrict(...args),
    dbReadEntriesByKeysCaseInsensitive: (...args: Parameters<typeof actual.dbReadEntriesByKeysCaseInsensitive>) => {
      const spellings = reads.spellingsReadFails;
      reads.spellingsReadFails = false;
      if (reads.writeReadFails || spellings) {
        throw new Error("disk I/O error");
      }
      return actual.dbReadEntriesByKeysCaseInsensitive(...args);
    },
  };
});
vi.mock("../config/sessions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions.js")>();
  return {
    ...actual,
    updateSessionStoreKeys: async (params: Parameters<typeof actual.updateSessionStoreKeys>[0]) => {
      const run = params.caller === "gateway:agent-send" ? beforeWrite.run : undefined;
      beforeWrite.run = undefined;
      await run?.();
      return await actual.updateSessionStoreKeys(params);
    },
  };
});
vi.mock("../commands/agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/agent.js")>()),
  agentCommand: agentRuns,
  agentCommandFromIngress: agentRuns,
}));

import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  loadConfig,
  setRuntimeConfigSnapshot,
} from "../config/config.js";
import { SessionStore, updateSessionStoreKeys } from "../config/sessions.js";
import { SessionRowUnreadableError } from "../config/sessions/damaged-row.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { ensureAppendableSession } from "../sessions/chat-append-session.js";
import { chatRowNotRead } from "./damaged-chat-refusal.js";
import { handleGatewayRequest } from "./server-methods.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

const CHAT = "agent:main:aa:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f80";
const NEW_CHAT = "agent:main:aa:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f81";
const page = {
  connId: "page",
  connect: {
    role: "operator",
    scopes: ["operator.admin"],
    client: { id: "player-one-control-ui", mode: "webchat" },
  },
};
const notRead = {
  code: "UNAVAILABLE",
  retryable: true,
  message: expect.stringContaining("Please send it again"),
  details: { reason: "chat_not_read" },
};

/** From now on, the lookups `from` to `to` fail. */
function failLookups(from: number, to = Number.POSITIVE_INFINITY): void {
  reads.count = 0;
  reads.failFrom = from;
  reads.failTo = to;
}
function readAll(): void {
  failLookups(Number.POSITIVE_INFINITY);
  reads.writeReadFails = false;
  reads.spellingsReadFails = false;
}

let root = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  readAll();
  beforeWrite.run = undefined;
  agentRuns.mockReset();
  agentRuns.mockResolvedValue({ payloads: [], meta: {} });
  root = fs.mkdtempSync(path.join(os.tmpdir(), "unreadable-chat-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = root;
  setSessionsDbPathForTests(path.join(root, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(root, "1p.db"));
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
  clearConfigCache();
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

/** The row as it is on disk, read past the store and its failing reads. */
function storedRow(sessionKey: string): string | undefined {
  const { DatabaseSync } = requireNodeSqlite();
  const database = new DatabaseSync(path.join(root, "sessions.db"), { readOnly: true });
  const row = database.prepare("SELECT data_json FROM sessions WHERE session_key = ?").get(sessionKey) as
    | { data_json: string }
    | undefined;
  database.close();
  return row?.data_json;
}
const storedId = (sessionKey: string) => JSON.parse(storedRow(sessionKey) ?? "{}").sessionId as string | undefined;

const messages = () => fs.readFileSync(messageFile, "utf8");
let messageFile = "";

async function chatWithHistory(): Promise<string> {
  const { sessionId, filePath } = await ensureAppendableSession(CHAT);
  messageFile = filePath;
  const { storePath } = loadSessionEntry(CHAT);
  // A chat that has run, with a pool and a model the operator picked.
  await SessionStore.update(storePath, CHAT, async () => ({
    poolId: "client-b",
    poolAssignedBy: "operator",
    modelOverride: "gpt-5.5",
    providerOverride: "openai",
    label: "the chat's name",
    thinkingLevel: "high",
    startedAt: 1,
  }));
  return sessionId;
}

async function send(chat: string | { agentId: string }, idempotencyKey: string) {
  const named = typeof chat === "string" ? { sessionKey: chat } : chat;
  return await request("agent", { ...named, message: "hello", idempotencyKey }, idempotencyKey);
}

async function request(method: string, params: Record<string, unknown>, id: string) {
  const respond = vi.fn();
  const context = {
    dedupe: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatDeltaLastBroadcastLen: new Map(),
    chatAbortedRuns: new Map(),
    agentRunSeq: new Map(),
    addChatRun: vi.fn(),
    removeChatRun: vi.fn(),
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    logGateway: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
    loadGatewayModelCatalog: async () => [],
    getSessionEventSubscriberConnIds: () => new Set(),
    broadcastToConnIds: vi.fn(),
  };
  // Through the gateway's own door, which writes other refused messages into the chat.
  await handleGatewayRequest({
    req: { type: "req", id, method, params },
    respond,
    client: page,
    context,
    isWebchatConnect: () => true,
  } as unknown as Parameters<typeof handleGatewayRequest>[0]);
  const [ok, , error] = respond.mock.calls[0] ?? [];
  return { ok, error, warnings: context.logGateway.warn.mock.calls.map(([line]) => String(line)) };
}

describe("a message to a chat whose record can't be read", () => {
  it("is refused when no lookup works, and nothing runs or changes", async () => {
    await chatWithHistory();
    const before = storedRow(CHAT);
    const written = messages();
    failLookups(1);

    const answer = await send(CHAT, "m1");

    expect(answer.ok).toBe(false);
    expect(answer.error).toMatchObject(notRead);
    expect(storedRow(CHAT)).toBe(before);
    expect(messages()).toBe(written);
    expect(agentRuns).not.toHaveBeenCalled();
  });

  it.each([
    // The door's own look, the harness start's and the one the session id comes from.
    ["only that lookup fails", (n: number) => failLookups(n, n), 3],
    ["every lookup from there on fails", (n: number) => failLookups(n), 4],
    // Before the repair, the lookup the session id comes from and this read replaced the whole row, and hid the chat.
    [
      "that lookup and the read before the write fail",
      (n: number) => {
        failLookups(n, n);
        reads.writeReadFails = true;
      },
      5,
    ],
  ])("keeps its messages and settings whichever lookup fails first, when %s", async (_what, fail, atLeast) => {
    const sessionId = await chatWithHistory();
    readAll();
    expect((await send(CHAT, "all-read")).ok).toBe(true);
    const lookups = reads.count;
    expect(lookups).toBeGreaterThan(2);
    const refused: number[] = [];

    for (let n = 1; n <= lookups; n += 1) {
      agentRuns.mockClear();
      const before = storedRow(CHAT);
      const written = messages();
      fail(n);
      const answer = await send(CHAT, `m${n}`);
      readAll();

      const row = JSON.parse(storedRow(CHAT) ?? "{}") as Record<string, unknown>;
      expect({ n, ...row }).toMatchObject({
        n,
        sessionId,
        poolId: "client-b",
        modelOverride: "gpt-5.5",
        label: "the chat's name",
        thinkingLevel: "high",
      });
      if (answer.ok !== true) {
        expect(storedRow(CHAT)).toBe(before);
        expect(agentRuns).not.toHaveBeenCalled();
        expect(answer.error.message).toEqual(expect.any(String));
      }
      if (answer.error?.details?.reason === "chat_not_read") {
        expect(answer.error).toMatchObject(notRead);
        expect(messages()).toBe(written);
        refused.push(n);
      }
    }
    expect(refused.length).toBeGreaterThanOrEqual(atLeast);
  });

  it.each([
    ["a chat that has run", 1],
    ["one whose record says nothing of a run", undefined],
  ])("keeps the id of %s and has no file name in its record", async (_what, startedAt) => {
    // As a chat is right after it was linked to its messages again, or brought back from the Trash.
    const sessionId = await chatWithHistory();
    const { storePath } = loadSessionEntry(CHAT);
    await SessionStore.update(storePath, CHAT, async () => ({ sessionFile: undefined, startedAt }));
    const files = fs.readdirSync(path.dirname(messageFile));
    readAll();
    expect((await send(CHAT, "all-read")).ok).toBe(true);
    const lookups = reads.count;
    const refused: number[] = [];

    for (let n = 1; n <= lookups; n += 1) {
      agentRuns.mockClear();
      failLookups(n, n);
      const answer = await send(CHAT, `m${n}`);
      readAll();
      expect({ n, id: storedId(CHAT) }).toEqual({ n, id: sessionId });
      expect(fs.readdirSync(path.dirname(messageFile))).toEqual(files);
      if (answer.ok === true) {
        expect(agentRuns.mock.calls[0]?.[0]).toMatchObject({ sessionId });
      } else {
        expect(answer.error).toMatchObject(notRead);
        expect(agentRuns).not.toHaveBeenCalled();
        refused.push(n);
      }
    }
    // The one the session id comes from is among them.
    expect(refused.length).toBeGreaterThanOrEqual(3);
  });

  it("is refused when the read before the write fails, and the whole record stays", async () => {
    await chatWithHistory();
    const before = storedRow(CHAT);
    reads.writeReadFails = true;

    const answer = await send(CHAT, "m1");

    expect(storedRow(CHAT)).toBe(before);
    expect(answer.ok).toBe(false);
    expect(answer.error).toMatchObject(notRead);
    expect(agentRuns).not.toHaveBeenCalled();
  });

  it("can be sent again once the record is read", async () => {
    const sessionId = await chatWithHistory();
    failLookups(1);
    expect((await send(CHAT, "m1")).ok).toBe(false);
    readAll();

    expect((await send(CHAT, "m1")).ok).toBe(true);
    expect(storedId(CHAT)).toBe(sessionId);
    expect(agentRuns).toHaveBeenCalledTimes(1);
  });
});

describe("a chat that really is new", () => {
  it("starts with its first message", async () => {
    expect((await send(NEW_CHAT, "m1")).ok).toBe(true);
    expect(storedId(NEW_CHAT)).toEqual(expect.any(String));
    expect(agentRuns).toHaveBeenCalledTimes(1);
  });

  it("keeps one id when two first messages come at once, and both run in it", async () => {
    const answers = await Promise.all([send(NEW_CHAT, "m1"), send(NEW_CHAT, "m2")]);

    expect(answers.map((answer) => answer.ok)).toEqual([true, true]);
    expect(agentRuns.mock.calls.map(([opts]) => (opts as { sessionId?: string }).sessionId)).toEqual([
      storedId(NEW_CHAT),
      storedId(NEW_CHAT),
    ]);
  });

  it("keeps the id and the model of a row made while its first message was on the way", async () => {
    const { storePath } = loadSessionEntry(NEW_CHAT);
    beforeWrite.run = async () => {
      await SessionStore.upsert(storePath, NEW_CHAT, {
        sessionId: "picked-first",
        updatedAt: 1,
        modelOverride: "gpt-5.5",
        providerOverride: "openai",
      });
    };

    expect((await send(NEW_CHAT, "m1")).ok).toBe(true);

    expect(JSON.parse(storedRow(NEW_CHAT) ?? "{}")).toMatchObject({
      sessionId: "picked-first",
      modelOverride: "gpt-5.5",
      providerOverride: "openai",
    });
    expect(agentRuns.mock.calls[0]?.[0]).toMatchObject({ sessionId: "picked-first" });
  });
});

it.each([
  ["has run", { startedAt: 1 }],
  ["has had a turn", { systemSent: true }],
  ["may not be sent to", { sendPolicy: "deny" as const }],
  ["is a harness's helper", { harnessSubagent: { harness: "claude", parentSessionKey: CHAT } }],
])("a first message does not join a row written meanwhile that %s", async (_what, fields) => {
  const { storePath } = loadSessionEntry(NEW_CHAT);
  beforeWrite.run = async () => {
    await SessionStore.upsert(storePath, NEW_CHAT, { sessionId: "there-first", updatedAt: 1, ...fields });
  };

  const answer = await send(NEW_CHAT, "m1");

  expect(answer.error).toMatchObject(notRead);
  expect(JSON.parse(storedRow(NEW_CHAT) ?? "{}")).toMatchObject({ sessionId: "there-first", ...fields });
  expect(agentRuns).not.toHaveBeenCalled();
});

it("another change to a chat that can't be read says that nothing was changed", async () => {
  await chatWithHistory();
  const before = storedRow(CHAT);
  reads.writeReadFails = true;

  const answer = await request("sessions.patch", { key: CHAT, label: "a new name" }, "p1");

  expect(answer.error).toMatchObject({
    code: "UNAVAILABLE",
    message: expect.stringContaining("nothing was changed"),
    details: { reason: "chat_not_read" },
  });
  expect(storedRow(CHAT)).toBe(before);
});

it("an agent's own chat, sent to by the agent's name, is refused at the first look too", async () => {
  await ensureAppendableSession("agent:main:main");
  const before = storedRow("agent:main:main");
  failLookups(1);

  const answer = await send({ agentId: "main" }, "m1");

  expect(answer.error).toMatchObject(notRead);
  expect(answer.warnings.filter((line) => line.startsWith("evt=chat-not-read"))).toEqual([]);
  expect(storedRow("agent:main:main")).toBe(before);
});

it("a chat kept under its older key keeps its settings when the read of its keys fails", async () => {
  // The agent's main chat is now `work`; its row still has the key it had before.
  const { sessionId } = await ensureAppendableSession("agent:main:main");
  const { storePath } = loadSessionEntry("agent:main:main");
  await SessionStore.update(storePath, "agent:main:main", async () => ({ poolId: "client-b" }));
  setRuntimeConfigSnapshot({ ...loadConfig(), session: { mainKey: "work" } });
  reads.spellingsReadFails = true;

  try {
    expect((await send("agent:main:work", "m1")).ok).toBe(true);
  } finally {
    clearRuntimeConfigSnapshot();
  }

  expect(JSON.parse(storedRow("agent:main:work") ?? "{}")).toMatchObject({ sessionId, poolId: "client-b" });
});

it("a row under another of the chat's keys counts as not read, and a chat with none as new", async () => {
  await ensureAppendableSession("agent:main:main");
  const { storePath, cfg } = loadSessionEntry("agent:main:main");
  const loaded = { cfg: { ...cfg, session: { mainKey: "work" } }, storePath, canonicalKey: "agent:main:work" };

  expect(chatRowNotRead(loaded)).toBe(true);
  expect(chatRowNotRead({ ...loaded, canonicalKey: NEW_CHAT })).toBe(false);
  expect(chatRowNotRead({ ...loaded, entry: { sessionId: "read" } })).toBe(false);
});

it("a bounded write whose read fails writes nothing", async () => {
  await chatWithHistory();
  const before = storedRow(CHAT);
  const { storePath } = loadSessionEntry(CHAT);
  reads.writeReadFails = true;
  const mutate = vi.fn((store: Record<string, unknown>) => {
    store[CHAT] = { sessionId: "made-up", updatedAt: 1 };
  });

  await expect(
    updateSessionStoreKeys({ storePath, caller: "test", sessionKeys: [CHAT], mutate }),
  ).rejects.toBeInstanceOf(SessionRowUnreadableError);
  expect(mutate).not.toHaveBeenCalled();
  expect(storedRow(CHAT)).toBe(before);
});
