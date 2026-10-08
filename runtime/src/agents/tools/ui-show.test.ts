/**
 * `ui_show` and `ui_update` through `createUiTools` with an injected
 * validator, over the real store on a real `:memory:` easy.db.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { migrateEasyDb } from "../../easy-db/schema.js";
import { migration } from "../../migrations/2026-10-07-ui-instances.js";
import { UI_UPDATE_NOTHING_TO_CLOSE_MESSAGE } from "../../ui-cards/build.js";
import { createUiInstancesStore, type UiInstancesStore } from "../../ui-cards/store.js";
import { type CardLimits, type CardRecord, type CardSpec, type LocatedError, RETIRED_CARD_KEY, type ValidateCardStructure } from "../../ui-cards/types.js";
import { getRecipe, recipeNames as getRecipeNames, SANDBOX_RECIPES } from "../../ui-cards/recipes/index.js";
import { NO_PICTURES_DETAILS_KEY, sessionPicturesFromEntries } from "../../ui-cards/pictures.js";
import {
  createUiTools,
  readRecipeCard,
  UI_INVALID_HINT,
  UI_INVALID_HINT_SANDBOXED,
  UI_SHOW_DESCRIPTION,
  UI_SHOW_DESCRIPTION_SANDBOXED,
  UI_SHOW_RECIPE_MESSAGE,
  UI_SHOW_SHOWN_MESSAGE,
  UI_SHOW_WAITING_MESSAGE,
  UI_UNSUPPORTED_CHANNEL_MESSAGE,
  type UiTool,
} from "./ui-show.js";

const T0 = Date.UTC(2026, 9, 7, 12, 0, 0);
const LIMITS: CardLimits = {
  maxComponents: 120,
  maxDepth: 12,
  maxRenderedNodes: 400,
  maxListItems: 100,
  maxVaultFields: 4,
  maxActionNames: 20,
  maxDataBytes: 32768,
  maxTextChars: 4000,
  maxLabelChars: 80,
  maxFieldLabelChars: 80,
};
const SESSION = "agent:main:main";

const confirmSpec: CardSpec = {
  root: "root",
  components: [
    { id: "root", component: "Column", children: ["body", "yes", "no"] },
    { id: "body", component: "Text", text: { path: "/body" } },
    { id: "yes", component: "Button", label: "Confirm", action: { event: { name: "confirm" } } },
    { id: "no", component: "Button", label: "Cancel", action: { event: { name: "cancel" } } },
  ],
};

const passThrough: ValidateCardStructure = (input) => ({ ok: true, card: { ...(input as CardSpec), version: "v0.9.1" } });

function result(output: Awaited<ReturnType<UiTool["execute"]>>): Record<string, unknown> {
  const text = output.content[0]?.text ?? "{}";
  // A recipe reads as lines before its card (lane cards-teach-4); every other result is one JSON object.
  return text.startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : (readRecipeCard(text) ?? {});
}

let store: UiInstancesStore;
let ids: string[];

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  migrateEasyDb(db);
  migration.run({ db, log: { info() {}, warn() {} } });
  store = createUiInstancesStore({ db, now: () => T0 });
  ids = ["ui_aaaaaaaaaaaaaaaaaaaa", "ui_bbbbbbbbbbbbbbbbbbbb"];
});

function tools(overrides: Partial<Parameters<typeof createUiTools>[0]> = {}) {
  return createUiTools({
    validate: passThrough,
    store,
    now: () => T0 + 1500,
    limits: LIMITS,
    catalogue: "easy-chat@1",
    locateTranscript: () => "/tmp/main.jsonl",
    resolveProjectId: () => "proj-1",
    newId: () => ids.shift() ?? "ui_zzzzzzzzzzzzzzzzzzzz",
    ...overrides,
  });
}

describe("ui_show", () => {
  it("takes components, validates them, stores the card open with no recipe behind it, and tells the agent to wait", async () => {
    const validate = vi.fn(passThrough);
    const uiShow = tools({ validate }).uiShow({ sessionKey: SESSION, agentId: "main", messageChannel: "webchat" });

    const out = result(
      await uiShow.execute("call-1", { components: confirmSpec.components, data: { body: "Send it?" }, title: "Send the report?", finalActions: ["confirm", "cancel"] }),
    );

    expect(out).toEqual({
      uiId: "ui_aaaaaaaaaaaaaaaaaaaa",
      status: "waiting",
      actions: [],
      final: ["confirm", "cancel"],
      message: UI_SHOW_WAITING_MESSAGE,
    });
    expect(validate).toHaveBeenCalledWith(confirmSpec);
    expect(store.get("ui_aaaaaaaaaaaaaaaaaaaa")).toEqual({
      version: "v0.9.1",
      catalogue: "easy-chat@1",
      uiId: "ui_aaaaaaaaaaaaaaaaaaaa",
      sessionKey: SESSION,
      projectId: "proj-1",
      title: "Send the report?",
      spec: { ...confirmSpec, version: "v0.9.1" },
      data: { body: "Send it?" },
      finalActions: ["confirm", "cancel"],
      wait: true,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: "main",
      notes: null,
      createdAt: new Date(T0 + 1500).toISOString(),
      updatedAt: new Date(T0 + 1500).toISOString(),
      answeredEntryId: null,
    });
    expect(store.lockInfo("ui_aaaaaaaaaaaaaaaaaaaa")?.transcriptPath).toBe("/tmp/main.jsonl");
  });

  it("takes components, and a card with no final actions is a display card", async () => {
    const uiShow = tools().uiShow({ sessionKey: SESSION });
    const components = [
      { id: "root", component: "Column", children: ["t", "more"] },
      { id: "t", component: "Text", text: "Deploy finished" },
      { id: "more", component: "Button", label: "Details", action: { event: { name: "details" } } },
    ];

    const out = result(await uiShow.execute("call-1", { components, title: "Deploy" }));

    expect(out).toEqual({ uiId: "ui_aaaaaaaaaaaaaaaaaaaa", status: "shown", actions: ["details"], final: [], message: UI_SHOW_SHOWN_MESSAGE });
    expect(store.get("ui_aaaaaaaaaaaaaaaaaaaa")).toMatchObject({ wait: false, finalActions: [], data: {} });
    expect(store.get("ui_aaaaaaaaaaaaaaaaaaaa")).not.toHaveProperty("recipe");
  });

  it("waits when components declare final actions, and lists the repeatable ones apart", async () => {
    const uiShow = tools().uiShow({ sessionKey: SESSION });
    const out = result(
      await uiShow.execute("call-1", { components: confirmSpec.components, title: "Go?", finalActions: ["confirm"] }),
    );
    expect(out).toMatchObject({ status: "waiting", actions: ["cancel"], final: ["confirm"] });
    // An explicit wait: false on a card with final actions is a display card all the same.
    ids = ["ui_bbbbbbbbbbbbbbbbbbbb"];
    const display = result(await uiShow.execute("call-2", { components: confirmSpec.components, title: "Go?", finalActions: ["confirm"], wait: false }));
    expect(display).toMatchObject({ status: "shown" });
  });

  it("returns the validator's located errors, at most eight, with the hint", async () => {
    const errors: LocatedError[] = Array.from({ length: 10 }, (_, i) => ({ path: `/components/${i}/component`, message: `unknown component Foo${i}`, hint: "Did you mean Text?" }));
    const uiShow = tools({ validate: () => ({ ok: false, errors }) }).uiShow({ sessionKey: SESSION });

    const out = result(await uiShow.execute("call-1", { components: [], title: "x" }));

    expect(out.error).toBe("ui_invalid");
    expect(out.hint).toBe(UI_INVALID_HINT);
    expect(out.errors).toHaveLength(8);
    expect((out.errors as LocatedError[])[0]).toEqual(errors[0]);
    expect(store.listBySession(SESSION)).toEqual([]);
    // A sandboxed agent cannot load the skill, so its hint does not send it there.
    const jailed = result(await tools({ validate: () => ({ ok: false, errors }) }).uiShow({ sessionKey: SESSION, sandboxed: true }).execute("c", { components: [], title: "x" }));
    expect(jailed.hint).toBe(UI_INVALID_HINT_SANDBOXED);
  });

  it("refuses the argument slips before touching the store", async () => {
    const uiShow = tools().uiShow({ sessionKey: SESSION });
    const c = confirmSpec.components;

    expect(result(await uiShow.execute("c", { title: "x" }))).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/components", message: "components are required to show a card", hint: expect.stringContaining("only recipe") }],
    });
    expect(result(await uiShow.execute("c", { components: c }))).toMatchObject({ errors: [{ path: "/title", message: "title is required" }] });
    expect(result(await uiShow.execute("c", { title: "x".repeat(81), components: c }))).toMatchObject({ errors: [{ path: "/title" }] });
    expect(result(await uiShow.execute("c", { title: "x", components: c, data: "body" }))).toMatchObject({ errors: [{ path: "/data" }] });
    expect(result(await uiShow.execute("c", { title: "x", components: c, finalActions: "confirm" }))).toMatchObject({ errors: [{ path: "/finalActions" }] });
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("refuses a final action the card never declared, naming the declared ones", async () => {
    const uiShow = tools().uiShow({ sessionKey: SESSION });
    const out = result(await uiShow.execute("c", { title: "x", components: confirmSpec.components, finalActions: ["confirm", "launch"] }));
    expect(out).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/finalActions/1", message: '"launch" is not an action of this card', hint: "Declared: confirm, cancel." }],
    });
  });

  it("refuses to show a card on a channel it cannot be projected to", async () => {
    const card = { title: "x", components: confirmSpec.components, finalActions: ["confirm"] };
    const uiShow = tools().uiShow({ sessionKey: SESSION, messageChannel: "telegram" });
    expect(result(await uiShow.execute("c", card))).toEqual({
      error: "ui_unsupported_channel",
      message: UI_UNSUPPORTED_CHANNEL_MESSAGE,
    });
    // And where the channel projection has no route for the turn (no buttons, WhatsApp, email).
    const project = vi.fn(async () => {});
    const noRoute = tools({ channels: { routeFor: () => null, project } }).uiShow({ sessionKey: SESSION, messageChannel: "whatsapp" });
    expect(result(await noRoute.execute("c", card))).toMatchObject({ error: "ui_unsupported_channel" });
    // A recipe is not handed out where its card could not be shown.
    expect(result(await noRoute.execute("c", { recipe: "confirm" }))).toMatchObject({ error: "ui_unsupported_channel" });
    expect(project).not.toHaveBeenCalled();
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("shows a card on a projecting channel: who may answer is on the card and beside the result, and it is sent", async () => {
    const card = { title: "x", components: confirmSpec.components, data: { body: "b" }, finalActions: ["confirm"] };
    const route = { channel: "telegram", to: "telegram:5550001", allowedSenders: ["operator", "telegram:5550001"] };
    const routeFor = vi.fn(() => route);
    const project = vi.fn(async () => {});
    const ctx = { sessionKey: SESSION, messageChannel: "telegram", messageTo: "telegram:5550001", requesterSenderId: "5550001" };
    const out = await tools({ channels: { routeFor, project } }).uiShow(ctx).execute("c", card);
    expect(routeFor).toHaveBeenCalledWith(ctx);
    const shown = result(out);
    expect(shown).toMatchObject({ status: "waiting" });
    const stored = store.get(shown.uiId as string);
    expect(stored?.allowedSenders).toEqual(["operator", "telegram:5550001"]);
    expect(project).toHaveBeenCalledWith(stored, route);
    expect(out.details).toEqual({ channel: { name: "telegram", allowedSenders: ["operator", "telegram:5550001"] } });
    // Control: the same card in the web chat asks no route, names no senders, sends nothing and records nothing beside.
    const web = await tools({ channels: { routeFor, project } }).uiShow({ sessionKey: SESSION, messageChannel: "webchat" }).execute("c", card);
    expect(routeFor).toHaveBeenCalledTimes(1);
    expect(project).toHaveBeenCalledTimes(1);
    expect(store.get(result(web).uiId as string)?.allowedSenders).toBeNull();
    expect(web.details).toBeUndefined();
  });

  it("turns a store failure into a named tool error, not a crash", async () => {
    const broken = { ...store, create: () => { throw new Error("no such table: ui_instances"); } };
    const uiShow = tools({ store: broken }).uiShow({ sessionKey: SESSION });
    expect(result(await uiShow.execute("c", { title: "x", components: confirmSpec.components }))).toEqual({
      error: "ui_store_unavailable",
      message: "The card could not be stored: no such table: ui_instances",
    });
  });
});

describe("ui_show { recipe }", () => {
  it("returns the recipe to adapt, as it is in the set, and shows and stores nothing", async () => {
    const validate = vi.fn(passThrough);
    const out = await tools({ validate }).uiShow({ sessionKey: SESSION, agentId: "main" }).execute("c", { recipe: "stays" });
    const recipe = getRecipe("stays")!;
    expect(result(out)).toEqual({
      status: "recipe",
      recipe: "stays",
      title: recipe.title,
      summary: recipe.summary,
      components: recipe.components,
      data: recipe.data,
      finalActions: ["choose"],
    });
    expect(out.details).toBeUndefined();
    expect(validate).not.toHaveBeenCalled();
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("reads when it fits, what to vary and what to do first, then the card as one JSON object on the last line", async () => {
    // On mai at 478cef247 the instruction came after 2.5 KB of components and every hotel ask then loaded the skill.
    const recipe = getRecipe("stays")!;
    const text = (await tools().uiShow({ sessionKey: SESSION }).execute("c", { recipe: "stays" })).content[0]!.text;
    const lines = text.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(`Recipe stays, when: ${recipe.when}`);
    expect(lines[1]).toBe(`Vary: ${recipe.vary}`);
    expect(lines[2]).toBe(UI_SHOW_RECIPE_MESSAGE);
    expect(JSON.parse(lines[3]!)).toEqual(result({ content: [{ type: "text", text }] }));
    expect(lines[3]).toMatch(/^\{"status":"recipe","recipe":"stays",/);
    // The when and vary lines are not repeated in the card.
    expect(lines[3]).not.toContain(recipe.when);
  });

  it("says in one line to change the card and send it back, and that it needs no skill", () => {
    expect(UI_SHOW_RECIPE_MESSAGE).not.toMatch(/\n/);
    expect(UI_SHOW_RECIPE_MESSAGE).toMatch(/^Nothing is shown yet\. Change this card's data and anything that does not fit.*then send it with ui_show.*It needs no skill\.$/);
    expect(UI_SHOW_RECIPE_MESSAGE).not.toMatch(/load|ui-cards/i);
  });

  it("finds no card in text that has none, and none in a result that is not a recipe's", () => {
    expect(readRecipeCard("no card here")).toBeNull();
    expect(readRecipeCard("a line\n{not json")).toBeNull();
    expect(readRecipeCard('a line\n["a", "list"]')).toBeNull();
    expect(readRecipeCard('{"uiId":"ui_x","status":"shown"}')).toEqual({ uiId: "ui_x", status: "shown" });
  });

  it("carries the sample data when the recipe has some, and leaves out what it does not have", async () => {
    const out = result(await tools().uiShow({ sessionKey: SESSION }).execute("c", { recipe: " places ", title: "ignored" }));
    expect(out).toMatchObject({ status: "recipe", recipe: "places", data: getRecipe("places")!.data });
    const question = result(await tools().uiShow({ sessionKey: SESSION }).execute("c", { recipe: "question" }));
    expect(question).not.toHaveProperty("data");
  });

  it("shows the agent's own card when it names the recipe it started from beside its components", async () => {
    const out = result(await tools().uiShow({ sessionKey: SESSION }).execute("c", { recipe: "confirm", title: "Go?", components: confirmSpec.components, finalActions: ["confirm"] }));
    expect(out).toMatchObject({ uiId: "ui_aaaaaaaaaaaaaaaaaaaa", status: "waiting" });
    expect(store.get("ui_aaaaaaaaaaaaaaaaaaaa")).not.toHaveProperty("recipe");
  });

  it("refuses a name that is not a recipe, with the nearest one or the list, and never reads a path", async () => {
    const uiShow = tools().uiShow({ sessionKey: SESSION });
    expect(result(await uiShow.execute("c", { recipe: "stay" }))).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/recipe", message: 'no recipe "stay"', hint: 'did you mean "stays"?' }],
    });
    for (const name of ["../recipes/stays", "stays.json", "/etc/passwd", "__proto__", ""]) {
      const out = result(await uiShow.execute("c", { recipe: name }));
      expect(out.error, name).toBe("ui_invalid");
      expect(JSON.stringify(out), name).not.toContain('"components"');
    }
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("gives a sandboxed agent the recipes that ask and no other", async () => {
    const jailed = tools().uiShow({ sessionKey: SESSION, agentId: "support", sandboxed: true });
    for (const name of SANDBOX_RECIPES) {
      expect(result(await jailed.execute("c", { recipe: name })), name).toMatchObject({ status: "recipe", recipe: name });
    }
    const refused = result(await jailed.execute("c", { recipe: "stays" }));
    expect(refused).toMatchObject({ error: "ui_invalid", errors: [{ path: "/recipe", message: 'no recipe "stays"' }] });
    expect(refused.hint).toBe(`Call ui_show with only recipe, one of: ${[...SANDBOX_RECIPES].join(", ")}.`);
    // Control: the same name for an ordinary agent is a recipe.
    expect(result(await tools().uiShow({ sessionKey: SESSION }).execute("c", { recipe: "stays" }))).toMatchObject({ status: "recipe" });
  });

  it("refuses a call that still names its card under the retired key, pointing at the recipe to start from, and stores nothing", async () => {
    // The key old chats' calls carry (DECISIONS 60), spelt once in `ui-cards/types.ts`.
    expect(RETIRED_CARD_KEY).toBe("template");
    const retired = (name: string) => ({ [RETIRED_CARD_KEY]: name });
    const validate = vi.fn(passThrough);
    const uiShow = tools({ validate }).uiShow({ sessionKey: SESSION });
    expect(result(await uiShow.execute("c", { title: "x", ...retired("hotels"), data: { hotels: [] } }))).toEqual({
      error: "ui_invalid",
      errors: [
        {
          path: `/${RETIRED_CARD_KEY}`,
          message: "not a ui_show argument: cards start from an a2ui recipe",
          hint: 'ui_show with only recipe: "stays" returns a finished card to adapt.',
        },
      ],
      hint: `Call ui_show with only recipe, then with your own title and components. Recipes: ${getRecipeNames().join(", ")}.`,
    });
    expect(result(await uiShow.execute("c", retired("confirm")))).toMatchObject({ errors: [{ hint: 'ui_show with only recipe: "confirm" returns a finished card to adapt.' }] });
    // Even beside components: the old parameter is not quietly dropped.
    expect(result(await uiShow.execute("c", { title: "x", ...retired("confirm"), components: confirmSpec.components }))).toMatchObject({ errors: [{ path: `/${RETIRED_CARD_KEY}` }] });
    // A sandboxed agent is pointed at a recipe it may use.
    const jailed = result(await tools().uiShow({ sessionKey: SESSION, sandboxed: true }).execute("c", retired("hotels")));
    expect(SANDBOX_RECIPES).toContain(/recipe: "([^"]+)"/.exec(String((jailed.errors as LocatedError[])[0]?.hint))?.[1]);
    expect(validate).not.toHaveBeenCalled();
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("says recipe in its schema and description and never the retired word", () => {
    for (const sandboxed of [false, true]) {
      const tool = tools().uiShow({ sessionKey: SESSION, sandboxed });
      const text = JSON.stringify(tool.parameters) + tool.description;
      expect(text).not.toMatch(new RegExp(RETIRED_CARD_KEY, "i"));
      expect(tool.parameters).toMatchObject({ properties: { recipe: { type: "string" } } });
      expect(tool.description).toBe(sandboxed ? UI_SHOW_DESCRIPTION_SANDBOXED : UI_SHOW_DESCRIPTION);
    }
    expect(UI_SHOW_DESCRIPTION).toContain("ui-cards skill");
    expect(UI_SHOW_DESCRIPTION_SANDBOXED).not.toContain("skill");
  });
});

describe("ui_update", () => {
  async function shownFrom(args: Record<string, unknown>): Promise<string> {
    const out = result(await tools().uiShow({ sessionKey: SESSION, agentId: "main" }).execute("c", args));
    expect(out.error, JSON.stringify(out)).toBeUndefined();
    return out.uiId as string;
  }

  async function shown(): Promise<string> {
    return shownFrom({ title: "Go?", components: confirmSpec.components, data: { body: "Send it?" }, finalActions: ["confirm", "cancel"] });
  }

  /** A card shown before recipes, as the migration left it: its components, frozen, and the name it was shown by as its recipe. */
  function storedFrozenCard(): string {
    const uiId = "ui_ffffffffffffffffffff";
    const record: CardRecord = {
      version: "v0.9.1",
      catalogue: "easy-chat@1",
      uiId,
      sessionKey: SESSION,
      projectId: "proj-1",
      title: "Eat outside",
      spec: {
        root: "root",
        components: [
          { id: "root", component: "List", children: { componentId: "row", path: "/rows" } },
          { id: "row", component: "Text", text: { path: "title" } },
        ],
        version: "v0.9.1",
      },
      data: { rows: [{ title: "Villa Bologna" }, { title: "Nine Lives" }] },
      recipe: { name: "items" },
      finalActions: [],
      wait: false,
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
    };
    store.create(record, { transcriptPath: null });
    return uiId;
  }

  it("patches a components card's data model in place and bumps the revision", async () => {
    const uiId = await shownFrom({ title: "Audit", components: confirmSpec.components, data: { body: "Running" } });
    const uiUpdate = tools().uiUpdate({ sessionKey: SESSION });
    const out = result(
      await uiUpdate.execute("u", {
        uiId,
        patches: [
          { op: "set", path: "/body", value: "Done" },
          { op: "merge", path: "/meta", value: { urgent: true } },
          { op: "set", path: "/meta/tags", value: ["a", "b"] },
          { op: "delete", path: "/meta/tags/0" },
        ],
      }),
    );
    expect(out).toEqual({ uiId, state: "open", round: 1, revision: 2 });
    expect(store.get(uiId)).toMatchObject({ data: { body: "Done", meta: { urgent: true, tags: ["b"] } }, revision: 2 });
  });

  it("patches a card shown before recipes as the components it is: no refill, its recipe kept", async () => {
    const uiId = storedFrozenCard();
    const before = store.get(uiId);
    const out = result(await tools().uiUpdate({ sessionKey: SESSION }).execute("u", { uiId, patches: [{ op: "set", path: "/rows/1/title", value: "Nine Lives · St Paul's Bay" }] }));
    expect(out).toEqual({ uiId, state: "open", round: 1, revision: 2 });
    const after = store.get(uiId);
    expect(after?.spec).toEqual(before?.spec);
    expect(after?.data).toEqual({ rows: [{ title: "Villa Bologna" }, { title: "Nine Lives · St Paul's Bay" }] });
    expect(after?.recipe).toEqual({ name: "items" });
  });

  it("is owner-session only, and names an unknown card", async () => {
    const uiId = await shown();
    const other = tools().uiUpdate({ sessionKey: "agent:main:other" });
    expect(result(await other.execute("u", { uiId, close: true }))).toEqual({ error: "ui_not_owner", message: "Only the chat that showed a card can change it." });
    expect(store.get(uiId)?.state).toBe("open");
    expect(result(await other.execute("u", { uiId: "ui_zzzzzzzzzzzzzzzzzzzz", close: true }))).toMatchObject({ error: "ui_unknown" });
  });

  it("closes, and resets an answered card into a new round", async () => {
    const uiId = await shown();
    const uiUpdate = tools().uiUpdate({ sessionKey: SESSION });
    store.transition(uiId, "open", "answered", { answeredEntryId: "e1", pressKey: "p1" });

    expect(result(await uiUpdate.execute("u", { uiId, reset: true }))).toEqual({ uiId, state: "open", round: 2, revision: 2 });
    expect(store.get(uiId)).toMatchObject({ state: "open", round: 2, revision: 2, answeredEntryId: null });
    expect(store.lockInfo(uiId)?.pressKey).toBeNull();

    expect(result(await uiUpdate.execute("u", { uiId, close: true }))).toEqual({ uiId, state: "closed", round: 2, revision: 3 });
    expect(result(await uiUpdate.execute("u", { uiId, close: true, reset: true }))).toMatchObject({ error: "ui_invalid", message: "close and reset are exclusive" });
    expect(result(await uiUpdate.execute("u", { uiId }))).toMatchObject({ error: "ui_invalid" });
  });

  it("leaves a card that asks for nothing as it is on close: nothing to close, no new revision (layout-3, fault 2)", async () => {
    // The live check on mai: the agent closed its turn-1 tiles, a card with no final action, and the chat drew it
    // "Closed" though it never asked anything.
    const uiId = await shownFrom({ title: "Five stays", components: [{ id: "root", component: "Text", text: { path: "/body" } }], data: { body: "Five stays" } });
    expect(store.get(uiId)).toMatchObject({ wait: false, finalActions: [] });
    const uiUpdate = tools().uiUpdate({ sessionKey: SESSION });

    expect(result(await uiUpdate.execute("u", { uiId, close: true }))).toEqual({ uiId, state: "open", round: 1, revision: 1, message: UI_UPDATE_NOTHING_TO_CLOSE_MESSAGE });
    expect(store.get(uiId)).toMatchObject({ state: "open", revision: 1 });
    // Patches sent with the close still land, as a new revision of the card, still open.
    expect(result(await uiUpdate.execute("u", { uiId, close: true, patches: [{ op: "set", path: "/body", value: "Four stays" }] }))).toEqual({ uiId, state: "open", round: 1, revision: 2 });
    expect(store.get(uiId)).toMatchObject({ state: "open", revision: 2, data: { body: "Four stays" } });
  });

  it("refuses a patch into __vault or an oversized model", async () => {
    const uiId = await shownFrom({ title: "Audit", components: confirmSpec.components, data: { body: "Running" } });
    const uiUpdate = tools({ limits: { ...LIMITS, maxDataBytes: 64 } }).uiUpdate({ sessionKey: SESSION });
    expect(result(await uiUpdate.execute("u", { uiId, patches: [{ op: "set", path: "/__vault/k", value: "s" }] }))).toMatchObject({
      error: "ui_invalid",
      message: "patches[0] may not touch __vault",
    });
    expect(result(await uiUpdate.execute("u", { uiId, patches: [{ op: "set", path: "/body", value: "x".repeat(100) }] }))).toMatchObject({
      error: "ui_invalid",
      message: expect.stringContaining("the limit is 64"),
    });
    expect(store.get(uiId)?.revision).toBe(1);
  });
});

describe("ui_show's picture guard (lane cards-pictures-door)", () => {
  const PAGE_A = "https://shop.example/product/a/";
  const PAGE_B = "https://shop.example/product/b";
  const PIC_A = "https://shop.example/media/a.jpg";
  const MESSAGE = [
    "This card links to pages this chat already holds pictures for, and shows no picture:",
    `${PAGE_A} → ${PIC_A}`,
    "Add an Image per item with its picture's url (variant mediumFeature in a row, header on its own line), then send the card again with ui_show.",
  ].join("\n");

  /** The chat's transcript, newest first, as the guard reads it; each call's result is persisted as the run would. */
  let transcript: unknown[];
  let reads: number;
  let seq = 0;
  const persist = (role: string, message: Record<string, unknown>) => {
    seq += 1;
    transcript.unshift({ type: "message", id: `e${seq}`, parentId: null, timestamp: "", message: { role, timestamp: 0, ...message } });
  };
  const fetched = (url: string, preview?: string) => {
    const payload = { url, finalUrl: url, status: 200, ...(preview ? { preview: { src: preview } } : {}), text: "..." };
    persist("toolResult", { toolName: "web_fetch", toolCallId: `f${seq}`, content: [{ type: "text", text: JSON.stringify(payload) }], details: payload, isError: false });
  };

  beforeEach(() => {
    transcript = [];
    reads = 0;
    persist("user", { content: [{ type: "text", text: "find me a gaming desktop" }] });
    fetched(PAGE_A, PIC_A);
    fetched(PAGE_B);
  });

  function guarded(ctx: Parameters<ReturnType<typeof createUiTools>["uiShow"]>[0] = { sessionKey: SESSION, agentId: "main", messageChannel: "webchat" }) {
    const uiShow = tools({
      sessionPictures: () => {
        reads += 1;
        return sessionPicturesFromEntries(transcript);
      },
    }).uiShow(ctx);
    return async (args: Record<string, unknown>) => {
      const out = await uiShow.execute("call", args);
      persist("toolResult", { toolName: "ui_show", toolCallId: `s${seq}`, content: out.content, ...(out.details ? { details: out.details } : {}), isError: false });
      return out;
    };
  }

  /** The card from chat 8885b3a2, in short: a List of Cards with a name and a Link each, and an Image when asked. */
  function shortlist(image = false): Record<string, unknown> {
    return {
      title: "Gaming desktops",
      wait: false,
      components: [
        { id: "root", component: "Column", children: ["options"] },
        { id: "options", component: "List", children: { componentId: "pc", path: "/items" } },
        { id: "pc", component: "Card", child: "body" },
        { id: "body", component: "Column", children: image ? ["picture", "name", "link"] : ["name", "link"] },
        ...(image ? [{ id: "picture", component: "Image", url: { path: "image" }, variant: "mediumFeature" }] : []),
        { id: "name", component: "Text", text: { path: "name" } },
        { id: "link", component: "Link", href: { path: "url" }, label: "See seller listing" },
      ],
      data: {
        items: [
          { name: "A", url: PAGE_A, ...(image ? { image: PIC_A } : {}) },
          { name: "B", url: PAGE_B },
        ],
      },
    };
  }

  it("refuses a card with links and no picture once, listing each link with the picture the chat holds, and stores nothing", async () => {
    const show = guarded();
    const out = await show(shortlist());
    expect(result(out)).toEqual({ error: "ui_no_pictures", message: MESSAGE });
    // The links ride beside the result for the transcript, never in what the model reads.
    expect(out.details).toEqual({ [NO_PICTURES_DETAILS_KEY]: [{ href: PAGE_A, picture: PIC_A }] });
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("shows the same card sent again in the same turn, and asks again in the next turn", async () => {
    const show = guarded();
    expect(result(await show(shortlist())).error).toBe("ui_no_pictures");
    const again = result(await show(shortlist()));
    expect(again).toMatchObject({ status: "shown", message: UI_SHOW_SHOWN_MESSAGE });
    expect(store.get(again.uiId as string)?.data).toEqual(shortlist().data);

    persist("user", { content: [{ type: "text", text: "now the cheaper ones" }] });
    expect(result(await show(shortlist())).error).toBe("ui_no_pictures");
  });

  it("shows the card with an Image per item at once", async () => {
    expect(result(await guarded()(shortlist(true)))).toMatchObject({ status: "shown" });
  });

  it("never asks a sandboxed agent, and never reads the transcript for it", async () => {
    expect(result(await guarded({ sessionKey: SESSION, agentId: "main", messageChannel: "webchat", sandboxed: true })(shortlist()))).toMatchObject({
      status: "shown",
    });
    expect(reads).toBe(0);
  });

  it("shows a card with no links, and one whose links have no picture in the chat", async () => {
    const show = guarded();
    const noLinks = shortlist();
    noLinks.components = (noLinks.components as Array<{ id: string }>).filter((component) => component.id !== "link");
    noLinks.components = (noLinks.components as Array<Record<string, unknown>>).map((component) => (component.id === "body" ? { ...component, children: ["name"] } : component));
    expect(result(await show(noLinks))).toMatchObject({ status: "shown" });
    expect(reads).toBe(0);

    const unpictured = shortlist();
    unpictured.data = { items: [{ name: "B", url: PAGE_B }, { name: "C", url: "https://elsewhere.example/c" }] };
    expect(result(await show(unpictured))).toMatchObject({ status: "shown" });
  });

  it("is off without the session's pictures, as every test above it runs", async () => {
    expect(result(await tools().uiShow({ sessionKey: SESSION }).execute("call", shortlist()))).toMatchObject({ status: "shown" });
  });
});
