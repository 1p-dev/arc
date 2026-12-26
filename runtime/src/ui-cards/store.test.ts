/**
 * The `ui_instances` store over a real `:memory:` 1p.db, migrated by the real
 * schema migrator and the real `ui_instances` migration.
 *
 * The case that matters is the double-answer race: two presses on one open
 * card, one `open -> pending` transition wins, the other is refused, and once
 * the winner's row lands the card stays `answered` whatever the loser retries.
 *
 * And the two shapes of the table (DECISIONS 76): the store works on one that
 * still has `template_json` (mai and server1 until the column is dropped by hand)
 * and on one without it, and the hand-run SQL in
 * private-repo/1p/plans/ui-cards/ is pinned here against a store held
 * open across it, as the running gateway's is.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  LIMITS,
  validateCardStructure,
  validateDataModel,
} from "../canon/a2ui-chat-catalogue.mjs";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { migration as recipesMigration } from "../migrations/2026-10-09-ui-cards-recipes.js";
import { migration as recipeShapesMigration } from "../migrations/2026-10-10-ui-cards-recipe-shapes.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import type { CardBuildDeps } from "./build.js";
import { buildUiResponseMarker } from "./compose.js";
import RETIRED_FAN from "./fixtures/retired-fanned-cards.json" with { type: "json" };
import { rebuildSessionCards, type TranscriptEntry } from "./rebuild.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import type { CardRecord } from "./types.js";

const T0 = Date.UTC(2026, 9, 7, 12, 0, 0);

const columnsOf = (target: DatabaseSync): string[] =>
  (target.prepare("PRAGMA table_info(ui_instances)").all() as Array<{ name: string }>).map((column) => column.name);

function record(overrides: Partial<CardRecord> = {}): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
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
  migratePlayerOneDb(db);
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

  it("stores a recipe as its name alone, on a table that has no template_json column (DECISIONS 76)", () => {
    store.create(record());
    expect(db.prepare("SELECT recipe_json FROM ui_instances").get()).toEqual({ recipe_json: '{"name":"pick-one"}' });
    expect(columnsOf(db)).not.toContain("template_json");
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
    expect(db.prepare("SELECT recipe_json FROM ui_instances").get()).toEqual({
      recipe_json: '{"name":"fanned-cards","filled":true}',
    });
    expect(store.get(fan.uiId)).toEqual(fan);
    expect(store.listBySession(fan.sessionKey)).toEqual([fan]);
    // Stored before the recipes took their shape names and never migrated: deck is no old name of anything now, so it
    // reads as it was written.
    db.prepare("UPDATE ui_instances SET recipe_json = ?").run('{"name":"deck","filled":true}');
    expect(store.get(fan.uiId)).toEqual({ ...fan, recipe: { name: "deck", filled: true } });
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
      expect(store.transition("ui_abcdefghijklmnopqrst", "open", "pending", { expectRevision: 3 })?.state).toBe(
        "pending",
      );
    });

    it("frees a refused or dropped press back to open", () => {
      store.create(record());
      store.transition("ui_abcdefghijklmnopqrst", "open", "pending", { pressKey: "press-1", pendingSince: "t" });
      const reopened = store.transition("ui_abcdefghijklmnopqrst", "pending", "open", {
        pressKey: null,
        pendingSince: null,
      });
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
      expect(() => store.transition("ui_abcdefghijklmnopqrst", "open", "pending", { bogus: 1 } as never)).toThrow(
        /cannot patch bogus/,
      );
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
      expect(store.listPending()).toEqual([
        { uiId: "ui_abcdefghijklmnopqrst", pressKey: "press-1", pendingSince: "t" },
      ]);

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

describe("both shapes of the table: with the old template_json column and without it (DECISIONS 76)", () => {
  /** `ui_instances` as release 0.3.286 created it: the table mai and server1 still hold, `template_json` in place. */
  const PREVIOUS_UI_INSTANCES = `
    CREATE TABLE ui_instances (
      ui_id TEXT PRIMARY KEY, version TEXT NOT NULL, catalogue TEXT NOT NULL, session_key TEXT NOT NULL,
      project_id TEXT, title TEXT NOT NULL, summary TEXT, spec_json TEXT NOT NULL, data_json TEXT NOT NULL,
      template_json TEXT, final_actions_json TEXT NOT NULL, wait INTEGER NOT NULL DEFAULT 0,
      round INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL CHECK (state IN ('open', 'pending', 'answered', 'closed')),
      allowed_senders_json TEXT, chat_pending INTEGER NOT NULL DEFAULT 0, owner_agent_id TEXT, notes TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, answered_entry_id TEXT,
      transcript_path TEXT, press_key TEXT, pending_since TEXT, stale INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_ui_instances_session ON ui_instances(session_key, created_at);
    CREATE INDEX idx_ui_instances_pending ON ui_instances(transcript_path) WHERE state = 'pending';
  `;

  /** The hand-run SQL (private-repo/1p/plans/ui-cards/), word for word. */
  const CHECK_SQL =
    "SELECT type, name, (length(sql) - length(replace(sql, 'template_json', ''))) / 13 AS mentions FROM sqlite_master WHERE sql LIKE '%template_json%' ORDER BY type, name";
  const DROP_SQL = "ALTER TABLE ui_instances DROP COLUMN template_json";
  const VERIFY_COLUMN_SQL =
    "SELECT COUNT(*) AS still_there FROM pragma_table_info('ui_instances') WHERE name = 'template_json'";
  const VERIFY_TABLE_SQL = "PRAGMA integrity_check(ui_instances)";
  const COUNT_SQL = "SELECT COUNT(*) AS cards FROM ui_instances";

  const quiet = { info() {}, warn() {} };
  const SESSION = "agent:main:main";
  const UI_ID = "ui_abcdefghijklmnopqrst";

  /** A fresh install, and every database after the drop: the store's own DDL. */
  function withoutColumn(target = new DatabaseSync(":memory:")): DatabaseSync {
    migratePlayerOneDb(target);
    migration.run({ db: target, log: quiet });
    return target;
  }

  /** mai and server1 today: the table 0.3.286 made, then every migration since, which leave the column where it is. */
  function withColumn(target = new DatabaseSync(":memory:")): DatabaseSync {
    migratePlayerOneDb(target);
    target.exec(PREVIOUS_UI_INSTANCES);
    for (const step of [migration, recipesMigration, recipeShapesMigration]) {
      step.run({ db: target, log: quiet });
    }
    return target;
  }

  it("gives a table that already exists its lookup indexes when the store opens, and the lookups use them", () => {
    const existing = new DatabaseSync(":memory:");
    migratePlayerOneDb(existing);
    existing.exec(PREVIOUS_UI_INSTANCES);
    // Boot runs these before the store opens, and the first adds `recipe_json`. The table's own migration is left
    // out: once it is marked as done it never runs again, so only the store's open can add an index.
    for (const step of [recipesMigration, recipeShapesMigration]) {
      step.run({ db: existing, log: quiet });
    }
    const lookupIndexes = ["idx_ui_instances_press_key", "idx_ui_instances_in_flight"];
    const indexes = (): string[] =>
      (existing.prepare("PRAGMA index_list(ui_instances)").all() as Array<{ name: string }>).map((index) => index.name);
    expect(indexes().filter((name) => lookupIndexes.includes(name))).toEqual([]);
    // The statements the store itself prepares, so the plans are the real lookups'.
    const prepare = vi.spyOn(existing, "prepare");
    createUiInstancesStore({ db: existing, now: () => T0 });
    const statements = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    expect(indexes()).toEqual(expect.arrayContaining(lookupIndexes));
    const planOf = (part: string): string => {
      const found = statements.filter((sql) => sql.startsWith("SELECT") && sql.includes(part));
      expect(found).toHaveLength(1);
      return (existing.prepare(`EXPLAIN QUERY PLAN ${found[0]}`).all("x") as Array<{ detail: string }>)
        .map((step) => step.detail)
        .join("; ");
    };

    expect(planOf("WHERE press_key = ?")).toMatch(/^SEARCH .*idx_ui_instances_press_key/);
    expect(planOf("pending_since IS NOT NULL")).toMatch(/^SEARCH .*idx_ui_instances_in_flight/);
    expect(planOf("state = 'pending' AND transcript_path = ?")).toMatch(/^SEARCH .*idx_ui_instances_pending/);
    existing.close();
  });

  const deps: CardBuildDeps = {
    validate: validateCardStructure,
    validateDataModel,
    limits: LIMITS,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  };

  /** A card sent as components and answered: what the rebuild draws again from the transcript. */
  function transcript(): TranscriptEntry[] {
    const at = (second: number) => new Date(T0 + second * 1000).toISOString();
    const marker = buildUiResponseMarker(UI_ID, { action: "confirm", round: 1, revision: 1, values: {} });
    return [
      {
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: at(1),
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc1",
              name: "ui_show",
              arguments: {
                title: "Send the report?",
                components: [
                  { id: "root", component: "Column", children: ["body", "yes", "no"] },
                  { id: "body", component: "Text", text: { path: "/body" } },
                  { id: "yes", component: "Button", label: "Confirm", action: { event: { name: "confirm" } } },
                  { id: "no", component: "Button", label: "Cancel", action: { event: { name: "cancel" } } },
                ],
                data: { body: "Send it?" },
                finalActions: ["confirm", "cancel"],
              },
            },
          ],
        },
      },
      {
        type: "message",
        id: "r1",
        parentId: "a1",
        timestamp: at(2),
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "ui_show",
          content: [{ type: "text", text: JSON.stringify({ uiId: UI_ID, status: "waiting" }) }],
        },
      },
      {
        type: "message",
        id: "u1",
        parentId: "r1",
        timestamp: at(3),
        message: {
          role: "user",
          content: [{ type: "text", text: `Send the report?: confirm\n\n${marker}` }],
          provenance: { kind: "external_user", sourceChannel: "webchat" },
          clientMessageId: "press-1",
        },
      },
    ];
  }

  /** Insert, read, update and rebuild one card; what each step read back, for comparing the two shapes. */
  function roundTrip(target: DatabaseSync) {
    const cards = createUiInstancesStore({ db: target, now: () => T0 + 60_000 });
    const inserted = cards.create(record(), { transcriptPath: "/tmp/s.jsonl" });
    expect(cards.get(UI_ID)).toEqual(inserted);
    expect(cards.listBySession(SESSION)).toEqual([inserted]);

    const pending = cards.transition(UI_ID, "open", "pending", {
      expectRevision: 1,
      pressKey: "press-1",
      pendingSince: new Date(T0).toISOString(),
    });
    const answered = cards.transition(UI_ID, "pending", "answered", { data: { plan: "free" }, answeredEntryId: "u1" });
    expect(pending?.state).toBe("pending");
    expect(answered).toMatchObject({
      state: "answered",
      data: { plan: "free" },
      answeredEntryId: "u1",
      recipe: { name: "pick-one" },
    });

    const rebuilt = rebuildSessionCards({ entries: transcript(), sessionKey: SESSION, agentId: "main", deps });
    expect(rebuilt).toHaveLength(1);
    expect(rebuilt[0]).toMatchObject({
      uiId: UI_ID,
      state: "answered",
      answeredEntryId: "u1",
      data: { body: "Send it?" },
    });
    cards.replaceSession(SESSION, rebuilt);
    expect(cards.listBySession(SESSION)).toEqual(rebuilt);
    expect(cards.lockInfo(UI_ID)?.transcriptPath).toBe("/tmp/s.jsonl");
    return { inserted, answered, rebuilt: cards.listBySession(SESSION) };
  }

  it("inserts, reads, updates and rebuilds a card on a table without the column, as a fresh database has it", () => {
    const fresh = withoutColumn();
    expect(columnsOf(fresh)).not.toContain("template_json");
    expect(recipesMigration.verify({ db: fresh, log: quiet })).toBe(true);
    roundTrip(fresh);
  });

  it("inserts, reads, updates and rebuilds a card on a table that still has the column, as mai and server1 do, and never writes it", () => {
    const legacy = withColumn();
    expect(columnsOf(legacy)).toContain("template_json");
    expect(migration.verify({ db: legacy, log: quiet })).toBe(true);
    const there = roundTrip(legacy);
    // The same card, the same reads, whichever shape the table has.
    expect(there).toEqual(roundTrip(withoutColumn()));
    expect(legacy.prepare("SELECT template_json FROM ui_instances").all()).toEqual([{ template_json: null }]);
  });

  it("reads a card the migration froze by its recipe, never reads the old reference beside it, and lets a rebuild drop it (DECISIONS 76)", () => {
    const legacy = withColumn();
    // What 0.3.286 stored for a card shown from a template, then what the migrations made of it.
    legacy
      .prepare(
        `INSERT INTO ui_instances (ui_id, version, catalogue, session_key, title, spec_json, data_json, template_json, final_actions_json, wait, state, created_at, updated_at)
         VALUES (?, 'v0.9.1', 'player-one-chat@1', ?, 'Send the report?', '{"components":[]}', '{}', ?, '["confirm"]', 1, 'answered', 't0', 't0')`,
      )
      .run(UI_ID, SESSION, '{"name":"confirm","version":1,"args":{}}');
    recipesMigration.run({ db: legacy, log: quiet });
    recipeShapesMigration.run({ db: legacy, log: quiet });
    const cards = createUiInstancesStore({ db: legacy, now: () => T0 });
    expect(cards.get(UI_ID)?.recipe).toEqual({ name: "yes-or-no" });
    expect(cards.get(UI_ID)).not.toHaveProperty("template");

    // A row holding the old reference and no recipe (what the template image wrote) reads as a card with none.
    legacy
      .prepare("UPDATE ui_instances SET recipe_json = NULL, template_json = ?")
      .run('{"name":"confirm","version":1,"args":{}}');
    expect(cards.get(UI_ID)).not.toHaveProperty("recipe");

    // Its call sent no components, so a rebuild of its chat draws nothing for it and the row goes with the rest.
    const oldCall: TranscriptEntry[] = [
      {
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: "t0",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc1",
              name: "ui_show",
              arguments: { template: "confirm", title: "Send the report?" },
            },
          ],
        },
      },
      {
        type: "message",
        id: "r1",
        parentId: "a1",
        timestamp: "t0",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "ui_show",
          content: [{ type: "text", text: JSON.stringify({ uiId: UI_ID, status: "waiting" }) }],
        },
      },
    ];
    cards.replaceSession(
      SESSION,
      rebuildSessionCards({ entries: oldCall, sessionKey: SESSION, agentId: "main", deps }),
    );
    expect(cards.get(UI_ID)).toBeNull();
    expect(cards.listBySession(SESSION)).toEqual([]);
  });

  describe("the hand-run drop, on a file in WAL mode with the store held open across it", () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-cards-drop-template-"));
    });
    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    /** Open a connection the way the gateway opens 1p.db (`player-one-db/database.ts`). */
    function open(file: string): DatabaseSync {
      const connection = new DatabaseSync(file);
      connection.exec("PRAGMA journal_mode = WAL;");
      connection.exec("PRAGMA foreign_keys = ON;");
      connection.exec("PRAGMA busy_timeout = 5000;");
      return connection;
    }

    it("finds the column named once, by its own table; drops it; and the open store reads, writes, updates and rebuilds after", () => {
      const file = path.join(dir, "1p.db");
      // The gateway's connection, its statements prepared, a card stored before the drop.
      const gateway = withColumn(open(file));
      const cards = createUiInstancesStore({ db: gateway, now: () => T0 });
      cards.create(record());

      // The operator's connection, as the sqlite3 shell opens it.
      const shell = new DatabaseSync(file);
      shell.exec("PRAGMA busy_timeout = 5000;");
      expect(shell.prepare(CHECK_SQL).all()).toEqual([{ type: "table", name: "ui_instances", mentions: 1 }]);
      const count = shell.prepare(COUNT_SQL).get();
      shell.exec(DROP_SQL);
      expect(shell.prepare(VERIFY_COLUMN_SQL).get()).toEqual({ still_there: 0 });
      expect(shell.prepare(COUNT_SQL).get()).toEqual(count);
      expect(shell.prepare(VERIFY_TABLE_SQL).all()).toEqual([{ integrity_check: "ok" }]);
      expect(shell.prepare(CHECK_SQL).all()).toEqual([]);
      shell.close();

      // The gateway's store, opened before the drop, goes on without a restart.
      expect(cards.get(UI_ID)).toEqual(record());
      // The columns a fresh table has, recipe_json last where the migration added it.
      expect(columnsOf(gateway).toSorted()).toEqual(columnsOf(withoutColumn()).toSorted());
      cards.deleteBySession(SESSION);
      roundTrip(gateway);
      // Every migration that reads the table still finds it done.
      for (const step of [migration, recipesMigration, recipeShapesMigration]) {
        expect(step.verify({ db: gateway, log: quiet })).toBe(true);
      }
      gateway.close();
    });

    it("shows an index, trigger or view that names the column, and SQLite refuses the drop while one does", () => {
      const legacy = withColumn(open(path.join(dir, "1p.db")));
      legacy.exec("CREATE INDEX idx_ui_instances_template ON ui_instances(template_json)");
      expect(legacy.prepare(CHECK_SQL).all()).toEqual([
        { type: "index", name: "idx_ui_instances_template", mentions: 1 },
        { type: "table", name: "ui_instances", mentions: 1 },
      ]);
      expect(() => legacy.exec(DROP_SQL)).toThrow(/template_json/);
      expect(columnsOf(legacy)).toContain("template_json");
      legacy.close();
    });
  });
});
