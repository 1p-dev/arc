/**
 * The quiz skill's cards (DECISIONS 88, lane cards-quiz) through the real callers: `ui_show` over the real canon,
 * schemas and store fills each quiz recipe with its sample; a question keeps its reveal and starts unpicked; a press,
 * from the web (a string) or a channel (a list), answers it through the real acceptor, and a press can never write the
 * reveal; `ui_update` keeps the reveal among the options and may close a question with a typed answer; a deck that
 * turns over answers with the person's marks, each card's mark under its value, and nothing else.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { buildUiUpdateTool } from "../agents/tools/ui-update.js";
import { createUiTools, type UiTool } from "../agents/tools/ui-show.js";
import { CATALOGUE_ID, CATALOGUE_VERSION, LIMITS, validateCardStructure, validateDataModel } from "../canon/a2ui-chat-catalogue.mjs";
import commonTypes from "../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../canon/a2ui/server_to_client.json" with { type: "json" };
import { migrateEasyDb } from "../easy-db/schema.js";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { createUiResponseAcceptor, type UiResponseAcceptor } from "./accept.js";
import { answerData } from "./build.js";
import { easyCatalogueSchema } from "./catalogue-schema.js";
import { getRecipe, recipesOfSkill } from "./recipes/index.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";

const SESSION = "agent:main:main";
const CTX = { sessionKey: SESSION, agentId: "main", messageChannel: "webchat" };
const QUESTION = "ui_aaaaaaaaaaaaaaaaaaaa";

let store: UiInstancesStore;
let accept: UiResponseAcceptor;
let ids: string[];

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  migrateEasyDb(db);
  migration.run({ db, log: { info() {}, warn() {} } });
  store = createUiInstancesStore({ db, now: () => 0 });
  accept = createUiResponseAcceptor({ store, now: () => 0, limits: LIMITS });
  ids = ["ui_aaaaaaaaaaaaaaaaaaaa", "ui_bbbbbbbbbbbbbbbbbbbb", "ui_cccccccccccccccccccc"];
});

/** The boot's own build: the canon validator, its data model rules and limits, the A2UI schemas, the real store. */
function uiShow(): UiTool {
  return createUiTools({
    validate: validateCardStructure,
    validateDataModel,
    limits: LIMITS,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    schemas: { serverToClient, commonTypes, catalog: easyCatalogueSchema(serverToClient) },
    store,
    now: () => 0,
    locateTranscript: () => null,
    newId: () => ids.shift() ?? "ui_zzzzzzzzzzzzzzzzzzzz",
  }).uiShow(CTX);
}

async function show(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out = await uiShow().execute("call", args);
  return JSON.parse(out.content[0]?.text ?? "{}") as Record<string, unknown>;
}

async function update(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = buildUiUpdateTool(CTX as never, { store, limits: LIMITS });
  const out = await tool.execute("call", args);
  return JSON.parse(out.content[0]?.text ?? "{}") as Record<string, unknown>;
}

const sample = (name: string) => getRecipe(name)?.data as Record<string, unknown>;

/** A press as the chat mount sends it. */
function press(uiId: string, action: string, values: unknown, key = "press-1") {
  return accept({ uiResponse: { uiId, round: 1, revision: 1, action, values, idempotencyKey: key }, sessionKey: SESSION, operatorConnection: true, transcriptPath: null });
}

describe("ui_show fills the quiz skill's recipes", () => {
  it("shows each with its sample, waiting for its answer", async () => {
    for (const recipe of recipesOfSkill("quiz")) {
      const out = await show({ recipe: recipe.name, data: recipe.data });
      expect(out, recipe.name).toMatchObject({ status: "waiting", final: recipe.finalActions });
    }
  });

  it("keeps a question's reveal in the record, and no pick", async () => {
    await show({ recipe: "pick-and-reveal", data: sample("pick-and-reveal") });
    const record = store.get(QUESTION);
    expect(record?.data.reveal).toEqual({ answer: "valletta", note: "The Grand Harbour, with Valletta on one side and the Three Cities on the other." });
    expect(record?.data).not.toHaveProperty("pick");
    expect(record?.spec.components.find((component) => component.component === "ChoiceCards")).toMatchObject({ reveal: { path: "/reveal" }, value: { path: "/pick" } });
  });

  it("refuses a question whose data already holds the pick, or whose answer is no option, storing nothing", async () => {
    expect(await show({ recipe: "pick-and-reveal", data: { ...sample("pick-and-reveal"), pick: "valletta" } })).toMatchObject({ error: "ui_invalid" });
    const question = getRecipe("pick-and-reveal")!;
    // Sent as components the seeded pick is refused by the canon's rule, at the pick.
    expect(await show({ title: "Q", components: question.components, data: { ...question.data, pick: "valletta" }, finalActions: ["answer"] })).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/data/pick", message: "a question starts unpicked: leave /pick out of the data" }],
    });
    expect(await show({ recipe: "pick-and-reveal", data: { ...sample("pick-and-reveal"), reveal: { answer: "zadar", note: "n" } } })).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/data/reveal/answer", message: '"zadar" is not one of the options' }],
    });
    expect(store.listBySession(SESSION)).toEqual([]);
  });
});

describe("a question answered", () => {
  beforeEach(async () => {
    await show({ recipe: "pick-and-reveal", data: sample("pick-and-reveal") });
  });

  it("takes a tap from the web, and the answered card holds the pick beside the reveal", () => {
    const result = press(QUESTION, "answer", { pick: "kotor" });
    expect(result).toMatchObject({ ok: true, final: true });
    if (!result.ok) {
      return;
    }
    expect(result.message.split("\n").slice(0, 2)).toEqual(["Question 1 of 5: answer", "pick: kotor"]);
    // As the watcher leaves it once the answer lands.
    const data = answerData(store.get(QUESTION)!.data, { pick: "kotor" });
    store.transition(QUESTION, "pending", "answered", { answeredEntryId: "entry-1", data });
    expect(store.get(QUESTION)?.data).toMatchObject({ pick: "kotor", reveal: { answer: "valletta" } });
  });

  it("takes a channel's tap, the pick as a list", () => {
    expect(press(QUESTION, "answer", { pick: ["kotor"] })).toMatchObject({ ok: true, final: true });
  });

  it("refuses a press that carries the reveal: it is not a field the person writes", () => {
    expect(press(QUESTION, "answer", { pick: "kotor", reveal: { answer: "kotor" } })).toMatchObject({
      ok: false,
      reason: "invalid_values",
      message: '"reveal" is not a field of this card',
    });
    expect(press(QUESTION, "answer", { pick: "zadar" })).toMatchObject({ ok: false, reason: "invalid_values" });
    expect(store.get(QUESTION)?.state).toBe("open");
  });

  it("refuses an update that leaves the answer among no option, the card unchanged", async () => {
    const before = store.get(QUESTION);
    const dropped = await update({ uiId: QUESTION, patches: [{ op: "set", path: "/options", value: [{ value: "kotor", title: "Kotor" }, { value: "rhodes", title: "Rhodes" }] }] });
    expect(dropped).toMatchObject({ errors: [{ path: "/data/reveal/answer", message: '"valletta" is not one of the options', hint: "one of: kotor, rhodes" }] });
    const answer = await update({ uiId: QUESTION, patches: [{ op: "set", path: "/reveal/answer", value: "zadar" }] });
    expect(answer).toMatchObject({ errors: [{ path: "/patches/0/value", message: '"zadar" is not one of the options' }] });
    expect(store.get(QUESTION)).toEqual(before);
    // Control: a new answer among the options, or new options holding it, are taken.
    expect(await update({ uiId: QUESTION, patches: [{ op: "set", path: "/reveal/answer", value: "rhodes" }] })).not.toHaveProperty("errors");
    expect(store.get(QUESTION)?.data.reveal).toMatchObject({ answer: "rhodes" });
  });

  it("closes with a typed answer: the agent sets the pick and closes the question", async () => {
    const out = await update({ uiId: QUESTION, patches: [{ op: "set", path: "/pick", value: "valletta" }], close: true });
    expect(out).not.toHaveProperty("errors");
    expect(store.get(QUESTION)).toMatchObject({ state: "closed", data: { pick: "valletta", reveal: { answer: "valletta" } } });
  });
});

describe("a deck that turns over, answered with its marks", () => {
  const DECK = "ui_bbbbbbbbbbbbbbbbbbbb";

  beforeEach(async () => {
    ids.shift();
    expect(await show({ recipe: "flip-cards", data: sample("flip-cards") })).toMatchObject({ uiId: DECK, status: "waiting" });
  });

  it("takes Done with each card's mark under its value", () => {
    const result = press(DECK, "done", { marks: { manzana: "knew", pan: "not-yet" } });
    expect(result).toMatchObject({ ok: true, final: true });
    if (result.ok) {
      expect(result.message.split("\n").slice(0, 2)).toEqual(["Spanish: food words: done", 'marks: {"manzana":"knew","pan":"not-yet"}']);
    }
  });

  it("refuses marks that are not the person's word on a card of this deck", () => {
    const refused = (marks: unknown, key: string) => {
      const result = press(DECK, "done", { marks }, key);
      expect(result, key).toMatchObject({ ok: false, reason: "invalid_values", details: { path: "/values/marks" } });
    };
    refused({ tomate: "knew" }, "unknown card");
    refused({ manzana: "maybe" }, "not a mark");
    refused({ manzana: 1 }, "a number");
    refused(JSON.parse('{ "__proto__": "knew" }'), "prototype");
    refused({ constructor: "knew" }, "constructor");
    refused(Object.fromEntries(Array.from({ length: LIMITS.maxListItems + 1 }, (_, i) => [`c${i}`, "knew"])), "too many");
    refused("knew", "a word");
    expect(store.get(DECK)?.state).toBe("open");
  });
});
