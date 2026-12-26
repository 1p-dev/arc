/**
 * `acceptUiResponse` over the real store on a real `:memory:` 1p.db: every
 * refusal reason the UI can receive, the happy path, the double press, the
 * dismiss, the repeatable non-final action and its rate limit, and the lock
 * given back when the turn is dropped or the press went stale.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  LIMITS as CANON_LIMITS,
  validateCardStructure,
  validateDataModel,
} from "../canon/a2ui-chat-catalogue.mjs";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import {
  createUiResponseAcceptor,
  normalizeUiResponse,
  PENDING_PRESS_TTL_MS,
  settleStalePendingPresses,
  type UiResponseAcceptor,
} from "./accept.js";
import { createCardBuilder } from "./build.js";
import { parseUiResponseMarkers } from "./compose.js";
import { getRecipe } from "./recipes/index.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import type { CardRecord } from "./types.js";

const T0 = Date.UTC(2026, 9, 7, 12, 0, 0);
const UI_ID = "ui_abcdefghijklmnopqrst";
const SESSION = "agent:main:main";
const LIMITS = { maxDataBytes: 32768, maxTextChars: 4000, maxListItems: 100 };

function card(overrides: Partial<CardRecord> = {}): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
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
  migratePlayerOneDb(db);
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

  it("stamps a press whose values differ from what the card drew as changed, and one that changed nothing without it", () => {
    // Read when the press is taken: once the answer lands its values are the card's data, and the answer row can no
    // longer tell that the button read "Review changes".
    const changed = accept(input(press()));
    expect(changed.ok && changed.stamp).toEqual({
      uiId: UI_ID,
      round: 1,
      revision: 1,
      action: "choose",
      changed: true,
    });
    store.transition(UI_ID, "pending", "open", { pressKey: null, pendingSince: null });
    const same = accept(input(press({ values: { plan: "free", seats: 1 }, idempotencyKey: "press-2" })));
    expect(same.ok && same.stamp).toEqual({ uiId: UI_ID, round: 1, revision: 1, action: "choose" });
  });

  it("refuses the second of two presses and leaves the first's lock alone", () => {
    const first = accept(input(press()));
    const second = accept(input(press({ idempotencyKey: "press-2", values: { plan: "free" } })));
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, reason: "not_open", details: { uiId: UI_ID, state: "pending" } });
    expect(store.lockInfo(UI_ID)?.pressKey).toBe("press-1");
    // And once answered, a third press is told so, and the card stays answered.
    store.transition(UI_ID, "pending", "answered", { answeredEntryId: "e1" });
    expect(accept(input(press({ idempotencyKey: "press-3" })))).toMatchObject({
      ok: false,
      reason: "not_open",
      details: { state: "answered" },
    });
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
      expect(accept(input(press(), { operatorConnection: false }))).toMatchObject({
        ok: false,
        reason: "not_operator",
        details: { uiId: UI_ID },
      });
      expect(store.get(UI_ID)?.state).toBe("open");
    });
    it("unknown_card", () => {
      expect(accept(input(press({ uiId: "ui_zzzzzzzzzzzzzzzzzzzz" })))).toMatchObject({
        ok: false,
        reason: "unknown_card",
      });
    });
    it("wrong_session", () => {
      expect(accept(input(press(), { sessionKey: "agent:main:other" }))).toMatchObject({
        ok: false,
        reason: "wrong_session",
      });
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
      expect(accept(input(press({ values: { note: "x".repeat(4001) } })))).toMatchObject({
        ok: false,
        reason: "invalid_values",
        details: { path: "/values/note" },
      });
      const small = createUiResponseAcceptor({ store, now: () => clock, limits: { ...LIMITS, maxDataBytes: 20 } });
      expect(small(input(press({ values: { note: "x".repeat(30) } })))).toMatchObject({
        ok: false,
        reason: "invalid_values",
        details: { path: "/values" },
      });
    });
    it("invalid_values: skipped, unless a FormFlow offers a skip and the value is true", () => {
      // The Column card has no FormFlow: skipped is not a field of it.
      expect(accept(input(press({ values: { skipped: true } })))).toMatchObject({
        ok: false,
        reason: "invalid_values",
        details: { path: "/values/skipped" },
      });
    });
    it("invalid_values: a vault path is never a value", () => {
      expect(accept(input(press({ values: { "__vault/stripe_key": "sk_live" } })))).toMatchObject({
        ok: false,
        reason: "invalid_values",
      });
    });
    it("stale_round and stale_revision carry the card's current numbers", () => {
      store.transition(UI_ID, "open", "open", { round: 2, revision: 4 });
      expect(accept(input(press({ round: 1, revision: 4 })))).toMatchObject({
        ok: false,
        reason: "stale_round",
        details: { round: 2, revision: 4 },
      });
      expect(accept(input(press({ round: 2, revision: 3 })))).toMatchObject({
        ok: false,
        reason: "stale_revision",
        details: { round: 2, revision: 4 },
      });
      expect(accept(input(press({ round: 2, revision: 4 }))).ok).toBe(true);
    });
    it("not_open for a closed card", () => {
      store.transition(UI_ID, "open", "closed");
      expect(accept(input(press()))).toMatchObject({
        ok: false,
        reason: "not_open",
        message: "This card is closed.",
        details: { state: "closed" },
      });
    });
  });

  it("takes a FormFlow skip as the form's own submit with skipped: true, only where allowSkip offers it", () => {
    const FORM_ID = "ui_bbbbbbbbbbbbbbbbbbbb";
    const form = (allowSkip: boolean) =>
      card({
        uiId: FORM_ID,
        spec: {
          root: "root",
          components: [
            {
              id: "root",
              component: "FormFlow",
              action: { event: { name: "submit" } },
              children: ["name"],
              ...(allowSkip ? { allowSkip: true } : {}),
            },
            { id: "name", component: "TextField", label: "Name", value: { path: "/answers/name" } },
          ],
        },
        data: { answers: { name: "" } },
        finalActions: ["submit"],
      });
    store.create(form(false));
    const skip = (values: Record<string, unknown>) =>
      accept(
        input(press({ uiId: FORM_ID, action: "submit", values, idempotencyKey: `skip-${JSON.stringify(values)}` })),
      );
    expect(skip({ skipped: true })).toMatchObject({
      ok: false,
      reason: "invalid_values",
      details: { path: "/values/skipped" },
    });
    store.deleteBySession(SESSION);
    store.create(form(true));
    expect(skip({ skipped: "yes" })).toMatchObject({
      ok: false,
      reason: "invalid_values",
      details: { path: "/values/skipped" },
    });
    expect(skip({ skipped: false })).toMatchObject({
      ok: false,
      reason: "invalid_values",
      details: { path: "/values/skipped" },
    });
    const accepted = skip({ skipped: true });
    expect(accepted).toMatchObject({ ok: true, final: true, card: { state: "pending" } });
    if (accepted.ok) {
      expect(parseUiResponseMarkers(accepted.message)[0]?.body).toEqual({
        action: "submit",
        round: 1,
        revision: 1,
        values: { skipped: true },
      });
    }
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
      expect(parseUiResponseMarkers(result.message)[0]?.body).toEqual({
        action: "dismiss",
        round: 1,
        revision: 1,
        values: {},
      });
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

  describe("a press that waits in the chat's queue", () => {
    it("passes the lock it holds itself, by its key, and no other press does", () => {
      expect(accept(input(press(), { queue: "entering" }))).toMatchObject({ ok: true, final: true });
      const other = accept(input(press({ idempotencyKey: "p2" }), { queue: "leaving" }));
      expect(other).toMatchObject({ ok: false, reason: "not_open" });
      // The same key without the queue's word is a repeat at the door.
      expect(accept(input(press()))).toMatchObject({ ok: false, reason: "not_open" });
      expect(accept(input(press(), { queue: "leaving" }))).toMatchObject({ ok: true, final: true });
      expect(store.get(UI_ID)?.state).toBe("pending");
    });

    it("keeps its lock when a try is given up, so that the next try finds it", () => {
      accept(input(press(), { queue: "entering" }));
      const sent = accept(input(press(), { queue: "leaving" }));
      expect(sent.ok).toBe(true);
      if (sent.ok) {
        sent.release();
      }
      expect(store.lockInfo(UI_ID)?.pressKey).toBe("press-1");
      expect(store.get(UI_ID)?.state).toBe("pending");
    });

    it("goes on once more after its own row has answered the card, and only that press does", () => {
      accept(input(press(), { queue: "entering" }));
      store.transition(UI_ID, "pending", "answered", { answeredEntryId: "e1", pendingSince: null });
      expect(accept(input(press({ idempotencyKey: "p2" }), { queue: "leaving" }))).toMatchObject({ ok: false });
      expect(accept(input(press(), { queue: "leaving" })).ok).toBe(true);
      expect(store.get(UI_ID)).toMatchObject({ state: "answered", answeredEntryId: "e1" });
    });

    it("leaves the card as it is for a dismiss and a reopen until they are sent on", () => {
      const dismiss = press({ action: "dismiss", values: {} });
      expect(accept(input(dismiss, { queue: "entering" })).ok).toBe(true);
      expect(store.get(UI_ID)?.state).toBe("open");
      store.transition(UI_ID, "open", "answered", { answeredEntryId: "e1" });
      const reopen = press({ action: "reopen", values: {} });
      expect(accept(input(reopen, { queue: "entering" })).ok).toBe(true);
      expect(store.get(UI_ID)).toMatchObject({ state: "answered", round: 1 });
      expect(accept(input(reopen, { queue: "leaving" }))).toMatchObject({ ok: true, reopened: true });
    });
  });

  it("settles every stale pending press in one sweep", () => {
    store.create(card({ uiId: "ui_bbbbbbbbbbbbbbbbbbbb" }));
    accept(input(press()));
    accept(input(press({ uiId: "ui_bbbbbbbbbbbbbbbbbbbb", idempotencyKey: "p2" })));
    expect(settleStalePendingPresses({ store, now: () => clock })).toEqual([]);
    clock = T0 + PENDING_PRESS_TTL_MS;
    expect(settleStalePendingPresses({ store, now: () => clock }).toSorted()).toEqual([
      UI_ID,
      "ui_bbbbbbbbbbbbbbbbbbbb",
    ]);
    expect(store.listPending()).toEqual([]);
  });

  it("refuses a final answer whose values would push the data model past the byte cap", () => {
    const tight = createUiResponseAcceptor({ store, now: () => clock, limits: { ...LIMITS, maxDataBytes: 60 } });
    // The values alone fit; the card's data with them does not.
    const result = tight(input(press({ values: { note: "x".repeat(40) } })));
    expect(result).toMatchObject({ ok: false, reason: "invalid_values", details: { path: "/values" } });
    expect(store.get(UI_ID)?.state).toBe("open");
    // Control on the same card: a short note fits.
    expect(tight(input(press({ values: { note: "short" } }))).ok).toBe(true);
  });

  it("changes nothing on a typed message that merely contains a marker, because it never enters here", () => {
    // The plain text door carries no uiResponse, so the acceptor is not called;
    // what this pins is that the store has no other writer: the row is as created.
    const before = store.get(UI_ID);
    expect(before?.state).toBe("open");
    expect(store.lockInfo(UI_ID)?.pressKey).toBeNull();
  });
});

describe("a one-tap question (DECISIONS 67): the tap's answer through the door", () => {
  // The one-tap recipe as an agent sends it unchanged, built by ui_show's own build. The envelope is the one the chat
  // mount sends for a tap on "Pro" (ui/src/components/ui-cards/chat/UiCardEntry.test.tsx, "answers the one-tap recipe
  // on the tap"), the same the footer sent before the card answered on a tap.
  const ONE_TAP_UI_ID = "ui_onetapquestionabcdef";
  const builder = createCardBuilder({
    validate: validateCardStructure,
    validateDataModel,
    limits: CANON_LIMITS,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  });

  function questionCard(): CardRecord {
    const recipe = getRecipe("one-tap")!;
    const built = builder.build(
      {
        title: recipe.title,
        summary: recipe.summary,
        components: recipe.components,
        data: recipe.data,
        finalActions: recipe.finalActions,
      },
      { sessionKey: SESSION },
      { uiId: ONE_TAP_UI_ID, at: new Date(T0).toISOString() },
    );
    if (!built.ok) {
      throw new Error(JSON.stringify(built.errors));
    }
    return built.record;
  }

  it("builds the recipe into a waiting card whose choice answers on the tap", () => {
    const card = questionCard();
    expect(card.wait).toBe(true);
    expect(card.finalActions).toEqual(["choose"]);
    expect(card.spec.components.find((component) => component.id === "plans")).toMatchObject({
      autoSubmit: true,
      value: { path: "/selection" },
    });
  });

  it("accepts the tap's envelope: the action, the pick as the card's value, locked and composed as any answer", () => {
    store.create(questionCard());
    const tap = {
      uiId: ONE_TAP_UI_ID,
      round: 1,
      revision: 1,
      action: "choose",
      values: { selection: "pro" },
      idempotencyKey: "tap-1",
    };
    const result = accept(input(tap));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.final).toBe(true);
    expect(result.card.state).toBe("pending");
    expect(result.message).toBe(
      `Pick a hosting plan: choose\nselection: pro\n\n<!-- ui_response:${ONE_TAP_UI_ID} {"action":"choose","round":1,"revision":1,"values":{"selection":"pro"}} -->`,
    );
    expect(parseUiResponseMarkers(result.message)).toEqual([
      { uiId: ONE_TAP_UI_ID, body: { action: "choose", round: 1, revision: 1, values: { selection: "pro" } } },
    ]);
    // A second tap, on the way or after, is refused as any second press is.
    expect(accept(input({ ...tap, values: { selection: "business" }, idempotencyKey: "tap-2" }))).toMatchObject({
      ok: false,
      reason: "not_open",
    });
  });

  it("refuses a tap on an option the question does not offer", () => {
    store.create(questionCard());
    const tap = {
      uiId: ONE_TAP_UI_ID,
      round: 1,
      revision: 1,
      action: "choose",
      values: { selection: "enterprise" },
      idempotencyKey: "tap-1",
    };
    expect(accept(input(tap))).toMatchObject({ ok: false, reason: "invalid_values" });
  });
});

/**
 * Live check 2026-10-12, fault 2: a row's Button declared `context: { product: { path: "name" } }` and Mai received
 * `values: {}`, so it could not tell which product was shortlisted. The press's context now goes with its values to the
 * acceptor and into the agent's message (seam S5, the coordinator's ruling): the keys the card declared on that action,
 * each a plain value, a literal one as the card wrote it.
 */
describe("a press's context (S5): which row's button was pressed", () => {
  const ROWS_UI_ID = "ui_shortlistrowsabcdefg";
  function rowsCard(): CardRecord {
    return card({
      uiId: ROWS_UI_ID,
      title: "Four kettles",
      spec: {
        root: "root",
        components: [
          { id: "root", component: "Column", children: { componentId: "row", path: "/products" } },
          { id: "row", component: "Row", children: ["name", "pick"] },
          { id: "name", component: "Text", text: { path: "name" } },
          {
            id: "pick",
            component: "Button",
            label: "Shortlist",
            action: { event: { name: "shortlist", context: { product: { path: "name" }, list: "kettles" } } },
          },
          { id: "skip", component: "Button", label: "None of these", action: { event: { name: "none" } } },
        ],
      },
      data: { products: [{ name: "Kestrel" }, { name: "Smeg KLF03" }] },
      finalActions: ["shortlist", "none"],
    });
  }
  const shortlist = (context: unknown, key = "row-1", action = "shortlist") => ({
    uiId: ROWS_UI_ID,
    round: 1,
    revision: 1,
    action,
    context,
    idempotencyKey: key,
  });

  beforeEach(() => {
    store.create(rowsCard());
  });

  it("keeps the context in the normalised press, and nothing that is not a record", () => {
    expect(normalizeUiResponse(shortlist({ product: "Kestrel" }))).toEqual({
      uiId: ROWS_UI_ID,
      round: 1,
      revision: 1,
      action: "shortlist",
      context: { product: "Kestrel" },
      idempotencyKey: "row-1",
    });
    expect(normalizeUiResponse(shortlist(["Kestrel"]))).toBeUndefined();
    expect(normalizeUiResponse(shortlist("Kestrel"))).toBeUndefined();
  });

  it("tells the agent which row: a line for each key, and the context in the marker beside the values", () => {
    const result = accept(input(shortlist({ product: "Smeg KLF03", list: "kettles" })));
    expect(result).toMatchObject({ ok: true, final: true });
    if (!result.ok) {
      return;
    }
    expect(result.message).toBe(
      `Four kettles: shortlist\nproduct: Smeg KLF03\nlist: kettles\n\n<!-- ui_response:${ROWS_UI_ID} {"action":"shortlist","round":1,"revision":1,"values":{},"context":{"product":"Smeg KLF03","list":"kettles"}} -->`,
    );
    expect(parseUiResponseMarkers(result.message)[0]?.body).toEqual({
      action: "shortlist",
      round: 1,
      revision: 1,
      values: {},
      context: { product: "Smeg KLF03", list: "kettles" },
    });
    // The context names the row; it is no field, so the card's data model is not written with it.
    expect(store.get(ROWS_UI_ID)?.data).toEqual({ products: [{ name: "Kestrel" }, { name: "Smeg KLF03" }] });
  });

  it("composes a press with no context as before, byte for byte", () => {
    const result = accept(input(shortlist(undefined, "row-2", "none")));
    expect(result.ok && result.message).toBe(
      `Four kettles: none\n\n<!-- ui_response:${ROWS_UI_ID} {"action":"none","round":1,"revision":1,"values":{}} -->`,
    );
  });

  it("refuses a context the card never declared on that action, or one it cannot carry", () => {
    const refused = (context: unknown, why: string, action = "shortlist") => {
      expect(accept(input(shortlist(context, why, action))), why).toMatchObject({
        ok: false,
        reason: "invalid_values",
        details: { path: expect.stringMatching(/^\/context/) },
      });
    };
    refused({ price: 30 }, "a key the action does not declare");
    refused({ product: "Kestrel" }, "a key of another action", "none");
    refused({ list: "toasters" }, "a literal changed");
    refused({ product: { name: "Kestrel" } }, "a record");
    refused({ product: "x".repeat(4001) }, "too long");
    refused(JSON.parse('{ "__proto__": "Kestrel" }'), "the prototype");
    expect(store.get(ROWS_UI_ID)?.state).toBe("open");
    // A dismiss and a change of mind carry none.
    expect(accept(input({ ...shortlist({ product: "Kestrel" }, "dismiss-1"), action: "dismiss" }))).toMatchObject({
      ok: false,
      reason: "invalid_values",
      details: { path: "/context" },
    });
    store.transition(ROWS_UI_ID, "open", "answered", { answeredEntryId: "e1" });
    expect(accept(input({ ...shortlist({ product: "Kestrel" }, "reopen-1"), action: "reopen" }))).toMatchObject({
      ok: false,
      reason: "invalid_values",
    });
  });
});

/**
 * The skeptic's probe of fault 2's fix: a card that mirrors a field in its action's context (the A2UI form pattern, the
 * Confirm fixture's shape) had its press refused once the text was long, the whole context held to `maxTextChars` bytes
 * while the value it mirrors may be that many characters. A context is sized as values are: each text at most
 * `maxTextChars` characters, the whole at most `maxDataBytes` bytes.
 */
describe("a press's context sized as its values are", () => {
  const FORM_UI_ID = "ui_mirroredformsabcdefg";
  beforeEach(() => {
    store.create(
      card({
        uiId: FORM_UI_ID,
        title: "A note",
        spec: {
          root: "root",
          components: [
            { id: "root", component: "Column", children: ["message", "subject", "send"] },
            { id: "message", component: "TextField", label: "Message", value: { path: "/message" } },
            { id: "subject", component: "TextField", label: "Subject", value: { path: "/subject" } },
            {
              id: "send",
              component: "Button",
              label: "Send",
              action: {
                event: { name: "send", context: { message: { path: "/message" }, subject: { path: "/subject" } } },
              },
            },
          ],
        },
        data: {},
        finalActions: ["send"],
      }),
    );
  });
  const send = (values: Record<string, unknown>, context: Record<string, unknown>, key: string) =>
    accept(input({ uiId: FORM_UI_ID, round: 1, revision: 1, action: "send", values, context, idempotencyKey: key }));

  it("takes a long text mirrored in the context, as long as the value it mirrors may be, and says it once", () => {
    // 2,100 characters of two bytes each: 4,200 bytes, under the 4,000 characters a value may be.
    const message = "é".repeat(2100);
    const result = send({ message }, { message }, "long-1");
    expect(result).toMatchObject({ ok: true, final: true });
    expect(result.ok && result.message.split("\n").filter((line) => line === `message: ${message}`)).toHaveLength(1);
  });

  it("takes two mirrored fields that together pass 4 KB, and refuses a text past its own limit or a context past the values' bytes", () => {
    const subject = "s".repeat(LIMITS.maxTextChars);
    const message = "m".repeat(LIMITS.maxTextChars);
    expect(send({}, { message: "m".repeat(LIMITS.maxTextChars + 1) }, "too-long")).toMatchObject({
      ok: false,
      reason: "invalid_values",
      details: { path: "/context/message" },
    });
    const small = createUiResponseAcceptor({ store, now: () => clock, limits: { ...LIMITS, maxDataBytes: 6000 } });
    expect(
      small(
        input({
          uiId: FORM_UI_ID,
          round: 1,
          revision: 1,
          action: "send",
          context: { message, subject },
          idempotencyKey: "too-big",
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: "invalid_values",
      details: { path: "/context" },
    });
    expect(store.get(FORM_UI_ID)?.state).toBe("open");
    expect(send({ message, subject }, { message, subject }, "two-1")).toMatchObject({ ok: true, final: true });
  });

  // The skeptic's probe B: a function call in the context is computed by the surface, as a binding is resolved; the
  // card wrote the call, not its value, so what the surface computed is taken as a bound key's value is.
  it("takes what the surface computed for a function call in the context", () => {
    const CALL_UI_ID = "ui_formatstringsabcdefg";
    store.create(
      card({
        uiId: CALL_UI_ID,
        spec: {
          root: "root",
          components: [
            { id: "root", component: "Column", children: ["go"] },
            {
              id: "go",
              component: "Button",
              label: "Go",
              action: {
                event: {
                  name: "go",
                  context: { note: { call: "formatString", args: { value: "Kettles" }, returnType: "string" } },
                },
              },
            },
          ],
        },
        data: {},
        finalActions: ["go"],
      }),
    );
    const go = (context: unknown, key: string) =>
      accept(input({ uiId: CALL_UI_ID, round: 1, revision: 1, action: "go", context, idempotencyKey: key }));
    expect(go({ note: { name: "Kettles" } }, "go-record")).toMatchObject({
      ok: false,
      reason: "invalid_values",
      details: { path: "/context/note" },
    });
    expect(go({ note: "Kettles" }, "go-1")).toMatchObject({ ok: true, final: true });
  });
});

describe("a question whose answer has been shown (DECISIONS 88)", () => {
  const QUIZ_UI_ID = "ui_quizquizquizquizquiz";
  const builder = createCardBuilder({
    validate: validateCardStructure,
    validateDataModel,
    limits: CANON_LIMITS,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  });

  /** The pick-and-reveal recipe as filled with its sample, with or without its reveal. */
  function question(withReveal: boolean): CardRecord {
    const recipe = getRecipe("pick-and-reveal")!;
    const components = recipe.components.map((component) => {
      if (component.component !== "ChoiceCards" || withReveal) {
        return component;
      }
      const { reveal: _reveal, ...rest } = component;
      return rest as typeof component;
    });
    const built = builder.build(
      { title: recipe.title, components, data: recipe.data, finalActions: recipe.finalActions },
      { sessionKey: SESSION },
      { uiId: QUIZ_UI_ID, at: new Date(T0).toISOString() },
    );
    if (!built.ok) {
      throw new Error(JSON.stringify(built.errors));
    }
    return built.record;
  }

  function answered(record: CardRecord) {
    store.create(record);
    const tap = {
      uiId: QUIZ_UI_ID,
      round: 1,
      revision: 1,
      action: "answer",
      values: { pick: "kotor" },
      idempotencyKey: "tap-1",
    };
    expect(accept(input(tap)).ok).toBe(true);
    store.transition(QUIZ_UI_ID, "pending", "answered", {
      answeredEntryId: "entry-1",
      pendingSince: null,
      data: { ...record.data, pick: "kotor" },
    });
  }

  const reopen = () =>
    accept(input({ uiId: QUIZ_UI_ID, round: 1, revision: 1, action: "reopen", idempotencyKey: "reopen-1" }));

  it("refuses the change of mind: the person has seen the answer, so the question is settled", () => {
    answered(question(true));
    expect(reopen()).toMatchObject({
      ok: false,
      reason: "not_answered",
      message: "This question's answer has been shown, so it cannot be changed.",
      details: { uiId: QUIZ_UI_ID, state: "answered" },
    });
    expect(store.get(QUIZ_UI_ID)).toMatchObject({
      state: "answered",
      round: 1,
      revision: 1,
      answeredEntryId: "entry-1",
    });
  });

  it("still reopens the same question with no reveal", () => {
    answered(question(false));
    expect(reopen()).toMatchObject({ ok: true, reopened: true });
    expect(store.get(QUIZ_UI_ID)).toMatchObject({ state: "open", round: 2, revision: 2 });
  });
});

describe("reopen: the operator's change of mind", () => {
  const answeredData = { plan: "pro", seats: 3 };

  function answered() {
    // As the watcher leaves a card once the answer landed: answered, the
    // values in the data model, the press's key still on the row.
    store.transition(UI_ID, "open", "pending", { pressKey: "press-1", pendingSince: new Date(T0).toISOString() });
    store.transition(UI_ID, "pending", "answered", {
      answeredEntryId: "entry-1",
      pendingSince: null,
      data: answeredData,
    });
  }

  function reopenPress(overrides: Record<string, unknown> = {}) {
    return press({ action: "reopen", values: undefined, idempotencyKey: "reopen-1", ...overrides });
  }

  it("opens an answered card at the next round and revision, keeps the answer chosen, and composes a note, not an answer", () => {
    answered();
    const result = accept(input(reopenPress()));
    expect(result).toMatchObject({ ok: true, final: false, dismissed: false, reopened: true });
    if (!result.ok) {
      return;
    }
    expect(result.card).toMatchObject({
      state: "open",
      round: 2,
      revision: 2,
      answeredEntryId: null,
      data: answeredData,
    });
    expect(store.get(UI_ID)).toMatchObject({
      state: "open",
      round: 2,
      revision: 2,
      answeredEntryId: null,
      data: answeredData,
    });
    // The marker is bound to the answer it withdraws, as every press's is.
    expect(result.message).toBe(
      `Choose a plan: reopen\n\n<!-- ui_response:${UI_ID} {"action":"reopen","round":1,"revision":1,"values":{}} -->`,
    );
    expect(result.stamp).toEqual({ uiId: UI_ID, round: 1, revision: 1, action: "reopen" });
    // In flight until its row lands: a rebuild before then keeps the card open.
    expect(store.lockInfo(UI_ID)).toMatchObject({
      pressKey: "reopen-1",
      pendingSince: new Date(T0).toISOString(),
      transcriptPath: "/tmp/main.jsonl",
    });
  });

  it("makes the next answer a revision: the old round is stale, the new one takes the lock", () => {
    answered();
    expect(accept(input(reopenPress())).ok).toBe(true);
    expect(accept(input(press({ idempotencyKey: "press-2" })))).toMatchObject({
      ok: false,
      reason: "stale_round",
      details: { round: 2, revision: 2 },
    });
    const revision = accept(
      input(press({ round: 2, revision: 2, values: { plan: "free" }, idempotencyKey: "press-3" })),
    );
    expect(revision).toMatchObject({ ok: true, final: true });
    if (revision.ok) {
      expect(revision.stamp).toEqual({ uiId: UI_ID, round: 2, revision: 2, action: "choose", changed: true });
      expect(parseUiResponseMarkers(revision.message)[0]?.body).toEqual({
        action: "choose",
        round: 2,
        revision: 2,
        values: { plan: "free" },
      });
    }
    expect(store.get(UI_ID)?.state).toBe("pending");
  });

  it("is never an unknown action, though no card declares it", () => {
    answered();
    expect(accept(input(reopenPress())).ok).toBe(true);
    // Control: an undeclared name that is not reserved is refused.
    expect(accept(input(press({ action: "reopen_now", round: 2, revision: 2 })))).toMatchObject({
      ok: false,
      reason: "unknown_action",
    });
  });

  it("gives the answer back, as it was, when its turn is dropped", () => {
    answered();
    const result = accept(input(reopenPress()));
    if (!result.ok) {
      throw new Error("expected acceptance");
    }
    result.release();
    expect(store.get(UI_ID)).toMatchObject({
      state: "answered",
      round: 1,
      revision: 1,
      answeredEntryId: "entry-1",
      data: answeredData,
    });
    expect(store.lockInfo(UI_ID)).toMatchObject({ pressKey: "press-1", pendingSince: null });
    // Released twice is a no-op, and the card can be reopened again.
    result.release();
    expect(store.get(UI_ID)?.state).toBe("answered");
    expect(accept(input(reopenPress({ idempotencyKey: "reopen-2" }))).ok).toBe(true);
  });

  it("does not undo what moved the card after it: a release once the next answer took the lock does nothing", () => {
    answered();
    const result = accept(input(reopenPress()));
    if (!result.ok) {
      throw new Error("expected acceptance");
    }
    expect(accept(input(press({ round: 2, revision: 2, idempotencyKey: "press-3" }))).ok).toBe(true);
    result.release();
    expect(store.get(UI_ID)).toMatchObject({ state: "pending", round: 2, revision: 2 });
  });

  describe("refusals", () => {
    it("not_answered on an open, a pending or a closed card, which stays as it is", () => {
      expect(accept(input(reopenPress()))).toMatchObject({
        ok: false,
        reason: "not_answered",
        message: "This card is open already.",
        details: { state: "open" },
      });
      expect(accept(input(press())).ok).toBe(true);
      expect(accept(input(reopenPress()))).toMatchObject({
        ok: false,
        reason: "not_answered",
        details: { state: "pending" },
      });
      store.transition(UI_ID, "pending", "closed");
      expect(accept(input(reopenPress()))).toMatchObject({
        ok: false,
        reason: "not_answered",
        message: "This card is closed.",
        details: { state: "closed" },
      });
      expect(store.get(UI_ID)).toMatchObject({ state: "closed", round: 1, revision: 1 });
    });

    it("invalid_values: a change of mind carries no values", () => {
      answered();
      expect(accept(input(reopenPress({ values: { plan: "free" } })))).toMatchObject({
        ok: false,
        reason: "invalid_values",
        details: { path: "/values" },
      });
      expect(store.get(UI_ID)?.state).toBe("answered");
      // An empty values object is no values.
      expect(accept(input(reopenPress({ values: {} }))).ok).toBe(true);
    });

    it("stale_round and stale_revision: bound to the answer it changes", () => {
      answered();
      store.transition(UI_ID, "answered", "answered", { revision: 2 });
      expect(accept(input(reopenPress()))).toMatchObject({
        ok: false,
        reason: "stale_revision",
        details: { round: 1, revision: 2 },
      });
      expect(accept(input(reopenPress({ round: 2, revision: 2 })))).toMatchObject({ ok: false, reason: "stale_round" });
      expect(store.get(UI_ID)?.state).toBe("answered");
    });

    it("not_operator and wrong_session, as for every press", () => {
      answered();
      expect(accept(input(reopenPress(), { operatorConnection: false }))).toMatchObject({
        ok: false,
        reason: "not_operator",
      });
      expect(accept(input(reopenPress(), { sessionKey: "agent:main:other" }))).toMatchObject({
        ok: false,
        reason: "wrong_session",
      });
      expect(store.get(UI_ID)).toMatchObject({ state: "answered", round: 1, revision: 1 });
    });
  });
});

describe("a session rebuilt while a press is in flight", () => {
  // What a rebuild reads from a transcript the press's row has not reached:
  // the card as it was before the press.
  const fromTranscript = (overrides: Partial<CardRecord> = {}) => [card(overrides)];

  it("keeps a pending answer's lock, so a second press is still refused and the landing answers it", () => {
    expect(accept(input(press())).ok).toBe(true);
    store.replaceSession(SESSION, fromTranscript());
    expect(store.get(UI_ID)?.state).toBe("pending");
    expect(store.lockInfo(UI_ID)).toMatchObject({
      pressKey: "press-1",
      pendingSince: new Date(T0).toISOString(),
      stale: false,
    });
    expect(accept(input(press({ idempotencyKey: "press-2", values: { plan: "free" } })))).toMatchObject({
      ok: false,
      reason: "not_open",
      details: { state: "pending" },
    });
    expect(store.pendingByTranscript("/tmp/main.jsonl")).toEqual([
      { uiId: UI_ID, pressKey: "press-1", pendingSince: new Date(T0).toISOString() },
    ]);
  });

  it("takes the transcript's card once the answer is in it, or once the press is past the TTL", () => {
    expect(accept(input(press())).ok).toBe(true);
    store.replaceSession(
      SESSION,
      fromTranscript({ state: "answered", answeredEntryId: "e1", data: { plan: "pro", seats: 3 } }),
    );
    expect(store.get(UI_ID)).toMatchObject({ state: "answered", answeredEntryId: "e1" });

    // A fresh card, a fresh press, then a rebuild after the TTL: the press is
    // treated as dropped and the transcript's open card wins.
    store.replaceSession(SESSION, fromTranscript());
    expect(accept(input(press({ idempotencyKey: "press-3" }))).ok).toBe(true);
    clock = T0 + PENDING_PRESS_TTL_MS;
    store.replaceSession(SESSION, fromTranscript());
    expect(store.get(UI_ID)?.state).toBe("open");
    expect(store.lockInfo(UI_ID)?.pressKey).toBeNull();
  });

  it("takes the transcript's card when the history moved under the press", () => {
    expect(accept(input(press())).ok).toBe(true);
    store.replaceSession(SESSION, fromTranscript({ revision: 2 }));
    expect(store.get(UI_ID)).toMatchObject({ state: "open", revision: 2 });
  });

  it("keeps a dismiss and a reopen applied at the door until their rows land", () => {
    expect(accept(input(press({ action: "dismiss", values: {} }))).ok).toBe(true);
    store.replaceSession(SESSION, fromTranscript());
    expect(store.get(UI_ID)?.state).toBe("closed");
    // Its row lands: no longer in flight, so the transcript decides again.
    expect(store.settleInFlight(UI_ID, "press-1")).toBe(true);
    store.replaceSession(SESSION, fromTranscript({ state: "answered", answeredEntryId: "e1" }));
    expect(store.get(UI_ID)).toMatchObject({ state: "answered", round: 1, revision: 1 });

    expect(accept(input(press({ action: "reopen", values: undefined, idempotencyKey: "reopen-1" }))).ok).toBe(true);
    store.replaceSession(SESSION, fromTranscript({ state: "answered", answeredEntryId: "e1" }));
    expect(store.get(UI_ID)).toMatchObject({ state: "open", round: 2, revision: 2 });
    expect(store.lockInfo(UI_ID)?.pressKey).toBe("reopen-1");
    // And once the transcript shows the reopen, it is the transcript's card.
    store.replaceSession(SESSION, fromTranscript({ state: "open", round: 2, revision: 2 }));
    expect(store.get(UI_ID)).toMatchObject({ state: "open", round: 2, revision: 2 });
    expect(store.lockInfo(UI_ID)?.pressKey).toBeNull();
  });
});
