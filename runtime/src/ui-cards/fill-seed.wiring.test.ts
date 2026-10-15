/**
 * A fill that seeds the person's answer (live check 2026-10-12, fault 12, and the skeptic's probe of its first fix):
 * a key the recipe's own components write as the person's value, which its sample leaves out because the card starts
 * with nothing picked (time-slots' `/selection`, a deck's `/marks`). On main the fill was refused at that key, a round
 * trip for every such fill. The first fix let the key through unchecked, so a seed of the wrong kind (a list where a
 * pick writes a text) took the gate and the build, and the acceptor, which holds an answer to the seed's type, then
 * refused every answer the person gave: the card could not be answered. A fill drops the seed: the card starts
 * unpicked, as the recipe draws it, whatever the agent seeded, and the person's answer is taken. The rebuild from the
 * transcript drops it too, so a store rebuilt from the rows is the card that was shown.
 *
 * Through the real callers: `ui_show` over the real canon, schemas and store, the real acceptor, the rebuild.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { createUiTools } from "../agents/tools/ui-show.js";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  LIMITS,
  validateCardStructure,
  validateDataModel,
} from "../canon/a2ui-chat-catalogue.mjs";
import commonTypes from "../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../canon/a2ui/server_to_client.json" with { type: "json" };
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { createUiResponseAcceptor, type UiResponseAcceptor } from "./accept.js";
import { playerOneCatalogueSchema } from "./catalogue-schema.js";
import { rebuildSessionCards, type TranscriptEntry } from "./rebuild.js";
import { getRecipe } from "./recipes/index.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";

const SESSION = "agent:main:main";
const CTX = { sessionKey: SESSION, agentId: "main", messageChannel: "webchat" };
const UI_ID = "ui_aaaaaaaaaaaaaaaaaaaa";

let store: UiInstancesStore;
let accept: UiResponseAcceptor;

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  migration.run({ db, log: { info() {}, warn() {} } });
  store = createUiInstancesStore({ db, now: () => 0 });
  accept = createUiResponseAcceptor({ store, now: () => 0, limits: LIMITS });
});

const sample = (name: string) => getRecipe(name)?.data as Record<string, unknown>;

/** `ui_show` as the boot builds it, one card a call; its parsed text and the result's details. */
async function show(args: Record<string, unknown>): Promise<{ out: Record<string, unknown>; details: unknown }> {
  const tools = createUiTools({
    validate: validateCardStructure,
    validateDataModel,
    limits: LIMITS,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
    store,
    now: () => 0,
    locateTranscript: () => null,
    newId: () => UI_ID,
  });
  const result = await tools.uiShow(CTX).execute("call", args);
  return { out: JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>, details: result.details };
}

function press(action: string, values: unknown) {
  return accept({
    uiResponse: { uiId: UI_ID, round: 1, revision: 1, action, values, idempotencyKey: "press-1" },
    sessionKey: SESSION,
    operatorConnection: true,
    transcriptPath: null,
  });
}

/** The card rebuilt from the transcript of that one call and its result. */
function rebuilt(args: Record<string, unknown>, details: unknown) {
  const entries: TranscriptEntry[] = [
    {
      type: "message",
      id: "a1",
      parentId: null,
      timestamp: "2026-10-12T00:00:01.000Z",
      message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "ui_show", arguments: args }] },
    },
    {
      type: "message",
      id: "r1",
      parentId: "a1",
      timestamp: "2026-10-12T00:00:02.000Z",
      message: {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "ui_show",
        content: [{ type: "text", text: JSON.stringify({ uiId: UI_ID, status: "waiting" }) }],
        details,
      },
    },
  ];
  return rebuildSessionCards({
    entries,
    sessionKey: SESSION,
    deps: {
      validate: validateCardStructure,
      validateDataModel,
      limits: LIMITS,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    },
  })[0];
}

describe("a fill that seeds the person's answer starts unpicked, and the person's answer is taken", () => {
  const weeks = sample("time-slots").weeks as Array<{ days: Array<{ entries: Array<{ value: string }> }> }>;
  const slot = weeks[0]?.days[0]?.entries[0]?.value;

  it.each([
    ["an empty list", []],
    ["a number", 0],
    ["a record", { a: 1 }],
    ["a slot not offered", "Never 99:99"],
    ["a long text", "x".repeat(5000)],
    ["an empty text", ""],
    ["an offered slot", slot],
  ])("time-slots seeded at /selection with %s", async (_label, selection) => {
    const args = { recipe: "time-slots", title: "Slots", data: { ...sample("time-slots"), selection } };
    const { out, details } = await show(args);
    expect(out).toMatchObject({ uiId: UI_ID, status: "waiting" });
    const stored = store.get(UI_ID);
    expect(stored && "selection" in stored.data).toBe(false);
    expect(stored?.data.weeks).toEqual(sample("time-slots").weeks);
    // The transcript rebuilt, with the details the result kept and without them: the card that was shown.
    for (const kept of [details, undefined]) {
      const card = rebuilt(args, kept);
      expect(card?.data).toEqual(stored?.data);
    }
    const answer = press("choose", { selection: slot });
    expect(answer).toMatchObject({ ok: true, final: true });
    expect(answer.ok && answer.message.split("\n")).toContain(`selection: ${slot}`);
  });

  it.each([
    ["an empty list", []],
    ["a text", ""],
    ["marks already given", { manzana: "knew" }],
  ])("a deck seeded at /marks with %s", async (_label, marks) => {
    const args = { recipe: "flip-cards", data: { ...sample("flip-cards"), marks } };
    const { out, details } = await show(args);
    expect(out).toMatchObject({ uiId: UI_ID, status: "waiting" });
    const stored = store.get(UI_ID);
    expect(stored && "marks" in stored.data).toBe(false);
    expect(rebuilt(args, details)?.data).toEqual(stored?.data);
    // Every card marked, then Done.
    const cards = sample("flip-cards").cards as Array<{ value: string }>;
    const all = Object.fromEntries(cards.map((card, i) => [card.value, i % 2 === 0 ? "knew" : "not-yet"]));
    const done = press("done", { marks: all });
    expect(done).toMatchObject({ ok: true, final: true });
    expect(done.ok && done.message.split("\n")).toContain(`marks: ${JSON.stringify(all)}`);
  });

  it("still refuses a key nothing in the card binds", async () => {
    expect(await show({ recipe: "time-slots", data: { ...sample("time-slots"), chosen: slot } })).toMatchObject({
      out: {
        error: "ui_invalid",
        errors: [{ path: "/data/chosen", message: "not a key of the time-slots recipe's data here (weeks)" }],
      },
    });
    expect(store.get(UI_ID)).toBeNull();
  });
});
