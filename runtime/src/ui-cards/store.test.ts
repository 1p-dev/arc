/**
 * The `ui_instances` store over a real `:memory:` easy.db, migrated by the real
 * schema migrator and the real `ui_instances` migration.
 *
 * The case that matters is the double-answer race: two presses on one open
 * card, one `open -> pending` transition wins, the other is refused, and once
 * the winner's row lands the card stays `answered` whatever the loser retries.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { migrateEasyDb } from "../easy-db/schema.js";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import RETIRED_FAN from "./fixtures/retired-fanned-cards.json" with { type: "json" };
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import type { CardRecord } from "./types.js";

const T0 = Date.UTC(2026, 9, 7, 12, 0, 0);

function record(overrides: Partial<CardRecord> = {}): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "easy-chat@1",
    uiId: "ui_abcdefghijklmnopqrst",
    sessionKey: "agent:main:main",
    projectId: "proj-1",
    title: "Choose a plan",
    summary: "Two plans",
    spec: { components: [{ id: "root", component: "Column", children: [] }], root: "root", version: "v0.9.1" },
    data: { plan: "pro" },
    recipe: { name: "pick-one" },
    finalActions: ["choose"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(T0).toISOString(),
    answeredEntryId: null,
    ...overrides,
  };
}

let db: DatabaseSync;
let store: UiInstancesStore;
let clock: number;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  migrateEasyDb(db);
  migration.run({ db, log: { info() {}, warn() {} } });
  clock = T0;
  store = createUiInstancesStore({ db, now: () => clock });
});

describe("ui_instances store", () => {
  it("round-trips a record, reserved columns included", () => {
    const created = store.create(record(), { transcriptPath: "/tmp/s.jsonl" });
    expect(created).toEqual(record());
    expect(store.get("ui_abcdefghijklmnopqrst")).toEqual(record());
    expect(store.lockInfo("ui_abcdefghijklmnopqrst")).toEqual({
      transcriptPath: "/tmp/s.jsonl",
      pressKey: null,
      pendingSince: null,
      stale: false,
    });
    // The reserved columns are real columns, not JSON in a bag.
    const row = db.prepare("SELECT allowed_senders_json, chat_pending, owner_agent_id, notes FROM ui_instances").get();
    expect(row).toEqual({ allowed_senders_json: null, chat_pending: 0, owner_agent_id: "main", notes: null });
  });

  it("stores a card without the optional fields and reads it back without inventing them", () => {
    const minimal = record({ summary: undefined, recipe: undefined, projectId: null });
    delete (minimal as { summary?: string }).summary;
    delete (minimal as { recipe?: unknown }).recipe;
    store.create(minimal);
    expect(store.get(minimal.uiId)).toEqual(minimal);
  });

  it("stores a recipe as its name alone and never writes the old template_json column", () => {
    store.create(record());
    expect(db.prepare("SELECT recipe_json, template_json FROM ui_instances").get()).toEqual({
      recipe_json: '{"name":"pick-one"}',
      template_json: null,
    });
  });

  it("reads a recipe's old name as its new one, keeping the filled mark (DECISIONS 75)", () => {
    // What the previous image writes in a rollback, after migration 2026-10-10-ui-cards-recipe-shapes has run.
    store.create(record());
    db.prepare("UPDATE ui_instances SET recipe_json = ?").run('{"name":"options"}');
    expect(store.get("ui_abcdefghijklmnopqrst")?.recipe).toEqual({ name: "pick-one" });
    db.prepare("UPDATE ui_instances SET recipe_json = ?").run('{"name":"stays","filled":true}');
    expect(store.get("ui_abcdefghijklmnopqrst")?.recipe).toEqual({ name: "picture-tiles", filled: true });
    // A name that was never a recipe's reads as it is.
    db.prepare("UPDATE ui_instances SET recipe_json = ?").run('{"name":"hotels"}');
    expect(store.get("ui_abcdefghijklmnopqrst")?.recipe).toEqual({ name: "hotels" });
  });

  it("reads a card stored from the retired fanned-cards recipe as it was stored, its name a historical label (DECISIONS 84)", () => {
    // The card the last build with the recipe stored for `ui_show { recipe: "fanned-cards", data }`: the store reads
    // its row and never the recipe, so the card comes back whole with the recipe gone.
    const fan = RETIRED_FAN.record as unknown as CardRecord;
    store.create(fan);
    expect(db.prepare("SELECT recipe_json FROM ui_instances").get()).toEqual({ recipe_json: '{"name":"fanned-cards","filled":true}' });
    expect(store.get(fan.uiId)).toEqual(fan);
    expect(store.listBySession(fan.sessionKey)).toEqual([fan]);
    // Stored before the recipes took their shape names and never migrated: deck is no old name of anything now, so it
    // reads as it was written.
    db.prepare("UPDATE ui_instances SET recipe_json = ?").run('{"name":"deck","filled":true}');
    expect(store.get(fan.uiId)).toEqual({ ...fan, recipe: { name: "deck", filled: true } });
  });

  it("reads a card the previous image wrote, in a rollback, by the name in its template_json (DECISIONS 60)", () => {
    // What 0.3.286 inserted: the old reference in template_json, no recipe.
    store.create(record({ recipe: undefined }));
    db.prepare("UPDATE ui_instances SET template_json = ?").run('{"name":"choice-cards","version":1,"args":{"options":[]}}');
    expect(store.get("ui_abcdefghijklmnopqrst")).toEqual(record({ recipe: { name: "choice-cards" } }));
    // A template that was a recipe's name reads as that recipe's name now (DECISIONS 75).
    db.prepare("UPDATE ui_instances SET template_json = ?").run('{"name":"confirm","version":1,"args":{}}');
    expect(store.get("ui_abcdefghijklmnopqrst")?.recipe).toEqual({ name: "yes-or-no" });
    // A recipe of its own wins, and a reference that names nothing reads as a composed card.
    db.prepare("UPDATE ui_instances SET recipe_json = ?").run('{"name":"pick-one"}');
    expect(store.get("ui_abcdefghijklmnopqrst")?.recipe).toEqual({ name: "pick-one" });
    db.prepare("UPDATE ui_instances SET recipe_json = NULL, template_json = ?").run('{"version":1}');
    expect(store.get("ui_abcdefghijklmnopqrst")).not.toHaveProperty("recipe");
  });

  it("lists a session's cards oldest first and only that session's", () => {
    store.create(record({ uiId: "ui_bbbbbbbbbbbbbbbbbbbb", createdAt: new Date(T0 + 2000).toISOString() }));
    store.create(record({ uiId: "ui_aaaaaaaaaaaaaaaaaaaa", createdAt: new Date(T0 + 1000).toISOString() }));
    store.create(record({ uiId: "ui_cccccccccccccccccccc", sessionKey: "agent:main:other" }));
    expect(store.listBySession("agent:main:main").map((c) => c.uiId)).toEqual([
      "ui_aaaaaaaaaaaaaaaaaaaa",
      "ui_bbbbbbbbbbbbbbbbbbbb",
    ]);
  });

  describe("the two-phase answer lock", () => {
    it("lets exactly one of two presses take the card, and keeps it answered afterwards", () => {
      store.create(record());
      clock = T0 + 10;

      const first = store.transition("ui_abcdefghijklmnopqrst", "open", "pending", {
        expectRevision: 1,
        pressKey: "press-1",
        pendingSince: new Date(clock).toISOString(),
      });
      const second = store.transition("ui_abcdefghijklmnopqrst", "open", "pending", {
        expectRevision: 1,
        pressKey: "press-2",
        pendingSince: new Date(clock).toISOString(),
      });

      expect(first?.state).toBe("pending");
      expect(first?.updatedAt).toBe(new Date(T0 + 10).toISOString());
      expect(second).toBeNull();
      expect(store.lockInfo("ui_abcdefghijklmnopqrst")?.pressKey).toBe("press-1");

      clock = T0 + 20;
      const answered = store.transition("ui_abcdefghijklmnopqrst", "pending", "answered", {
        answeredEntryId: "entry-9",
      });
      expect(answered?.state).toBe("answered");
      expect(answered?.answeredEntryId).toBe("entry-9");

      // The loser retrying, and the winner retrying, both find the card gone.
      expect(store.transition("ui_abcdefghijklmnopqrst", "open", "pending", { expectRevision: 1 })).toBeNull();
      expect(store.transition("ui_abcdefghijklmnopqrst", "pending", "answered")).toBeNull();
      expect(store.get("ui_abcdefghijklmnopqrst")?.state).toBe("answered");
    });

    it("refuses a press bound to a revision the card has moved past", () => {
      store.create(record({ revision: 3 }));
      expect(store.transition("ui_abcdefghijklmnopqrst", "open", "pending", { expectRevision: 2 })).toBeNull();
      expect(store.get("ui_abcdefghijklmnopqrst")?.state).toBe("open");
      expect(store.transition("ui_abcdefghijklmnopqrst", "open", "pending", { expectRevision: 3 })?.state).toBe("pending");
    });

    it("frees a refused or dropped press back to open", () => {
      store.create(record());
      store.transition("ui_abcdefghijklmnopqrst", "open", "pending", { pressKey: "press-1", pendingSince: "t" });
      const reopened = store.transition("ui_abcdefghijklmnopqrst", "pending", "open", { pressKey: null, pendingSince: null });
      expect(reopened?.state).toBe("open");
      expect(store.lockInfo("ui_abcdefghijklmnopqrst")).toMatchObject({ pressKey: null, pendingSince: null });
    });

    it("accepts a list of source states", () => {
      store.create(record({ state: "answered" }));
      expect(store.transition("ui_abcdefghijklmnopqrst", ["open", "answered"], "closed")?.state).toBe("closed");
      expect(store.transition("ui_abcdefghijklmnopqrst", ["open", "answered"], "closed")).toBeNull();
    });

    it("refuses a patch key it does not know, so a typo cannot silently write nothing", () => {
      store.create(record());
      expect(() =>
        store.transition("ui_abcdefghijklmnopqrst", "open", "pending", { bogus: 1 } as never),
      ).toThrow(/cannot patch bogus/);
    });
  });

  describe("the watcher's and the reconciler's views", () => {
    it("finds pending presses by transcript path and marks a transcript's rows stale", () => {
      store.create(record(), { transcriptPath: "/tmp/a.jsonl" });
      store.create(record({ uiId: "ui_bbbbbbbbbbbbbbbbbbbb" }), { transcriptPath: "/tmp/b.jsonl" });
      store.transition("ui_abcdefghijklmnopqrst", "open", "pending", { pressKey: "press-1", pendingSince: "t" });

      expect(store.pendingByTranscript("/tmp/a.jsonl")).toEqual([
        { uiId: "ui_abcdefghijklmnopqrst", pressKey: "press-1", pendingSince: "t" },
      ]);
      expect(store.pendingByTranscript("/tmp/b.jsonl")).toEqual([]);
      expect(store.listPending()).toEqual([{ uiId: "ui_abcdefghijklmnopqrst", pressKey: "press-1", pendingSince: "t" }]);

      expect(store.hasPressKey("press-1")).toBe(true);
      expect(store.hasPressKey("typed-1")).toBe(false);

      expect(store.sessionIsStale("agent:main:main")).toBe(false);
      expect(store.markStaleByTranscript("/tmp/a.jsonl")).toBe(1);
      expect(store.sessionIsStale("agent:main:main")).toBe(true);
    });

    it("replaces a session's rows atomically and keeps the transcript path it knew", () => {
      store.create(record(), { transcriptPath: "/tmp/a.jsonl" });
      store.markStaleBySession("agent:main:main");
      const rebuilt = record({ uiId: "ui_rebuiltrebuiltrebui", state: "answered", answeredEntryId: "e1" });

      store.replaceSession("agent:main:main", [rebuilt]);

      expect(store.listBySession("agent:main:main")).toEqual([rebuilt]);
      expect(store.sessionIsStale("agent:main:main")).toBe(false);
      expect(store.lockInfo("ui_rebuiltrebuiltrebui")?.transcriptPath).toBe("/tmp/a.jsonl");
      expect(store.get("ui_abcdefghijklmnopqrst")).toBeNull();
    });
  });
});

describe("the change hook", () => {
  it("is called with the row after every move, and not for a refused move, a create or a rebuild", () => {
    const seen: Array<Pick<CardRecord, "state" | "round" | "revision">> = [];
    const watched = createUiInstancesStore({
      db,
      now: () => clock,
      onChange: (card) => seen.push({ state: card.state, round: card.round, revision: card.revision }),
    });
    watched.create(record());
    expect(seen).toEqual([]);

    watched.transition("ui_abcdefghijklmnopqrst", "open", "pending", { pressKey: "p1" });
    // Refused: the row is not answered, so nothing moved and nobody hears.
    expect(watched.transition("ui_abcdefghijklmnopqrst", "answered", "open")).toBeNull();
    watched.transition("ui_abcdefghijklmnopqrst", "pending", "answered", { answeredEntryId: "e1" });
    watched.transition("ui_abcdefghijklmnopqrst", "answered", "open", { round: 2, revision: 2 });
    watched.replaceSession("agent:main:main", [record({ state: "closed" })]);

    expect(seen).toEqual([
      { state: "pending", round: 1, revision: 1 },
      { state: "answered", round: 1, revision: 1 },
      { state: "open", round: 2, revision: 2 },
    ]);
  });

  it("keeps the move when the listener throws", () => {
    const throwing = createUiInstancesStore({
      db,
      now: () => clock,
      onChange: () => {
        throw new Error("listener down");
      },
    });
    throwing.create(record());
    expect(throwing.transition("ui_abcdefghijklmnopqrst", "open", "closed")?.state).toBe("closed");
    expect(throwing.get("ui_abcdefghijklmnopqrst")?.state).toBe("closed");
  });
});
