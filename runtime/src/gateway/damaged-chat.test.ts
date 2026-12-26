/**
 * A chat whose stored row can't be parsed: no method runs it, writes over its row or names another pool for it, and only
 * a signed-in administrator in the web Control UI may reset a fixed-address chat. The session store and the chat
 * catalogue are real, in a temp state directory.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tellOperator = vi.hoisted(() => vi.fn());
vi.mock("../sessions/damaged-chat-notice.js", () => ({ tellOperatorChatIsDamaged: tellOperator }));

import { UNREADABLE_ACCOUNT_POOL_ID } from "../agents/routing/pools-store.js";
import { resolveSessionPoolScope, resolveTurnPoolIdOfSession } from "../agents/routing/session-pool-scope.js";
import { sessionIndexOnStart } from "../chat-catalog/session-index.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { agentCommand } from "../commands/agent.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import {
  closeSessionsDb,
  dbListQuarantinedSessionRowsPage,
  setSessionsDbPathForTests,
} from "../config/sessions/sessions-db.js";
import { registerInternalHook, unregisterInternalHook } from "../hooks/internal-hooks.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { runSentryOnce } from "../infra/sentry-runner.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { defaultRuntime } from "../runtime.js";
import { ensureAppendableSession } from "../sessions/chat-append-session.js";
import { damagedChatMessage, readDamagedChat } from "../sessions/damaged-chat.js";
import { damagedChatOf } from "./damaged-chat-refusal.js";
import { setProcessPlayerOneAuthServiceForTest } from "./player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "./player-one-auth-service.js";
import { agentHandlers } from "./server-methods/agent.js";
import { chatCompactHandlers } from "./server-methods/chat-compact.js";
import { readChatHistoryPageAsync } from "./server-methods/chat-history-page.js";
import { chatQueueHandlers } from "./server-methods/chat-queue.js";
import { chatHandlers } from "./server-methods/chat.js";
import { sessionsHandlers } from "./server-methods/sessions.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

const MAIN = "agent:main:main";
const MAIN_MIXED = "agent:main:MAIN";
const WEB = "agent:main:aa:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f80";
const PASSTHROUGH = "agent:passthrough:custom-chat-1";
const SOFTWARE = "agent:main:software:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f81";
const HARNESS = "agent:claude:acp:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f82";

const adminUser = { id: "u-admin", username: "admin", role: "admin", isSeedUser: true } as PlayerOneAuthUser;
const memberUser = { id: "u-member", username: "member", role: "user", isSeedUser: false } as PlayerOneAuthUser;

const mockAuthService = {
  getUserByDeviceId: (deviceId: string) => {
    if (deviceId === "admin-device") {
      return adminUser;
    }
    if (deviceId === "member-device") {
      return memberUser;
    }
    return null;
  },
} as unknown as PlayerOneAuthService;

const page = {
  connId: "page",
  connect: {
    role: "operator",
    scopes: ["operator.admin"],
    device: { id: "admin-device" },
    client: { id: "player-one-control-ui", mode: "webchat" },
  },
};
const script = {
  connId: "script",
  connect: { role: "operator", scopes: ["operator.admin"], client: { id: "cli", mode: "cli" } },
};

let root = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  tellOperator.mockReset();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "damaged-chat-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = root;
  setSessionsDbPathForTests(path.join(root, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(root, "1p.db"));
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
  setProcessPlayerOneAuthServiceForTest(mockAuthService);
  clearConfigCache();
});

afterEach(() => {
  setProcessPlayerOneAuthServiceForTest(undefined);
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

/** A chat with a conversation and a pool the operator picked, whose row is then damaged. */
async function damagedChat(sessionKey: string): Promise<{ sessionId: string; filePath: string }> {
  const { sessionId, filePath } = await ensureAppendableSession(sessionKey);
  const agentId = sessionKey.startsWith("agent:") ? (sessionKey.split(":")[1] ?? "main") : "main";
  sessionIndexOnStart({ sessionKey, sessionId, agentId });
  const { storePath } = loadSessionEntry(sessionKey);
  await SessionStore.update(storePath, sessionKey, async () => ({ poolId: "client-b", poolAssignedBy: "operator" }));
  closeSessionsDb();
  const { DatabaseSync } = requireNodeSqlite();
  const database = new DatabaseSync(path.join(root, "sessions.db"));
  const { changes } = database.prepare("UPDATE sessions SET data_json = '[]' WHERE session_key = ?").run(sessionKey);
  database.close();
  expect(Number(changes)).toBe(1);
  return { sessionId, filePath };
}

function insertRawSessionRow(agentId: string, sessionKey: string, dataJson: string, updatedAt = 1): void {
  closeSessionsDb();
  const { DatabaseSync } = requireNodeSqlite();
  const database = new DatabaseSync(path.join(root, "sessions.db"));
  database
    .prepare("INSERT OR REPLACE INTO sessions (agent_id, session_key, updated_at, data_json) VALUES (?, ?, ?, ?)")
    .run(agentId, sessionKey, updatedAt, dataJson);
  database.close();
}

/** Whether a row is stored under exactly this spelling: the store's own reads look under the lower-case key first. */
function isStoredAs(sessionKey: string): boolean {
  closeSessionsDb();
  const { DatabaseSync } = requireNodeSqlite();
  const database = new DatabaseSync(path.join(root, "sessions.db"));
  const row = database.prepare("SELECT 1 FROM sessions WHERE session_key = ?").get(sessionKey);
  database.close();
  return row !== undefined;
}

const rowState = (sessionKey: string) =>
  SessionStore.getStrict(loadSessionEntry(sessionKey).storePath, sessionKey).state;

async function call(
  handlers: Record<string, unknown>,
  method: string,
  params: Record<string, unknown>,
  client: unknown = page,
) {
  const respond = vi.fn();
  await (handlers[method] as (options: unknown) => Promise<void>)({
    req: { type: "req", id: "1", method, params },
    params,
    respond,
    client,
    context: {
      dedupe: new Map(),
      chatAbortControllers: new Map(),
      chatRunBuffers: new Map(),
      chatDeltaSentAt: new Map(),
      chatDeltaLastBroadcastLen: new Map(),
      chatAbortedRuns: new Map(),
      agentRunSeq: new Map(),
      removeChatRun: vi.fn(),
      broadcast: vi.fn(),
      nodeSendToSession: vi.fn(),
      logGateway: { warn: vi.fn(), info: vi.fn() },
      loadGatewayModelCatalog: async () => [],
      getSessionEventSubscriberConnIds: () => new Set(),
      broadcastToConnIds: vi.fn(),
    },
    isWebchatConnect: () => false,
  });
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok, payload, error };
}

const refusal = (replaceable: boolean) => ({
  code: "INVALID_REQUEST",
  message: damagedChatMessage({ replaceable }),
  details: { reason: "chat_settings_damaged", replaceable },
});

describe("a damaged chat", () => {
  it.each([
    ["chat.send", chatHandlers, { sessionKey: MAIN, message: "hello", idempotencyKey: "m1" }],
    ["agent", agentHandlers, { sessionKey: MAIN, message: "hello", idempotencyKey: "m1" }],
    [
      "chat.queue.enqueue",
      chatQueueHandlers,
      { sessionKey: MAIN, kind: "message", text: "hello", idempotencyKey: "m1" },
    ],
    ["chat.compact", chatCompactHandlers, { sessionKey: MAIN }],
    ["sessions.patch", sessionsHandlers, { key: MAIN, model: null }],
    ["sessions.reset", sessionsHandlers, { key: MAIN, reason: "reset" }],
  ])("is refused by %s, and its row stays as it is", async (method, handlers, params) => {
    await damagedChat(MAIN);
    const answer = await call(handlers, method, params);
    expect(answer.ok).toBe(false);
    expect(answer.error).toMatchObject(refusal(false));
    expect(rowState(MAIN)).toBe("corrupt");
  });

  it("tells the operator when what was refused didn't come from the operator's page", async () => {
    await damagedChat(MAIN);
    await call(agentHandlers, "agent", { sessionKey: MAIN, message: "hello", idempotencyKey: "m1" }, script);
    expect(tellOperator).toHaveBeenCalledWith(MAIN);
  });

  it.each([
    ["a replaceable web chat", WEB],
    ["a passthrough chat", PASSTHROUGH],
    ["a software chat", SOFTWARE],
  ])("refuses reset for %s with replaceable: true", async (_what, sessionKey) => {
    await damagedChat(sessionKey);
    const params = { key: sessionKey, reason: "reset", replaceDamagedSettings: true };
    const answer = await call(sessionsHandlers, "sessions.reset", params, page);
    expect(answer.ok).toBe(false);
    expect(answer.error).toMatchObject(refusal(true));
    expect(rowState(sessionKey)).toBe("corrupt");
  });

  it.each([
    [
      "a shared-token client declaring control-ui",
      {
        connId: "tok",
        connect: {
          role: "operator",
          scopes: ["operator.admin"],
          client: { id: "player-one-control-ui", mode: "webchat" },
        },
      },
    ],
    [
      "a paired phone client",
      {
        connId: "ios",
        connect: {
          role: "operator",
          scopes: ["operator.admin"],
          device: { id: "admin-device" },
          client: { id: "player-one-ios", mode: "ui" },
        },
      },
    ],
    [
      "a local host operator connection",
      {
        ...page,
        internal: { localHostOperator: true },
      },
    ],
    [
      "a platform token connection",
      {
        ...page,
        internal: { platformToken: { appRole: "admin" } },
      },
    ],
    [
      "a non-admin signed-in user",
      {
        connId: "member",
        connect: {
          role: "operator",
          scopes: ["operator.admin"],
          device: { id: "member-device" },
          client: { id: "player-one-control-ui", mode: "webchat" },
        },
      },
    ],
    [
      "an owner-acting Arc app",
      {
        ...page,
        internal: { app: { id: "app-1", actsAsOwner: true } },
      },
    ],
    [
      "a non-owner Arc app",
      {
        ...page,
        internal: { app: { id: "app-2", actsAsOwner: false } },
      },
    ],
    [
      "an API key caller",
      {
        ...page,
        internal: { apiKeyCaller: { keyId: "k-1" } },
      },
    ],
    [
      "a platform software caller",
      {
        ...page,
        internal: { platformCaller: { actor: "svc-1" } },
      },
    ],
    [
      "a local runtime capability caller",
      {
        ...page,
        internal: { localRuntimeCapability: "internal" },
      },
    ],
  ])("refuses damaged-chat reset from %s", async (_what, client) => {
    await damagedChat(MAIN);
    const answer = await call(
      sessionsHandlers,
      "sessions.reset",
      { key: MAIN, reason: "reset", replaceDamagedSettings: true },
      client,
    );
    expect(answer.ok).toBe(false);
    expect(answer.error).toMatchObject({
      code: "INVALID_REQUEST",
      details: { reason: "chat_settings_damaged", replaceable: false },
    });
    expect(rowState(MAIN)).toBe("corrupt");
  });

  it("refuses damaged-chat reset when no auth service is active", async () => {
    await damagedChat(MAIN);
    setProcessPlayerOneAuthServiceForTest(undefined);
    const answer = await call(
      sessionsHandlers,
      "sessions.reset",
      { key: MAIN, reason: "reset", replaceDamagedSettings: true },
      page,
    );
    expect(answer.ok).toBe(false);
    expect(answer.error).toMatchObject({
      code: "INVALID_REQUEST",
      message:
        "This Arc has no sign-in set up, so this chat can't be reset here yet; set up sign-in as an administrator and try again.",
      details: { reason: "chat_settings_damaged", replaceable: false },
    });
    expect(rowState(MAIN)).toBe("corrupt");
  });

  it("is reset by a signed-in admin in the web Control UI: the row is copied first, and old messages stay on disk", async () => {
    const { sessionId, filePath } = await damagedChat(MAIN);
    const answer = await call(sessionsHandlers, "sessions.reset", {
      key: MAIN,
      reason: "reset",
      replaceDamagedSettings: true,
    });
    expect(answer.ok).toBe(true);
    const { entry } = loadSessionEntry(MAIN);
    expect(entry?.sessionId).toBeTruthy();
    expect(entry?.sessionId).not.toBe(sessionId);
    expect(entry?.poolId).toBeUndefined();
    expect(dbListQuarantinedSessionRowsPage(0, 10).map((copy) => copy.dataText)).toEqual(["[]"]);
    const kept = fs.readdirSync(path.dirname(filePath)).filter((name) => name.startsWith(path.basename(filePath)));
    expect(kept.some((name) => name.includes(".reset."))).toBe(true);
  });

  it("resets cleanly to defaults, passes no older entry to reset hooks, and archives the damaged transcript beside a healthy older spelling", async () => {
    const { sessionId, filePath } = await damagedChat(MAIN);
    insertRawSessionRow(
      "main",
      MAIN_MIXED,
      JSON.stringify({ sessionId: "older-session", updatedAt: 1, thinkingLevel: "high", poolId: "older-pool" }),
    );
    expect(isStoredAs(MAIN_MIXED)).toBe(true);
    expect(loadSessionEntry(MAIN).entry?.sessionId).toBe("older-session");
    const compactAnswer = await call(chatCompactHandlers, "chat.compact", { sessionKey: MAIN });
    expect(compactAnswer.ok).toBe(false);
    expect(compactAnswer.error).toMatchObject(refusal(false));

    const hookContexts: Array<Record<string, unknown>> = [];
    const hookHandler = (event: { context: Record<string, unknown> }) => {
      hookContexts.push(event.context);
    };
    registerInternalHook("command:reset", hookHandler);
    let resetAnswer: Awaited<ReturnType<typeof call>>;
    try {
      resetAnswer = await call(sessionsHandlers, "sessions.reset", {
        key: MAIN,
        reason: "reset",
        replaceDamagedSettings: true,
      });
    } finally {
      unregisterInternalHook("command:reset", hookHandler);
    }
    expect(resetAnswer.ok).toBe(true);
    expect(hookContexts).toHaveLength(1);
    expect(hookContexts[0]?.sessionEntry).toBeUndefined();
    expect(hookContexts[0]?.previousSessionEntry).toBeUndefined();
    const { entry } = loadSessionEntry(MAIN);
    expect(entry?.sessionId).toBeTruthy();
    expect(entry?.sessionId).not.toBe(sessionId);
    expect(entry?.sessionId).not.toBe("older-session");
    expect(entry?.thinkingLevel).toBeUndefined();
    expect(entry?.poolId).toBeUndefined();
    expect(isStoredAs(MAIN_MIXED)).toBe(false);
    const kept = fs.readdirSync(path.dirname(filePath)).filter((name) => name.startsWith(path.basename(filePath)));
    expect(kept.some((name) => name.includes(".reset."))).toBe(true);
  });

  it.each([
    ["a damaged bare main leftover", "main"],
    ["a damaged mixed-case leftover", MAIN_MIXED],
  ])("keeps a healthy canonical chat runnable beside %s", async (_what, leftoverKey) => {
    await ensureAppendableSession(MAIN);
    insertRawSessionRow("main", leftoverKey, "[]");
    const loaded = loadSessionEntry(MAIN);
    expect(readDamagedChat(loaded.storePath, MAIN)).toBeUndefined();
    expect(damagedChatOf(loaded)).toBeUndefined();
  });

  it("refuses a turn addressed only by sessionId via the agent RPC and agentCommand", async () => {
    const { sessionId } = await damagedChat(MAIN);
    const rpcAnswer = await call(
      agentHandlers,
      "agent",
      { sessionId, message: "hello", idempotencyKey: "m-by-id" },
      script,
    );
    expect(rpcAnswer.ok).toBe(false);
    expect(rpcAnswer.error).toMatchObject(refusal(false));
    expect(tellOperator).toHaveBeenCalledWith(MAIN);
    expect(rowState(MAIN)).toBe("corrupt");

    await expect(agentCommand({ message: "hello", sessionId, senderIsOwner: true }, defaultRuntime)).rejects.toThrow(
      damagedChatMessage({ replaceable: false }),
    );
    expect(rowState(MAIN)).toBe("corrupt");
  });

  it("still opens on its old conversation, named by the catalogue", async () => {
    const { sessionId } = await damagedChat(MAIN);
    const historyPage = await readChatHistoryPageAsync({ sessionKey: MAIN, limit: 10 });
    expect(historyPage.ok).toBe(true);
    expect(historyPage.ok && historyPage.payload.sessionId).toBe(sessionId);
  });

  it("shows that conversation through chat.history too, and says the settings are damaged", async () => {
    const { sessionId } = await damagedChat(MAIN);
    const answer = await call(chatHandlers, "chat.history", { sessionKey: MAIN });
    expect(answer.ok).toBe(true);
    expect(answer.payload).toMatchObject({ sessionId, found: true, settingsDamaged: { replaceable: false } });
  });

  it("refuses stop text carrying uiResponse or attachments, while allowing plain typed stop", async () => {
    await damagedChat(MAIN);
    const withUiResponse = await call(chatHandlers, "chat.send", {
      sessionKey: MAIN,
      message: "stop",
      idempotencyKey: "m-stop-ui",
      uiResponse: { uiId: "c1", round: 1, revision: 1, action: "a1" },
    });
    expect(withUiResponse.ok).toBe(false);
    expect(withUiResponse.error).toMatchObject(refusal(false));

    const withAttachment = await call(chatHandlers, "chat.send", {
      sessionKey: MAIN,
      message: "stop",
      idempotencyKey: "m-stop-att",
      attachments: [{ mimeType: "audio/webm", content: "AAAA" }],
    });
    expect(withAttachment.ok).toBe(false);
    expect(withAttachment.error).toMatchObject(refusal(false));

    const plainStop = await call(chatHandlers, "chat.send", {
      sessionKey: MAIN,
      message: "stop",
      idempotencyKey: "m-stop-plain",
    });
    expect(plainStop.ok).toBe(true);
    expect(plainStop.payload).toMatchObject({ ok: true, aborted: false, runIds: [] });
    expect(rowState(MAIN)).toBe("corrupt");

    await damagedChat(HARNESS);
    const harnessStop = await call(chatHandlers, "chat.send", {
      sessionKey: HARNESS,
      message: "stop",
      idempotencyKey: "m-stop-harness",
    });
    expect(harnessStop.ok).toBe(true);
    expect(harnessStop.payload).toMatchObject({ ok: true, aborted: false, runIds: [] });
    expect(rowState(HARNESS)).toBe("corrupt");
  });

  it("still takes a typed stop from the queue, and its row stays as it is", async () => {
    await damagedChat(MAIN);
    const params = { sessionKey: MAIN, kind: "message", text: "stop", idempotencyKey: "m1" };
    const answer = await call(chatQueueHandlers, "chat.queue.enqueue", params);
    expect(answer.payload).toMatchObject({ ok: true, stopped: true });
    expect(rowState(MAIN)).toBe("corrupt");
  });

  it("names no other pool for its side jobs", async () => {
    await damagedChat(MAIN);
    expect(resolveSessionPoolScope({ agentId: "main", sessionKey: MAIN })).toMatchObject({
      rowUnreadable: true,
      resolved: { poolId: UNREADABLE_ACCOUNT_POOL_ID },
    });
    expect(resolveTurnPoolIdOfSession({ sessionKey: MAIN, agentId: "main" })).toBe(UNREADABLE_ACCOUNT_POOL_ID);
  });

  it("surfaces, resets, and clears a damaged short-key phone-by-number chat via its long page key, including a second time", async () => {
    const shortKey = "voice:15551234567";
    const longKey = "agent:main:voice:15551234567";
    const { storePath } = loadSessionEntry(longKey);
    insertRawSessionRow("main", shortKey, "[]");

    const activity = await call(chatHandlers, "chat.activity", { sessionKey: longKey });
    expect(activity.ok).toBe(true);
    expect(activity.payload).toMatchObject({ settingsDamaged: { replaceable: false } });

    const reset = await call(sessionsHandlers, "sessions.reset", {
      key: longKey,
      reason: "reset",
      replaceDamagedSettings: true,
    });
    expect(reset.ok).toBe(true);
    expect(SessionStore.getStrict(storePath, shortKey).state).toBe("missing");
    expect(dbListQuarantinedSessionRowsPage(0, 10).map((copy) => copy.dataText)).toEqual(["[]"]);

    await expect(
      SessionStore.upsert(storePath, shortKey, { sessionId: "next-phone-call", updatedAt: Date.now() }),
    ).resolves.toMatchObject({ sessionId: "next-phone-call" });

    // If the short-key row is damaged a second time beside the healthy long-key row, the page still sees it and resets it.
    insertRawSessionRow("main", shortKey, "[]");
    const secondActivity = await call(chatHandlers, "chat.activity", { sessionKey: longKey });
    expect(secondActivity.ok).toBe(true);
    expect(secondActivity.payload).toMatchObject({ settingsDamaged: { replaceable: false } });
    const secondReset = await call(sessionsHandlers, "sessions.reset", {
      key: longKey,
      reason: "reset",
      replaceDamagedSettings: true,
    });
    expect(secondReset.ok).toBe(true);
    expect(SessionStore.getStrict(storePath, shortKey).state).toBe("missing");
  });

  it("surfaces and resets a damaged global:sentry chat via its long page key", async () => {
    const shortKey = "global:sentry";
    const longKey = "agent:main:global:sentry";
    const { storePath } = loadSessionEntry(longKey);
    insertRawSessionRow("main", shortKey, "[]");

    const activity = await call(chatHandlers, "chat.activity", { sessionKey: longKey });
    expect(activity.ok).toBe(true);
    expect(activity.payload).toMatchObject({ settingsDamaged: { replaceable: false } });

    const reset = await call(sessionsHandlers, "sessions.reset", {
      key: longKey,
      reason: "reset",
      replaceDamagedSettings: true,
    });
    expect(reset.ok).toBe(true);
    expect(SessionStore.getStrict(storePath, shortKey).state).toBe("missing");
    expect(dbListQuarantinedSessionRowsPage(0, 10).map((copy) => copy.dataText)).toEqual(["[]"]);
  });

  it("tells the operator about the isolated heartbeat key when <main>:sentry is damaged", async () => {
    const workspaceDir = path.join(root, "sentry-ws");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "SENTRY.md"), "- Check status\n", "utf-8");
    const sentryKey = `${MAIN}:sentry`;
    // The first read makes the database the damaged row is put in.
    loadSessionEntry(sentryKey);
    insertRawSessionRow("main", sentryKey, "[]");
    const cfg = {
      agents: {
        defaults: {
          workspace: workspaceDir,
          sentry: { every: "5m", target: "none", isolatedSession: true },
        },
      },
    };
    const res = await runSentryOnce({ cfg });
    expect(res).toEqual({ status: "skipped", reason: "chat-settings-damaged" });
    expect(tellOperator).toHaveBeenCalledWith(sentryKey, { heartbeat: true });
  });
});
