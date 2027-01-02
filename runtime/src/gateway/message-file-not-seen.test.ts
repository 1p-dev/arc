/**
 * A chat's message file that could not be seen when a turn opened the chat, and is there when the turn writes its first
 * line, keeps its messages. The turn stops, and the chat shows the message sent and why it got no answer.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const agentRuns = vi.hoisted(() => vi.fn());
vi.mock("../commands/agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../commands/agent.js")>()),
  agentCommand: agentRuns,
  agentCommandFromIngress: agentRuns,
}));

import {
  flushSessionManagerWithoutAssistant,
  prepareSessionManagerForRun,
} from "../agents/pi-embedded-runner/session-manager-init.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { openExternalTurnSessionManager } from "../commands/acp-turn-writer.js";
import { clearConfigCache } from "../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { onAgentEvent } from "../infra/agent-events.js";
import { falseIfNotFound } from "../infra/path-guards.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { ensureAppendableSession } from "../sessions/chat-append-session.js";
import { appendTranscriptMessage } from "../sessions/transcript-append.js";
import { agentHandlers } from "./server-methods/agent.js";
import { readChatHistoryPageAsync } from "./server-methods/chat-history-page.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

const CHAT = "agent:main:aa:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f90";
let root = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  agentRuns.mockReset();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "message-file-"));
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

/** What `open` sees while the file is out of sight; it is back afterwards. */
function whileHidden<T>(file: string, open: () => T): T {
  fs.renameSync(file, `${file}.hidden`);
  try {
    return open();
  } finally {
    fs.renameSync(`${file}.hidden`, file);
  }
}

async function chatWithMessages(reply = true): Promise<{ sessionId: string; filePath: string }> {
  const { sessionId, filePath } = await ensureAppendableSession(CHAT);
  appendTranscriptMessage(filePath, { role: "user", content: "an old question", timestamp: 1 } as never);
  if (reply) {
    appendTranscriptMessage(filePath, {
      role: "assistant",
      content: [{ type: "text", text: "an old answer" }],
      timestamp: 2,
    } as never);
  }
  return { sessionId, filePath };
}

const prepare = (sessionManager: SessionManager, sessionFile: string, hadSessionFile: boolean, sessionId: string) =>
  prepareSessionManagerForRun({ sessionManager, sessionFile, hadSessionFile, sessionId, cwd: root });

describe("a message file that is there after all", () => {
  it.each([
    ["the check and the opening both missed", false],
    ["only the opening missed", true],
  ])("is left byte for byte as it was when %s it", async (_what, hadSessionFile) => {
    const { sessionId, filePath } = await chatWithMessages();
    const before = fs.readFileSync(filePath);
    const manager = whileHidden(filePath, () => SessionManager.open(filePath));

    await expect(prepare(manager, filePath, hadSessionFile, sessionId)).rejects.toThrow(
      "Please send your message again",
    );

    expect(fs.readFileSync(filePath).equals(before)).toBe(true);
  });

  it("is left as it was by every other first write too", async () => {
    const { filePath } = await chatWithMessages();
    const before = fs.readFileSync(filePath);
    const manager = whileHidden(filePath, () => SessionManager.open(filePath));
    manager.appendMessage({ role: "user", content: "a new question", timestamp: 3 });

    expect(() => flushSessionManagerWithoutAssistant(manager)).toThrow("Please send your message again");

    expect(fs.readFileSync(filePath).equals(before)).toBe(true);
  });
});

it("a first write still makes a new chat's file, and rewrites one it has read", async () => {
  const fresh = path.join(root, "fresh.jsonl");
  await prepare(SessionManager.open(fresh), fresh, false, "0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f91");
  expect(JSON.parse(fs.readFileSync(fresh, "utf8").trim())).toMatchObject({
    type: "session",
    id: "0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f91",
  });

  const { sessionId, filePath } = await chatWithMessages(false);
  await prepare(SessionManager.open(filePath), filePath, true, sessionId);
  expect(fs.readFileSync(filePath, "utf8")).toContain("an old question");

  const empty = path.join(root, "empty.jsonl");
  fs.writeFileSync(empty, "");
  await prepare(SessionManager.open(empty), empty, true, "0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f92");
  expect(JSON.parse(fs.readFileSync(empty, "utf8").trim())).toMatchObject({
    id: "0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f92",
  });
});

it("a file that holds only its first line gets the chat's own, and a second opening finds it", async () => {
  const { sessionId, filePath } = await ensureAppendableSession(CHAT);
  const header = { type: "session", version: 3, id: "another", timestamp: new Date(0).toISOString(), cwd: "/old" };
  fs.writeFileSync(filePath, `${JSON.stringify(header)}\n`);
  await prepare(SessionManager.open(filePath), filePath, true, sessionId);
  expect(JSON.parse(fs.readFileSync(filePath, "utf8").trim())).toMatchObject({ id: sessionId, cwd: root });

  fs.rmSync(filePath);
  const { storePath } = loadSessionEntry(CHAT);
  const open = () =>
    openExternalTurnSessionManager({
      sessionId,
      sessionKey: CHAT,
      sessionEntry: loadSessionEntry(CHAT).entry,
      storePath,
      sessionAgentId: "main",
      sessionCwd: root,
    });
  const both = await Promise.all([open(), open()]);
  expect(both.map(({ sessionFile }) => path.basename(sessionFile))).toEqual([
    path.basename(filePath),
    path.basename(filePath),
  ]);
  expect(fs.readFileSync(filePath, "utf8").trim().split("\n")).toHaveLength(1);
});

it("only a file that isn't there counts as not there", () => {
  expect(falseIfNotFound(Object.assign(new Error("gone"), { code: "ENOENT" }))).toBe(false);
  const unread = Object.assign(new Error("disk"), { code: "EIO" });
  expect(() => falseIfNotFound(unread)).toThrow(unread);
});

it("the chat keeps its messages, and shows the one sent and why it got no answer", async () => {
  const { sessionId, filePath } = await chatWithMessages();
  const before = fs.readFileSync(filePath);
  let afterTurn: Buffer | undefined;
  agentRuns.mockImplementation(async () => {
    const manager = whileHidden(filePath, () => SessionManager.open(filePath));
    try {
      await prepare(manager, filePath, false, sessionId);
    } finally {
      afterTurn = fs.readFileSync(filePath);
    }
    return { payloads: [], meta: {} };
  });
  const errors: unknown[] = [];
  const stop = onAgentEvent((event) => {
    if (event.stream === "lifecycle" && event.data?.phase === "error") {
      errors.push(event.data.error);
    }
  });
  const respond = vi.fn();
  const params = { sessionKey: CHAT, message: "a new question", idempotencyKey: "m1" };
  await (agentHandlers.agent as unknown as (options: unknown) => Promise<void>)({
    req: { type: "req", id: "1", method: "agent", params },
    params,
    respond,
    client: {
      connId: "page",
      connect: {
        role: "operator",
        scopes: ["operator.admin"],
        client: { id: "player-one-control-ui", mode: "webchat" },
      },
    },
    context: {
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
    },
    isWebchatConnect: () => false,
  });
  await vi.waitFor(() => expect(respond.mock.calls.some(([ok]) => ok === false)).toBe(true), { timeout: 10_000 });
  stop();

  // The turn itself wrote nothing; what the page shows was added behind the old messages.
  expect(afterTurn?.equals(before)).toBe(true);
  expect(fs.readFileSync(filePath).subarray(0, before.length).equals(before)).toBe(true);
  expect(errors).toEqual([expect.stringContaining("Please send your message again")]);
  const page = await readChatHistoryPageAsync({ sessionKey: CHAT });
  const shown = JSON.stringify(page.ok ? page.payload.messages : page.error);
  expect(shown).toContain("an old question");
  expect(shown).toContain("an old answer");
  expect(shown).toContain("a new question");
  expect(shown).toContain("couldn't read this chat's messages just now");
});
