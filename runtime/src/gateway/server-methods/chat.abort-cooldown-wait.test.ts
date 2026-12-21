// chat.abort with no active run and a parked cooldown queue clears the waiting
// state, drops only regenerable system nudges (with dropped receipts), preserves
// durable teammate deliveries and composer items as paused, makes
// resolveChatActivitySnapshot report active=false, and lets chat.queue.resume
// drain the preserved items.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetDurableWakeLedgerForTests,
  setDurableWakeLedgerPathForTests,
  unregisterDurableWakeHandlerForTests,
} from "../../agents/durable-wake-ledger.js";
import { SessionInputTurnFailedError } from "../../agents/session-input/outage-retry.js";
import { createSessionInputDeliveryService } from "../../agents/session-input/service.js";
import { createSessionInputQueueStore, findRecordedSessionInputOutcome } from "../../agents/session-input/store.js";
import type { QueuedSessionInput } from "../../agents/session-input/types.js";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { resetSystemEventsForTest } from "../../infra/system-events.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { clearGatewayComposerQueueService, setGatewayComposerQueueService } from "../composer-queue-runtime.js";
import {
  registerSessionCooldownWakeHandler,
  resetSessionCooldownWakesForTests,
  scheduleSessionCooldownWake,
  SESSION_COOLDOWN_WAKE_KIND,
} from "../session-cooldown-wake.js";
import { loadSessionEntry } from "../session-utils.js";
import { chatQueueHandlers } from "./chat-queue.js";
import { chatHandlers, resolveChatActivitySnapshot } from "./chat.js";
import type { GatewayRequestContext } from "./types.js";

const SESSION = "agent:main:subagent:a2a-stop-test";
const LEAD = "agent:main:main";
const FUTURE_OFFSET_MS = 3 * 60 * 60_000;

let tempRoot = "";
let previousStateDir: string | undefined;
let activeService: ReturnType<typeof createSessionInputDeliveryService> | null = null;

function createContext(broadcasts: Array<{ event: string; payload: unknown }>): GatewayRequestContext {
  return {
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortFollowupQueues: new Map(),
    loadGatewayModelCatalog: async () => [],
    getSessionEventSubscriberConnIds: () => new Set(["conn-operator"]),
    broadcastToConnIds: (event: string, payload: unknown) => {
      broadcasts.push({ event, payload });
    },
    broadcast: (event: string, payload: unknown) => {
      broadcasts.push({ event, payload });
    },
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "abort-cooldown-wait-")));
  const stateDir = path.join(tempRoot, "state");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setDurableWakeLedgerPathForTests(path.join(stateDir, "wake-ledger.json"));

  const now = Date.now();
  const resetAt = now + FUTURE_OFFSET_MS;
  const cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }] },
  } as PlayerOneConfig;
  const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const row: Partial<SessionEntry> = {
    sessionId: "sess-stop-test",
    updatedAt: now,
    ownerAuthority: true,
    reportsTo: LEAD,
    status: "waiting",
    endedAt: now - 5_000,
    waiting: {
      until: resetAt,
      since: now - 5_000,
      reason: "all-accounts-resting",
    },
  };
  fs.writeFileSync(path.join(sessionsDir, "sessions.json"), JSON.stringify({ [SESSION]: row }), "utf8");

  clearConfigCache();
  await writeConfigFile(cfg);
  clearConfigCache();
  resetSystemEventsForTest();
  registerSessionCooldownWakeHandler();
  scheduleSessionCooldownWake({ sessionKey: SESSION, until: resetAt, since: now - 5_000 });
});

afterEach(() => {
  activeService?.stop();
  activeService = null;
  clearGatewayComposerQueueService();
  resetSessionCooldownWakesForTests();
  unregisterDurableWakeHandlerForTests(SESSION_COOLDOWN_WAKE_KIND);
  resetDurableWakeLedgerForTests();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  resetSystemEventsForTest();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("chat.abort on a parked cooldown queue with no active run", () => {
  it("clears waiting state, drops regenerable worker-overload nudge, preserves parked teammate message and composer items as paused, and sets activity active=false", async () => {
    const db = getPlayerOneDb();
    const store = createSessionInputQueueStore(db);
    const now = Date.now();
    const resetAt = now + FUTURE_OFFSET_MS;
    let shouldFail = true;
    const ran: string[] = [];

    const service = createSessionInputDeliveryService({
      store,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async (item: QueuedSessionInput) => {
        ran.push(item.idempotencyKey);
        if (shouldFail) {
          throw new SessionInputTurnFailedError("Configured models hit their usage limits", "rate_limit", resetAt);
        }
      },
      appendFailureNotice: async () => {},
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      leaseMs: 1_000,
      pollMs: 60_000,
    });
    activeService = service;
    service.start();
    setGatewayComposerQueueService({
      ...service,
      removeComposerItem: async (params) => service.removeComposerItem(params),
      notifySessionTurnEnded: () => {},
    });

    // Park a regenerable worker-overload nudge at the head.
    const nudge = service.deliver({
      sessionKey: SESSION,
      idempotencyKey: "worker-overload:stop-1",
      steerMode: "defer",
      input: {
        kind: "system",
        type: "worker-overload",
        text: "Worker session overloaded",
      },
    });
    await service.drainNow();
    await service.waitForIdle();
    expect(store.get(nudge.deliveryId)?.availableAt).toBeGreaterThan(now + 60_000);

    // Queue a durable teammate message behind the parked nudge.
    const teammate = service.deliver({
      sessionKey: SESSION,
      idempotencyKey: "teammate:durable-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: "Important status from teammate",
        inputProvenance: { kind: "inter_session", sourceSessionKey: LEAD, origin: "operator" },
        teamChat: {
          record: {
            threadId: "thread-1",
            replyId: "reply-1",
            fromAgentId: "main",
            fromSessionKey: LEAD,
            toAgentId: "main",
            toSessionKey: SESSION,
            deliveryMode: "wake",
            direction: "incoming",
          },
        },
      },
    });

    // Also enqueue a composer item from a non-owner / paused queue so it sits queued.
    const composer = service.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "composer:msg-1",
        input: {
          kind: "user",
          text: "Queued person message",
          inputProvenance: { kind: "external_user", origin: "api" },
        },
      },
      displayText: "Queued person message",
      steerMode: "defer",
    });
    await service.drainNow();
    await service.waitForIdle();
    expect(store.get(teammate.deliveryId)).toBeDefined();
    expect(store.get(composer.deliveryId)).toBeDefined();

    // Operator clicks Stop (chat.abort) with no active run.
    const broadcasts: Array<{ event: string; payload: unknown }> = [];
    const ctx = createContext(broadcasts);
    let abortResponse: { ok: boolean; payload?: Record<string, unknown> } | undefined;
    await chatHandlers["chat.abort"]({
      req: { id: "abort-1" } as never,
      params: { sessionKey: SESSION },
      respond: (ok, payload) => {
        abortResponse = { ok, payload: payload as Record<string, unknown> | undefined };
      },
      context: ctx as never,
      client: { connId: "conn-operator", connect: { scopes: ["operator.admin", "operator.write"] } } as never,
      isWebchatConnect: () => true,
    });

    expect(abortResponse?.ok).toBe(true);
    expect(abortResponse?.payload?.aborted).toBe(true);

    // Session left waiting state and is not marked killed.
    const afterAbortEntry = loadSessionEntry(SESSION).entry;
    expect(afterAbortEntry?.waiting).toBeUndefined();
    expect(afterAbortEntry?.status).not.toBe("waiting");
    expect(afterAbortEntry?.status).not.toBe("killed");

    // Regenerable worker-overload nudge was dropped with a dropped receipt.
    expect(store.get(nudge.deliveryId)).toBeUndefined();
    expect(findRecordedSessionInputOutcome(db, SESSION, "worker-overload:stop-1")).toBe("dropped");

    // Durable teammate message survived Stop (unparked, not deadlocked), and composer message is paused.
    expect(store.get(teammate.deliveryId)).toBeDefined();
    expect(store.get(composer.deliveryId)).toBeDefined();
    expect(service.getComposerQueueSnapshot(SESSION).paused).toBe(true);

    // Unparked teammate drains in normal FIFO order while composer stays paused until Resume.
    shouldFail = false;
    await service.drainNow();
    await service.waitForIdle();
    expect(ran).toContain("teammate:durable-1");
    expect(store.get(teammate.deliveryId)).toBeUndefined();
    expect(store.get(composer.deliveryId)).toBeDefined();

    // Activity snapshot is no longer waiting or active ("thinking" is false) while composer stays paused.
    const activityAfterAbort = await resolveChatActivitySnapshot(SESSION, ctx);
    expect(activityAfterAbort.activity.active).toBe(false);
    expect(activityAfterAbort.activity.state).not.toBe("waiting_for_reset");
    expect(activityAfterAbort.activity.state).not.toBe("queued");
    expect(activityAfterAbort.activity.cooldownWait).toBeUndefined();

    // Clicking Run now (chat.queue.resume) drains the paused composer message.
    let resumeResponse: { ok: boolean } | undefined;
    await chatQueueHandlers["chat.queue.resume"]({
      req: { id: "resume-1" } as never,
      params: { sessionKey: SESSION },
      respond: (ok) => {
        resumeResponse = { ok };
      },
      context: ctx as never,
      client: { connId: "conn-operator", connect: { scopes: ["operator.admin", "operator.write"] } } as never,
      isWebchatConnect: () => true,
    });
    expect(resumeResponse?.ok).toBe(true);

    await service.drainNow();
    await service.waitForIdle();
    expect(ran).toContain("composer:msg-1");
    expect(store.get(composer.deliveryId)).toBeUndefined();
  });

  it("unparks non-composer teammate rows on Stop with no composer items so earlier and later teammate deliveries both drain", async () => {
    const db = getPlayerOneDb();
    const store = createSessionInputQueueStore(db);
    const now = Date.now();
    const resetAt = now + FUTURE_OFFSET_MS;
    let shouldFail = true;
    const ran: string[] = [];

    const service = createSessionInputDeliveryService({
      store,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async (item: QueuedSessionInput) => {
        ran.push(item.idempotencyKey);
        if (shouldFail) {
          throw new SessionInputTurnFailedError("Configured models hit their usage limits", "rate_limit", resetAt);
        }
      },
      appendFailureNotice: async () => {},
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      leaseMs: 1_000,
      pollMs: 60_000,
    });
    activeService = service;
    service.start();
    setGatewayComposerQueueService({
      ...service,
      removeComposerItem: async (params) => service.removeComposerItem(params),
      notifySessionTurnEnded: () => {},
    });

    const nudge = service.deliver({
      sessionKey: SESSION,
      idempotencyKey: "worker-overload:stop-no-composer-1",
      steerMode: "defer",
      input: {
        kind: "system",
        type: "worker-overload",
        text: "Worker session overloaded",
      },
    });
    await service.drainNow();
    await service.waitForIdle();

    const earlierTeammate = service.deliver({
      sessionKey: SESSION,
      idempotencyKey: "teammate:earlier-1",
      steerMode: "defer",
      input: {
        kind: "user",
        text: "Earlier teammate delivery",
        inputProvenance: { kind: "inter_session", sourceSessionKey: LEAD, origin: "operator" },
        teamChat: {
          record: {
            threadId: "thread-2",
            replyId: "reply-2",
            fromAgentId: "main",
            fromSessionKey: LEAD,
            toAgentId: "main",
            toSessionKey: SESSION,
            deliveryMode: "wake",
            direction: "incoming",
          },
        },
      },
    });
    await service.drainNow();
    await service.waitForIdle();
    expect(store.get(nudge.deliveryId)?.availableAt).toBeGreaterThan(now + 60_000);
    expect(store.get(earlierTeammate.deliveryId)).toBeDefined();

    // Operator clicks Stop with NO composer items in the queue.
    const broadcasts: Array<{ event: string; payload: unknown }> = [];
    const ctx = createContext(broadcasts);
    await chatHandlers["chat.abort"]({
      req: { id: "abort-2" } as never,
      params: { sessionKey: SESSION },
      respond: () => {},
      context: ctx as never,
      client: { connId: "conn-operator", connect: { scopes: ["operator.admin", "operator.write"] } } as never,
      isWebchatConnect: () => true,
    });

    // Nudge dropped; earlier teammate unparked (never stuck at cooldown_until=0).
    expect(store.get(nudge.deliveryId)).toBeUndefined();
    expect(findRecordedSessionInputOutcome(db, SESSION, "worker-overload:stop-no-composer-1")).toBe("dropped");
    expect(store.countReadyHeads({ now: Date.now() })).toBe(1);

    // A later teammate delivery arrives; both earlier and later drain in FIFO order.
    shouldFail = false;
    const laterTeammate = service.deliver({
      sessionKey: SESSION,
      idempotencyKey: "teammate:later-2",
      steerMode: "defer",
      input: {
        kind: "user",
        text: "Later teammate delivery",
        inputProvenance: { kind: "inter_session", sourceSessionKey: LEAD, origin: "operator" },
        teamChat: {
          record: {
            threadId: "thread-2",
            replyId: "reply-3",
            fromAgentId: "main",
            fromSessionKey: LEAD,
            toAgentId: "main",
            toSessionKey: SESSION,
            deliveryMode: "wake",
            direction: "incoming",
          },
        },
      },
    });
    await service.drainNow();
    await service.waitForIdle();

    expect(ran).toEqual(["worker-overload:stop-no-composer-1", "teammate:earlier-1", "teammate:later-2"]);
    expect(store.get(earlierTeammate.deliveryId)).toBeUndefined();
    expect(store.get(laterTeammate.deliveryId)).toBeUndefined();
  });
});
