/**
 * `ui_show` and `ui_update` through `createUiTools` with an injected
 * validator, over the real store on a real `:memory:` 1p.db.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  LIMITS as CANON_LIMITS,
  validateCardStructure,
  validateDataModel,
} from "../../canon/a2ui-chat-catalogue.mjs";
import commonTypes from "../../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../../canon/a2ui/server_to_client.json" with { type: "json" };
import { migration } from "../../migrations/2026-10-07-ui-instances.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { UI_UPDATE_NOTHING_TO_CLOSE_MESSAGE } from "../../ui-cards/build.js";
import { playerOneCatalogueSchema } from "../../ui-cards/catalogue-schema.js";
import { projectCard } from "../../ui-cards/channels/projection.js";
import RETIRED_FAN from "../../ui-cards/fixtures/retired-fanned-cards.json" with { type: "json" };
import { FILL_DETAILS_KEY } from "../../ui-cards/recipes/fill.js";
import { getRecipe, SANDBOX_RECIPES } from "../../ui-cards/recipes/index.js";
import { RECIPE_RENAMES, RETIRED_RECIPES } from "../../ui-cards/recipes/renames.js";
import { createUiInstancesStore, type UiInstancesStore } from "../../ui-cards/store.js";
import type { CardLimits, CardRecord, CardSpec, LocatedError, ValidateCardStructure } from "../../ui-cards/types.js";
import {
  createUiTools,
  readRecipeCard,
  recipeRenamedHint,
  recipeRetiredHint,
  UI_FILL_COMPONENTS_IGNORED_HINT,
  UI_FILL_INVALID_HINT,
  UI_FILL_LIST_HINT,
  UI_INVALID_HINT,
  UI_INVALID_HINT_SANDBOXED,
  UI_SHOW_DESCRIPTION,
  UI_SHOW_DESCRIPTION_SANDBOXED,
  UI_SHOW_RECIPE_MESSAGE,
  UI_SHOW_NO_TAB_HINT,
  UI_SHOW_SHOWN_MESSAGE,
  UI_SHOW_TAB_SHOWN_MESSAGE,
  UI_SHOW_TAB_WAITING_MESSAGE,
  UI_SHOW_WAITING_MESSAGE,
  UI_UNSUPPORTED_CHANNEL_MESSAGE,
  UiShowInput,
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

const passThrough: ValidateCardStructure = (input) => ({
  ok: true,
  card: { ...(input as CardSpec), version: "v0.9.1" },
});

function result(output: Awaited<ReturnType<UiTool["execute"]>>): Record<string, unknown> {
  const text = output.content[0]?.text ?? "{}";
  // A recipe reads as lines before its card (lane cards-teach-4); every other result is one JSON object.
  return text.startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : (readRecipeCard(text) ?? {});
}

let store: UiInstancesStore;
let ids: string[];

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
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
    catalogue: "player-one-chat@1",
    locateTranscript: () => "/tmp/main.jsonl",
    resolveProjectId: () => "proj-1",
    newId: () => ids.shift() ?? "ui_zzzzzzzzzzzzzzzzzzzz",
    ...overrides,
  });
}

describe("ui_show", () => {
  it("records beside its result the project the card was shown in, for a rebuild after the chat moves", async () => {
    const card = { title: "Send the report?", components: confirmSpec.components, data: { body: "Send it?" } };
    const shown = await tools().uiShow({ sessionKey: SESSION, messageChannel: "webchat" }).execute("c", card);
    expect(shown.details).toEqual({ projectId: "proj-1" });
    const loose = await tools({ resolveProjectId: () => null })
      .uiShow({ sessionKey: SESSION, messageChannel: "webchat" })
      .execute("c", card);
    expect(loose.details).toEqual({ projectId: null });
  });

  it("takes components, validates them, stores the card open with no recipe behind it, and tells the agent to wait", async () => {
    const validate = vi.fn(passThrough);
    const uiShow = tools({ validate }).uiShow({ sessionKey: SESSION, agentId: "main", messageChannel: "webchat" });

    const out = result(
      await uiShow.execute("call-1", {
        components: confirmSpec.components,
        data: { body: "Send it?" },
        title: "Send the report?",
        finalActions: ["confirm", "cancel"],
      }),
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
      catalogue: "player-one-chat@1",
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

    expect(out).toEqual({
      uiId: "ui_aaaaaaaaaaaaaaaaaaaa",
      status: "shown",
      actions: ["details"],
      final: [],
      message: UI_SHOW_SHOWN_MESSAGE,
    });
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
    const display = result(
      await uiShow.execute("call-2", {
        components: confirmSpec.components,
        title: "Go?",
        finalActions: ["confirm"],
        wait: false,
      }),
    );
    expect(display).toMatchObject({ status: "shown" });
  });

  it("returns the validator's located errors, at most eight, with the hint", async () => {
    const errors: LocatedError[] = Array.from({ length: 10 }, (_, i) => ({
      path: `/components/${i}/component`,
      message: `unknown component Foo${i}`,
      hint: "Did you mean Text?",
    }));
    const uiShow = tools({ validate: () => ({ ok: false, errors }) }).uiShow({ sessionKey: SESSION });

    const out = result(await uiShow.execute("call-1", { components: [], title: "x" }));

    expect(out.error).toBe("ui_invalid");
    expect(out.hint).toBe(UI_INVALID_HINT);
    expect(out.errors).toHaveLength(8);
    expect((out.errors as LocatedError[])[0]).toEqual(errors[0]);
    expect(store.listBySession(SESSION)).toEqual([]);
    // A sandboxed agent cannot load the skill, so its hint does not send it there.
    const jailed = result(
      await tools({ validate: () => ({ ok: false, errors }) })
        .uiShow({ sessionKey: SESSION, sandboxed: true })
        .execute("c", { components: [], title: "x" }),
    );
    expect(jailed.hint).toBe(UI_INVALID_HINT_SANDBOXED);
  });

  it("refuses the argument slips before touching the store", async () => {
    const uiShow = tools().uiShow({ sessionKey: SESSION });
    const c = confirmSpec.components;

    expect(result(await uiShow.execute("c", { title: "x" }))).toMatchObject({
      error: "ui_invalid",
      errors: [
        {
          path: "/components",
          message: "components are required to show a card",
          hint: expect.stringContaining("only recipe"),
        },
      ],
    });
    expect(result(await uiShow.execute("c", { components: c }))).toMatchObject({
      errors: [{ path: "/title", message: "title is required" }],
    });
    expect(result(await uiShow.execute("c", { title: "x".repeat(81), components: c }))).toMatchObject({
      errors: [{ path: "/title" }],
    });
    expect(result(await uiShow.execute("c", { title: "x", components: c, data: "body" }))).toMatchObject({
      errors: [{ path: "/data" }],
    });
    expect(result(await uiShow.execute("c", { title: "x", components: c, finalActions: "confirm" }))).toMatchObject({
      errors: [{ path: "/finalActions" }],
    });
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("refuses a final action the card never declared, naming the declared ones", async () => {
    const uiShow = tools().uiShow({ sessionKey: SESSION });
    const out = result(
      await uiShow.execute("c", {
        title: "x",
        components: confirmSpec.components,
        finalActions: ["confirm", "launch"],
      }),
    );
    expect(out).toMatchObject({
      error: "ui_invalid",
      errors: [
        {
          path: "/finalActions/1",
          message: '"launch" is not an action of this card',
          hint: "Declared: confirm, cancel.",
        },
      ],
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
    const noRoute = tools({ channels: { routeFor: () => null, project } }).uiShow({
      sessionKey: SESSION,
      messageChannel: "whatsapp",
    });
    expect(result(await noRoute.execute("c", card))).toMatchObject({ error: "ui_unsupported_channel" });
    // A recipe is not handed out where its card could not be shown.
    expect(result(await noRoute.execute("c", { recipe: "yes-or-no" }))).toMatchObject({
      error: "ui_unsupported_channel",
    });
    expect(project).not.toHaveBeenCalled();
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("shows a card on a projecting channel: who may answer is on the card and beside the result, and it is sent", async () => {
    const card = { title: "x", components: confirmSpec.components, data: { body: "b" }, finalActions: ["confirm"] };
    const route = { channel: "telegram", to: "telegram:5550001", allowedSenders: ["operator", "telegram:5550001"] };
    const routeFor = vi.fn(() => route);
    const project = vi.fn(async () => {});
    const ctx = {
      sessionKey: SESSION,
      messageChannel: "telegram",
      messageTo: "telegram:5550001",
      requesterSenderId: "5550001",
    };
    const out = await tools({ channels: { routeFor, project } }).uiShow(ctx).execute("c", card);
    expect(routeFor).toHaveBeenCalledWith(ctx);
    const shown = result(out);
    expect(shown).toMatchObject({ status: "waiting" });
    const stored = store.get(shown.uiId as string);
    expect(stored?.allowedSenders).toEqual(["operator", "telegram:5550001"]);
    expect(project).toHaveBeenCalledWith(stored, route);
    expect(out.details).toEqual({
      channel: { name: "telegram", allowedSenders: ["operator", "telegram:5550001"] },
      projectId: "proj-1",
    });
    // Control: the same card in the web chat asks no route, names no senders, sends nothing and records nothing beside.
    const web = await tools({ channels: { routeFor, project } })
      .uiShow({ sessionKey: SESSION, messageChannel: "webchat" })
      .execute("c", card);
    expect(routeFor).toHaveBeenCalledTimes(1);
    expect(project).toHaveBeenCalledTimes(1);
    expect(store.get(result(web).uiId as string)?.allowedSenders).toBeNull();
    expect(web.details).toEqual({ projectId: "proj-1" });
  });

  it("turns a store failure into a named tool error, not a crash", async () => {
    const broken = {
      ...store,
      create: () => {
        throw new Error("no such table: ui_instances");
      },
    };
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
    const out = await tools({ validate })
      .uiShow({ sessionKey: SESSION, agentId: "main" })
      .execute("c", { recipe: "picture-tiles" });
    const recipe = getRecipe("picture-tiles")!;
    expect(result(out)).toEqual({
      status: "recipe",
      recipe: "picture-tiles",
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
    const recipe = getRecipe("picture-tiles")!;
    const text = (await tools().uiShow({ sessionKey: SESSION }).execute("c", { recipe: "picture-tiles" })).content[0]
      .text;
    const lines = text.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(`Recipe picture-tiles, when: ${recipe.when}`);
    expect(lines[1]).toBe(`Vary: ${recipe.vary}`);
    expect(lines[2]).toBe(UI_SHOW_RECIPE_MESSAGE);
    expect(JSON.parse(lines[3])).toEqual(result({ content: [{ type: "text", text }] }));
    expect(lines[3]).toMatch(/^\{"status":"recipe","recipe":"picture-tiles",/);
    // The when and vary lines are not repeated in the card.
    expect(lines[3]).not.toContain(recipe.when);
  });

  it("says in one line to use it as it is with data shaped like its own, or to adapt it, and that it needs no skill", () => {
    expect(UI_SHOW_RECIPE_MESSAGE).not.toMatch(/\n/);
    // The fill first, as the nano says it (DECISIONS 68).
    expect(UI_SHOW_RECIPE_MESSAGE).toMatch(
      /^Nothing is shown yet\. To use it as it is, call ui_show with recipe and data shaped like its data below, with your own title and summary \(the quickest, and it draws as designed.*\); to change the layout, send its components adapted.*It needs no skill\.$/,
    );
    expect(UI_SHOW_RECIPE_MESSAGE).not.toMatch(/load|ui-cards/i);
  });

  it("finds no card in text that has none, and none in a result that is not a recipe's", () => {
    expect(readRecipeCard("no card here")).toBeNull();
    expect(readRecipeCard("a line\n{not json")).toBeNull();
    expect(readRecipeCard('a line\n["a", "list"]')).toBeNull();
    expect(readRecipeCard('{"uiId":"ui_x","status":"shown"}')).toEqual({ uiId: "ui_x", status: "shown" });
  });

  it("carries the sample data, the shape a fill takes (DECISIONS 68)", async () => {
    const out = result(
      await tools().uiShow({ sessionKey: SESSION }).execute("c", { recipe: " rows-that-open ", title: "ignored" }),
    );
    expect(out).toMatchObject({ status: "recipe", recipe: "rows-that-open", data: getRecipe("rows-that-open")!.data });
    const question = result(await tools().uiShow({ sessionKey: SESSION }).execute("c", { recipe: "one-tap" }));
    expect(question.data).toEqual(getRecipe("one-tap")!.data);
  });

  it("shows the agent's own card when it names the recipe it started from beside its components", async () => {
    const out = result(
      await tools()
        .uiShow({ sessionKey: SESSION })
        .execute("c", {
          recipe: "yes-or-no",
          title: "Go?",
          components: confirmSpec.components,
          finalActions: ["confirm"],
        }),
    );
    expect(out).toMatchObject({ uiId: "ui_aaaaaaaaaaaaaaaaaaaa", status: "waiting" });
    expect(store.get("ui_aaaaaaaaaaaaaaaaaaaa")).not.toHaveProperty("recipe");
  });

  it("refuses a name that is not a recipe, with the nearest one or the list, and never reads a path", async () => {
    const uiShow = tools().uiShow({ sessionKey: SESSION });
    expect(result(await uiShow.execute("c", { recipe: "stay" }))).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/recipe", message: 'no recipe "stay"', hint: 'did you mean "picture-tiles"?' }],
    });
    expect(result(await uiShow.execute("c", { recipe: "picture-tile" }))).toMatchObject({
      errors: [{ path: "/recipe", message: 'no recipe "picture-tile"', hint: 'did you mean "picture-tiles"?' }],
    });
    for (const name of [
      "../recipes/picture-tiles",
      "picture-tiles.json",
      "../recipes/stays",
      "stays.json",
      "/etc/passwd",
      "__proto__",
      "constructor",
      "",
    ]) {
      const out = result(await uiShow.execute("c", { recipe: name }));
      expect(out.error, name).toBe("ui_invalid");
      expect(JSON.stringify(out), name).not.toContain('"components"');
    }
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("gives a sandboxed agent the recipes that ask and no other", async () => {
    const jailed = tools().uiShow({ sessionKey: SESSION, agentId: "support", sandboxed: true });
    for (const name of SANDBOX_RECIPES) {
      expect(result(await jailed.execute("c", { recipe: name })), name).toMatchObject({
        status: "recipe",
        recipe: name,
      });
    }
    const refused = result(await jailed.execute("c", { recipe: "picture-tiles" }));
    expect(refused).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/recipe", message: 'no recipe "picture-tiles"' }],
    });
    // Nor by its old name.
    expect(result(await jailed.execute("c", { recipe: "stays" }))).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/recipe", message: 'no recipe "stays"' }],
    });
    expect(refused.hint).toBe(`Call ui_show with only recipe, one of: ${[...SANDBOX_RECIPES].join(", ")}.`);
    // Control: the same name for an ordinary agent is a recipe.
    expect(
      result(await tools().uiShow({ sessionKey: SESSION }).execute("c", { recipe: "picture-tiles" })),
    ).toMatchObject({ status: "recipe" });
  });

  it("refuses a call from the template phase as a call with no components, and stores nothing (DECISIONS 76)", async () => {
    // Templates were never released: `template` is no argument of ui_show, and such a call sent no components.
    expect(Object.keys(UiShowInput.properties)).not.toContain("template");
    const validate = vi.fn(passThrough);
    const old = { template: "confirm", title: "Send the report?", data: { body: "Send it?" } };
    for (const sandboxed of [false, true]) {
      expect(result(await tools({ validate }).uiShow({ sessionKey: SESSION, sandboxed }).execute("c", old))).toEqual({
        error: "ui_invalid",
        errors: [
          {
            path: "/components",
            message: "components are required to show a card",
            hint: expect.stringContaining("only recipe"),
          },
        ],
        hint: sandboxed ? UI_INVALID_HINT_SANDBOXED : UI_INVALID_HINT,
      });
    }
    expect(validate).not.toHaveBeenCalled();
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("says recipe in its schema and description and never the retired word", () => {
    for (const sandboxed of [false, true]) {
      const tool = tools().uiShow({ sessionKey: SESSION, sandboxed });
      const text = JSON.stringify(tool.parameters) + tool.description;
      expect(text).not.toMatch(/template/i);
      expect(tool.parameters).toMatchObject({ properties: { recipe: { type: "string" } } });
      expect(tool.description).toBe(sandboxed ? UI_SHOW_DESCRIPTION_SANDBOXED : UI_SHOW_DESCRIPTION);
    }
    expect(UI_SHOW_DESCRIPTION).toContain("ui-cards skill");
    expect(UI_SHOW_DESCRIPTION_SANDBOXED).not.toContain("skill");
    // DECISIONS 74: a display card about one thing with a page opens it as a whole; the asking cards have no page.
    expect(UI_SHOW_DESCRIPTION).toContain(
      "A display card about one thing with a page (a hotel, a product, a place, a fare, an article) sets href on its Card",
    );
    expect(UI_SHOW_DESCRIPTION_SANDBOXED).not.toContain("href");
  });

  it("takes save beside a card, and says so in one short clause that a sandboxed agent is not given (DECISIONS 100)", () => {
    expect(UiShowInput.required).toEqual([]);
    expect(UiShowInput.properties.save).toMatchObject({
      type: "object",
      properties: { name: { type: "string" }, hint: { type: "string" } },
    });
    // The description rides every turn's tools: one clause, after composing from components.
    expect(UI_SHOW_DESCRIPTION).toContain(
      "several pictures per item; add save to keep it as a recipe this project will reuse. ",
    );
    expect(UI_SHOW_DESCRIPTION.match(/\bsave\b/g)).toHaveLength(1);
    expect(UI_SHOW_DESCRIPTION_SANDBOXED).not.toMatch(/\bsave\b/);
    // 936 bytes before the clause, 57 more with it.
    expect(Buffer.byteLength(UI_SHOW_DESCRIPTION)).toBe(993);
  });
});

describe("ui_show { recipe, data }: a recipe used as it is (DECISIONS 68)", () => {
  /** The boot's own build: the canon validator, its data model rules and limits, the A2UI schemas. */
  const real = (overrides: Partial<Parameters<typeof createUiTools>[0]> = {}) =>
    tools({
      validate: validateCardStructure,
      validateDataModel,
      limits: CANON_LIMITS,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
      ...overrides,
    });
  const ctx = { sessionKey: SESSION, agentId: "main", messageChannel: "webchat" };
  /** A stored card with its id and creation stamps set aside, to set beside another. */
  const bare = (card: CardRecord | null) => {
    const { uiId: _uiId, recipe: _recipe, ...rest } = card as CardRecord;
    return rest;
  };

  it("shows the recipe's components over the agent's data, stored exactly as those components sent with that data, its recipe named and the card kept beside the result", async () => {
    const recipe = getRecipe("linked-rows")!;
    const data = { results: (recipe.data!.results as unknown[]).slice(0, 2) };
    const uiShow = real().uiShow(ctx);
    const out = await uiShow.execute("c1", {
      recipe: "linked-rows",
      title: "Two car sites",
      summary: "By traffic",
      data,
    });
    expect(result(out)).toEqual({
      uiId: "ui_aaaaaaaaaaaaaaaaaaaa",
      status: "shown",
      actions: [],
      final: [],
      message: UI_SHOW_SHOWN_MESSAGE,
    });
    const composed = await uiShow.execute("c2", {
      title: "Two car sites",
      summary: "By traffic",
      components: recipe.components,
      data,
    });
    const fill = store.get("ui_aaaaaaaaaaaaaaaaaaaa");
    expect(fill?.recipe).toEqual({ name: "linked-rows", filled: true });
    expect(store.get(result(composed).uiId as string)).not.toHaveProperty("recipe");
    expect(bare(fill)).toEqual(bare(store.get(result(composed).uiId as string)));
    // What the rebuild draws the card from, never sent to the model.
    expect(out.details).toEqual({
      projectId: "proj-1",
      [FILL_DETAILS_KEY]: {
        recipe: "linked-rows",
        title: "Two car sites",
        summary: "By traffic",
        components: recipe.components,
        finalActions: [],
      },
    });
    expect(composed.details).toEqual({ projectId: "proj-1" });
  });

  it("takes the recipe's head and final actions where the agent gives none, and waits as the recipe does", async () => {
    const recipe = getRecipe("route-rows")!;
    const out = result(await real().uiShow(ctx).execute("c", { recipe: "route-rows", data: recipe.data }));
    expect(out).toMatchObject({ status: "waiting", actions: [], final: ["choose"], message: UI_SHOW_WAITING_MESSAGE });
    const stored = store.get(out.uiId as string);
    expect([stored?.title, stored?.summary, stored?.finalActions, stored?.wait]).toEqual([
      recipe.title,
      recipe.summary,
      ["choose"],
      true,
    ]);
  });

  it("makes a display card of an empty finalActions: the pick is dropped and nothing waits", async () => {
    const recipe = getRecipe("route-rows")!;
    const out = result(
      await real()
        .uiShow(ctx)
        .execute("c", { recipe: "route-rows", title: "Morning flights", data: recipe.data, finalActions: [] }),
    );
    expect(out).toMatchObject({ status: "shown", final: [], message: UI_SHOW_SHOWN_MESSAGE });
    const stored = store.get(out.uiId as string);
    expect([stored?.finalActions, stored?.wait]).toEqual([[], false]);
    const pick = stored?.spec.components.find((component) => component.component === "ChoiceCards");
    expect(pick).toBeDefined();
    expect(pick).not.toHaveProperty("action");
  });

  it("refuses data not shaped like the sample at a pointer into data, with the hint to send it again, and stores nothing", async () => {
    const validate = vi.fn(validateCardStructure);
    const out = result(
      await real({ validate })
        .uiShow(ctx)
        .execute("c", { recipe: "linked-rows", title: "Sites", data: { result: [{ title: "mobile.de" }] } }),
    );
    expect(out).toEqual({
      error: "ui_invalid",
      errors: [
        expect.objectContaining({
          path: "/data/result",
          hint: expect.stringMatching(
            /^did you mean "results"\? linked-rows takes data shaped like its sample: \{ results: /,
          ),
        }),
      ],
      hint: UI_FILL_INVALID_HINT,
    });
    expect(validate).not.toHaveBeenCalled();
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("refuses what the build refuses at its pointer into data, with the same hint", async () => {
    const recipe = getRecipe("linked-rows")!;
    const [first] = recipe.data!.results as Array<Record<string, unknown>>;
    const out = result(
      await real()
        .uiShow(ctx)
        .execute("c", {
          recipe: "linked-rows",
          title: "Sites",
          data: { results: [{ ...first, image: "http://insecure.example/a.png" }] },
        }),
    );
    expect(out).toMatchObject({ error: "ui_invalid", hint: UI_FILL_INVALID_HINT });
    expect((out.errors as LocatedError[])[0]?.path).toMatch(/^\/data\/results\/0\/image/);
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("refuses a name that is not a recipe as a fetch does, and reads no path", async () => {
    const uiShow = real().uiShow(ctx);
    expect(result(await uiShow.execute("c", { recipe: "route-row", data: { flights: [] } }))).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/recipe", message: 'no recipe "route-row"', hint: 'did you mean "route-rows"?' }],
    });
    expect(result(await uiShow.execute("c", { recipe: "flight", data: { flights: [] } }))).toMatchObject({
      errors: [{ path: "/recipe", message: 'no recipe "flight"', hint: 'did you mean "route-rows"?' }],
    });
    expect(result(await uiShow.execute("c", { recipe: "../recipes/route-rows", data: {} }))).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/recipe" }],
    });
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("fills a sandboxed agent's asking recipes the same way, with their sample data, and no other recipe", async () => {
    let made = 0;
    const jailed = real({ newId: () => `ui_sandbox${String((made += 1)).padStart(11, "0")}` }).uiShow({
      ...ctx,
      agentId: "support",
      sandboxed: true,
    });
    for (const name of SANDBOX_RECIPES) {
      const recipe = getRecipe(name)!;
      const out = result(
        await jailed.execute("c", { recipe: name, title: recipe.title, data: recipe.data ?? { nothing: true } }),
      );
      if (recipe.data) {
        expect(out, name).toMatchObject({ status: recipe.finalActions ? "waiting" : "shown" });
        expect(store.get(out.uiId as string)?.recipe, name).toEqual({ name, filled: true });
      } else {
        expect(out, name).toMatchObject({
          error: "ui_invalid",
          errors: [{ path: "/data", message: `the ${name} recipe has no data to fill` }],
        });
      }
    }
    const results = getRecipe("linked-rows")!;
    expect(result(await jailed.execute("c", { recipe: "linked-rows", data: results.data }))).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/recipe", message: 'no recipe "linked-rows"' }],
    });
  });

  it("sends a filled card to a projecting channel as the card it is, reading there as its components do, the channel and the fill beside the result", async () => {
    const recipe = getRecipe("route-rows")!;
    const route = { channel: "telegram", to: "telegram:5550001", allowedSenders: ["operator", "telegram:5550001"] };
    const project = vi.fn(async () => {});
    const telegram = {
      sessionKey: SESSION,
      agentId: "main",
      messageChannel: "telegram",
      messageTo: "telegram:5550001",
      requesterSenderId: "5550001",
    };
    const uiShow = real({ channels: { routeFor: () => route, project } }).uiShow(telegram);
    const out = await uiShow.execute("c1", { recipe: "route-rows", title: "London to Munich", data: recipe.data });
    const filled = store.get(result(out).uiId as string)!;
    expect(project).toHaveBeenCalledWith(filled, route);
    expect(out.details).toEqual({
      channel: { name: "telegram", allowedSenders: route.allowedSenders },
      projectId: "proj-1",
      [FILL_DETAILS_KEY]: {
        recipe: "route-rows",
        title: "London to Munich",
        components: recipe.components,
        finalActions: ["choose"],
      },
    });
    const composed = await uiShow.execute("c2", {
      title: "London to Munich",
      components: recipe.components,
      data: recipe.data,
      finalActions: ["choose"],
    });
    const sent = store.get(result(composed).uiId as string)!;
    const reading = (card: CardRecord) => JSON.stringify(projectCard(card)).replaceAll(card.uiId, "ui_");
    expect(projectCard(filled).kind).toBe("buttons");
    expect(reading(filled)).toBe(reading(sent));
  });
});

describe("ui_show with the Table's and the Chart's recipes (lane cards-table-recipes)", () => {
  /** The boot's own build, as the fill tests above wire it. */
  const real = () =>
    tools({
      validate: validateCardStructure,
      validateDataModel,
      limits: CANON_LIMITS,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
    });
  const ctx = { sessionKey: SESSION, agentId: "main", messageChannel: "webchat" };
  const NAMES = ["table-rows", "bar-chart", "line-chart"] as const;
  const DRAWS = { "table-rows": "Table", "bar-chart": "Chart", "line-chart": "Chart" } as const;

  it("returns each to adapt, its when and vary first, a display with no final actions, and shows and stores nothing", async () => {
    const uiShow = real().uiShow(ctx);
    for (const name of NAMES) {
      const recipe = getRecipe(name)!;
      const text = (await uiShow.execute("c", { recipe: name })).content[0].text;
      expect(text.split("\n")[0], name).toBe(`Recipe ${name}, when: ${recipe.when}`);
      expect(text.split("\n")[1], name).toBe(`Vary: ${recipe.vary}`);
      const card = readRecipeCard(text);
      expect(card, name).toEqual({
        status: "recipe",
        recipe: name,
        title: recipe.title,
        summary: recipe.summary,
        components: recipe.components,
        data: recipe.data,
      });
      expect(
        ((card?.components ?? []) as Array<{ component: string }>).map((component) => component.component),
        name,
      ).toContain(DRAWS[name]);
    }
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("fills each with its own sample, and with finalActions: [], into a shown card that waits for nothing, its recipe named", async () => {
    let made = 0;
    const uiShow = tools({
      validate: validateCardStructure,
      validateDataModel,
      limits: CANON_LIMITS,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
      newId: () => `ui_figures${String((made += 1)).padStart(11, "0")}`,
    }).uiShow(ctx);
    for (const name of NAMES) {
      for (const finalActions of [undefined, []]) {
        const recipe = getRecipe(name)!;
        const out = result(
          await uiShow.execute("c", { recipe: name, data: recipe.data, ...(finalActions ? { finalActions } : {}) }),
        );
        expect(out, name).toMatchObject({ status: "shown", actions: [], final: [], message: UI_SHOW_SHOWN_MESSAGE });
        const stored = store.get(out.uiId as string);
        expect([stored?.recipe, stored?.title, stored?.finalActions, stored?.wait], name).toEqual([
          { name, filled: true },
          recipe.title,
          [],
          false,
        ]);
        expect(stored?.data, name).toEqual(recipe.data);
      }
    }
  });

  it("fills a league of the agent's own and one line with no second series, the data stored as given", async () => {
    const uiShow = real().uiShow(ctx);
    const rows = (getRecipe("table-rows")!.data!.rows as Array<Record<string, unknown>>)
      .slice(0, 3)
      .map((row, index) => ({ ...row, pos: index + 1, team: `Club ${index + 1}` }));
    const league = result(
      await uiShow.execute("c1", {
        recipe: "table-rows",
        title: "Five-a-side",
        summary: "After 6 games",
        data: { rows },
      }),
    );
    expect(store.get(league.uiId as string)?.data).toEqual({ rows });
    const weeks = [180, 172, 176, 169].map((value, index) => ({ label: `W${index + 1}`, value }));
    const line = result(
      await uiShow.execute("c2", { recipe: "line-chart", title: "Price per week", data: { points: weeks, unit: "£" } }),
    );
    const stored = store.get(line.uiId as string);
    expect(stored?.data).toEqual({ points: weeks, unit: "£" });
    // The legend's names stay written in the card; with no second line there is nothing for them to name.
    expect(projectCard(stored!).text).not.toMatch(/This year|Last year/);
  });

  it("refuses what a Table or a Chart cannot draw at a pointer into data, a slip with the hint to fix the data and a list past its cap with the way out, and stores nothing", async () => {
    const uiShow = real().uiShow(ctx);
    const rows = getRecipe("table-rows")!.data!.rows as Array<Record<string, unknown>>;
    // A key the sample lacks is the fill's own check; the rest are the canon's, held to the data as ui_update holds it.
    // Each is fixed in the data, so the agent is told to call again with the recipe (DECISIONS 66), never to leave it.
    const slips: Array<[string, Record<string, unknown>, string]> = [
      [
        "table-rows",
        { rows: rows.map((row, index) => (index === 0 ? { ...row, club: "x" } : row)) },
        "/data/rows/0/club",
      ],
      ["table-rows", { rows: rows.map(({ gd: _gd, ...row }) => row) }, "/data/rows"],
      ["bar-chart", { points: [{ label: "Rent", value: "£1,100" }] }, "/data/points/0/value"],
      [
        "line-chart",
        { points: [{ label: "Jan", value: 1 }], compare: [{ label: "Feb", value: 2 }] },
        "/data/compare/0/label",
      ],
    ];
    for (const [name, data, path] of slips) {
      const out = result(await uiShow.execute("c", { recipe: name, title: "x", data }));
      expect(out, path).toMatchObject({ error: "ui_invalid", hint: UI_FILL_INVALID_HINT });
      expect((out.errors as LocatedError[])[0]?.path, `${name} ${path}`).toBe(path);
      expect(JSON.stringify(out), path).not.toMatch(/use another recipe|without recipe/);
    }
    // Thirteen bars: the data cannot fix the count, so the way out is another recipe or the components adapted.
    const bars = Array.from({ length: 13 }, (_, index) => ({ label: `Bar ${index + 1}`, value: index }));
    expect(
      result(await uiShow.execute("c", { recipe: "bar-chart", title: "x", data: { points: bars } })),
    ).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/data/points" }],
      hint: UI_FILL_LIST_HINT,
    });
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("is not offered to a sandboxed agent, which asks rather than lays out", async () => {
    const jailed = real().uiShow({ ...ctx, agentId: "support", sandboxed: true });
    for (const name of NAMES) {
      expect(result(await jailed.execute("c", { recipe: name })), name).toMatchObject({
        error: "ui_invalid",
        errors: [{ path: "/recipe", message: `no recipe "${name}"` }],
      });
    }
  });
});

describe("ui_show with a recipe's old name (DECISIONS 75)", () => {
  /** The boot's own build, as the fill's tests use it. */
  const real = () =>
    tools({
      validate: validateCardStructure,
      validateDataModel,
      limits: CANON_LIMITS,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
    });
  const ctx = { sessionKey: SESSION, agentId: "main", messageChannel: "webchat" };

  it("returns the recipe under its new name, saying so first, for every old name in the one table", async () => {
    const uiShow = tools().uiShow({ sessionKey: SESSION });
    expect(Object.keys(RECIPE_RENAMES)).toHaveLength(20);
    for (const [old, now] of Object.entries(RECIPE_RENAMES)) {
      const text = (await uiShow.execute("c", { recipe: ` ${old} ` })).content[0].text;
      const lines = text.split("\n");
      expect(lines[0], old).toBe(`The recipe "${old}" is called "${now}" now; use that name.`);
      expect(lines[0], old).toBe(recipeRenamedHint(old, now));
      expect(lines[1], old).toBe(`Recipe ${now}, when: ${getRecipe(now)!.when}`);
      // The card is the recipe's, named as it is now, and still the JSON on the last line.
      expect(readRecipeCard(text), old).toMatchObject({
        status: "recipe",
        recipe: now,
        components: getRecipe(now)!.components,
      });
      // The new name itself comes with no such line.
      expect((await uiShow.execute("c", { recipe: now })).content[0].text.split("\n")[0], now).toBe(
        `Recipe ${now}, when: ${getRecipe(now)!.when}`,
      );
    }
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("fills the recipe under its new name, stores that name, and says so in the result", async () => {
    const recipe = getRecipe("route-rows")!;
    const out = await real()
      .uiShow(ctx)
      .execute("c", { recipe: "flights", title: "London to Munich", data: recipe.data });
    expect(result(out)).toEqual({
      uiId: "ui_aaaaaaaaaaaaaaaaaaaa",
      status: "waiting",
      actions: [],
      final: ["choose"],
      message: UI_SHOW_WAITING_MESSAGE,
      hint: 'The recipe "flights" is called "route-rows" now; use that name.',
    });
    expect(store.get("ui_aaaaaaaaaaaaaaaaaaaa")?.recipe).toEqual({ name: "route-rows", filled: true });
    expect(out.details).toMatchObject({ [FILL_DETAILS_KEY]: { recipe: "route-rows" } });
    // The same call under the new name: the same card, and no hint.
    const now = result(
      await real().uiShow(ctx).execute("c", { recipe: "route-rows", title: "London to Munich", data: recipe.data }),
    );
    expect(now).toMatchObject({ uiId: "ui_bbbbbbbbbbbbbbbbbbbb", status: "waiting" });
    expect(now).not.toHaveProperty("hint");
  });

  it("says so beside a refused fill too, before the hint to send the data again", async () => {
    const out = result(
      await real()
        .uiShow(ctx)
        .execute("c", { recipe: "results", title: "Sites", data: { result: [] } }),
    );
    expect(out).toMatchObject({ error: "ui_invalid", errors: [expect.objectContaining({ path: "/data/result" })] });
    expect(out.hint).toBe(`The recipe "results" is called "linked-rows" now; use that name. ${UI_FILL_INVALID_HINT}`);
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("gives a sandboxed agent its asking recipes by their old names, and still no other", async () => {
    const jailed = tools().uiShow({ sessionKey: SESSION, agentId: "support", sandboxed: true });
    for (const [old, now] of [
      ["confirm", "yes-or-no"],
      ["form", "fields"],
      ["options", "pick-one"],
      ["question", "one-tap"],
    ]) {
      expect(SANDBOX_RECIPES).toContain(now);
      expect(result(await jailed.execute("c", { recipe: old })), old).toMatchObject({ status: "recipe", recipe: now });
    }
    expect(result(await jailed.execute("c", { recipe: "plan-review" }))).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/recipe", message: 'no recipe "plan-review"' }],
    });
  });

  it("drops an old name sent beside the agent's own components, as it drops any recipe there", async () => {
    const out = result(
      await tools()
        .uiShow({ sessionKey: SESSION })
        .execute("c", {
          recipe: "confirm",
          title: "Go?",
          components: confirmSpec.components,
          finalActions: ["confirm"],
        }),
    );
    expect(out).toMatchObject({ status: "waiting" });
    expect(out).not.toHaveProperty("hint");
    expect(store.get(out.uiId as string)).not.toHaveProperty("recipe");
  });
});

describe("ui_show with a retired recipe (DECISIONS 84)", () => {
  /** The boot's own build, as the fill's tests use it. */
  const real = () =>
    tools({
      validate: validateCardStructure,
      validateDataModel,
      limits: CANON_LIMITS,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
    });
  const ctx = { sessionKey: SESSION, agentId: "main", messageChannel: "webchat" };
  /** The refusal of a call for the fan, by either of its names: pictures for a set of pictures, the skill for a deck. */
  const refusal = (name: string) => ({
    error: "ui_invalid",
    errors: [
      {
        path: "/recipe",
        message: `the recipe "${name}" is retired`,
        hint: '"pictures" for a set of pictures, the ui-cards skill for a composed deck',
      },
    ],
    hint: recipeRetiredHint(name, "pictures"),
  });

  it("refuses fanned-cards and deck, fetched or filled, naming pictures for a set of pictures and the ui-cards skill for a composed deck, and shows and stores nothing", async () => {
    expect(Object.keys(RETIRED_RECIPES).toSorted()).toEqual(["deck", "fanned-cards"]);
    expect(recipeRetiredHint("fanned-cards", "pictures")).toBe(
      'The recipe "fanned-cards" is retired. For a set of pictures start from the "pictures" recipe; for a deck to leaf through, load the ui-cards skill and compose it from components.',
    );
    const uiShow = real().uiShow(ctx);
    for (const [asked, name] of [
      ["fanned-cards", "fanned-cards"],
      ["deck", "deck"],
      [" Fanned Cards ", "fanned-cards"],
      ["fanned_cards", "fanned-cards"],
      ["Deck", "deck"],
    ]) {
      const fetched = await uiShow.execute("c", { recipe: asked });
      expect(result(fetched), asked).toEqual(refusal(name));
      expect(fetched.content[0]?.text, asked).not.toContain('"components"');
      // A fill under either name, with the data the recipe took, is refused the same way: no recipe draws it now.
      expect(
        result(await uiShow.execute("c", { recipe: asked, title: "Car sites", data: RETIRED_FAN.call.data })),
        asked,
      ).toEqual(refusal(name));
    }
    // Nor is deck read as an old name of anything: no "is called" line.
    expect((await uiShow.execute("c", { recipe: "deck" })).content[0]?.text).not.toContain("is called");
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("points at a recipe that is there: pictures returns its card", async () => {
    const out = result(await tools().uiShow({ sessionKey: SESSION }).execute("c", { recipe: "pictures" }));
    expect(out).toMatchObject({ status: "recipe", recipe: "pictures" });
  });

  it("gives a sandboxed agent its own list for either name: it never had the fan, the pictures or the skill", async () => {
    const jailed = tools().uiShow({ sessionKey: SESSION, agentId: "support", sandboxed: true });
    for (const name of ["fanned-cards", "deck"]) {
      const out = result(await jailed.execute("c", { recipe: name }));
      expect(out, name).toEqual({
        error: "ui_invalid",
        errors: [
          {
            path: "/recipe",
            message: `no recipe "${name}"`,
            hint: `Recipes: ${[...SANDBOX_RECIPES].toSorted().join(", ")}.`,
          },
        ],
        hint: `Call ui_show with only recipe, one of: ${[...SANDBOX_RECIPES].toSorted().join(", ")}.`,
      });
      expect(JSON.stringify(out), name).not.toMatch(/skill|pictures/);
    }
  });

  it("shows a deck the agent composed, sent without recipe: the deck component stays", async () => {
    const { components } = RETIRED_FAN.details.fill;
    expect(components.some((component) => component.component === "CardStack")).toBe(true);
    const uiShow = real().uiShow(ctx);
    // The retired name with data is a fill (DECISIONS 71), whatever is beside it: refused, saying the components were
    // ignored and how to send them, and nothing is stored.
    const named = result(
      await uiShow.execute("c", {
        recipe: "fanned-cards",
        title: "Car sites",
        components,
        data: RETIRED_FAN.call.data,
      }),
    );
    expect(named).toEqual({
      ...refusal("fanned-cards"),
      hint: `${UI_FILL_COMPONENTS_IGNORED_HINT} ${recipeRetiredHint("fanned-cards", "pictures")}`,
    });
    expect(store.listBySession(SESSION)).toEqual([]);
    const out = result(await uiShow.execute("c", { title: "Car sites", components, data: RETIRED_FAN.call.data }));
    expect(out).toMatchObject({ uiId: "ui_aaaaaaaaaaaaaaaaaaaa", status: "shown" });
    const stored = store.get("ui_aaaaaaaaaaaaaaaaaaaa");
    expect(stored).not.toHaveProperty("recipe");
    expect(stored?.spec.components).toEqual(RETIRED_FAN.record.spec.components);
  });
});

describe("ui_update", () => {
  async function shownFrom(args: Record<string, unknown>): Promise<string> {
    const out = result(await tools().uiShow({ sessionKey: SESSION, agentId: "main" }).execute("c", args));
    expect(out.error, JSON.stringify(out)).toBeUndefined();
    return out.uiId as string;
  }

  async function shown(): Promise<string> {
    return shownFrom({
      title: "Go?",
      components: confirmSpec.components,
      data: { body: "Send it?" },
      finalActions: ["confirm", "cancel"],
    });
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

  it("answers identically for an unknown card and another chat's card so card ids cannot be probed (T-a785c46913a2)", async () => {
    const uiId = await shown();
    const other = tools().uiUpdate({ sessionKey: "agent:main:other" });
    const theirs = result(await other.execute("u", { uiId, close: true }));
    const missing = result(await other.execute("u", { uiId: "ui_zzzzzzzzzzzzzzzzzzzz", close: true }));
    expect(theirs).toEqual({
      error: "ui_unknown",
      message: "No card with that id in this chat.",
    });
    expect(theirs).toEqual(missing);
    expect(store.get(uiId)?.state).toBe("open");
  });

  it("closes, and resets an answered card into a new round", async () => {
    const uiId = await shown();
    const uiUpdate = tools().uiUpdate({ sessionKey: SESSION });
    store.transition(uiId, "open", "answered", { answeredEntryId: "e1", pressKey: "p1" });

    expect(result(await uiUpdate.execute("u", { uiId, reset: true }))).toEqual({
      uiId,
      state: "open",
      round: 2,
      revision: 2,
    });
    expect(store.get(uiId)).toMatchObject({ state: "open", round: 2, revision: 2, answeredEntryId: null });
    expect(store.lockInfo(uiId)?.pressKey).toBeNull();

    expect(result(await uiUpdate.execute("u", { uiId, close: true }))).toEqual({
      uiId,
      state: "closed",
      round: 2,
      revision: 3,
    });
    expect(result(await uiUpdate.execute("u", { uiId, close: true, reset: true }))).toMatchObject({
      error: "ui_invalid",
      message: "close and reset are exclusive",
    });
    expect(result(await uiUpdate.execute("u", { uiId }))).toMatchObject({ error: "ui_invalid" });
  });

  it("leaves a card that asks for nothing as it is on close: nothing to close, no new revision (layout-3, fault 2)", async () => {
    // The live check on mai: the agent closed its turn-1 tiles, a card with no final action, and the chat drew it
    // "Closed" though it never asked anything.
    const uiId = await shownFrom({
      title: "Five stays",
      components: [{ id: "root", component: "Text", text: { path: "/body" } }],
      data: { body: "Five stays" },
    });
    expect(store.get(uiId)).toMatchObject({ wait: false, finalActions: [] });
    const uiUpdate = tools().uiUpdate({ sessionKey: SESSION });

    expect(result(await uiUpdate.execute("u", { uiId, close: true }))).toEqual({
      uiId,
      state: "open",
      round: 1,
      revision: 1,
      message: UI_UPDATE_NOTHING_TO_CLOSE_MESSAGE,
    });
    expect(store.get(uiId)).toMatchObject({ state: "open", revision: 1 });
    // Patches sent with the close still land, as a new revision of the card, still open.
    expect(
      result(
        await uiUpdate.execute("u", {
          uiId,
          close: true,
          patches: [{ op: "set", path: "/body", value: "Four stays" }],
        }),
      ),
    ).toEqual({ uiId, state: "open", round: 1, revision: 2 });
    expect(store.get(uiId)).toMatchObject({ state: "open", revision: 2, data: { body: "Four stays" } });
  });

  it("refuses a patch into __vault or an oversized model", async () => {
    const uiId = await shownFrom({ title: "Audit", components: confirmSpec.components, data: { body: "Running" } });
    const uiUpdate = tools({ limits: { ...LIMITS, maxDataBytes: 64 } }).uiUpdate({ sessionKey: SESSION });
    expect(
      result(await uiUpdate.execute("u", { uiId, patches: [{ op: "set", path: "/__vault/k", value: "s" }] })),
    ).toMatchObject({
      error: "ui_invalid",
      message: "patches[0] may not touch __vault",
    });
    expect(
      result(await uiUpdate.execute("u", { uiId, patches: [{ op: "set", path: "/body", value: "x".repeat(100) }] })),
    ).toMatchObject({
      error: "ui_invalid",
      message: expect.stringContaining("the limit is 64"),
    });
    expect(store.get(uiId)?.revision).toBe(1);
  });
});

describe('ui_show { placement: "tab" } (private-repo/1p/plans/panels/ phase 3)', () => {
  const card = {
    title: "Capital cities",
    components: confirmSpec.components,
    data: { body: "b" },
    finalActions: ["confirm"],
  };

  it("shows the card in a tab beside the web chat, stored as any card, and says the chat points to it", async () => {
    const showInTab = vi.fn(async () => ({ ok: true as const, tabId: "t3" }));
    const out = result(
      await tools({ showInTab })
        .uiShow({ sessionKey: SESSION, messageChannel: "webchat" })
        .execute("c", { ...card, placement: "tab" }),
    );
    expect(showInTab).toHaveBeenCalledWith({
      sessionKey: SESSION,
      uiId: "ui_aaaaaaaaaaaaaaaaaaaa",
      title: "Capital cities",
    });
    expect(out).toMatchObject({
      uiId: "ui_aaaaaaaaaaaaaaaaaaaa",
      status: "waiting",
      tabId: "t3",
      message: UI_SHOW_TAB_WAITING_MESSAGE,
    });
    expect(store.get("ui_aaaaaaaaaaaaaaaaaaaa")).toMatchObject({ title: "Capital cities", wait: true });
    // A display card in a tab carries on.
    const display = result(
      await tools({ showInTab })
        .uiShow({ sessionKey: SESSION })
        .execute("c", { ...card, finalActions: [], placement: "tab" }),
    );
    expect(display).toMatchObject({ status: "shown", tabId: "t3", message: UI_SHOW_TAB_SHOWN_MESSAGE });
  });

  it("shows the next card in the tab it names: the next question of a quiz", async () => {
    const showInTab = vi.fn(async () => ({ ok: true as const, tabId: "t3" }));
    await tools({ showInTab })
      .uiShow({ sessionKey: SESSION })
      .execute("c", { ...card, placement: "tab", tabId: "t3" });
    expect(showInTab).toHaveBeenCalledWith(expect.objectContaining({ tabId: "t3" }));
  });

  it("keeps a channel turn's and a sandboxed run's card in the chat, never refused for it, and says so", async () => {
    const showInTab = vi.fn(async () => ({ ok: true as const, tabId: "t1" }));
    const route = { channel: "telegram", to: "telegram:5550001", allowedSenders: ["operator", "telegram:5550001"] };
    const channels = { routeFor: vi.fn(() => route), project: vi.fn(async () => {}) };
    const onTelegram = result(
      await tools({ showInTab, channels })
        .uiShow({
          sessionKey: SESSION,
          messageChannel: "telegram",
          messageTo: "telegram:5550001",
          requesterSenderId: "5550001",
        })
        .execute("c", { ...card, placement: "tab" }),
    );
    expect(onTelegram).toMatchObject({
      status: "waiting",
      message: UI_SHOW_WAITING_MESSAGE,
      hint: UI_SHOW_NO_TAB_HINT,
    });
    expect(onTelegram).not.toHaveProperty("tabId");
    expect(channels.project).toHaveBeenCalledTimes(1);
    const sandboxed = result(
      await tools({ showInTab })
        .uiShow({ sessionKey: SESSION, sandboxed: true })
        .execute("c", { ...card, placement: "tab" }),
    );
    expect(sandboxed).toMatchObject({ status: "waiting", message: UI_SHOW_WAITING_MESSAGE, hint: UI_SHOW_NO_TAB_HINT });
    expect(showInTab).not.toHaveBeenCalled();
  });

  it("puts the card in the chat when the tab cannot open, saying why", async () => {
    const showInTab = vi.fn(async () => ({ ok: false as const, message: "This chat already has 12 tabs open." }));
    const out = result(
      await tools({ showInTab })
        .uiShow({ sessionKey: SESSION })
        .execute("c", { ...card, placement: "tab" }),
    );
    expect(out).toMatchObject({
      status: "waiting",
      message: UI_SHOW_WAITING_MESSAGE,
      hint: "The card is in the chat: This chat already has 12 tabs open.",
    });
    expect(out).not.toHaveProperty("tabId");
  });

  it("holds a tab card that waits to the one waiting card a turn, checked before any tab opens", async () => {
    const showInTab = vi.fn(async () => ({ ok: true as const, tabId: "t1" }));
    const uiShow = tools({ showInTab }).uiShow({ sessionKey: SESSION, runId: "run-1" });
    expect(result(await uiShow.execute("c", { ...card, placement: "tab" }))).toMatchObject({
      status: "waiting",
      tabId: "t1",
    });
    const second = result(await uiShow.execute("c", { ...card, placement: "tab", tabId: "t1" }));
    expect(second).toMatchObject({ error: "ui_card_waiting", waitingFor: "ui_aaaaaaaaaaaaaaaaaaaa" });
    expect(showInTab).toHaveBeenCalledTimes(1);
  });
});
