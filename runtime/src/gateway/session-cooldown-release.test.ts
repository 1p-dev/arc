// Switching a session's model pin to a routable model releases a parked
// cooldown wait and drains the queue immediately; switching to another cooled
// model keeps it parked; sessions.list reports status "waiting" (never "killed");
// and resolveChatActivitySnapshot reports waiting_for_reset with active=false,
// ISO 8601 until, the account's display name (never raw profile id), and queuedCount.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([]);
import { saveAuthProfileStore } from "../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import {
  resetDurableWakeLedgerForTests,
  setDurableWakeLedgerPathForTests,
  unregisterDurableWakeHandlerForTests,
} from "../agents/durable-wake-ledger.js";
import { SessionInputTurnFailedError } from "../agents/session-input/outage-retry.js";
import { createSessionInputDeliveryService } from "../agents/session-input/service.js";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import type { QueuedSessionInput } from "../agents/session-input/types.js";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { resetSystemEventsForTest } from "../infra/system-events.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearGatewayComposerQueueService, setGatewayComposerQueueService } from "./composer-queue-runtime.js";
import { resolveChatActivitySnapshot } from "./server-methods/chat.js";
import { sessionsHandlers } from "./server-methods/sessions.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import {
  clearSessionCooldownWait,
  registerSessionCooldownWakeHandler,
  resetSessionCooldownWakesForTests,
  scheduleSessionCooldownWake,
  SESSION_COOLDOWN_WAKE_KIND,
} from "./session-cooldown-wake.js";
import { loadSessionEntry } from "./session-utils.js";

const SESSION = "agent:main:subagent:a2a-planner";
const LEAD = "agent:main:main";
const COOLED_PROFILE_ID = "openai-codex:work";
const HEALTHY_PROFILE_ID = "anthropic:d1";
const COOLED_ACCOUNT_DISPLAY_NAME = "Frank Work ChatGPT";
const FUTURE_OFFSET_MS = 3 * 60 * 60_000;

let tempRoot = "";
let previousStateDir: string | undefined;
let activeService: ReturnType<typeof createSessionInputDeliveryService> | null = null;

function createContext(broadcasts: Array<{ event: string; payload: unknown }>): GatewayRequestContext {
  return {
    chatAbortControllers: new Map(),
    loadGatewayModelCatalog: async () => [
      { id: "gpt-6.3-astra", name: "GPT 6.3 Astra", provider: "openai-codex", contextWindow: 200_000 },
      { id: "claude-fable-5-2", name: "Claude Fable 5.2", provider: "anthropic", contextWindow: 200_000 },
      { id: "gpt-6.3-mini", name: "GPT 6.3 Mini", provider: "openai-codex", contextWindow: 200_000 },
    ],
    getSessionEventSubscriberConnIds: () => new Set(["conn-operator"]),
    broadcastToConnIds: (event: string, payload: unknown) => {
      broadcasts.push({ event, payload });
    },
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

async function callSessionsPatch(params: Record<string, unknown>, ctx: GatewayRequestContext) {
  let answer: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
  await sessionsHandlers["sessions.patch"]({
    req: { id: "patch-1" } as never,
    params,
    respond: (ok, payload, error) => {
      answer = { ok, payload, error };
    },
    context: ctx as never,
    client: null,
    isWebchatConnect: () => false,
  });
  if (!answer?.ok) {
    throw new Error(answer?.error?.message ?? "sessions.patch failed");
  }
  return answer.payload;
}

async function callSessionsList(ctx: GatewayRequestContext) {
  let answer: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
  await sessionsHandlers["sessions.list"]({
    req: { id: "list-1" } as never,
    params: { limit: 50 },
    respond: (ok, payload, error) => {
      answer = { ok, payload, error };
    },
    context: ctx as never,
    client: null,
    isWebchatConnect: () => false,
  });
  if (!answer?.ok) {
    throw new Error(answer?.error?.message ?? "sessions.list failed");
  }
  return answer.payload as { sessions: Array<{ key: string; status?: string }> };
}

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cooldown-release-")));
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
    sessionId: "sess-planner",
    updatedAt: now,
    ownerAuthority: true,
    reportsTo: LEAD,
    providerOverride: "openai-codex",
    modelOverride: "gpt-6.3-astra",
    authProfileOverride: COOLED_PROFILE_ID,
    status: "waiting",
    endedAt: now - 5_000,
    waiting: {
      until: resetAt,
      since: now - 5_000,
      reason: "all-accounts-resting",
    },
  };
  fs.writeFileSync(path.join(sessionsDir, "sessions.json"), JSON.stringify({ [SESSION]: row }), "utf8");

  const authStore: AuthProfileStore = {
    version: 1,
    profiles: {
      [COOLED_PROFILE_ID]: {
        type: "oauth",
        provider: "openai-codex",
        access: "fake-access-token",
        refresh: "fake-refresh-token",
        expires: now + 86_400_000,
        email: "frank@example.com",
        metadata: { displayName: COOLED_ACCOUNT_DISPLAY_NAME },
      },
      [HEALTHY_PROFILE_ID]: {
        type: "oauth",
        provider: "anthropic",
        access: "fake-access-token-2",
        refresh: "fake-refresh-token-2",
        expires: now + 86_400_000,
        email: "claude@example.com",
        metadata: { displayName: "Claude D1" },
      },
    },
    usageStats: {
      [COOLED_PROFILE_ID]: {
        cooldownUntil: resetAt,
      },
    },
  };
  saveAuthProfileStore(authStore);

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

describe("cooldown wait model-switch release, activity state, and session status", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "drains the parked queue immediately when switching the model pin to a routable model, and keeps it parked on another cooled model",
    async () => {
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

      const parked = service.deliver({
        sessionKey: SESSION,
        idempotencyKey: "worker-overload:parked-1",
        steerMode: "defer",
        input: {
          kind: "system",
          type: "worker-overload",
          text: "Worker session overloaded",
        },
      });
      const teammate = service.deliver({
        sessionKey: SESSION,
        idempotencyKey: "teammate:msg-1",
        steerMode: "defer",
        input: {
          kind: "user",
          text: "Teammate update",
          inputProvenance: { kind: "inter_session", sourceSessionKey: LEAD, origin: "operator" },
        },
      });
      await service.drainNow();
      await service.waitForIdle();
      expect(ran).toEqual(["worker-overload:parked-1"]);
      expect(store.get(parked.deliveryId)?.availableAt).toBeGreaterThan(now + 60_000);
      expect(store.get(teammate.deliveryId)).toBeDefined();

      // 1. Activity snapshot reports waiting_for_reset with active=false, ISO 8601 until,
      //    the account's display name for the owner (not raw profile id), and queuedCount;
      //    non-owner and unspecified readers omit the account name.
      const broadcasts: Array<{ event: string; payload: unknown }> = [];
      const ctx = createContext(broadcasts);
      const activitySnap = await resolveChatActivitySnapshot(SESSION, ctx, { ownerVisibility: true });
      expect(activitySnap.activity.active).toBe(false);
      expect(activitySnap.activity.state).toBe("waiting_for_reset");
      expect(activitySnap.activity.cooldownWait).toMatchObject({
        account: COOLED_ACCOUNT_DISPLAY_NAME,
        queuedCount: 2,
      });
      expect(activitySnap.activity.cooldownWait?.until).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(activitySnap.activity.cooldownWait?.account).not.toBe(COOLED_PROFILE_ID);

      const nonOwnerSnap = await resolveChatActivitySnapshot(SESSION, ctx, { ownerVisibility: false });
      expect(nonOwnerSnap.activity.cooldownWait).toMatchObject({ queuedCount: 2 });
      expect(nonOwnerSnap.activity.cooldownWait).not.toHaveProperty("account");
      const defaultSnap = await resolveChatActivitySnapshot(SESSION, ctx);
      expect(defaultSnap.activity.cooldownWait).not.toHaveProperty("account");

      // 2. sessions.list reports status "waiting", never "killed".
      const listed = await callSessionsList(ctx);
      const listedRow = listed.sessions.find((s) => s.key === SESSION);
      expect(listedRow?.status).toBe("waiting");

      // 3. Switching to another model on the SAME still-cooling provider keeps the queue parked.
      await callSessionsPatch({ key: SESSION, model: "openai-codex/gpt-6.3-mini" }, ctx);
      await service.drainNow();
      await service.waitForIdle();
      expect(ran).toEqual(["worker-overload:parked-1"]);
      expect(store.get(parked.deliveryId)?.availableAt).toBeGreaterThan(now + 60_000);

      // 4. Switching to a routable model (anthropic/claude-fable-5-2) clears waiting and drains at once.
      shouldFail = false;
      await callSessionsPatch({ key: SESSION, model: "anthropic/claude-fable-5-2" }, ctx);
      await service.drainNow();
      await service.waitForIdle();

      expect(ran).toEqual(["worker-overload:parked-1", "worker-overload:parked-1", "teammate:msg-1"]);
      expect(store.get(parked.deliveryId)).toBeUndefined();
      expect(store.get(teammate.deliveryId)).toBeUndefined();

      const updatedEntry = loadSessionEntry(SESSION).entry;
      expect(updatedEntry?.waiting).toBeUndefined();
      expect(updatedEntry?.status).not.toBe("killed");
      expect(updatedEntry?.status).not.toBe("waiting");
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "says that no model can answer while a message waits out an outage, and sends it at once on a routable model",
    async () => {
      // No account's reset is known here: only the queue's row waits.
      await clearSessionCooldownWait(SESSION);
      const store = createSessionInputQueueStore(getPlayerOneDb());
      let modelsAway = true;
      const service = createSessionInputDeliveryService({
        store,
        hasPersisted: () => false,
        trySteer: () => false,
        runTurn: async () => {
          if (modelsAway) {
            throw new SessionInputTurnFailedError("No account serves the model", "model_unavailable_on_account");
          }
        },
        appendFailureNotice: async () => {},
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
        pollMs: 60_000,
        outageRetry: { delayMs: () => FUTURE_OFFSET_MS },
      });
      activeService = service;
      service.start();
      setGatewayComposerQueueService({
        ...service,
        removeComposerItem: async (params) => service.removeComposerItem(params),
        notifySessionTurnEnded: () => {},
      });
      const waiting = service.deliver({
        sessionKey: SESSION,
        idempotencyKey: "teammate:outage-1",
        steerMode: "defer",
        input: { kind: "user", text: "Teammate update" },
      });
      await service.drainNow();
      await service.waitForIdle();

      const ctx = createContext([]);
      const { activity } = await resolveChatActivitySnapshot(SESSION, ctx, { ownerVisibility: true });
      expect(activity).toMatchObject({
        state: "waiting_for_reset",
        active: false,
        cooldownWait: { queuedCount: 1, outage: true },
      });
      // No account is named: none is known to be the cause.
      expect(activity.cooldownWait).not.toHaveProperty("account");

      modelsAway = false;
      await callSessionsPatch({ key: SESSION, model: "anthropic/claude-fable-5-2" }, ctx);
      await service.drainNow();
      await service.waitForIdle();
      expect(store.get(waiting.deliveryId)).toBeUndefined();
    },
  );
});
