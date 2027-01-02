/**
 * A composer row that runs as its own turn rather than steering (the running reply refused the steer while it
 * compacted, say, or the message carries inline picture bytes) leaves the queue when its own message is written to
 * the transcript, not when the turn ends (D-3a7025f60c59). Before, it stayed "delivering" for the whole turn: on a
 * long turn the person saw their message in the thread and still in the queue.
 *
 * Through the real queue store, the real transcript event (`emitSessionTranscriptUpdate`) and the real listener
 * (`onUserMessagePersisted`); only the turn itself is a fake that writes the user row and then waits.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { emitSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { SessionInputTurnFailedError } from "./outage-retry.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore, type SessionInputQueueStore } from "./store.js";
import type { QueuedSessionInput, QueueSnapshot } from "./types.js";
import { onUserMessagePersisted } from "./user-message-persisted.js";

const SESSION = "agent:main:webchat:turn-entry";
const OPERATOR: InputProvenance = { kind: "external_user", sourceChannel: "webchat", origin: "operator" };
const OWNER = { ownerAuthority: true } as const;
const NOT_AUTHOR = { ownerAuthority: false } as const;

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
const dbs: DatabaseSync[] = [];
const services: Array<{ stop(): void }> = [];

afterEach(() => {
  for (const service of services.splice(0)) {
    service.stop();
  }
  for (const db of dbs.splice(0)) {
    db.close();
  }
});

/** The user row a turn writes for its message, as the transcript guard publishes it. */
function writeUserRow(params: { clientMessageId: string; sessionKey?: string; role?: string }): void {
  emitSessionTranscriptUpdate({
    sessionFile: "/tmp/turn-entry.jsonl",
    sessionKey: params.sessionKey ?? SESSION,
    message: { role: params.role ?? "user", content: "this tells me nothing", clientMessageId: params.clientMessageId },
    messageId: `entry-${params.clientMessageId}`,
    messageSeq: 7,
  });
}

/** Past the microtask the service waits for before it retires a row. */
const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

type Turn = {
  item: QueuedSessionInput;
  signal: AbortSignal;
  markOwnTurnStarted(): void;
  end(): void;
  fail(error: Error): void;
};

/** `refuse`: why the running reply takes no message. */
function startQueue(options: { subscribe?: boolean; writeRowOnStart?: boolean; refuse?: string } = {}) {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  dbs.push(db);
  const store: SessionInputQueueStore = createSessionInputQueueStore(db);
  const snapshots: QueueSnapshot[] = [];
  const turns: Turn[] = [];
  let turnStarted: () => void = () => {};
  const service = createSessionInputDeliveryService({
    store,
    logger,
    pollMs: 60_000,
    hasPersisted: () => false,
    trySteer: (_item, callbacks) => {
      if (options.refuse) {
        callbacks.onRefused?.(options.refuse);
      }
      return false;
    },
    runTurn: (item, signal, onDispatchStart, _withdrawSignal, onOwnTurnStarted) =>
      new Promise<void>((resolve, reject) => {
        onDispatchStart();
        turns.push({
          item,
          signal,
          markOwnTurnStarted: () => onOwnTurnStarted?.(),
          end: resolve,
          fail: reject,
        });
        if (options.writeRowOnStart !== false) {
          writeUserRow({ clientMessageId: item.idempotencyKey });
        }
        turnStarted();
      }),
    appendFailureNotice: async () => {},
    onComposerQueueSnapshot: (snapshot) => snapshots.push(snapshot),
    ...(options.subscribe === false ? {} : { subscribeUserMessagePersisted: onUserMessagePersisted }),
  });
  services.push(service);
  const nextTurn = () =>
    new Promise<void>((resolve) => {
      turnStarted = resolve;
    });
  return { store, service, snapshots, turns, nextTurn };
}

type Queue = ReturnType<typeof startQueue>;

/** A message with a picture queued from the composer while the agent is busy; the fake run takes no steers. */
function queuePicture(service: Queue["service"], idempotencyKey: string, text: string) {
  return service.enqueueComposerMessage({
    delivery: { sessionKey: SESSION, idempotencyKey, input: { kind: "user", text }, steerMode: "defer" },
    steerMode: "defer",
    displayText: text,
    attachments: [{ fileName: "image (3).png", mimeType: "image/png" }],
    steerProvenance: OPERATOR,
  });
}

const listed = (service: Queue["service"]) =>
  service.getComposerQueueSnapshot(SESSION).items.map((item) => `${item.idempotencyKey}:${item.state}`);

describe("the queue marks a message that goes as a turn of its own", () => {
  const marks = (service: Queue["service"]) =>
    service
      .getComposerQueueSnapshot(SESSION)
      .items.map((item) => `${item.idempotencyKey}:${item.state}:${item.ownTurn === true}`);
  const queueTyped = (service: Queue["service"], idempotencyKey: string) =>
    service.enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey,
        input: { kind: "user", text: "and this" },
        steerMode: "interrupt",
      },
      steerMode: "interrupt",
      displayText: "and this",
      steerProvenance: OPERATOR,
    });

  it("one that never joins a reply has the mark while it waits and once it is handed over", async () => {
    const { service, nextTurn } = startQueue({ writeRowOnStart: false });
    queuePicture(service, "pic-1", "look at this");
    queueTyped(service, "typed-2");
    expect(marks(service)).toEqual(["pic-1:queued:true", "typed-2:queued:false"]);

    const started = nextTurn();
    service.start();
    await started;
    expect(marks(service)[0]).toBe("pic-1:delivering:true");
  });

  it("one that could join has it only once no reply took it", async () => {
    const { service, snapshots, nextTurn } = startQueue({ writeRowOnStart: false, refuse: "origin_mismatch" });
    queueTyped(service, "typed-1");
    expect(marks(service)).toEqual(["typed-1:queued:false"]);

    const started = nextTurn();
    service.start();
    await started;
    expect(marks(service)).toEqual(["typed-1:delivering:true"]);
    // The page hears of it: the last list sent has the mark too.
    expect(snapshots.at(-1)?.items[0]).toMatchObject({ state: "delivering", ownTurn: true });
    expect(snapshots.at(-1)?.items[0]?.ownTurnStarted).toBeUndefined();
  });

  it("marks ownTurnStarted and publishes when its own reply begins, ignores repeats and post-entry calls, and clears on failure", async () => {
    const { service, snapshots, turns, nextTurn } = startQueue({ writeRowOnStart: false });
    queuePicture(service, "pic-1", "look at this");
    const started = nextTurn();
    service.start();
    await started;

    const beforeStartRev = service.getComposerQueueSnapshot(SESSION).revision;
    expect(service.getComposerQueueSnapshot(SESSION).items[0]).toMatchObject({
      idempotencyKey: "pic-1",
      state: "delivering",
      ownTurn: true,
    });
    expect(service.getComposerQueueSnapshot(SESSION).items[0]?.ownTurnStarted).toBeUndefined();

    const snapsBefore = snapshots.length;
    turns[0]?.markOwnTurnStarted();
    expect(snapshots.length).toBe(snapsBefore + 1);
    expect(snapshots.at(-1)?.revision).toBeGreaterThan(beforeStartRev);
    expect(snapshots.at(-1)?.items[0]).toMatchObject({
      idempotencyKey: "pic-1",
      state: "delivering",
      ownTurn: true,
      ownTurnStarted: true,
    });

    // A repeated callback is a no-op.
    turns[0]?.markOwnTurnStarted();
    expect(snapshots.length).toBe(snapsBefore + 1);

    // If the turn fails before the user message is written, ownTurnStarted clears with the live state
    // and a fresh snapshot is pushed so already-open clients do not stay stuck on "delivering".
    const snapsBeforeFail = snapshots.length;
    turns[0]?.fail(new Error("temporary provider failure"));
    await service.waitForIdle();
    expect(service.getComposerQueueSnapshot(SESSION).items[0]).toMatchObject({
      idempotencyKey: "pic-1",
      state: "queued",
      ownTurn: true,
    });
    expect(service.getComposerQueueSnapshot(SESSION).items[0]?.ownTurnStarted).toBeUndefined();
    expect(snapshots.length).toBeGreaterThan(snapsBeforeFail);
    expect(snapshots.at(-1)?.items[0]).toMatchObject({
      idempotencyKey: "pic-1",
      state: "queued",
      ownTurn: true,
    });
    expect(snapshots.at(-1)?.items[0]?.ownTurnStarted).toBeUndefined();
  });

  it("publishes state back to queued after an outage or cooldown retry failure", async () => {
    const { service, snapshots, turns, nextTurn } = startQueue({ writeRowOnStart: false });
    queuePicture(service, "pic-outage", "wait out outage");
    const started = nextTurn();
    service.start();
    await started;

    expect(snapshots.at(-1)?.items[0]).toMatchObject({
      idempotencyKey: "pic-outage",
      state: "delivering",
      ownTurn: true,
    });

    const snapsBeforeFail = snapshots.length;
    turns[0]?.fail(new SessionInputTurnFailedError("provider overloaded", "overloaded"));
    await service.waitForIdle();
    expect(snapshots.length).toBeGreaterThan(snapsBeforeFail);
    expect(snapshots.at(-1)?.items[0]).toMatchObject({
      idempotencyKey: "pic-outage",
      state: "queued",
      ownTurn: true,
    });
  });

  it("does not resurrect a row already retired on entry when onOwnTurnStarted fires late", async () => {
    const { service, turns, nextTurn } = startQueue({ writeRowOnStart: true });
    queuePicture(service, "pic-1", "look at this");
    const started = nextTurn();
    service.start();
    await started;
    await flushMicrotasks();

    expect(service.getComposerQueueSnapshot(SESSION).items).toEqual([]);
    turns[0]?.markOwnTurnStarted();
    expect(service.getComposerQueueSnapshot(SESSION).items).toEqual([]);
  });
});

describe("a composer row run as its own turn leaves the queue when its message enters the turn", () => {
  it("is gone from the queue once its own user row is written, while its turn still runs", async () => {
    const { store, service, snapshots, turns, nextTurn } = startQueue({ writeRowOnStart: false });
    queuePicture(service, "pic-1", "this tells me nothing?!");
    queuePicture(service, "typed-2", "also the space is not how this should work");
    const started = nextTurn();
    service.start();
    await started;

    // Started, not yet written: a turn starting is not the message entering it.
    expect(listed(service)).toEqual(["pic-1:delivering", "typed-2:queued"]);

    const published = snapshots.length;
    writeUserRow({ clientMessageId: "pic-1" });
    // The write's `session.message` goes out first, synchronously: the queue does not move inside that write.
    expect(snapshots).toHaveLength(published);
    await flushMicrotasks();

    expect(listed(service)).toEqual(["typed-2:queued"]);
    expect(snapshots.at(-1)?.items.map((item) => item.idempotencyKey)).toEqual(["typed-2"]);
    expect(snapshots.at(-1)?.revision).toBeGreaterThan(snapshots[published - 1]?.revision ?? 0);
    // Only the listing changed: the turn still holds the durable row, and was not cut.
    expect(store.findComposerItemByKey(SESSION, "pic-1")).toBeDefined();
    expect(turns[0]?.signal.aborted).toBe(false);

    const second = nextTurn();
    turns[0]?.end();
    await second;
    expect(store.findComposerItemByKey(SESSION, "pic-1")).toBeUndefined();
    expect(listed(service)).toEqual(["typed-2:delivering"]);
  });

  it("stays listed as delivering for the whole turn without the transcript listener (main's behaviour)", async () => {
    const { service, turns, nextTurn } = startQueue({ subscribe: false });
    queuePicture(service, "pic-1", "this tells me nothing?!");
    const started = nextTurn();
    service.start();
    await started;
    await flushMicrotasks();

    expect(listed(service)).toEqual(["pic-1:delivering"]);
    turns[0]?.end();
    await service.waitForIdle();
    expect(listed(service)).toEqual([]);
  });

  it("is not retired by another message's row, the same id in another chat, or a non-user row", async () => {
    const { service, nextTurn } = startQueue({ writeRowOnStart: false });
    queuePicture(service, "pic-1", "this tells me nothing?!");
    const started = nextTurn();
    service.start();
    await started;

    writeUserRow({ clientMessageId: "someone-else" });
    writeUserRow({ clientMessageId: "pic-1", sessionKey: "agent:main:webchat:another-chat" });
    writeUserRow({ clientMessageId: "pic-1", role: "assistant" });
    await flushMicrotasks();

    expect(listed(service)).toEqual(["pic-1:delivering"]);
  });

  it("is retired by a write that names no session, matched on its own client message id", async () => {
    const { service, nextTurn } = startQueue({ writeRowOnStart: false });
    queuePicture(service, "pic-1", "this tells me nothing?!");
    const started = nextTurn();
    service.start();
    await started;

    emitSessionTranscriptUpdate({
      sessionFile: "/tmp/turn-entry.jsonl",
      message: { role: "user", content: "x", __playerOne: { clientMessageId: "pic-1" } },
      messageId: "entry-no-key",
    });
    await flushMicrotasks();

    expect(listed(service)).toEqual([]);
  });

  it("stays in the queue when its turn fails before the message is written", async () => {
    const { store, service, turns, nextTurn } = startQueue({ writeRowOnStart: false });
    queuePicture(service, "pic-1", "this tells me nothing?!");
    const started = nextTurn();
    service.start();
    await started;

    turns[0]?.fail(new Error("provider unavailable"));
    await service.waitForIdle();

    expect(listed(service)).toEqual(["pic-1:queued"]);
    expect(store.findComposerItemByKey(SESSION, "pic-1")?.attempts).toBe(1);
    // A late row of its id after the failed attempt does not take a waiting row out of the queue.
    writeUserRow({ clientMessageId: "pic-1" });
    await flushMicrotasks();
    expect(listed(service)).toEqual(["pic-1:queued"]);
  });

  it("refuses the same message id again while its retired row's turn runs, and after", async () => {
    const { service, turns, nextTurn } = startQueue();
    queuePicture(service, "pic-1", "this tells me nothing?!");
    const started = nextTurn();
    service.start();
    await started;
    await flushMicrotasks();
    expect(listed(service)).toEqual([]);

    expect(queuePicture(service, "pic-1", "this tells me nothing?!").status).toBe("duplicate");
    expect(listed(service)).toEqual([]);

    turns[0]?.end();
    await service.waitForIdle();
    expect(["duplicate", "processed"]).toContain(queuePicture(service, "pic-1", "this tells me nothing?!").status);
    expect(listed(service)).toEqual([]);
    expect(turns).toHaveLength(1);
  });
});

describe("who may touch a row being delivered or just retired (#1471, #1473)", () => {
  it("refuses someone else's edit and remove of a delivering row, and keeps it delivering", async () => {
    const { store, service, turns, nextTurn } = startQueue({ writeRowOnStart: false });
    queuePicture(service, "pic-1", "this tells me nothing?!");
    const started = nextTurn();
    service.start();
    await started;

    const removed = service.removeComposerItem({
      sessionKey: SESSION,
      idempotencyKey: "pic-1",
      editor: NOT_AUTHOR,
    });
    expect(removed.cancelled).toBe(false);
    expect(!removed.cancelled && removed.reason).toBe("not_author");
    const edited = service.editComposerItem({
      sessionKey: SESSION,
      idempotencyKey: "pic-1",
      text: "rewritten by someone else",
      editor: NOT_AUTHOR,
    });
    expect(edited.ok).toBe(false);

    expect(listed(service)).toEqual(["pic-1:delivering"]);
    expect(store.findComposerItemByKey(SESSION, "pic-1")?.payload.input).toMatchObject({
      text: "this tells me nothing?!",
    });
    expect(turns[0]?.signal.aborted).toBe(false);
  });

  it("refuses everyone's edit, remove, clear and reorder of a retired row, and never cuts its turn", async () => {
    const { store, service, turns, nextTurn } = startQueue();
    queuePicture(service, "pic-1", "this tells me nothing?!");
    queuePicture(service, "typed-2", "also the space is not how this should work");
    const started = nextTurn();
    service.start();
    await started;
    await flushMicrotasks();
    expect(listed(service)).toEqual(["typed-2:queued"]);

    for (const editor of [NOT_AUTHOR, OWNER]) {
      const removed = service.removeComposerItem({ sessionKey: SESSION, idempotencyKey: "pic-1", editor });
      expect(removed.cancelled).toBe(false);
      expect(!removed.cancelled && removed.reason).toBe(editor.ownerAuthority ? "read" : "not_author");
      const edited = service.editComposerItem({ sessionKey: SESSION, idempotencyKey: "pic-1", text: "late", editor });
      expect(edited.ok).toBe(false);
    }
    service.clearComposerQueue({ sessionKey: SESSION, editor: OWNER });
    service.reorderComposerQueue({ sessionKey: SESSION, orderedIds: ["pic-1"], editor: OWNER });
    // Stop pauses the queue and takes back what the agent has not read; a message in its own turn is read.
    service.pauseComposerQueue({ sessionKey: SESSION, pauseReason: "user", revertUnread: true });

    expect(store.findComposerItemByKey(SESSION, "pic-1")?.payload.input).toMatchObject({
      text: "this tells me nothing?!",
    });
    expect(turns[0]?.signal.aborted).toBe(false);
    expect(service.getComposerQueueSnapshot(SESSION).items.map((item) => item.idempotencyKey)).toEqual([]);
  });
});
