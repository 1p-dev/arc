/**
 * `ui_show` and `ui_update` through `createUiTools` with an injected
 * validator and expander, over the real store on a real `:memory:` easy.db.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { migrateEasyDb } from "../../easy-db/schema.js";
import { migration } from "../../migrations/2026-10-07-ui-instances.js";
import { UI_UPDATE_NOTHING_TO_CLOSE_MESSAGE, UI_UPDATE_TEMPLATE_MESSAGE } from "../../ui-cards/build.js";
import { createUiInstancesStore, type UiInstancesStore } from "../../ui-cards/store.js";
import type { CardLimits, CardSpec, ExpandTemplate, LocatedError, ValidateCardStructure } from "../../ui-cards/types.js";
import { createCardBuilder } from "../../ui-cards/build.js";
import { getRecipe, recipeNames as getRecipeNames, SANDBOX_RECIPES } from "../../ui-cards/recipes/index.js";
import {
  createUiTools,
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

/**
 * An `items`-like template whose layout follows its data, as the real one's
 * does: an item's `name` is drawn as a row's `title`, and a picture column
 * joins the rows only when every item has a picture.
 */
function listExpansion(data: Record<string, unknown>) {
  const items = (Array.isArray(data.items) ? data.items : []) as Array<{ name?: unknown; image?: unknown }>;
  const pictured = items.length > 0 && items.every((item) => item.image !== undefined);
  const spec: CardSpec = {
    root: "root",
    components: [
      { id: "root", component: "List", children: { componentId: "row", path: "/rows" } },
      { id: "row", component: "Row", children: pictured ? ["pic", "name"] : ["name"] },
      ...(pictured ? [{ id: "pic", component: "Image", url: { path: "image" } }] : []),
      { id: "name", component: "Text", text: { path: "title" } },
    ],
  };
  const rows = items.map((item) => ({ title: String(item.name), ...(item.image !== undefined ? { image: item.image } : {}) }));
  return { ok: true as const, spec, data: { rows }, finalActions: [], wait: false, version: 1 };
}

/** A choice whose options are its data; `choose: false` takes the answering button away. */
function pickExpansion(data: Record<string, unknown>) {
  const options = (Array.isArray(data.options) ? data.options : []) as string[];
  const spec: CardSpec = {
    root: "root",
    components: [
      { id: "root", component: "Column", children: data.choose === false ? ["picker"] : ["picker", "go"] },
      { id: "picker", component: "ChoicePicker", value: { path: "/selection" }, options: { path: "/options" } },
      ...(data.choose === false ? [] : [{ id: "go", component: "Button", label: "Choose", action: { event: { name: "choose" } } }]),
    ],
  };
  return { ok: true as const, spec, data: { options, selection: "", ...(data.prompt ? { prompt: data.prompt } : {}) }, finalActions: ["choose"], wait: true, version: 1 };
}

const expand: ExpandTemplate = (name, data) => {
  if (name === "list") {
    return listExpansion(data);
  }
  if (name === "pick") {
    return pickExpansion(data);
  }
  if (name !== "confirm") {
    return { ok: false, errors: [{ path: "/template", message: `unknown template "${name}"`, hint: "Try: confirm" }] };
  }
  if (typeof data.body !== "string") {
    return { ok: false, errors: [{ path: "/body", message: "body is required" }] };
  }
  return { ok: true, spec: confirmSpec, data: { body: data.body }, finalActions: ["confirm", "cancel"], wait: true, version: 1 };
};

function result(output: Awaited<ReturnType<UiTool["execute"]>>): Record<string, unknown> {
  return JSON.parse(output.content[0]?.text ?? "{}") as Record<string, unknown>;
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
    expand,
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
  it("takes components, validates them, stores the card open with no template, and tells the agent to wait", async () => {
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
    expect(store.get("ui_aaaaaaaaaaaaaaaaaaaa")).not.toHaveProperty("template");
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
      when: recipe.when,
      vary: recipe.vary,
      title: recipe.title,
      summary: recipe.summary,
      components: recipe.components,
      data: recipe.data,
      finalActions: ["choose"],
      message: UI_SHOW_RECIPE_MESSAGE,
    });
    expect(out.details).toBeUndefined();
    expect(validate).not.toHaveBeenCalled();
    expect(store.listBySession(SESSION)).toEqual([]);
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

  it("refuses a call that still passes template, pointing at the recipe to start from, and stores nothing", async () => {
    const seen = vi.fn(expand);
    const uiShow = tools({ expand: seen }).uiShow({ sessionKey: SESSION });
    expect(result(await uiShow.execute("c", { title: "x", template: "hotels", data: { hotels: [] } }))).toEqual({
      error: "ui_invalid",
      errors: [
        {
          path: "/template",
          message: "not a ui_show argument: cards start from an a2ui recipe",
          hint: 'ui_show with only recipe: "stays" returns a finished card to adapt.',
        },
      ],
      hint: `Call ui_show with only recipe, then with your own title and components. Recipes: ${getRecipeNames().join(", ")}.`,
    });
    expect(result(await uiShow.execute("c", { template: "confirm" }))).toMatchObject({ errors: [{ hint: 'ui_show with only recipe: "confirm" returns a finished card to adapt.' }] });
    // Even beside components: the old parameter is not quietly dropped.
    expect(result(await uiShow.execute("c", { title: "x", template: "confirm", components: confirmSpec.components }))).toMatchObject({ errors: [{ path: "/template" }] });
    // A sandboxed agent is pointed at a recipe it may use.
    const jailed = result(await tools().uiShow({ sessionKey: SESSION, sandboxed: true }).execute("c", { template: "hotels" }));
    expect(SANDBOX_RECIPES).toContain(/recipe: "([^"]+)"/.exec(String((jailed.errors as LocatedError[])[0]?.hint))?.[1]);
    expect(seen).not.toHaveBeenCalled();
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("says recipe in its schema and description and never template", () => {
    for (const sandboxed of [false, true]) {
      const tool = tools().uiShow({ sessionKey: SESSION, sandboxed });
      const text = JSON.stringify(tool.parameters) + tool.description;
      expect(text).not.toMatch(/template/i);
      expect(tool.parameters).toMatchObject({ properties: { recipe: { type: "string" } } });
      expect(tool.description).toBe(sandboxed ? UI_SHOW_DESCRIPTION_SANDBOXED : UI_SHOW_DESCRIPTION);
    }
    expect(UI_SHOW_DESCRIPTION).toContain("ui-cards skill");
    expect(UI_SHOW_DESCRIPTION_SANDBOXED).not.toContain("skill");
  });
});

describe("ui_update", () => {
  /**
   * A card shown from a template before recipes (DECISIONS 60): the builder
   * still expands one for the rebuild of stored cards, so it is stored here
   * as the old ui_show stored it.
   */
  function storedTemplateCard(args: Record<string, unknown>): string {
    const built = createCardBuilder({ validate: passThrough, expand, limits: LIMITS, catalogue: "easy-chat@1", resolveProjectId: () => "proj-1" }).build(
      args,
      { sessionKey: SESSION, agentId: "main" },
      { uiId: ids.shift() ?? "ui_zzzzzzzzzzzzzzzzzzzz", at: new Date(T0).toISOString() },
    );
    if (!built.ok) throw new Error(JSON.stringify(built.errors));
    store.create(built.record, { transcriptPath: null });
    return built.record.uiId;
  }

  async function shown(): Promise<string> {
    return storedTemplateCard({ title: "Go?", template: "confirm", data: { body: "Send it?" } });
  }

  async function shownFrom(args: Record<string, unknown>): Promise<string> {
    if (args.template !== undefined) return storedTemplateCard(args);
    const out = result(await tools().uiShow({ sessionKey: SESSION, agentId: "main" }).execute("c", args));
    expect(out.error, JSON.stringify(out)).toBeUndefined();
    return out.uiId as string;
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

  it("fills a template card again from its patched template data: the spec follows, the template data is kept", async () => {
    // The operator's report (2026-10-08): an items card shown without pictures, then the
    // agent's patch of the list in the shape it gave ui_show, with pictures added.
    const items = [{ name: "Villa Bologna" }, { name: "Nine Lives" }];
    const uiId = await shownFrom({ title: "Eat outside", template: "list", data: { items } });
    expect(store.get(uiId)?.spec.components.some((component) => component.component === "Image")).toBe(false);
    const expandSpy = vi.fn(expand);
    const uiUpdate = tools({ expand: expandSpy }).uiUpdate({ sessionKey: SESSION });
    const pictured = items.map((item, index) => ({ ...item, image: `https://cdn.example.org/${index}.jpg` }));

    const out = result(await uiUpdate.execute("u", { uiId, patches: [{ op: "set", path: "/items", value: pictured }] }));

    expect(out).toEqual({ uiId, state: "open", round: 1, revision: 2 });
    const card = store.get(uiId);
    expect(card?.spec.components.find((component) => component.id === "pic")).toMatchObject({ component: "Image", url: { path: "image" } });
    expect(card?.data).toEqual({ rows: [{ title: "Villa Bologna", image: "https://cdn.example.org/0.jpg" }, { title: "Nine Lives", image: "https://cdn.example.org/1.jpg" }] });
    expect(card?.template).toEqual({ name: "list", version: 1, args: { items: pictured } });
    expect(card?.title).toBe("Eat outside");
    // Filled at the version it was shown with, with the tool's title seeded as ui_show seeds it.
    expect(expandSpy).toHaveBeenCalledWith("list", { title: "Eat outside", items: pictured }, expect.objectContaining({ version: 1 }));

    // A second patch builds on the first: one item's picture, by its place in the template data.
    const again = result(await uiUpdate.execute("u", { uiId, patches: [{ op: "delete", path: "/items/1/image" }] }));
    expect(again).toMatchObject({ revision: 3 });
    expect(store.get(uiId)?.spec.components.some((component) => component.component === "Image")).toBe(false);
    expect(store.get(uiId)?.data).toEqual({ rows: [{ title: "Villa Bologna", image: "https://cdn.example.org/0.jpg" }, { title: "Nine Lives" }] });
  });

  it("refuses template data the template refuses, located at the patch, and leaves the card as it was", async () => {
    const uiId = await shown();
    const before = store.get(uiId);
    const uiUpdate = tools().uiUpdate({ sessionKey: SESSION });
    const out = result(await uiUpdate.execute("u", { uiId, patches: [{ op: "set", path: "/body", value: 5 }] }));
    expect(out).toEqual({
      error: "ui_invalid",
      message: UI_UPDATE_TEMPLATE_MESSAGE,
      errors: [{ path: "/patches/0/value", message: "body is required" }],
    });
    expect(store.get(uiId)).toEqual(before);
  });

  it("keeps what was chosen on a refilled card while the new card still offers it", async () => {
    const uiId = await shownFrom({ title: "Pick one", template: "pick", data: { options: ["a", "b"] } });
    store.transition(uiId, "open", "answered", { data: { options: ["a", "b"], selection: "b" }, answeredEntryId: "e1" });
    const uiUpdate = tools().uiUpdate({ sessionKey: SESSION });

    expect(result(await uiUpdate.execute("u", { uiId, patches: [{ op: "set", path: "/prompt", value: "Still b?" }] }))).toMatchObject({ state: "answered", revision: 2 });
    expect(store.get(uiId)?.data).toEqual({ options: ["a", "b"], selection: "b", prompt: "Still b?" });

    // An option taken away takes the choice with it: the field is back at its seed.
    await uiUpdate.execute("u", { uiId, patches: [{ op: "set", path: "/options", value: ["a", "c"] }] });
    expect(store.get(uiId)?.data).toMatchObject({ options: ["a", "c"], selection: "" });
  });

  it("refuses a patch that takes away the action that answers the card", async () => {
    const uiId = await shownFrom({ title: "Pick one", template: "pick", data: { options: ["a", "b"] } });
    const out = result(await tools().uiUpdate({ sessionKey: SESSION }).execute("u", { uiId, patches: [{ op: "set", path: "/choose", value: false }] }));
    expect(out).toMatchObject({
      error: "ui_invalid",
      message: UI_UPDATE_TEMPLATE_MESSAGE,
      errors: [{ path: "/patches", message: expect.stringContaining('"choose" is not an action of this card after these patches') }],
    });
    expect(store.get(uiId)?.revision).toBe(1);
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
