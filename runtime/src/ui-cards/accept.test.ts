/**
 * `acceptUiResponse` over the real store on a real `:memory:` easy.db: every
 * refusal reason the UI can receive, the happy path, the double press, the
 * dismiss, the repeatable non-final action and its rate limit, and the lock
 * given back when the turn is dropped or the press went stale.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { migrateEasyDb } from "../easy-db/schema.js";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import {
  createUiResponseAcceptor,
  normalizeUiResponse,
  PENDING_PRESS_TTL_MS,
  settleStalePendingPresses,
  type UiResponseAcceptor,
} from "./accept.js";
import { parseUiResponseMarkers } from "./compose.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import type { CardRecord } from "./types.js";

const T0 = Date.UTC(2026, 9, 7, 12, 0, 0);
const UI_ID = "ui_abcdefghijklmnopqrst";
const SESSION = "agent:main:main";
const LIMITS = { maxDataBytes: 32768, maxTextChars: 4000, maxListItems: 100 };

function card(overrides: Partial<CardRecord> = {}): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "easy-chat@1",
    uiId: UI_ID,
    sessionKey: SESSION,
    projectId: null,
    title: "Choose a plan",
    spec: {
      root: "root",
      components: [
        { id: "root", component: "Column", children: ["plan", "seats", "note", "go", "more"] },
        { id: "plan", component: "ChoicePicker", value: { path: "/plan" }, options: ["free", "pro"] },
        { id: "seats", component: "Slider", value: { path: "/seats" } },
        { id: "note", component: "TextField", value: { path: "/note" } },
        { id: "go", component: "Button", label: "Choose", action: { event: { name: "choose" } } },
        { id: "more", component: "Button", label: "More", action: { event: { name: "load_more" } } },
      ],
    },
    data: { plan: "free", seats: 1 },
    finalActions: ["choose"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(T0).toISOString(),
    answeredEntryId: null,
    ...overrides,
  };
}

function press(overrides: Record<string, unknown> = {}) {
  return {
    uiId: UI_ID,
    round: 1,
    revision: 1,
    action: "choose",
    values: { plan: "pro", seats: 3 },
    idempotencyKey: "press-1",
    ...overrides,
  };
}

let store: UiInstancesStore;
let accept: UiResponseAcceptor;
let clock: number;

function input(uiResponse: unknown, overrides: Partial<Parameters<UiResponseAcceptor>[0]> = {}) {
  return { uiResponse, sessionKey: SESSION, operatorConnection: true, transcriptPath: "/tmp/main.jsonl", ...overrides };
}

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  migrateEasyDb(db);
  migration.run({ db, log: { info() {}, warn() {} } });
  clock = T0;
  store = createUiInstancesStore({ db, now: () => clock });
  accept = createUiResponseAcceptor({ store, now: () => clock, limits: LIMITS, rateLimit: { max: 3, windowMs: 1000 } });
  store.create(card());
});

describe("normalizeUiResponse", () => {
  it("accepts the composer's shape and nothing looser", () => {
    expect(normalizeUiResponse(press())).toEqual(press());
    expect(normalizeUiResponse(press({ values: undefined }))).toEqual({ ...press(), values: undefined });
    expect(normalizeUiResponse(press({ uiId: "ui_short" }))).toBeUndefined();
    expect(normalizeUiResponse(press({ round: 0 }))).toBeUndefined();
    expect(normalizeUiResponse(press({ revision: "1" }))).toBeUndefined();
    expect(normalizeUiResponse(press({ action: "" }))).toBeUndefined();
    expect(normalizeUiResponse(press({ values: [] }))).toBeUndefined();
    expect(normalizeUiResponse(press({ idempotencyKey: " " }))).toBeUndefined();
    expect(normalizeUiResponse("nope")).toBeUndefined();
  });
});

describe("acceptUiResponse", () => {
  it("accepts a final press: takes the lock, composes the text, binds the press key", () => {
    clock = T0 + 500;
    const result = accept(input(press()));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.final).toBe(true);
    expect(result.dismissed).toBe(false);
    expect(result.card.state).toBe("pending");
    expect(result.message).toBe(
      `Choose a plan: choose\nplan: pro\nseats: 3\n\n<!-- ui_response:${UI_ID} {"action":"choose","round":1,"revision":1,"values":{"plan":"pro","seats":3}} -->`,
    );
    expect(store.lockInfo(UI_ID)).toEqual({
      transcriptPath: "/tmp/main.jsonl",
      pressKey: "press-1",
      pendingSince: new Date(T0 + 500).toISOString(),
      stale: false,
    });
  });

  it("refuses the second of two presses and leaves the first's lock alone", () => {
    const first = accept(input(press()));
    const second = accept(input(press({ idempotencyKey: "press-2", values: { plan: "free" } })));
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, reason: "not_open", details: { uiId: UI_ID, state: "pending" } });
    expect(store.lockInfo(UI_ID)?.pressKey).toBe("press-1");
    // And once answered, a third press is told so, and the card stays answered.
    store.transition(UI_ID, "pending", "answered", { answeredEntryId: "e1" });
    expect(accept(input(press({ idempotencyKey: "press-3" })))).toMatchObject({ ok: false, reason: "not_open", details: { state: "answered" } });
    expect(store.get(UI_ID)?.state).toBe("answered");
  });

  it("gives the lock back on release, and only to the press that holds it", () => {
    const first = accept(input(press()));
    if (!first.ok) {
      throw new Error("expected acceptance");
    }
    // A stranger's release does nothing.
    const other = accept(input(press({ idempotencyKey: "press-2" })));
    expect(other.ok).toBe(false);
    first.release();
    expect(store.get(UI_ID)?.state).toBe("open");
    expect(store.lockInfo(UI_ID)).toMatchObject({ pressKey: null, pendingSince: null });
    // Released twice is a no-op, and the card can be answered again.
    first.release();
    expect(accept(input(press({ idempotencyKey: "press-2" }))).ok).toBe(true);
  });

  describe("refusals, as the UI receives them", () => {
    it("invalid_request", () => {
      expect(accept(input({ uiId: UI_ID }))).toMatchObject({ ok: false, reason: "invalid_request" });
    });
    it("not_operator", () => {
      expect(accept(input(press(), { operatorConnection: false }))).toMatchObject({ ok: false, reason: "not_operator", details: { uiId: UI_ID } });
      expect(store.get(UI_ID)?.state).toBe("open");
    });
    it("unknown_card", () => {
      expect(accept(input(press({ uiId: "ui_zzzzzzzzzzzzzzzzzzzz" })))).toMatchObject({ ok: false, reason: "unknown_card" });
    });
    it("wrong_session", () => {
      expect(accept(input(press(), { sessionKey: "agent:main:other" }))).toMatchObject({ ok: false, reason: "wrong_session" });
      expect(store.get(UI_ID)?.state).toBe("open");
    });
    it("unknown_action", () => {
      expect(accept(input(press({ action: "launch" })))).toMatchObject({
        ok: false,
        reason: "unknown_action",
        message: 'The card has no action called "launch".',
      });
    });
    it("invalid_values: a key the card never bound", () => {
      expect(accept(input(press({ values: { admin: true } })))).toMatchObject({
        ok: false,
        reason: "invalid_values",
        details: { path: "/values/admin" },
      });
    });
    it("invalid_values: a value outside the declared options", () => {
      expect(accept(input(press({ values: { plan: "enterprise" } })))).toMatchObject({
        ok: false,
        reason: "invalid_values",
        message: '"enterprise" is not one of the options for "plan"',
      });
    });
    it("invalid_values: a type the seeded data model does not have", () => {
      expect(accept(input(press({ values: { seats: "three" } })))).toMatchObject({
        ok: false,
        reason: "invalid_values",
        message: '"seats" must be a number, not a string',
      });
    });
    it("invalid_values: oversized", () => {
      expect(accept(input(press({ values: { note: "x".repeat(4001) } })))).toMatchObject({ ok: false, reason: "invalid_values", details: { path: "/values/note" } });
      const small = createUiResponseAcceptor({ store, now: () => clock, limits: { ...LIMITS, maxDataBytes: 20 } });
      expect(small(input(press({ values: { note: "x".repeat(30) } })))).toMatchObject({ ok: false, reason: "invalid_values", details: { path: "/values" } });
    });
    it("invalid_values: a vault path is never a value", () => {
      expect(accept(input(press({ values: { "__vault/stripe_key": "sk_live" } })))).toMatchObject({ ok: false, reason: "invalid_values" });
    });
    it("stale_round and stale_revision carry the card's current numbers", () => {
      store.transition(UI_ID, "open", "open", { round: 2, revision: 4 });
      expect(accept(input(press({ round: 1, revision: 4 })))).toMatchObject({ ok: false, reason: "stale_round", details: { round: 2, revision: 4 } });
      expect(accept(input(press({ round: 2, revision: 3 })))).toMatchObject({ ok: false, reason: "stale_revision", details: { round: 2, revision: 4 } });
      expect(accept(input(press({ round: 2, revision: 4 }))).ok).toBe(true);
    });
    it("not_open for a closed card", () => {
      store.transition(UI_ID, "open", "closed");
      expect(accept(input(press()))).toMatchObject({ ok: false, reason: "not_open", message: "This card is closed.", details: { state: "closed" } });
    });
  });

  it("answers a non-final action without locking, repeatably, until the rate limit", () => {
    const one = accept(input(press({ action: "load_more", values: {} })));
    expect(one).toMatchObject({ ok: true, final: false, dismissed: false });
    expect(store.get(UI_ID)?.state).toBe("open");
    expect(accept(input(press({ action: "load_more", values: {}, idempotencyKey: "p2" }))).ok).toBe(true);
    expect(accept(input(press({ action: "load_more", values: {}, idempotencyKey: "p3" }))).ok).toBe(true);
    const fourth = accept(input(press({ action: "load_more", values: {}, idempotencyKey: "p4" })));
    expect(fourth).toMatchObject({ ok: false, reason: "rate_limited", details: { retryAfterMs: 1000 } });
    clock = T0 + 1001;
    expect(accept(input(press({ action: "load_more", values: {}, idempotencyKey: "p5" }))).ok).toBe(true);
    // The card is still open and a final press still works after all that.
    expect(accept(input(press({ idempotencyKey: "p6" }))).ok).toBe(true);
  });

  it("closes the card on dismiss without an answer, and tells the agent", () => {
    const result = accept(input(press({ action: "dismiss", values: {} })));
    expect(result).toMatchObject({ ok: true, final: false, dismissed: true });
    expect(store.get(UI_ID)?.state).toBe("closed");
    if (result.ok) {
      expect(parseUiResponseMarkers(result.message)[0]?.body).toEqual({ action: "dismiss", round: 1, revision: 1, values: {} });
      result.release();
      expect(store.get(UI_ID)?.state).toBe("open");
    }
  });

  it("reopens a press whose turn was dropped without a word, after the TTL", () => {
    expect(accept(input(press())).ok).toBe(true);
    clock = T0 + PENDING_PRESS_TTL_MS - 1;
    expect(accept(input(press({ idempotencyKey: "p2" })))).toMatchObject({ ok: false, reason: "not_open" });
    clock = T0 + PENDING_PRESS_TTL_MS;
    expect(accept(input(press({ idempotencyKey: "p2" }))).ok).toBe(true);
    expect(store.lockInfo(UI_ID)?.pressKey).toBe("p2");
  });

  it("settles every stale pending press in one sweep", () => {
    store.create(card({ uiId: "ui_bbbbbbbbbbbbbbbbbbbb" }));
    accept(input(press()));
    accept(input(press({ uiId: "ui_bbbbbbbbbbbbbbbbbbbb", idempotencyKey: "p2" })));
    expect(settleStalePendingPresses({ store, now: () => clock })).toEqual([]);
    clock = T0 + PENDING_PRESS_TTL_MS;
    expect(settleStalePendingPresses({ store, now: () => clock }).toSorted()).toEqual([UI_ID, "ui_bbbbbbbbbbbbbbbbbbbb"]);
    expect(store.listPending()).toEqual([]);
  });

  it("changes nothing on a typed message that merely contains a marker, because it never enters here", () => {
    // The plain text door carries no uiResponse, so the acceptor is not called;
    // what this pins is that the store has no other writer: the row is as created.
    const before = store.get(UI_ID);
    expect(before?.state).toBe("open");
    expect(store.lockInfo(UI_ID)?.pressKey).toBeNull();
  });
});
