import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migratePlayerOneDb, PLAYER_ONE_DB_SCHEMA_VERSION } from "../../player-one-db/schema.js";
import { OUTAGE_MAX_ATTEMPTS } from "./outage-retry.js";
import { createSessionInputDeliveryService, type SessionInputSteerCallbacks } from "./service.js";
import { createSessionInputQueueStore, dropQueuedSessionInputsForSession } from "./store.js";
import type { QueuedSessionInput, QueueSnapshot } from "./types.js";

function openTestDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  return db;
}

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
};

describe("server-held composer queue (schema, store, service)", () => {
  const dbs: DatabaseSync[] = [];
  const services: Array<{ stop: () => void }> = [];

  afterEach(() => {
    while (services.length > 0) {
      services.pop()?.stop();
    }
    while (dbs.length > 0) {
      dbs.pop()?.close();
    }
  });

  function makeDb(): DatabaseSync {
    const db = openTestDb();
    dbs.push(db);
    return db;
  }

  it("creates composer queue schema idempotently and migrates legacy session_input_queue tables", () => {
    const db = new DatabaseSync(":memory:");
    dbs.push(db);
    // Simulate a pre-T-1214 database that already has session_input_queue without composer columns.
    db.exec(`
      CREATE TABLE session_input_queue (
        delivery_id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        input_kind TEXT NOT NULL CHECK (input_kind IN ('user', 'system')),
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        available_at INTEGER NOT NULL,
        lease_owner TEXT,
        lease_expires_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (session_key, idempotency_key)
      );
    `);
    migratePlayerOneDb(db);
    migratePlayerOneDb(db);

    const cols = (db.prepare("PRAGMA table_info(session_input_queue)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(cols).toEqual(
      expect.arrayContaining([
        "composer_item",
        "item_kind",
        "order_key",
        "steer_mode",
        "display_text",
        "attachments_json",
        "patch_json",
        "unset_fields_json",
        "steer_reject_reason",
        "delivery_issue",
      ]),
    );
    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_composer_queue_state'")
        .all() as Array<{
        name: string;
      }>
    ).map((r) => r.name);
    expect(tables).toEqual(["session_composer_queue_state"]);
    const version = db.prepare("SELECT value FROM player_one_meta WHERE key = 'schema_version'").get() as {
      value: string;
    };
    expect(Number(version.value)).toBe(PLAYER_ONE_DB_SCHEMA_VERSION);
  });

  it("delivers queued composer messages durably in order with no browser connected and across restart", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:durable-order";

    // Enqueue two messages while no service is running (simulates browser disconnecting before delivery).
    const e1 = store.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "msg-1",
        input: { kind: "user", text: "First message" },
        steerMode: "defer",
      },
      displayText: "First message",
      steerMode: "defer",
      now: 1_000,
    });
    const e2 = store.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "msg-2",
        input: { kind: "user", text: "Second message" },
        steerMode: "defer",
      },
      displayText: "Second message",
      steerMode: "defer",
      now: 2_000,
    });
    expect(e1.status).toBe("queued");
    expect(e2.status).toBe("queued");

    // Start a fresh service (simulating gateway restart / no browser connected).
    const delivered: string[] = [];
    const snapshots: QueueSnapshot[] = [];
    const service = createSessionInputDeliveryService({
      store,
      logger,
      pollMs: 5_000,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async (item, _signal, onDispatchStart) => {
        onDispatchStart();
        delivered.push(item.payload.input.text);
      },
      appendFailureNotice: async () => {},
      onComposerQueueSnapshot: (snap) => snapshots.push(snap),
    });
    services.push(service);
    service.start();
    await service.waitForIdle();

    expect(delivered).toEqual(["First message", "Second message"]);
    const finalSnap = service.getComposerQueueSnapshot(sessionKey);
    expect(finalSnap.items).toEqual([]);
    expect(finalSnap.revision).toBeGreaterThan(e2.state.revision);
    // Revisions emitted on snapshots must be strictly monotonic.
    for (let i = 1; i < snapshots.length; i += 1) {
      expect(snapshots[i].revision).toBeGreaterThanOrEqual(snapshots[i - 1].revision);
    }
  });

  it("isolates composer pause to composer_item=1 rows while non-composer internal inputs stay unpaused and hidden", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:pause-isolation";

    const delivered: string[] = [];
    const service = createSessionInputDeliveryService({
      store,
      logger,
      pollMs: 5_000,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async (item, _signal, onDispatchStart) => {
        onDispatchStart();
        delivered.push(item.idempotencyKey);
      },
      appendFailureNotice: async () => {},
      onComposerQueueSnapshot: () => {},
    });
    services.push(service);

    service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "composer-1",
        input: { kind: "user", text: "Operator waiting" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });
    service.pauseComposerQueue({ sessionKey, pauseReason: "user" });
    service.deliver({
      sessionKey,
      idempotencyKey: "teammate:msg-99",
      input: {
        kind: "user",
        text: "Internal teammate wake",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main" },
      },
      steerMode: "defer",
    });

    // QueueSnapshot hides internal non-composer rows and shows composer row as paused.
    const snap = service.getComposerQueueSnapshot(sessionKey);
    expect(snap.paused).toBe(true);
    expect(snap.pauseReason).toBe("user");
    expect(snap.items.map((i) => i.idempotencyKey)).toEqual(["composer-1"]);
    expect(snap.items[0]?.state).toBe("paused");

    service.start();
    await service.drainNow();
    await service.waitForIdle();

    // Internal teammate row ran despite composer queue being paused; composer row stayed paused.
    expect(delivered).toEqual(["teammate:msg-99"]);
    expect(service.getComposerQueueSnapshot(sessionKey).items.map((i) => i.idempotencyKey)).toEqual(["composer-1"]);

    // Resuming composer queue delivers the operator message.
    service.resumeComposerQueue({ sessionKey });
    await service.waitForIdle();
    expect(delivered).toEqual(["teammate:msg-99", "composer-1"]);
  });

  it("never lets a queued fast mode count on the cost shown for an earlier change", () => {
    const sessionKey = "agent:main:fast-queue";
    const service = createSessionInputDeliveryService({
      store: createSessionInputQueueStore(makeDb()),
      logger,
      pollMs: 5_000,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async () => {},
      appendFailureNotice: async () => {},
      onComposerQueueSnapshot: () => {},
    });
    services.push(service);
    let changes = 0;
    const queue = (patch: Record<string, unknown>, unsetFields?: string[]) => {
      changes += 1;
      service.upsertComposerSessionSettings({
        sessionKey,
        author: { ownerAuthority: true },
        idempotencyKey: `fast-${changes}`,
        patch,
        ...(unsetFields ? { unsetFields } : {}),
      });
      return service.getComposerQueueSnapshot(sessionKey).items[0]?.patch;
    };
    const shown = { fastMode: true, fastModeCostShown: true };

    expect(queue(shown)).toEqual(shown);
    expect(queue({ thinkingLevel: "high" })).toEqual({ ...shown, thinkingLevel: "high" });
    expect(queue({ fastMode: false })).toEqual({ fastMode: false, thinkingLevel: "high" });
    // A page left open from before the cost was shown sends the switch alone.
    expect(queue({ fastMode: true })).toEqual({ fastMode: true, thinkingLevel: "high" });
    expect(queue(shown)).toEqual({ ...shown, thinkingLevel: "high" });
    expect(queue({}, ["fastMode"])).toEqual({ thinkingLevel: "high" });
  });

  it("holds lone-tail session-settings barrier visible, merges patches with unsetFields, blocks earlier steers, and applies atomically at turn boundary", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:settings-barrier";
    const events: string[] = [];
    let activeRunBusy = true;

    const service = createSessionInputDeliveryService({
      store,
      logger,
      pollMs: 5_000,
      hasPersisted: () => false,
      trySteer: (item, callbacks) => {
        if (!activeRunBusy) {
          return false;
        }
        events.push(`steer:${item.idempotencyKey}`);
        queueMicrotask(() => callbacks.onDrained());
        return true;
      },
      applyComposerSessionSettings: async (item) => {
        if (activeRunBusy) {
          events.push("settings:busy");
          return "busy";
        }
        events.push(`settings:applied:${JSON.stringify(item.patch)}`);
        return "applied";
      },
      runTurn: async (item, _signal, onDispatchStart) => {
        onDispatchStart();
        events.push(`turn:${item.idempotencyKey}`);
      },
      appendFailureNotice: async () => {},
      onComposerQueueSnapshot: () => {},
    });
    services.push(service);
    service.start();

    // 1. Enqueue lone-tail session-settings barrier.
    service.upsertComposerSessionSettings({
      sessionKey,
      author: { ownerAuthority: true },
      idempotencyKey: "set-1",
      patch: { model: "openai/gpt-5", thinkingLevel: "high" },
    });
    // 2. Merge second patch with unsetFields deleting thinkingLevel.
    service.upsertComposerSessionSettings({
      sessionKey,
      author: { ownerAuthority: true },
      idempotencyKey: "set-2",
      patch: { model: "anthropic/claude-opus-4-6" },
      unsetFields: ["thinkingLevel"],
    });
    await service.drainNow();
    await service.waitForIdle();

    // Lone-tail barrier stays visible and is NOT applied without a following message.
    const loneSnap = service.getComposerQueueSnapshot(sessionKey);
    expect(loneSnap.items).toHaveLength(1);
    expect(loneSnap.items[0]?.kind).toBe("session-settings");
    expect(loneSnap.items[0]?.patch).toEqual({ model: "anthropic/claude-opus-4-6" });
    expect(events).toEqual([]);

    // 3. Follow with an operator message (steerMode: "interrupt"): must NOT steer past the barrier!
    service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "after-settings",
        input: { kind: "user", text: "Run with new model" },
        steerMode: "interrupt",
      },
      steerMode: "interrupt",
    });
    await service.drainNow();
    await service.waitForIdle();
    expect(events).not.toContain("steer:after-settings");
    expect(events).toContain("settings:busy");

    // 4. Turn ends -> barrier applies atomically before the following message runs.
    activeRunBusy = false;
    service.notifySessionTurnEnded(sessionKey);
    await service.drainNow();
    await service.waitForIdle();

    expect(events.filter((e) => !e.startsWith("settings:busy"))).toEqual([
      `settings:applied:${JSON.stringify({ model: "anthropic/claude-opus-4-6" })}`,
      "turn:after-settings",
    ]);
    expect(service.getComposerQueueSnapshot(sessionKey).items).toEqual([]);
  });

  it("emits sequenced session.message before retiring chat.queue on steered delivery and prevents overtaking on rejected steer", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:steer-order";
    const timeline: string[] = [];
    let rejectFirstSteer = true;

    const service = createSessionInputDeliveryService({
      store,
      logger,
      pollMs: 500,
      hasPersisted: () => false,
      trySteer: (item, callbacks) => {
        if (rejectFirstSteer) {
          callbacks.onRefused?.("compacting");
          return false;
        }
        callbacks.onQueued?.();
        queueMicrotask(() => {
          // Simulate synchronous transcript append -> session.message publish before drain settles.
          timeline.push(`session.message:${item.idempotencyKey}`);
          callbacks.onDrained();
        });
        return true;
      },
      runTurn: async (item, _signal, onDispatchStart) => {
        onDispatchStart();
        timeline.push(`turn:${item.idempotencyKey}`);
      },
      appendFailureNotice: async () => {},
      onComposerQueueSnapshot: (snap) => {
        const summary = snap.items.map((i) => `${i.idempotencyKey}:${i.state}`).join(",");
        timeline.push(`chat.queue:${summary || "empty"}`);
      },
    });
    services.push(service);

    // Pause before starting so we can test steer rejection -> next_turn -> no overtaking cleanly.
    service.start();
    // Case A: Steered delivery emits session.message BEFORE chat.queue removes the item.
    rejectFirstSteer = false;
    service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "steer-ok",
        input: { kind: "user", text: "Steer me" },
        steerMode: "interrupt",
      },
      steerMode: "interrupt",
    });
    await service.waitForIdle();

    const msgIdx = timeline.indexOf("session.message:steer-ok");
    const retireIdx = timeline.lastIndexOf("chat.queue:empty");
    expect(msgIdx).toBeGreaterThanOrEqual(0);
    expect(retireIdx).toBeGreaterThan(msgIdx);

    // Case B: Earlier composer row with steerRejectReason blocks later composer row from steering past it.
    const row1 = store.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "m1-next-turn",
        input: { kind: "user", text: "First" },
        steerMode: "interrupt",
      },
      steerMode: "interrupt",
    });
    store.updateComposerItemFields({
      deliveryId: row1.deliveryId,
      sessionKey,
      steerRejectReason: "compacting",
    });
    const row2 = store.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "m2-behind",
        input: { kind: "user", text: "Second" },
        steerMode: "interrupt",
      },
      steerMode: "interrupt",
    });
    expect(store.hasEarlierComposerSteerBlocker(sessionKey, row2.deliveryId)).toBe(true);
  });

  it("runs audio preprocessing inside delivery before steer and cancels cleanly on remove", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:audio-prep";
    const statesSeen: string[] = [];
    let abortObserved = false;
    let resolvePrepStarted!: () => void;
    const prepStarted = new Promise<void>((resolve) => {
      resolvePrepStarted = resolve;
    });

    const service = createSessionInputDeliveryService({
      store,
      logger,
      pollMs: 5_000,
      hasPersisted: () => false,
      preprocessComposerAudio: async (_item, signal) => {
        resolvePrepStarted();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            abortObserved = true;
            reject(new Error("aborted"));
          });
        });
        return undefined;
      },
      trySteer: () => false,
      runTurn: async () => {},
      appendFailureNotice: async () => {},
      onComposerQueueSnapshot: (snap) => {
        for (const item of snap.items) {
          statesSeen.push(`${item.idempotencyKey}:${item.state}:${item.processingKind ?? ""}`);
        }
      },
    });
    services.push(service);
    service.start();

    service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "audio-1",
        input: {
          kind: "user",
          text: "[Audio message]",
          attachments: [
            {
              workspaceId: "ws-1",
              path: "voice/clip.webm",
              fileName: "clip.webm",
              mimeType: "audio/webm",
              size: 1024,
              origin: "voice-recorder",
            },
          ],
        },
        steerMode: "interrupt",
      },
      steerMode: "interrupt",
    });

    await prepStarted;
    expect(statesSeen).toContain("audio-1:preprocessing:audio");

    const removed = service.removeComposerItem({
      sessionKey,
      idempotencyKey: "audio-1",
      editor: { ownerAuthority: true },
    });
    expect(removed.cancelled).toBe(true);
    await service.waitForIdle();
    expect(abortObserved).toBe(true);
    expect(service.getComposerQueueSnapshot(sessionKey).items).toEqual([]);
  });

  it("someone else's remove leaves the operator's row exactly as it is, its voice preparation still running", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:audio-prep-not-author";
    let abortObserved = false;
    let resolvePrepStarted!: () => void;
    const prepStarted = new Promise<void>((resolve) => {
      resolvePrepStarted = resolve;
    });
    const service = createSessionInputDeliveryService({
      store,
      logger,
      pollMs: 5_000,
      hasPersisted: () => false,
      preprocessComposerAudio: async (_item, signal) => {
        resolvePrepStarted();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            abortObserved = true;
            reject(new Error("aborted"));
          });
        });
        return undefined;
      },
      trySteer: () => false,
      runTurn: async () => {},
      appendFailureNotice: async () => {},
    });
    services.push(service);
    service.start();
    service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "op-audio",
        input: {
          kind: "user",
          text: "[Audio message]",
          attachments: [
            {
              workspaceId: "ws-1",
              path: "voice/clip.webm",
              fileName: "clip.webm",
              mimeType: "audio/webm",
              size: 1024,
              origin: "voice-recorder",
            },
          ],
        },
        steerMode: "interrupt",
      },
      steerMode: "interrupt",
      steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
    });
    await prepStarted;

    const refused = service.removeComposerItem({
      sessionKey,
      idempotencyKey: "op-audio",
      editor: { ownerAuthority: false },
    });
    expect(refused.cancelled).toBe(false);
    expect(!refused.cancelled && refused.reason).toBe("not_author");
    expect(abortObserved).toBe(false);
    expect(service.getComposerQueueSnapshot(sessionKey).items.map((item) => item.idempotencyKey)).toEqual(["op-audio"]);

    expect(
      service.removeComposerItem({ sessionKey, idempotencyKey: "op-audio", editor: { ownerAuthority: true } })
        .cancelled,
    ).toBe(true);
    await service.waitForIdle();
    expect(abortObserved).toBe(true);
  });

  it("the store itself refuses someone else's remove, in its own transaction", () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:store-not-author";
    store.enqueueComposerMessage({
      delivery: { sessionKey, idempotencyKey: "op-1", input: { kind: "user", text: "mine" }, steerMode: "defer" },
      steerMode: "defer",
      steerProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
    });
    const refused = store.removeComposerItem({ sessionKey, idempotencyKey: "op-1", editor: { ownerAuthority: false } });
    expect(refused.cancelled).toBe(false);
    expect(!refused.cancelled && refused.reason).toBe("not_author");
    expect(store.findComposerItemByKey(sessionKey, "op-1")).toBeDefined();
  });

  it("reverts unread steered composer items to paused on abort while keeping read items un-reverted", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:abort-revert";
    let queuedSignal!: () => void;
    const steerQueued = new Promise<void>((resolve) => {
      queuedSignal = resolve;
    });
    const withdrawn: string[] = [];

    const service = createSessionInputDeliveryService({
      store,
      logger,
      pollMs: 500,
      hasPersisted: () => false,
      trySteer: (_item, callbacks) => {
        callbacks.onQueued?.();
        queuedSignal();
        return true;
      },
      withdrawSteer: (deliveryId) => {
        withdrawn.push(deliveryId);
        return "withdrawn";
      },
      runTurn: async () => {},
      appendFailureNotice: async () => {},
      onComposerQueueSnapshot: () => {},
    });
    services.push(service);
    service.start();

    const enq = service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "steered-1",
        input: { kind: "user", text: "Steered unread" },
        steerMode: "interrupt",
      },
      steerMode: "interrupt",
    });
    await steerQueued;

    const paused = service.pauseComposerQueue({
      sessionKey,
      pauseReason: "user",
      revertUnread: true,
    });
    await service.waitForIdle();

    expect(withdrawn).toEqual([enq.deliveryId]);
    expect(paused.queue.paused).toBe(true);
    expect(paused.queue.pauseReason).toBe("user");
    expect(paused.queue.items).toHaveLength(1);
    expect(paused.queue.items[0]?.idempotencyKey).toBe("steered-1");
    expect(paused.queue.items[0]?.state).toBe("paused");
    expect(paused.queue.items[0]?.editable).toBe(true);
  });

  describe("a queue that goes on again after a Stop", () => {
    const sessionKey = "agent:main:webchat:goes-on-after-stop";

    /**
     * A chat whose turn is streaming, then stopped and still ending, then gone. While it ends a steer is armed for the
     * next run; when it is gone nothing collects the armed ones, as when the session's lane goes quiet.
     */
    function makeStoppedChat(withdrawal: "withdrawn" | "stopping") {
      const db = makeDb();
      const store = createSessionInputQueueStore(db);
      const ran: string[] = [];
      const steered = new Map<string, SessionInputSteerCallbacks>();
      const armed = new Map<string, SessionInputSteerCallbacks>();
      let turn: "streaming" | "ending" | "gone" = "streaming";
      const service = createSessionInputDeliveryService({
        store,
        logger,
        pollMs: 60_000,
        hasPersisted: () => false,
        trySteer: (item, callbacks) => {
          if (turn === "streaming" && item.composerItem) {
            steered.set(item.idempotencyKey, callbacks);
            callbacks.onQueued?.();
            return true;
          }
          if (turn === "ending") {
            armed.set(item.deliveryId, callbacks);
            callbacks.onArmed?.();
            return true;
          }
          callbacks.onRefused?.(turn === "streaming" ? "origin_mismatch" : "no_active_run");
          return false;
        },
        withdrawSteer: () => withdrawal,
        releaseArmedSteer: (item) => void armed.delete(item.deliveryId),
        runTurn: async (item, _signal, onDispatchStart) => {
          onDispatchStart();
          ran.push(item.idempotencyKey);
        },
        appendFailureNotice: async () => {},
        onComposerQueueSnapshot: () => {},
      });
      services.push(service);
      // The streaming turn keeps the drain off the chat: the teammates' rows are leased meanwhile.
      const holdTeammates = (until: number | null) =>
        db
          .prepare("UPDATE session_input_queue SET lease_owner = ?, lease_expires_at = ? WHERE composer_item = 0")
          .run(until === null ? null : "running-turn", until);
      return {
        store,
        service,
        ran,
        steered,
        armed,
        holdTeammates,
        teammateWrites: (idempotencyKey: string) =>
          service.deliver({
            sessionKey,
            idempotencyKey,
            input: {
              kind: "user",
              text: idempotencyKey,
              inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main" },
            },
            steerMode: "defer",
          }),
        operatorWrites: (idempotencyKey: string) =>
          service.enqueueComposerMessage({
            delivery: {
              sessionKey,
              idempotencyKey,
              input: { kind: "user", text: idempotencyKey },
              steerMode: "interrupt",
            },
            steerMode: "interrupt",
          }),
        stopTurn: () => {
          turn = "ending";
          holdTeammates(null);
        },
        endTurn: () => {
          turn = "gone";
          for (const callbacks of armed.values()) {
            callbacks.onExpired?.();
          }
          armed.clear();
        },
      };
    }

    it.each(["withdrawn", "stopping"] as const)(
      "runs the operator's messages next, before older ones from other sessions (steer %s)",
      async (withdrawal) => {
        const chat = makeStoppedChat(withdrawal);
        chat.teammateWrites("teammate-1");
        chat.teammateWrites("teammate-2");
        chat.holdTeammates(Date.now() + 600_000);
        chat.service.start();
        chat.operatorWrites("operator-1");
        chat.operatorWrites("operator-2");
        await vi.waitFor(() => expect(chat.steered.has("operator-1")).toBe(true));

        // Stop, then the queue goes on while the stopped turn is still ending.
        chat.stopTurn();
        chat.service.pauseComposerQueue({ sessionKey, pauseReason: "user", revertUnread: true });
        chat.service.resumeComposerQueue({ sessionKey });
        for (const callbacks of chat.steered.values()) {
          callbacks.onLost("aborted");
        }
        await vi.waitFor(() => expect(chat.armed.size).toBe(1));
        await chat.service.drainNow();
        expect(chat.ran).toEqual([]);

        chat.endTurn();
        await vi.waitFor(() => expect(chat.store.countQueued()).toBe(0));
        expect(chat.ran).toEqual(["operator-1", "operator-2", "teammate-1", "teammate-2"]);
      },
    );

    it("moves the operator's rows and settings changes ahead in their own order, and later rows stay behind", () => {
      const chat = makeStoppedChat("withdrawn");
      const order = () => {
        const claimed: string[] = [];
        for (;;) {
          const [head] = chat.store.claimReadyHeads({ owner: "reader", now: Date.now(), leaseMs: 60_000, limit: 5 });
          if (!head) {
            return claimed;
          }
          claimed.push(head.idempotencyKey);
          chat.store.finish({
            deliveryId: head.deliveryId,
            owner: "reader",
            sessionKey,
            idempotencyKey: head.idempotencyKey,
            outcome: "processed",
            now: Date.now(),
          });
        }
      };
      chat.teammateWrites("teammate-1");
      chat.operatorWrites("operator-1");
      chat.service.upsertComposerSessionSettings({
        sessionKey,
        idempotencyKey: "settings-1",
        patch: { model: "openai/gpt-5" },
        author: { ownerAuthority: true },
      });
      chat.operatorWrites("operator-2");
      chat.service.pauseComposerQueue({ sessionKey, pauseReason: "user" });
      chat.service.resumeComposerQueue({ sessionKey });
      chat.teammateWrites("teammate-2");
      chat.operatorWrites("operator-3");

      expect(order()).toEqual(["operator-1", "settings-1", "operator-2", "teammate-1", "teammate-2", "operator-3"]);
    });

    it("still puts a restart continuation before a queue that moved ahead", () => {
      const chat = makeStoppedChat("withdrawn");
      chat.teammateWrites("teammate-1");
      chat.operatorWrites("operator-1");
      chat.service.pauseComposerQueue({ sessionKey, pauseReason: "user" });
      chat.service.resumeComposerQueue({ sessionKey });
      chat.store.enqueue({
        sessionKey,
        idempotencyKey: "restart-continuation",
        input: { kind: "user", text: "Continue" },
        consumeOnClaim: true,
      });

      const claimed = chat.store.claimReadyHeads({ owner: "reader", now: Date.now(), leaseMs: 60_000, limit: 5 });
      expect(claimed.map((item) => item.idempotencyKey)).toEqual(["restart-continuation"]);
    });
  });

  it("preserves session-settings barriers when reordering waiting messages and supports edit and clear", () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:edit-reorder-clear";

    const service = createSessionInputDeliveryService({
      store,
      logger,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async () => {},
      appendFailureNotice: async () => {},
      onComposerQueueSnapshot: () => {},
    });
    services.push(service);

    service.enqueueComposerMessage({
      delivery: { sessionKey, idempotencyKey: "m1", input: { kind: "user", text: "One" }, steerMode: "defer" },
      steerMode: "defer",
    });
    service.enqueueComposerMessage({
      delivery: { sessionKey, idempotencyKey: "m2", input: { kind: "user", text: "Two" }, steerMode: "defer" },
      steerMode: "defer",
    });
    service.upsertComposerSessionSettings({
      sessionKey,
      author: { ownerAuthority: true },
      idempotencyKey: "s1",
      patch: { model: "openai/gpt-5" },
    });
    service.enqueueComposerMessage({
      delivery: { sessionKey, idempotencyKey: "m3", input: { kind: "user", text: "Three" }, steerMode: "defer" },
      steerMode: "defer",
    });

    // Attempt to drag m3 across the s1 barrier alongside reordering m2 before m1:
    // m1 and m2 swap cleanly within their segment, while m3 stays strictly after s1!
    const reordered = service.reorderComposerQueue({
      sessionKey,
      orderedIds: ["m3", "m2", "m1"],
      editor: { ownerAuthority: true },
    });
    expect(reordered.queue.items.map((i) => i.idempotencyKey)).toEqual(["m2", "m1", "s1", "m3"]);

    // Edit m2 in place preserving order.
    const edited = service.editComposerItem({
      sessionKey,
      idempotencyKey: "m2",
      text: "Two edited",
      displayText: "Two edited",
      editor: { ownerAuthority: true },
    });
    expect(edited.ok).toBe(true);
    expect(edited.queue.items.map((i) => i.idempotencyKey)).toEqual(["m2", "m1", "s1", "m3"]);
    expect(edited.queue.items[0]?.text).toBe("Two edited");

    // Clear removes waiting messages while keeping the session-settings barrier.
    const cleared = service.clearComposerQueue({ sessionKey, editor: { ownerAuthority: true } });
    expect(cleared.removedCount).toBe(3);
    expect(cleared.queue.items.map((i) => i.idempotencyKey)).toEqual(["s1"]);
  });

  it("never delivers an already-delivered item again under a new attempt id or lease retry", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:no-redeliver";
    const persistedKeys = new Set<string>();
    const runAttempts: Array<{ deliveryId: string; idempotencyKey: string; runDispatchId?: string }> = [];

    const service = createSessionInputDeliveryService({
      store,
      logger,
      pollMs: 50,
      hasPersisted: (item: QueuedSessionInput) => persistedKeys.has(item.idempotencyKey),
      trySteer: () => false,
      runTurn: async (item, _signal, onDispatchStart) => {
        onDispatchStart();
        runAttempts.push({
          deliveryId: item.deliveryId,
          idempotencyKey: item.idempotencyKey,
          runDispatchId: item.payload.runDispatchId,
        });
        persistedKeys.add(item.idempotencyKey);
      },
      appendFailureNotice: async () => {},
      onComposerQueueSnapshot: () => {},
    });
    services.push(service);
    service.start();

    // 1. First delivery runs once and persists into transcript + receipt.
    const first = service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "stable-client-id-1",
        input: { kind: "user", text: "Deliver me once" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });
    expect(first.status).toBe("queued");
    await service.waitForIdle();
    expect(runAttempts).toHaveLength(1);

    // 2. Attempting to re-enqueue with the same client idempotencyKey (even as a brand-new attempt) is refused as processed.
    const repeat = service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "stable-client-id-1",
        input: { kind: "user", text: "Deliver me once" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });
    expect(repeat.status).toBe("processed");

    // 3. Even if a fresh queue row with a brand-new deliveryId & runDispatchId (new attempt id)
    // somehow existed for a clientMessageId already present in transcript (e.g. crash before receipt),
    // hasPersisted settles it without running a second turn!
    db.prepare("DELETE FROM session_input_receipts WHERE session_key = ? AND idempotency_key = ?").run(
      sessionKey,
      "stable-client-id-1",
    );
    const secondAttempt = service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "stable-client-id-1",
        input: { kind: "user", text: "Deliver me once" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });
    expect(secondAttempt.status).toBe("queued");
    expect(secondAttempt.deliveryId).not.toBe(first.deliveryId);
    await service.waitForIdle();

    expect(runAttempts).toHaveLength(1);
    expect(service.getComposerQueueSnapshot(sessionKey).items).toEqual([]);
  });

  it("defers waiting session-settings barrier quietly while isComposerSessionBusy is true with zero revision bumps or broadcasts", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:settings-quiet-busy";
    let busy = true;
    const applied: Array<Record<string, unknown>> = [];
    const broadcasts: QueueSnapshot[] = [];

    const service = createSessionInputDeliveryService({
      store,
      logger,
      pollMs: 5_000,
      hasPersisted: () => false,
      trySteer: () => false,
      isComposerSessionBusy: () => busy,
      applyComposerSessionSettings: async (item) => {
        applied.push(item.patch ?? {});
        return "applied";
      },
      runTurn: async (_item, _signal, onDispatchStart) => {
        onDispatchStart();
      },
      appendFailureNotice: async () => {},
      onComposerQueueSnapshot: (snap) => broadcasts.push(snap),
    });
    services.push(service);
    service.start();

    service.upsertComposerSessionSettings({
      sessionKey,
      author: { ownerAuthority: true },
      idempotencyKey: "quiet-set-1",
      patch: { model: "openai/gpt-5" },
    });
    service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "quiet-msg-1",
        input: { kind: "user", text: "After quiet barrier" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });

    const revBeforeDrain = service.getComposerQueueSnapshot(sessionKey).revision;
    const broadcastsBeforeDrain = broadcasts.length;

    await service.drainNow();
    await service.waitForIdle();

    expect(applied).toEqual([]);
    expect(service.getComposerQueueSnapshot(sessionKey).revision).toBe(revBeforeDrain);
    expect(broadcasts.length).toBe(broadcastsBeforeDrain);
    expect(service.getComposerQueueSnapshot(sessionKey).items[0]?.state).toBe("queued");

    // Once the active turn ends, notifySessionTurnEnded pulls the barrier forward and applies it.
    busy = false;
    service.notifySessionTurnEnded(sessionKey);
    await service.drainNow();
    await service.waitForIdle();

    expect(applied).toEqual([{ model: "openai/gpt-5" }]);
    expect(service.getComposerQueueSnapshot(sessionKey).items).toEqual([]);
  });

  it("strips inline attachment content from QueueSnapshot while preserving payload bytes and cleans composer state on drop", () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:nit-snapshot-and-drop";

    const service = createSessionInputDeliveryService({
      store,
      logger,
      pollMs: 60_000,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async () => {},
      appendFailureNotice: async () => {},
      onComposerQueueSnapshot: () => {},
    });
    services.push(service);

    service.pauseComposerQueue({ sessionKey, pauseReason: "user" });
    service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "att-item-1",
        input: {
          kind: "user",
          text: "With image",
          composerAttachments: [{ mimeType: "image/png", fileName: "shot.png", content: "BASE64_SECRET_BYTES" }],
        },
        steerMode: "defer",
      },
      attachments: [{ mimeType: "image/png", fileName: "shot.png", content: "BASE64_SECRET_BYTES" }],
      steerMode: "defer",
    });

    const snap = service.getComposerQueueSnapshot(sessionKey);
    expect(snap.items[0]?.attachments).toEqual([{ mimeType: "image/png", fileName: "shot.png" }]);
    const storedRow = store.findComposerItemByKey(sessionKey, "att-item-1");
    expect(storedRow?.payload.input.kind === "user" && storedRow.payload.input.composerAttachments).toEqual([
      { mimeType: "image/png", fileName: "shot.png", content: "BASE64_SECRET_BYTES" },
    ]);

    service.pauseComposerQueue({ sessionKey, pauseReason: "user" });
    expect(service.getComposerQueueSnapshot(sessionKey).paused).toBe(true);

    dropQueuedSessionInputsForSession(db, sessionKey, { queuedBefore: Date.now() + 10_000 });
    const afterDrop = service.getComposerQueueSnapshot(sessionKey);
    expect(afterDrop.paused).toBe(false);
    expect(afterDrop.pauseReason).toBeNull();
    expect(afterDrop.items).toEqual([]);
  });

  it("retries only the named failed message when resumeComposerQueue receives idempotencyKey, while full resume retries all failed rows", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:retry-one-failed";
    const ran: string[] = [];
    const failIds = new Set<string>(["fail-1", "fail-2"]);

    const service = createSessionInputDeliveryService({
      store,
      logger,
      pollMs: 60_000,
      maxAttempts: 1,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async (item, _signal, onDispatchStart) => {
        onDispatchStart();
        ran.push(item.idempotencyKey);
        if (failIds.has(item.idempotencyKey)) {
          throw new Error(`temporary error for ${item.idempotencyKey}`);
        }
      },
      appendFailureNotice: async () => {},
      onComposerQueueSnapshot: () => {},
    });
    services.push(service);
    service.start();

    service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "fail-1",
        input: { kind: "user", text: "First failed message" },
        steerMode: "interrupt",
      },
      steerMode: "interrupt",
    });
    service.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "fail-2",
        input: { kind: "user", text: "Second failed message" },
        steerMode: "interrupt",
      },
      steerMode: "interrupt",
    });

    await service.drainNow();
    await service.waitForIdle();

    expect(ran).toEqual(["fail-1", "fail-2"]);
    const heldSnap = service.getComposerQueueSnapshot(sessionKey);
    expect(heldSnap.paused).toBe(false);
    expect(heldSnap.items.map((item) => [item.idempotencyKey, item.state])).toEqual([
      ["fail-1", "failed"],
      ["fail-2", "failed"],
    ]);

    // Both messages would now succeed if retried; single-row Try again on fail-2 sends only fail-2.
    failIds.clear();
    ran.length = 0;

    // Retrying a missing id is a no-op without bumping revision.
    const revBeforeMissing = service.getComposerQueueSnapshot(sessionKey).revision;
    const missingRes = service.resumeComposerQueue({ sessionKey, idempotencyKey: "no-such-row" });
    expect(missingRes.queue.revision).toBe(revBeforeMissing);

    const retryTwo = service.resumeComposerQueue({ sessionKey, idempotencyKey: "fail-2" });
    expect(retryTwo.queue.paused).toBe(false);
    expect(retryTwo.queue.items.map((item) => [item.idempotencyKey, item.state])).toEqual([
      ["fail-1", "failed"],
      ["fail-2", "queued"],
    ]);

    await service.drainNow();
    await service.waitForIdle();

    expect(ran).toEqual(["fail-2"]);
    expect(service.getComposerQueueSnapshot(sessionKey).items.map((item) => [item.idempotencyKey, item.state])).toEqual(
      [["fail-1", "failed"]],
    );

    // Single-row retry does not unpause a paused queue.
    service.pauseComposerQueue({ sessionKey, pauseReason: "user" });
    const revWhilePaused = service.getComposerQueueSnapshot(sessionKey).revision;
    const whilePaused = service.resumeComposerQueue({ sessionKey, idempotencyKey: "fail-1" });
    expect(whilePaused.queue.paused).toBe(true);
    expect(whilePaused.queue.revision).toBe(revWhilePaused);
    expect(whilePaused.queue.items.map((item) => [item.idempotencyKey, item.state])).toEqual([["fail-1", "failed"]]);

    // Full queue resume (no idempotencyKey) still unpauses and sends every remaining failed message.
    ran.length = 0;
    const fullResume = service.resumeComposerQueue({ sessionKey });
    expect(fullResume.queue.paused).toBe(false);
    expect(fullResume.queue.items.map((item) => [item.idempotencyKey, item.state])).toEqual([["fail-1", "queued"]]);

    await service.drainNow();
    await service.waitForIdle();

    expect(ran).toEqual(["fail-1"]);
    expect(service.getComposerQueueSnapshot(sessionKey).items).toEqual([]);
  });

  it("caps attempts at 1 on single-row Try again so a row at claimAttemptLimit runs", async () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:retry-caps-attempts";
    const ran: string[] = [];
    const notices: string[] = [];

    const service = createSessionInputDeliveryService({
      store,
      logger,
      pollMs: 60_000,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async (item, _signal, onDispatchStart) => {
        onDispatchStart();
        ran.push(item.idempotencyKey);
      },
      appendFailureNotice: async (item) => {
        notices.push(item.idempotencyKey);
      },
      onComposerQueueSnapshot: () => {},
    });
    services.push(service);

    const exhausted = store.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "exhausted-1",
        input: { kind: "user", text: "Retry after outage cap" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });
    const other = store.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "other-failed-2",
        input: { kind: "user", text: "Keep me held" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });
    const unattempted = store.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "unattempted-3",
        input: { kind: "user", text: "Failed before running" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });
    db.prepare(
      "UPDATE session_input_queue SET attempts = ?, delivery_issue = ?, last_error = ? WHERE delivery_id = ?",
    ).run(OUTAGE_MAX_ATTEMPTS, "All models unavailable", "All models unavailable", exhausted.deliveryId);
    db.prepare(
      "UPDATE session_input_queue SET attempts = ?, delivery_issue = ?, last_error = ? WHERE delivery_id = ?",
    ).run(OUTAGE_MAX_ATTEMPTS, "All models unavailable", "All models unavailable", other.deliveryId);
    db.prepare("UPDATE session_input_queue SET delivery_issue = ? WHERE delivery_id = ?").run(
      "No provider can transcribe voice recordings",
      unattempted.deliveryId,
    );

    service.start();
    const res = service.resumeComposerQueue({ sessionKey, idempotencyKey: "exhausted-1" });
    expect(res.queue.items.map((item) => [item.idempotencyKey, item.state])).toEqual([
      ["exhausted-1", "queued"],
      ["other-failed-2", "failed"],
      ["unattempted-3", "failed"],
    ]);
    expect(store.findComposerItemByKey(sessionKey, "exhausted-1")?.attempts).toBe(1);
    expect(store.findComposerItemByKey(sessionKey, "other-failed-2")?.attempts).toBe(OUTAGE_MAX_ATTEMPTS);

    await service.drainNow();
    await service.waitForIdle();

    const states = () =>
      service.getComposerQueueSnapshot(sessionKey).items.map((item) => [item.idempotencyKey, item.state]);
    expect(ran).toEqual(["exhausted-1"]);
    expect(notices).toEqual([]);
    expect(store.deliveryStatus({ sessionKey, idempotencyKey: "exhausted-1" }).status).toBe("processed");
    expect(states()).toEqual([
      ["other-failed-2", "failed"],
      ["unattempted-3", "failed"],
    ]);

    // An unattempted row keeps attempts at 0 (MIN(0, 1) === 0).
    service.resumeComposerQueue({ sessionKey, idempotencyKey: "unattempted-3" });
    expect(store.findComposerItemByKey(sessionKey, "unattempted-3")?.attempts).toBe(0);

    await service.drainNow();
    await service.waitForIdle();

    expect(ran).toEqual(["exhausted-1", "unattempted-3"]);
    expect(states()).toEqual([["other-failed-2", "failed"]]);
  });

  it("leaves every other row's order as it was on single-row Try again", () => {
    const db = makeDb();
    const store = createSessionInputQueueStore(db);
    const sessionKey = "agent:main:webchat:retry-preserves-order";
    const service = createSessionInputDeliveryService({
      store,
      logger,
      pollMs: 60_000,
      hasPersisted: () => false,
      trySteer: () => false,
      runTurn: async () => {},
      appendFailureNotice: async () => {},
      onComposerQueueSnapshot: () => {},
    });
    services.push(service);

    // Operator's own message was already placed ahead when it was written, then failed.
    const failed = store.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "failed-1",
        input: { kind: "user", text: "Operator message that failed" },
        steerMode: "defer",
      },
      steerMode: "defer",
      operatorConnection: true,
    });
    db.prepare("UPDATE session_input_queue SET attempts = 1, delivery_issue = ? WHERE delivery_id = ?").run(
      "Temporary failure",
      failed.deliveryId,
    );

    // Another session's row arrives, followed by a settings row and a non-operator composer row behind it.
    store.enqueue({
      sessionKey,
      idempotencyKey: "teammate-1",
      input: {
        kind: "user",
        text: "From another session",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main" },
      },
      steerMode: "defer",
    });
    store.upsertComposerSessionSettings({
      sessionKey,
      author: { ownerAuthority: true },
      idempotencyKey: "settings-1",
      patch: { model: "openai/gpt-5" },
    });
    store.enqueueComposerMessage({
      delivery: {
        sessionKey,
        idempotencyKey: "non-operator-1",
        input: { kind: "user", text: "Queued without operatorConnection" },
        steerMode: "defer",
      },
      steerMode: "defer",
    });

    const readOrder = () => {
      const rows = db
        .prepare(
          `SELECT idempotency_key, COALESCE(order_key, rowid) AS pos
             FROM session_input_queue
            WHERE session_key = ?
            ORDER BY COALESCE(order_key, rowid) ASC, rowid ASC`,
        )
        .all(sessionKey) as Array<{ idempotency_key: string; pos: number }>;
      return rows.map((row) => [row.idempotency_key, row.pos] as const);
    };

    const orderBefore = readOrder();
    expect(orderBefore.map(([key]) => key)).toEqual(["failed-1", "teammate-1", "settings-1", "non-operator-1"]);
    const beforeSnap = service.getComposerQueueSnapshot(sessionKey);
    expect(beforeSnap.items.map((item) => [item.idempotencyKey, item.state])).toEqual([
      ["failed-1", "failed"],
      ["settings-1", "queued"],
      ["non-operator-1", "queued"],
    ]);

    const res = service.resumeComposerQueue({ sessionKey, idempotencyKey: "failed-1" });
    expect(res.queue.revision).toBe(beforeSnap.revision + 1);
    expect(res.queue.items.map((item) => [item.idempotencyKey, item.state])).toEqual([
      ["failed-1", "queued"],
      ["settings-1", "queued"],
      ["non-operator-1", "queued"],
    ]);
    expect(readOrder()).toEqual(orderBefore);

    const claimed: string[] = [];
    for (;;) {
      const [head] = store.claimReadyHeads({ owner: "reader", now: Date.now(), leaseMs: 60_000, limit: 5 });
      if (!head) {
        break;
      }
      claimed.push(head.idempotencyKey);
      store.finish({
        deliveryId: head.deliveryId,
        owner: "reader",
        sessionKey,
        idempotencyKey: head.idempotencyKey,
        outcome: "processed",
        now: Date.now(),
      });
    }
    expect(claimed).toEqual(["failed-1", "teammate-1", "settings-1", "non-operator-1"]);
  });
});
