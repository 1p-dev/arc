/**
 * What waits for a free chat keeps its place when the operator's queue goes on after a Stop: the reply that was stopped,
 * or the turn of the message before it, may hold the chat a moment longer, and an agent's message must not start then.
 *
 * The queue's store and service are the real ones; the turn, the settings change and whether the chat is busy are doubles.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore } from "./store.js";

const SESSION = "agent:main:webchat:resumed-rows";
const OPERATOR: InputProvenance = { kind: "external_user", sourceChannel: "webchat", origin: "operator" };

let db: DatabaseSync;
let service: ReturnType<typeof createSessionInputDeliveryService>;
let chatIsBusy: boolean;
/** The key of the message whose turn holds the chat for a moment after it has ended. */
let lingers: string | undefined;
/** What the chat got, in order: the keys of the turns, and "settings". */
let got: string[];

beforeEach(() => {
  chatIsBusy = false;
  lingers = undefined;
  got = [];
  db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  service = createSessionInputDeliveryService({
    store: createSessionInputQueueStore(db),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    pollMs: 20,
    hasPersisted: () => false,
    trySteer: () => false,
    isComposerSessionBusy: () => chatIsBusy,
    applyComposerSessionSettings: async () => {
      got.push("settings");
      return "applied";
    },
    runTurn: async (item, _signal, onDispatchStart) => {
      onDispatchStart();
      got.push(item.idempotencyKey);
      chatIsBusy = item.idempotencyKey === lingers;
    },
    appendFailureNotice: async () => {},
  });
  service.start();
});

afterEach(() => {
  service.stop();
  db.close();
});

function operatorWrites(key: string) {
  service.enqueueComposerMessage({
    delivery: {
      sessionKey: SESSION,
      idempotencyKey: key,
      input: { kind: "user", text: key },
      steerMode: "interrupt",
    },
    steerMode: "interrupt",
    steerProvenance: OPERATOR,
    operatorConnection: true,
    composerAuthor: { ownerAuthority: true },
  });
}

function operatorAnswersCard(key: string) {
  const uiResponse = { uiId: "ui_abcdefghijklmnopqrst", round: 1, revision: 1, action: "confirm", values: {} };
  service.enqueueComposerMessage({
    delivery: {
      sessionKey: SESSION,
      idempotencyKey: key,
      input: { kind: "user", text: key, uiResponse },
      steerMode: "defer",
    },
    steerMode: "defer",
    steerProvenance: OPERATOR,
    operatorConnection: true,
    cardPressAccepted: true,
    composerAuthor: { ownerAuthority: true },
  });
}

function operatorChangesSettings() {
  service.upsertComposerSessionSettings({
    sessionKey: SESSION,
    idempotencyKey: "settings",
    patch: { model: "openai/other" },
    author: { ownerAuthority: true },
  });
}

function agentWrites(key: string) {
  service.deliver({
    sessionKey: SESSION,
    idempotencyKey: key,
    input: {
      kind: "user",
      text: key,
      inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main" },
    },
    steerMode: "defer",
  });
}

/** What a Stop does to the queue (`settleComposerQueueOnStop`). */
function stopReply() {
  service.pauseComposerQueue({ sessionKey: SESSION, pauseReason: "user", revertUnread: true, unannounced: true });
  service.resumeComposerQueue({ sessionKey: SESSION, keepFailed: true });
}

/** The queue looks for work a few times. */
async function queueLooks() {
  for (let looks = 0; looks < 3; looks += 1) {
    await service.drainNow();
    await service.waitForIdle();
  }
}

async function expectInTheEnd(order: string[]) {
  // Well under the five seconds a row is put back for when nothing holds the chat for it.
  await vi.waitFor(() => expect(got).toEqual(order), { timeout: 3_000 });
}

describe("after a Stop, before what an agent sent", () => {
  it("a settings change and the message behind it go once the stopped reply has let go of the chat", async () => {
    chatIsBusy = true;
    operatorChangesSettings();
    operatorWrites("written");
    // The queue has looked at the change and put it back: the reply still runs.
    await service.drainNow();
    await service.waitForIdle();
    agentWrites("from-an-agent");
    stopReply();

    await queueLooks();
    expect(got).toEqual([]);
    chatIsBusy = false;
    await expectInTheEnd(["settings", "written", "from-an-agent"]);
  });

  it("card answers behind a message go in their order, also while the turn before them lets go of the chat", async () => {
    lingers = "written";
    agentWrites("from-an-agent");
    operatorWrites("written");
    operatorAnswersCard("answer-1");
    operatorAnswersCard("answer-2");
    stopReply();

    await vi.waitFor(() => expect(got).toEqual(["written"]));
    await queueLooks();
    expect(got).toEqual(["written"]);
    chatIsBusy = false;
    await expectInTheEnd(["written", "answer-1", "answer-2", "from-an-agent"]);
  });
});

it("a settings change with no message behind it holds nobody back", async () => {
  chatIsBusy = true;
  operatorChangesSettings();
  stopReply();
  agentWrites("from-an-agent");
  await expectInTheEnd(["from-an-agent"]);
});
