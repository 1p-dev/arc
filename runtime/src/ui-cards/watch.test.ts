/**
 * `pending -> answered` from the transcript's append certificates, over the
 * real store: the entry that carries the press's key as its clientMessageId
 * answers the card, any other entry leaves it pending, and a rewrite marks
 * the transcript's rows stale.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import type {
  SessionTranscriptAppendCertificate,
  SessionTranscriptMutation,
} from "../sessions/transcript-mutations.js";
import { buildUiResponseMarker } from "./compose.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import type { CardRecord } from "./types.js";
import { createUiCardsTranscriptWatch, entryClientMessageId } from "./watch.js";

const PATH = "/tmp/watch/main.jsonl";
const UI_ID = "ui_abcdefghijklmnopqrst";

function card(uiId = UI_ID): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
    uiId,
    sessionKey: "agent:main:main",
    projectId: null,
    title: "T",
    spec: { components: [] },
    data: {},
    finalActions: ["ok"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "t0",
    updatedAt: "t0",
    answeredEntryId: null,
  };
}

const snapshot = { size: 0, mtimeNs: "0", ctimeNs: "0", birthtimeNs: "0", dev: "1", ino: "2" };

function append(entryId: string, path = PATH): SessionTranscriptAppendCertificate {
  return {
    kind: "append",
    path,
    epoch: "e",
    generation: 1,
    from: snapshot,
    to: { ...snapshot, size: 100 },
    byteStart: 0,
    byteEnd: 100,
    appendSha256: "a".repeat(64),
    entryId,
    entryType: "message",
  };
}

let store: UiInstancesStore;
let entries: Record<string, Record<string, unknown>>;
let reads: Array<[string, number, number]>;

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  migration.run({ db, log: { info() {}, warn() {} } });
  store = createUiInstancesStore({ db, now: () => 0 });
  store.create(card(), { transcriptPath: PATH });
  store.transition(UI_ID, "open", "pending", { pressKey: "press-1", pendingSince: "t1" });
  entries = {};
  reads = [];
});

function watch() {
  return createUiCardsTranscriptWatch({
    store,
    readEntry: (path, start, end) => {
      reads.push([path, start, end]);
      return entries[`${path}:${start}:${end}`] ?? null;
    },
  });
}

describe("the append watcher", () => {
  it("answers the pending card from the entry carrying the press key", () => {
    entries[`${PATH}:0:100`] = {
      type: "message",
      id: "u9",
      message: { role: "user", content: "T: ok", clientMessageId: "press-1" },
    };

    watch().onMutation(append("u9"));

    expect(store.get(UI_ID)).toMatchObject({ state: "answered", answeredEntryId: "u9" });
    expect(store.lockInfo(UI_ID)).toMatchObject({ pressKey: "press-1", pendingSince: null });
    expect(reads).toEqual([[PATH, 0, 100]]);
  });

  it("answers from a drained mid-turn steer record too", () => {
    entries[`${PATH}:0:100`] = {
      type: "custom_message",
      id: "s1",
      customType: "player-one.mid_turn_message",
      details: { clientMessageId: "press-1" },
    };
    watch().onMutation(append("s1"));
    expect(store.get(UI_ID)).toMatchObject({ state: "answered", answeredEntryId: "s1" });
  });

  it("leaves the card pending for an entry with another key, no key, or on another transcript", () => {
    entries[`${PATH}:0:100`] = {
      type: "message",
      id: "u1",
      message: { role: "user", content: "typed", clientMessageId: "typed-7" },
    };
    watch().onMutation(append("u1"));
    expect(store.get(UI_ID)?.state).toBe("pending");

    entries[`${PATH}:0:100`] = { type: "message", id: "a1", message: { role: "assistant", content: "hi" } };
    watch().onMutation(append("a1"));
    expect(store.get(UI_ID)?.state).toBe("pending");

    reads = [];
    watch().onMutation(append("u1", "/tmp/watch/other.jsonl"));
    expect(reads).toEqual([]);
    expect(store.get(UI_ID)?.state).toBe("pending");
  });

  it("reads nothing when no card on that transcript is pending", () => {
    store.transition(UI_ID, "pending", "open", { pressKey: null, pendingSince: null });
    watch().onMutation(append("u1"));
    expect(reads).toEqual([]);
  });

  it("keeps the rows current when the runtime only takes back its own pause line", () => {
    watch().onMutation({
      kind: "invalidate",
      path: PATH,
      epoch: "e",
      generation: 2,
      reason: "truncate",
      undoesOwnAppend: true,
    });
    expect(store.sessionIsStale("agent:main:main")).toBe(false);
  });

  it("marks the transcript's rows stale on a rewrite or a remap", () => {
    const invalidate: SessionTranscriptMutation = {
      kind: "invalidate",
      path: PATH,
      epoch: "e",
      generation: 2,
      reason: "truncate",
    };
    watch().onMutation(invalidate);
    expect(store.sessionIsStale("agent:main:main")).toBe(true);

    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    migration.run({ db, log: { info() {}, warn() {} } });
    store = createUiInstancesStore({ db, now: () => 0 });
    store.create(card(), { transcriptPath: PATH });
    const remap: SessionTranscriptMutation = {
      kind: "entry_remap",
      path: PATH,
      epoch: "e",
      generation: 2,
      remaps: [{ oldEntryId: "a", newEntryId: "b" }],
    };
    watch().onMutation(remap);
    expect(store.sessionIsStale("agent:main:main")).toBe(true);
  });
});

describe("the answer's values in the data model", () => {
  const OTHER = "ui_bbbbbbbbbbbbbbbbbbbb";
  const own = (
    values: Record<string, unknown>,
    extra: Partial<{ uiId: string; round: number; revision: number }> = {},
  ) =>
    buildUiResponseMarker(extra.uiId ?? UI_ID, {
      action: "ok",
      round: extra.round ?? 1,
      revision: extra.revision ?? 1,
      values,
    });

  it("writes the values of the press's own marker at their bound paths when the answer lands", () => {
    entries[`${PATH}:0:100`] = {
      type: "message",
      id: "u9",
      message: {
        role: "user",
        content: [{ type: "text", text: `T: ok\nselection: b\n\n${own({ selection: ["b"], "form/name": "Ada" })}` }],
        clientMessageId: "press-1",
      },
    };
    watch().onMutation(append("u9"));
    expect(store.get(UI_ID)).toMatchObject({ state: "answered", data: { selection: ["b"], form: { name: "Ada" } } });
  });

  it("reads a drained steer's display text the same way", () => {
    entries[`${PATH}:0:100`] = {
      type: "custom_message",
      id: "s1",
      customType: "player-one.mid_turn_message",
      details: { clientMessageId: "press-1", displayText: `T: ok\n\n${own({ plan: "pro" })}` },
    };
    watch().onMutation(append("s1"));
    expect(store.get(UI_ID)).toMatchObject({ state: "answered", data: { plan: "pro" } });
  });

  it("answers but writes nothing from a marker about another card or another round, or from no marker", () => {
    entries[`${PATH}:0:100`] = {
      type: "message",
      id: "u9",
      message: {
        role: "user",
        content: `${own({ plan: "x" }, { uiId: OTHER })} ${own({ plan: "y" }, { round: 2 })}`,
        clientMessageId: "press-1",
      },
    };
    watch().onMutation(append("u9"));
    expect(store.get(UI_ID)).toMatchObject({ state: "answered", data: {} });

    // Control on the same fixture: the card's own marker is written.
    store.transition(UI_ID, "answered", "pending", { pressKey: "press-2" });
    entries[`${PATH}:0:100`] = {
      type: "message",
      id: "u10",
      message: { role: "user", content: own({ plan: "z" }), clientMessageId: "press-2" },
    };
    watch().onMutation(append("u10"));
    expect(store.get(UI_ID)).toMatchObject({ state: "answered", data: { plan: "z" } });
  });
});

describe("a dismiss or a reopen in flight", () => {
  it("is settled when the row carrying its press key lands, and by no other row", () => {
    // A reopen applied at the door: open at the next round, in flight.
    store.transition(UI_ID, "pending", "answered", { answeredEntryId: "u1", pendingSince: null });
    store.transition(UI_ID, "answered", "open", { round: 2, revision: 2, pressKey: "reopen-1", pendingSince: "t2" });
    expect(store.inFlightByTranscript(PATH)).toEqual([{ uiId: UI_ID, pressKey: "reopen-1" }]);

    entries[`${PATH}:0:100`] = {
      type: "message",
      id: "u2",
      message: { role: "user", content: "typed", clientMessageId: "typed-1" },
    };
    watch().onMutation(append("u2"));
    expect(store.lockInfo(UI_ID)?.pendingSince).toBe("t2");

    entries[`${PATH}:0:100`] = {
      type: "message",
      id: "u3",
      message: { role: "user", content: "T: reopen", clientMessageId: "reopen-1" },
    };
    watch().onMutation(append("u3"));
    expect(store.lockInfo(UI_ID)).toMatchObject({ pressKey: "reopen-1", pendingSince: null });
    expect(store.get(UI_ID)).toMatchObject({ state: "open", round: 2, revision: 2 });
    expect(store.inFlightByTranscript(PATH)).toEqual([]);
  });
});

describe("entryClientMessageId", () => {
  it("reads the plain and the wire-metadata spellings on a user row, and a steer's details", () => {
    expect(entryClientMessageId({ message: { role: "user", clientMessageId: "a" } })).toBe("a");
    expect(entryClientMessageId({ message: { role: "user", __playerOne: { clientMessageId: "b" } } })).toBe("b");
    expect(entryClientMessageId({ customType: "player-one.mid_turn_message", details: { clientMessageId: "c" } })).toBe(
      "c",
    );
    expect(entryClientMessageId({ message: { role: "assistant" } })).toBeUndefined();
  });
});
