/**
 * The quiz skill's cards (DECISIONS 88, lane cards-quiz) through the real callers: `ui_show` over the real canon,
 * schemas and store fills each quiz recipe with its sample; a question keeps its reveal and starts unpicked; a press,
 * from the web (a string) or a channel (a list), answers it through the real acceptor, and a press can never write the
 * reveal; `ui_update` keeps the reveal among the options and may close a question with a typed answer; a deck that
 * turns over answers with the person's marks, each card's mark under its value, and nothing else. One card waits per
 * turn: a second question in the same run is refused while the first is open (round 33 of the steering runs).
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createUiShowTool,
  createUiTools,
  UI_CARD_WAITING_ERROR,
  UI_SHOW_ONE_WAITING_HINT,
  type UiTool,
  type UiToolContext,
} from "../agents/tools/ui-show.js";
import { buildUiUpdateTool } from "../agents/tools/ui-update.js";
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
import { answerData } from "./build.js";
import { playerOneCatalogueSchema } from "./catalogue-schema.js";
import { rebuildSessionCards, type TranscriptEntry } from "./rebuild.js";
import { getRecipe, recipesOfSkill } from "./recipes/index.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import { createUiCardsTranscriptWatch } from "./watch.js";

const SESSION = "agent:main:main";
const CTX = { sessionKey: SESSION, agentId: "main", messageChannel: "webchat" };
const QUESTION = "ui_aaaaaaaaaaaaaaaaaaaa";

let db: DatabaseSync;
let store: UiInstancesStore;
let accept: UiResponseAcceptor;
let ids: string[];

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  migration.run({ db, log: { info() {}, warn() {} } });
  store = createUiInstancesStore({ db, now: () => 0 });
  accept = createUiResponseAcceptor({ store, now: () => 0, limits: LIMITS });
  ids = ["ui_aaaaaaaaaaaaaaaaaaaa", "ui_bbbbbbbbbbbbbbbbbbbb", "ui_cccccccccccccccccccc"];
});

/** The boot's own build: the canon validator, its data model rules and limits, the A2UI schemas, the real store. */
function uiTools(): ReturnType<typeof createUiTools> {
  return createUiTools({
    validate: validateCardStructure,
    validateDataModel,
    limits: LIMITS,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
    store,
    now: () => 0,
    locateTranscript: () => null,
    newId: () => ids.shift() ?? "ui_zzzzzzzzzzzzzzzzzzzz",
  });
}

function uiShow(): UiTool {
  return uiTools().uiShow(CTX);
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
  return accept({
    uiResponse: { uiId, round: 1, revision: 1, action, values, idempotencyKey: key },
    sessionKey: SESSION,
    operatorConnection: true,
    transcriptPath: null,
  });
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
    expect(record?.data.reveal).toEqual({
      answer: "valletta",
      note: "The Grand Harbour, with Valletta on one side and the Three Cities on the other.",
    });
    expect(record?.data).not.toHaveProperty("pick");
    expect(record?.spec.components.find((component) => component.component === "ChoiceCards")).toMatchObject({
      reveal: { path: "/reveal" },
      value: { path: "/pick" },
    });
  });

  it("refuses a question whose data already holds the pick, or whose answer is no option, storing nothing", async () => {
    // Filled, a seeded pick is the person's answer, not the agent's: the fill takes it out and the question starts
    // unpicked (live check 2026-10-12, fault 12, `fill-seed.wiring.test.ts`); nothing shows it answered.
    expect(
      await show({ recipe: "pick-and-reveal", data: { ...sample("pick-and-reveal"), pick: "valletta" } }),
    ).toMatchObject({ uiId: QUESTION, status: "waiting" });
    expect(store.get(QUESTION)?.data).not.toHaveProperty("pick");
    const question = getRecipe("pick-and-reveal")!;
    // Sent as components the seeded pick is refused by the canon's rule, at the pick.
    expect(
      await show({
        title: "Q",
        components: question.components,
        data: { ...question.data, pick: "valletta" },
        finalActions: ["answer"],
      }),
    ).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/data/pick", message: "a question starts unpicked: leave /pick out of the data" }],
    });
    expect(
      await show({
        recipe: "pick-and-reveal",
        data: { ...sample("pick-and-reveal"), reveal: { answer: "zadar", note: "n" } },
      }),
    ).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/data/reveal/answer", message: '"zadar" is not one of the options' }],
    });
    expect(store.listBySession(SESSION).map((card) => card.uiId)).toEqual([QUESTION]);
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
    const dropped = await update({
      uiId: QUESTION,
      patches: [
        {
          op: "set",
          path: "/options",
          value: [
            { value: "kotor", title: "Kotor" },
            { value: "rhodes", title: "Rhodes" },
          ],
        },
      ],
    });
    expect(dropped).toMatchObject({
      errors: [
        { path: "/data/reveal/answer", message: '"valletta" is not one of the options', hint: "one of: kotor, rhodes" },
      ],
    });
    const answer = await update({ uiId: QUESTION, patches: [{ op: "set", path: "/reveal/answer", value: "zadar" }] });
    expect(answer).toMatchObject({
      errors: [{ path: "/patches/0/value", message: '"zadar" is not one of the options' }],
    });
    expect(store.get(QUESTION)).toEqual(before);
    // Control: a new answer among the options, or new options holding it, are taken.
    expect(
      await update({ uiId: QUESTION, patches: [{ op: "set", path: "/reveal/answer", value: "rhodes" }] }),
    ).not.toHaveProperty("errors");
    expect(store.get(QUESTION)?.data.reveal).toMatchObject({ answer: "rhodes" });
  });

  it("closes with a typed answer: the agent sets the pick and closes the question", async () => {
    const out = await update({
      uiId: QUESTION,
      patches: [{ op: "set", path: "/pick", value: "valletta" }],
      close: true,
    });
    expect(out).not.toHaveProperty("errors");
    expect(store.get(QUESTION)).toMatchObject({
      state: "closed",
      data: { pick: "valletta", reveal: { answer: "valletta" } },
    });
  });

  it("refuses a typed answer's own words as the pick, the card unchanged: they would be drawn as wrong", async () => {
    const before = store.get(QUESTION);
    const hint =
      "one of: dubrovnik, kotor, valletta, rhodes; when the answer matches no option, close the question with no pick";
    for (const [value, path] of [
      ["Valletta", "/patches/0/value"],
      [["Valletta"], "/patches/0/value/0"],
      [["kotor", "valletta"], "/patches/0/value"],
    ] as const) {
      const out = await update({ uiId: QUESTION, patches: [{ op: "set", path: "/pick", value }], close: true });
      expect(out, JSON.stringify(value)).toMatchObject({ errors: [{ path, hint }] });
    }
    expect(store.get(QUESTION)).toEqual(before);
    // A typed answer that matches no option closes the question with no pick: the card shows the answer.
    expect(await update({ uiId: QUESTION, close: true })).not.toHaveProperty("errors");
    expect(store.get(QUESTION)).toMatchObject({ state: "closed" });
    expect(store.get(QUESTION)?.data).not.toHaveProperty("pick");
  });
});

describe("a deck that turns over, answered with its marks", () => {
  const DECK = "ui_bbbbbbbbbbbbbbbbbbbb";

  beforeEach(async () => {
    ids.shift();
    expect(await show({ recipe: "flip-cards", data: sample("flip-cards") })).toMatchObject({
      uiId: DECK,
      status: "waiting",
    });
  });

  it("takes Done with each card's mark under its value", () => {
    const result = press(DECK, "done", { marks: { manzana: "knew", pan: "not-yet" } });
    expect(result).toMatchObject({ ok: true, final: true });
    if (result.ok) {
      expect(result.message.split("\n").slice(0, 2)).toEqual([
        "Spanish: food words: done",
        'marks: {"manzana":"knew","pan":"not-yet"}',
      ]);
    }
  });

  it("refuses a deck past the drawn-node cap, so no picture on a back goes unchecked", async () => {
    // The reviewer's deck: a picture on each back, bound to backImage, the last one a raw address on the local network.
    const recipe = getRecipe("flip-cards")!;
    const components = [
      ...recipe.components.filter((component) => component.id !== "back" && component.id !== "back-example"),
      { id: "back", component: "Column", children: ["back-text", "back-picture"] },
      { id: "back-picture", component: "Image", url: { path: "backImage" } },
    ];
    const cards = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        value: `c${i}`,
        front: `f${i}`,
        back: `b${i}`,
        ...(i === n - 1 ? { backImage: "https://192.168.1.1/cgi-bin/x.jpg" } : {}),
      }));
    const deck = (n: number) =>
      show({ title: "Deck", summary: "s", components, data: { topic: "t", cards: cards(n) }, finalActions: ["done"] });
    expect(await deck(10)).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/data/cards/9/backImage", message: "the address is a raw IP" }],
    });
    expect(await deck(57)).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/data/cards/56/backImage", message: "the address is a raw IP" }],
    });
    expect(await deck(LIMITS.maxListItems)).toMatchObject({
      error: "ui_invalid",
      errors: [
        {
          path: "/data/cards",
          message: `the card would draw more than ${LIMITS.maxRenderedNodes} parts: at most 57 of these ${LIMITS.maxListItems} fit`,
        },
      ],
    });
    // The recipe filled past the cap is refused the same way, and a patch that grows a deck past it too, the deck unchanged.
    expect(
      await show({
        recipe: "flip-cards",
        data: { ...sample("flip-cards"), cards: cards(60).map(({ backImage: _drop, ...card }) => card) },
      }),
    ).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/data/cards", message: expect.stringMatching(/at most 57 of these 60 fit/) }],
    });
    const before = store.get(DECK);
    const grown = await update({
      uiId: DECK,
      patches: [{ op: "set", path: "/cards", value: cards(60).map(({ backImage: _drop, ...card }) => card) }],
    });
    expect(grown).toMatchObject({
      errors: [{ path: "/patches/0/value", message: expect.stringMatching(/at most 57 of these 60 fit/) }],
    });
    expect(store.get(DECK)).toEqual(before);
  });

  /**
   * Live check 2026-10-12, fault 1: Start over after Done reopened the deck at round 2 with round 1's marks still in
   * the stored record, so a reload drew "Knew 9 of 12" with a live go-again that would send round 1 again. The reopen
   * is the deck's new round: its marks go in the record itself, in the same move, and the transcript says the same.
   */
  it("Start over after Done holds through a reload: the reopen clears the marks in the stored record", () => {
    const TRANSCRIPT = "/tmp/live-state/deck.jsonl";
    const rows: Record<string, Record<string, unknown>> = {};
    const watch = createUiCardsTranscriptWatch({ store, readEntry: (_path, start) => rows[String(start)] ?? null });
    const land = (at: number, entryId: string, key: string, text: string) => {
      rows[String(at)] = {
        type: "message",
        id: entryId,
        message: { role: "user", content: text, clientMessageId: key },
      };
      const snap = { size: 0, mtimeNs: "0", ctimeNs: "0", birthtimeNs: "0", dev: "1", ino: "2" };
      watch.onMutation({
        kind: "append",
        path: TRANSCRIPT,
        epoch: "e",
        generation: 1,
        from: snap,
        to: snap,
        byteStart: at,
        byteEnd: at + 1,
        appendSha256: "a".repeat(64),
        entryId,
        entryType: "message",
      });
    };
    const marks = { manzana: "knew", pan: "not-yet" };
    const pressAt = (action: string, round: number, values: unknown, key: string) =>
      accept({
        uiResponse: { uiId: DECK, round, revision: round, action, values, idempotencyKey: key },
        sessionKey: SESSION,
        operatorConnection: true,
        transcriptPath: TRANSCRIPT,
      });

    // Done with every card marked; its row lands and the answered deck holds the marks.
    const done = pressAt("done", 1, { marks }, "press-done");
    if (!done.ok) {
      throw new Error(done.message);
    }
    land(10, "u1", "press-done", done.message);
    expect(store.get(DECK)).toMatchObject({ state: "answered", round: 1, data: { marks } });

    // A reopen may carry nothing but the deck's marks cleared: not marks of its own, nor another field.
    for (const [values, key] of [
      [{ marks: { manzana: "not-yet" } }, "own marks"],
      [{ topic: {} }, "another field"],
      [{ marks: {}, topic: "x" }, "beside the marks"],
      [{ marks: [] }, "a list"],
    ] as const) {
      expect(pressAt("reopen", 1, values, key), key).toMatchObject({ ok: false, reason: "invalid_values" });
    }
    expect(store.get(DECK)).toMatchObject({ state: "answered", round: 1, data: { marks } });

    // Start over: the reopen with the marks cleared, its row landing after it.
    const reopen = pressAt("reopen", 1, { marks: {} }, "press-reopen");
    if (!reopen.ok) {
      throw new Error(reopen.message);
    }
    expect(reopen.card).toMatchObject({ state: "open", round: 2, revision: 2 });
    expect(reopen.card.data.marks).toEqual({});
    land(20, "u2", "press-reopen", reopen.message);

    // A reload: another store over the same database, as the next ui.cards.get reads it. Every card is to go again.
    const reloaded = createUiInstancesStore({ db, now: () => 0 }).get(DECK);
    expect(reloaded).toMatchObject({ state: "open", round: 2, revision: 2 });
    expect(reloaded?.data.marks).toEqual({});
    expect(reloaded?.data.cards).toEqual(sample("flip-cards").cards);

    // The transcript is the truth: rebuilt from the rows, the deck is the same.
    // A filled card's result with no details is filled again from its recipe, as the shown deck was.
    const showArgs = { recipe: "flip-cards", data: sample("flip-cards") };
    const entries: TranscriptEntry[] = [
      {
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: "2026-10-12T00:00:01.000Z",
        message: { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "ui_show", arguments: showArgs }] },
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
          content: [{ type: "text", text: JSON.stringify({ uiId: DECK, status: "waiting" }) }],
        },
      },
      ...[done, reopen].map((accepted, i) => ({
        type: "message",
        id: `u${i + 1}`,
        parentId: i === 0 ? "r1" : "u1",
        timestamp: `2026-10-12T00:00:0${i + 3}.000Z`,
        message: {
          role: "user",
          content: [{ type: "text", text: accepted.message }],
          provenance: { kind: "external_user", sourceChannel: "webchat" },
          uiResponse: accepted.stamp,
        },
      })),
    ];
    const [rebuilt] = rebuildSessionCards({
      entries,
      sessionKey: SESSION,
      deps: {
        validate: validateCardStructure,
        validateDataModel,
        limits: LIMITS,
        catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      },
    });
    expect(rebuilt).toMatchObject({ uiId: DECK, state: "open", round: 2, revision: 2 });
    expect(rebuilt?.data.marks).toEqual({});

    // The answered tag's round x carries nothing: the answer stays chosen, at the door and in the rebuild (DECISIONS 27).
    const answer = pressAt("done", 2, { marks }, "press-done-2");
    if (!answer.ok) {
      throw new Error(answer.message);
    }
    land(30, "u3", "press-done-2", answer.message);
    const withdraw = pressAt("reopen", 2, undefined, "press-x");
    if (!withdraw.ok) {
      throw new Error(withdraw.message);
    }
    expect(withdraw.card).toMatchObject({ state: "open", round: 3, data: { marks } });
    const crossed = [
      ...entries,
      ...[answer, withdraw].map((accepted, i) => ({
        type: "message",
        id: `u${i + 3}`,
        parentId: `u${i + 2}`,
        timestamp: `2026-10-12T00:00:0${i + 5}.000Z`,
        message: {
          role: "user",
          content: [{ type: "text", text: accepted.message }],
          provenance: { kind: "external_user", sourceChannel: "webchat" },
          uiResponse: accepted.stamp,
        },
      })),
    ];
    expect(
      rebuildSessionCards({
        entries: crossed,
        sessionKey: SESSION,
        deps: {
          validate: validateCardStructure,
          validateDataModel,
          limits: LIMITS,
          catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
        },
      })[0],
    ).toMatchObject({
      state: "open",
      round: 3,
      data: { marks },
    });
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
    refused(
      Object.fromEntries(Array.from({ length: LIMITS.maxListItems + 1 }, (_, i) => [`c${i}`, "knew"])),
      "too many",
    );
    refused("knew", "a word");
    expect(store.get(DECK)?.state).toBe("open");
  });
});

describe("one card that waits per turn (round 33: two questions in one turn, the second's score guessed)", () => {
  const FIRST = "ui_aaaaaaaaaaaaaaaaaaaa";
  const SECOND = "ui_bbbbbbbbbbbbbbbbbbbb";
  let tools: ReturnType<typeof createUiTools>;

  beforeEach(() => {
    ids = ["ui_aaaaaaaaaaaaaaaaaaaa", "ui_bbbbbbbbbbbbbbbbbbbb", "ui_cccccccccccccccccccc", "ui_dddddddddddddddddddd"];
    // The boot installs the tools once; the registrar's binding builds a tool for every call over them.
    tools = uiTools();
  });

  /** `ui_show` as an agent's run calls it: the registrar's binding over the installed tools, the run's context applied. */
  async function showIn(ctx: UiToolContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out = await createUiShowTool(ctx, () => tools).execute("call", args);
    return JSON.parse(out.content[0]?.text ?? "{}") as Record<string, unknown>;
  }

  const TURN = { ...CTX, runId: "run-1" };
  const question = (n: number) => ({
    recipe: "pick-and-reveal",
    title: `Question ${n} of 5`,
    summary: "Maltese landmarks",
    data: sample("pick-and-reveal"),
  });

  it("refuses a second question in the same turn while the first waits, stores nothing of it and names the open one", async () => {
    expect(await showIn(TURN, question(4))).toMatchObject({ uiId: FIRST, status: "waiting" });
    const refused = await showIn(TURN, question(5));
    expect(refused).toEqual({ error: UI_CARD_WAITING_ERROR, waitingFor: FIRST, hint: UI_SHOW_ONE_WAITING_HINT });
    // No uiId in the refusal: the chat draws a card from the uiId in a ui_show result.
    expect(refused).not.toHaveProperty("uiId");
    expect(UI_SHOW_ONE_WAITING_HINT).toMatch(
      /^One waiting card per turn: wait for the person's answer before the next question\./,
    );
    expect(store.listBySession(SESSION).map((card) => card.uiId)).toEqual([FIRST]);
  });

  it("shows a display card beside the waiting one, in the same turn", async () => {
    await showIn(TURN, question(4));
    expect(
      await showIn(TURN, { recipe: "score-review", data: sample("score-review"), finalActions: [] }),
    ).toMatchObject({ uiId: SECOND, status: "shown" });
    // The display card is not the one the turn waits on.
    expect(await showIn(TURN, question(5))).toMatchObject({ error: UI_CARD_WAITING_ERROR, waitingFor: FIRST });
  });

  it("lets the next question wait once the first is answered in the turn (a steer), or closed", async () => {
    await showIn(TURN, question(4));
    expect(press(FIRST, "answer", { pick: "kotor" })).toMatchObject({ ok: true });
    expect(await showIn(TURN, question(5))).toMatchObject({ uiId: SECOND, status: "waiting" });
    // Now the second waits; closing it (the person said "I don't know") frees the turn again.
    expect(await showIn(TURN, question(6))).toMatchObject({ error: UI_CARD_WAITING_ERROR, waitingFor: SECOND });
    const tool = buildUiUpdateTool(TURN as never, { store, limits: LIMITS });
    expect(
      JSON.parse((await tool.execute("call", { uiId: SECOND, close: true })).content[0]?.text ?? "{}"),
    ).not.toHaveProperty("error");
    expect(await showIn(TURN, question(6))).toMatchObject({ status: "waiting" });
  });

  it("holds the turn, not the chat: the next turn, or another session's run of the same id, may wait", async () => {
    await showIn(TURN, question(4));
    expect(await showIn({ ...CTX, runId: "run-2" }, question(5))).toMatchObject({ uiId: SECOND, status: "waiting" });
    expect(await showIn({ ...CTX, sessionKey: "agent:main:other", runId: "run-1" }, question(1))).toMatchObject({
      status: "waiting",
    });
  });

  it("refuses the second of two questions called together in one turn", async () => {
    const both = await Promise.all([showIn(TURN, question(4)), showIn(TURN, question(5))]);
    expect(both.filter((out) => out.status === "waiting")).toHaveLength(1);
    expect(both.filter((out) => out.error === UI_CARD_WAITING_ERROR)).toHaveLength(1);
    expect(store.listBySession(SESSION)).toHaveLength(1);
  });

  it("does not hold a call that has no run", async () => {
    expect(await showIn(CTX, question(4))).toMatchObject({ status: "waiting" });
    expect(await showIn(CTX, question(5))).toMatchObject({ status: "waiting" });
  });
});
