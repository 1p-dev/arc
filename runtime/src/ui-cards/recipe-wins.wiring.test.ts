/**
 * A recipe named with data wins (DECISIONS 71): `ui_show { recipe, data }` draws the recipe whatever else is sent, and a
 * custom layout is components without a recipe. The docs lane (2026-10-12) found `execute` drawing the agent's own
 * components when recipe, data and components came together, while the tool's description said the recipe wins and
 * the transcript rebuild read the call as a fill (`isRecipeFill`), so a card rebuilt from the transcript was not the
 * card shown. Now the three agree, and the result tells the agent its components were ignored.
 *
 * Through the real callers: `ui_show` over the real canon, schemas and store, and the rebuild from the transcript of
 * the call and its result.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createUiTools,
  readRecipeCard,
  UI_FILL_COMPONENTS_IGNORED_HINT,
  UI_FILL_INVALID_HINT,
  UI_SHOW_SHOWN_MESSAGE,
  UI_SHOW_WAITING_MESSAGE,
} from "../agents/tools/ui-show.js";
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
import { playerOneCatalogueSchema } from "./catalogue-schema.js";
import { rebuildSessionCards, type TranscriptEntry } from "./rebuild.js";
import { getRecipe, type RecipeComponent } from "./recipes/index.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import type { CardRecord } from "./types.js";

const SESSION = "agent:main:main";
const CTX = { sessionKey: SESSION, agentId: "main", messageChannel: "webchat" };
const NAMED = "ui_aaaaaaaaaaaaaaaaaaaa";
const PLAIN = "ui_bbbbbbbbbbbbbbbbbbbb";
const SHOWN_AT = "2026-10-12T00:00:02.000Z";
const BUILD = {
  validate: validateCardStructure,
  validateDataModel,
  limits: LIMITS,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
};

let store: UiInstancesStore;

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  migratePlayerOneDb(db);
  migration.run({ db, log: { info() {}, warn() {} } });
  store = createUiInstancesStore({ db, now: () => 0 });
});

const recipe = (name: string) => {
  const found = getRecipe(name);
  if (!found) {
    throw new Error(`no recipe ${name}`);
  }
  return found;
};

/** `ui_show` as the boot builds it, one card a call under `uiId`: the result's text, parsed, and its details. */
async function show(
  args: Record<string, unknown>,
  uiId: string,
): Promise<{ text: string; out: Record<string, unknown>; details: unknown }> {
  const tools = createUiTools({ ...BUILD, store, now: () => 0, locateTranscript: () => null, newId: () => uiId });
  const result = await tools.uiShow(CTX).execute("call", args);
  const text = result.content[0]?.text ?? "";
  return {
    text,
    out: text.startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : {},
    details: result.details,
  };
}

/** The session's cards rebuilt from the transcript of that one call and the result it got. */
function rebuilt(args: Record<string, unknown>, resultText: string, details: unknown): CardRecord[] {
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
      timestamp: SHOWN_AT,
      message: {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "ui_show",
        content: [{ type: "text", text: resultText }],
        details,
      },
    },
  ];
  return rebuildSessionCards({ entries, sessionKey: SESSION, agentId: "main", deps: BUILD });
}

/** The stored card as the rebuild makes it: the same row, stamped with the transcript's time. */
const asRebuilt = (record: CardRecord | null) =>
  record ? { ...record, createdAt: SHOWN_AT, updatedAt: SHOWN_AT } : record;

const ids = (components: readonly { id: string }[]) => components.map((component) => component.id).toSorted();

/** The ids a components card stores: the canon's, which compiles a Button's label into a child Text. */
function normalisedIds(components: RecipeComponent[]): string[] {
  const checked = validateCardStructure({ components });
  if (!checked.ok) {
    throw new Error(JSON.stringify(checked.errors));
  }
  return ids(checked.card.components);
}

/** linked-rows' row rewritten by the agent, its picture dropped: the live fault behind DECISIONS 71. */
const rowsWithoutPicture = (): RecipeComponent[] =>
  recipe("linked-rows")
    .components.filter((component) => component.id !== "result-image")
    .map((component) =>
      component.id === "result-row" ? { ...component, children: ["result-main", "result-side"] } : component,
    );

/** The agent's own confirm, one button. */
const ownConfirm: RecipeComponent[] = [
  { id: "root", component: "Column", children: ["own-text", "own-send"] },
  { id: "own-text", component: "Text", text: { path: "/message" } },
  { id: "own-send", component: "Button", label: "Send", action: { event: { name: "confirm" } } },
];

describe("a recipe named with data draws the recipe, whatever else is sent (DECISIONS 71)", () => {
  it.each([
    {
      name: "linked-rows",
      own: rowsWithoutPicture(),
      extra: { title: "Three car sites" },
      status: "shown",
      message: UI_SHOW_SHOWN_MESSAGE,
    },
    {
      name: "yes-or-no",
      own: ownConfirm,
      extra: { title: "Send it?", finalActions: ["confirm", "cancel"] },
      status: "waiting",
      message: UI_SHOW_WAITING_MESSAGE,
    },
  ])(
    "$name with components beside its data: the recipe's card, stored filled and rebuilt as shown",
    async ({ name, own, extra, status, message }) => {
      const data = recipe(name).data as Record<string, unknown>;
      const args = { recipe: name, components: own, data, ...extra };
      const named = await show(args, NAMED);
      const plain = await show({ recipe: name, data, ...extra }, PLAIN);
      const stored = store.get(NAMED);
      const filled = store.get(PLAIN);

      // The card is the recipe filled with the data, exactly as the same call without components draws it.
      expect(stored?.recipe).toEqual({ name, filled: true });
      expect(stored?.spec).toEqual(filled?.spec);
      expect(stored && filled && { ...stored, uiId: PLAIN }).toEqual(filled);
      expect(ids(stored?.spec.components ?? [])).not.toEqual(normalisedIds(own));
      expect(named.details).toEqual(plain.details);

      // The agent learns its components were ignored; a fill without them hears nothing of it.
      expect(named.out).toEqual({ ...plain.out, uiId: NAMED, hint: UI_FILL_COMPONENTS_IGNORED_HINT });
      expect(named.out).toMatchObject({ status, message });
      expect(plain.out).not.toHaveProperty("hint");

      // The transcript rebuilds the card shown, from the card its result kept and from the recipe as it ships.
      for (const details of [named.details, undefined]) {
        expect(rebuilt(args, named.text, details)).toEqual([asRebuilt(stored)]);
      }
    },
  );

  it("a fill refused with components beside it says they were ignored, and stores nothing", async () => {
    const data = { ...(recipe("yes-or-no").data as Record<string, unknown>), extra: "not in the sample" };
    const { out } = await show({ recipe: "yes-or-no", title: "Send it?", components: ownConfirm, data }, NAMED);
    expect(out).toMatchObject({
      error: "ui_invalid",
      errors: [{ path: "/data/extra" }],
      hint: `${UI_FILL_COMPONENTS_IGNORED_HINT} ${UI_FILL_INVALID_HINT}`,
    });
    expect(store.listBySession(SESSION)).toEqual([]);
  });
});

describe("a custom layout is components without a recipe", () => {
  it("components and data with no recipe draw the components, stored with no recipe and rebuilt as shown", async () => {
    const args = {
      title: "Send it?",
      components: ownConfirm,
      data: { message: "Autumn is on the counter." },
      finalActions: ["confirm"],
    };
    const { text, out } = await show(args, NAMED);
    expect(out).toMatchObject({ uiId: NAMED, status: "waiting", final: ["confirm"] });
    expect(out).not.toHaveProperty("hint");
    const stored = store.get(NAMED);
    expect(ids(stored?.spec.components ?? [])).toEqual(normalisedIds(ownConfirm));
    expect(stored).not.toHaveProperty("recipe");
    expect(rebuilt(args, text, undefined)).toEqual([asRebuilt(stored)]);
  });

  it("the adapt path: a recipe's components sent back changed with its name and no data draw those components", async () => {
    // yes-or-no fetched, then changed: the preview a plain line, the buttons' words written in, so no data is needed.
    const adapted = recipe("yes-or-no").components.map((component): RecipeComponent => {
      if (component.id === "message") {
        return { id: "message", component: "Text", text: "Autumn is on the counter." };
      }
      return component.component === "Button"
        ? { ...component, label: component.id === "confirm" ? "Send now" : "Not yet" }
        : component;
    });
    const args = { recipe: "yes-or-no", title: "Send it?", components: adapted, finalActions: ["confirm", "cancel"] };
    const { text, out } = await show(args, NAMED);
    expect(out).toMatchObject({ uiId: NAMED, status: "waiting", final: ["confirm", "cancel"] });
    expect(out).not.toHaveProperty("hint");
    const stored = store.get(NAMED);
    expect(stored?.spec.components.find((component) => component.id === "message")).toMatchObject({
      component: "Text",
      text: "Autumn is on the counter.",
    });
    expect(ids(stored?.spec.components ?? [])).toEqual(normalisedIds(adapted));
    expect(stored).not.toHaveProperty("recipe");
    expect(rebuilt(args, text, undefined)).toEqual([asRebuilt(stored)]);
  });
});

describe("a recipe without data returns the recipe and shows nothing", () => {
  it.each([
    { recipe: "linked-rows" },
    { recipe: "yes-or-no", title: "Send it?", summary: "To the list", finalActions: ["confirm"] },
  ])("%o", async (args) => {
    const { text } = await show(args, NAMED);
    expect(text.startsWith(`Recipe ${args.recipe}, when: `)).toBe(true);
    expect(readRecipeCard(text)).toMatchObject({
      status: "recipe",
      recipe: args.recipe,
      components: recipe(args.recipe).components,
    });
    expect(store.listBySession(SESSION)).toEqual([]);
    // Its result names no card, so the transcript rebuilds none.
    expect(rebuilt(args, text, undefined)).toEqual([]);
  });
});
