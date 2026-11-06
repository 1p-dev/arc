/**
 * Agents save their own recipes, per project (private-repo/1p/plans/ui-cards/ DECISIONS 100), through the real callers: `ui_show`
 * over the real canon, schemas and card store on a main db made by the real migrator, chats filed under projects by
 * the real project store, and the rebuild from the transcript of a call and its result.
 *
 * A composed card shown with `save` becomes the project's recipe; `ui_show { recipe }` returns it in the bundled
 * format and fills it as a bundled one; the bundled set is asked first; the project is the chat's, never one named in
 * the arguments; a plain fill, a sandboxed run and a turn from someone other than the owner cannot save, and the card
 * shows all the same; every save result gives the Cards section's size; a filled saved card rebuilds as shown after
 * its recipe is replaced.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderUiCardsSection } from "../agents/prompt/ui-cards-section.js";
import {
  createUiTools,
  readRecipeCard,
  UI_SAVE_AGAIN,
  UI_SAVE_FILLED,
  UI_SAVE_NOT_OWNER,
  UI_SAVE_SANDBOXED,
  type UiToolContext,
} from "../agents/tools/ui-show.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { createProject, getSessionProjectId, setSessionProjectId } from "../projects/store.js";
import { rebuildSessionCards, type TranscriptEntry } from "./rebuild.js";
import { FILL_DETAILS_KEY } from "./recipes/fill.js";
import { getRecipe, SANDBOX_RECIPES } from "./recipes/index.js";
import { recipeShowArgs } from "./recipes/recipes.test-helpers.js";
import { savedRecipe, savedRecipeNames, UI_RECIPES_TABLE } from "./recipes/saved.js";
import { closeSavedRecipesDb, openSavedRecipesDb, saveFrom, TEST_BUILD } from "./recipes/saved.test-helpers.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import type { CardRecord } from "./types.js";

const SESSION_A = "agent:main:aa:saved-a";
const SESSION_B = "agent:main:aa:saved-b";
const SHOWN_AT = "2026-10-14T00:00:02.000Z";

let store: UiInstancesStore;
let projectA: string;
let projectB: string;
let ids = 0;

beforeEach(() => {
  openSavedRecipesDb();
  store = createUiInstancesStore({ db: getPlayerOneDb(), now: () => 0 });
  projectA = createProject({ name: "Alpha" }).id;
  projectB = createProject({ name: "Bravo" }).id;
  setSessionProjectId(SESSION_A, projectA);
  setSessionProjectId(SESSION_B, projectB);
  ids = 0;
});

afterEach(() => closeSavedRecipesDb());

const ctxOf = (sessionKey: string, extra: Partial<UiToolContext> = {}): UiToolContext => ({
  sessionKey,
  agentId: "main",
  messageChannel: "webchat",
  ...extra,
});

/** `ui_show` as the boot builds it: the result's text, parsed, and its details. */
async function show(ctx: UiToolContext, args: Record<string, unknown>) {
  const tools = createUiTools({
    ...TEST_BUILD,
    resolveProjectId: getSessionProjectId,
    store,
    now: () => 0,
    locateTranscript: () => null,
    newId: () => `ui_${"abcdefghijklmnopqrstuvwxyz".charAt((ids += 1) % 26).repeat(20)}`,
  });
  const result = await tools.uiShow(ctx).execute("call", args);
  const text = result.content[0]?.text ?? "";
  const out = text.startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : {};
  return { text, out, details: result.details };
}

/** A composed card: the figures recipe's components sent as the agent's own, with `save` beside them. */
const composed = (save?: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  ...recipeShowArgs("figures"),
  ...(save ? { save } : {}),
  ...extra,
});

const sectionBytes = (projectId: string) =>
  Buffer.byteLength(renderUiCardsSection({ sandboxed: false, projectId }), "utf8");
const savedLine = (name: string, bytes: number) =>
  `Saved as this project's recipe "${name}". The Cards section is ${new Intl.NumberFormat("en-GB").format(bytes)} bytes; keep it under 6,000 and save only what this project will reuse.`;
const refusedLine = (reason: string, bytes: number | null, again = false) =>
  [
    `Not saved: ${reason}.`,
    bytes === null
      ? null
      : `The Cards section is ${new Intl.NumberFormat("en-GB").format(bytes)} bytes; keep it under 6,000 and save only what this project will reuse.`,
    again ? UI_SAVE_AGAIN : null,
  ]
    .filter((part) => part !== null)
    .join(" ");
const rowCount = () =>
  (getPlayerOneDb().prepare(`SELECT count(*) AS n FROM ${UI_RECIPES_TABLE}`).get() as { n: number }).n;

describe("a composed card shown with save", () => {
  it("is shown, kept as the project's recipe, fetched in the bundled format and filled as a bundled one", async () => {
    const shown = await show(ctxOf(SESSION_A), composed({ name: "team-figures", hint: "team numbers by week" }));
    expect(shown.out.status).toBe("shown");
    const card = store.get(shown.out.uiId as string);
    expect(card).not.toBeNull();
    // The result gives the section's size now, its new line included.
    expect(renderUiCardsSection({ sandboxed: false, projectId: projectA })).toContain(
      " Saved in this project: team-figures (team numbers by week).",
    );
    expect(shown.out.save).toBe(savedLine("team-figures", sectionBytes(projectA)));
    expect(sectionBytes(projectA)).toBeGreaterThan(Buffer.byteLength(renderUiCardsSection({ sandboxed: false })));

    // Fetched: the recipe's lines, then the card as one JSON object, as a bundled recipe comes back.
    const fetched = await show(ctxOf(SESSION_A), { recipe: "team-figures" });
    const lines = fetched.text.split("\n");
    expect(lines[0]).toBe("Recipe team-figures, when: team numbers by week");
    expect(lines[1]).toMatch(/^Vary: Fill: data shaped like the sample \(stats: /);
    expect(readRecipeCard(fetched.text)).toEqual({
      status: "recipe",
      recipe: "team-figures",
      title: card!.title,
      summary: card!.summary,
      components: card!.spec.components,
      data: card!.data,
    });

    // Filled: the recipe's own components over new data, stored under its name, marked filled, the sample kept.
    const data = {
      stats: [{ label: "Tickets", value: "41", change: { label: "+3", tone: "success" }, changeLabel: "vs last week" }],
    };
    const filled = await show(ctxOf(SESSION_A), { recipe: "team-figures", data, title: "Support this week" });
    expect(filled.out.status).toBe("shown");
    const stored = store.get(filled.out.uiId as string);
    expect(stored?.recipe).toEqual({ name: "team-figures", filled: true });
    expect(stored?.spec.components).toEqual(card!.spec.components);
    expect(stored?.data).toEqual(data);
    const kept = filled.details?.[FILL_DETAILS_KEY] as Record<string, unknown> | undefined;
    expect(kept?.sample).toEqual(card!.data);
  });

  it("keeps the project the chat is in: a project named in the arguments is never read", async () => {
    await show(ctxOf(SESSION_A), composed({ name: "team-figures", hint: "team numbers by week" }));
    // B cannot fetch or fill A's recipe, even naming A.
    const fetched = await show(ctxOf(SESSION_B), { recipe: "team-figures", projectId: projectA });
    expect(fetched.out.error).toBe("ui_invalid");
    expect(fetched.out.errors).toEqual([
      expect.objectContaining({ path: "/recipe", message: 'no recipe "team-figures"' }),
    ]);
    const filled = await show(ctxOf(SESSION_B), { recipe: "team-figures", data: { stats: [] }, projectId: projectA });
    expect(filled.out.error).toBe("ui_invalid");
    // A save from B naming A is B's.
    const saved = await show(
      ctxOf(SESSION_B),
      composed({ name: "b-figures", hint: "numbers" }, { projectId: projectA }),
    );
    expect(saved.out.save).toMatch(/^Saved as this project's recipe "b-figures"\./);
    expect(savedRecipeNames(projectB)).toEqual(["b-figures"]);
    expect(savedRecipeNames(projectA)).toEqual(["team-figures"]);
    // The control: A still has its own.
    expect((await show(ctxOf(SESSION_A), { recipe: "team-figures" })).text.split("\n")[0]).toBe(
      "Recipe team-figures, when: team numbers by week",
    );
  });

  it("names the project's saved recipes when it refuses a name that is none", async () => {
    await show(ctxOf(SESSION_A), composed({ name: "team-figures", hint: "team numbers by week" }));
    const refused = await show(ctxOf(SESSION_A), { recipe: "nothing-like-it" });
    expect(refused.out.hint).toMatch(/one of: .*plan-to-approve.*, team-figures\.$/);
    expect(JSON.stringify((await show(ctxOf(SESSION_B), { recipe: "nothing-like-it" })).out)).not.toContain(
      "team-figures",
    );
  });
});

describe("a name another recipe holds is never a saved recipe's", () => {
  it("refuses a retired name as retired while the project holds a saved one of it, which is reachable as saved-<name>", async () => {
    // A row saved before a release retired the name.
    const own = { ...getRecipe("figures")!, name: "deck", hint: "our own deck", when: "our own deck" };
    getPlayerOneDb()
      .prepare(
        `INSERT INTO ${UI_RECIPES_TABLE} (project_id, name, recipe_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(projectA, "deck", JSON.stringify(own), "t", "t");
    const bare = await show(ctxOf(SESSION_A), { recipe: "deck" });
    expect(bare.out.errors).toEqual([
      expect.objectContaining({ path: "/recipe", message: 'the recipe "deck" is retired' }),
    ]);
    expect((await show(ctxOf(SESSION_A), { recipe: "deck", data: getRecipe("figures")!.data })).out.error).toBe(
      "ui_invalid",
    );
    expect((await show(ctxOf(SESSION_A), { recipe: "saved-deck" })).text.split("\n")[0]).toBe(
      "Recipe saved-deck, when: our own deck",
    );
  });

  it("gives the bundled recipe for its name while the project holds a saved one of that name, which is reachable as saved-<name>", async () => {
    // A row a project saved before a release shipped a recipe of that name.
    const own = { ...getRecipe("figures")!, name: "picture-tiles", hint: "our own tiles", when: "our own tiles" };
    getPlayerOneDb()
      .prepare(
        `INSERT INTO ${UI_RECIPES_TABLE} (project_id, name, recipe_json, created_at, updated_at) VALUES (?, ?, ?, 't', 't')`,
      )
      .run(projectA, "picture-tiles", JSON.stringify(own));

    const bare = await show(ctxOf(SESSION_A), { recipe: "picture-tiles" });
    expect(bare.text.split("\n")[0]).toBe(`Recipe picture-tiles, when: ${getRecipe("picture-tiles")!.when}`);
    expect(readRecipeCard(bare.text)?.components).toEqual(getRecipe("picture-tiles")!.components);

    const prefixed = await show(ctxOf(SESSION_A), { recipe: "saved-picture-tiles" });
    expect(prefixed.text.split("\n")[0]).toBe("Recipe saved-picture-tiles, when: our own tiles");
    expect(readRecipeCard(prefixed.text)?.components).toEqual(getRecipe("figures")!.components);
    expect(renderUiCardsSection({ sandboxed: false, projectId: projectA })).toContain(
      " Saved in this project: saved-picture-tiles (our own tiles).",
    );
  });
});

describe("a save that is refused never stops the card", () => {
  it("refuses a plain fill: that card is a recipe already", async () => {
    const shown = await show(ctxOf(SESSION_A), {
      recipe: "figures",
      data: getRecipe("figures")!.data,
      save: { name: "my-figures", hint: "numbers" },
    });
    expect(shown.out.status).toBe("shown");
    expect(store.get(shown.out.uiId as string)).not.toBeNull();
    expect(shown.out.save).toBe(refusedLine(UI_SAVE_FILLED, sectionBytes(projectA)));
    expect(rowCount()).toBe(0);
  });

  it("refuses a sandboxed run, which neither saves nor sees a saved recipe", async () => {
    saveFrom(projectA, "team-figures", "team numbers by week");
    const sandboxed = ctxOf(SESSION_A, { sandboxed: true });
    const shown = await show(sandboxed, composed({ name: "jail-figures", hint: "numbers" }));
    expect(shown.out.status).toBe("shown");
    expect(store.get(shown.out.uiId as string)).not.toBeNull();
    expect(shown.out.save).toBe(refusedLine(UI_SAVE_SANDBOXED, null));
    expect(savedRecipeNames(projectA)).toEqual(["team-figures"]);
    // Its lookups: the asking recipes and no saved one, fetched or filled.
    const fetched = await show(sandboxed, { recipe: "team-figures" });
    expect(fetched.out.error).toBe("ui_invalid");
    expect(fetched.out.hint).toBe(
      `Call ui_show with only recipe, one of: ${SANDBOX_RECIPES.filter((name) => getRecipe(name))
        .toSorted()
        .join(", ")}.`,
    );
    expect((await show(sandboxed, { recipe: "team-figures", data: getRecipe("figures")!.data })).out.error).toBe(
      "ui_invalid",
    );
  });

  it("refuses a turn whose sender is not the owner, as a channel stranger's or a peer's", async () => {
    const shown = await show(
      ctxOf(SESSION_A, { senderIsOwner: false }),
      composed({ name: "team-figures", hint: "numbers" }),
    );
    expect(shown.out.status).toBe("shown");
    expect(store.get(shown.out.uiId as string)).not.toBeNull();
    expect(shown.out.save).toBe(refusedLine(UI_SAVE_NOT_OWNER, sectionBytes(projectA)));
    expect(rowCount()).toBe(0);
    // The control: the owner's turn saves.
    expect(
      (await show(ctxOf(SESSION_A, { senderIsOwner: true }), composed({ name: "team-figures", hint: "numbers" }))).out
        .save,
    ).toMatch(/^Saved as/);
  });

  it("says why a taken name is refused and to save it with the next such card, the card shown", async () => {
    const shown = await show(ctxOf(SESSION_A), composed({ name: "Picture Tiles", hint: "numbers" }));
    expect(shown.out.status).toBe("shown");
    expect(shown.out.save).toBe(
      refusedLine('"picture-tiles" is a bundled recipe\'s name; choose another', sectionBytes(projectA), true),
    );
    expect(rowCount()).toBe(0);
  });

  it("makes a name and a hint it can use rather than refuse them: the title stands in for what is missing", async () => {
    const shown = await show(ctxOf(SESSION_A), composed({ name: "Team Figures!" }));
    expect(shown.out.save).toBe(savedLine("team-figures", sectionBytes(projectA)));
    expect(savedRecipe(projectA, "team-figures")?.hint).toBe(getRecipe("figures")!.title);
  });
});

describe("a filled saved card rebuilt from the transcript", () => {
  /** The session's cards rebuilt from the transcript of one call and the result it got. */
  const rebuilt = (args: Record<string, unknown>, resultText: string, details: unknown): CardRecord[] => {
    const entries: TranscriptEntry[] = [
      {
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: "2026-10-14T00:00:01.000Z",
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
    return rebuildSessionCards({
      entries,
      sessionKey: SESSION_A,
      agentId: "main",
      deps: { ...TEST_BUILD, resolveProjectId: getSessionProjectId },
    });
  };

  it("draws the card shown after the project replaces its recipe: the sample it was filled against is kept beside it", async () => {
    // A time to pick whose sample starts with nothing picked: a fill takes out a pick the agent seeded.
    const pickOne = recipeShowArgs("pick-one");
    const { selection: _unpicked, ...sample } = pickOne.data as Record<string, unknown>;
    await show(ctxOf(SESSION_A), { ...pickOne, data: sample, save: { name: "a-time", hint: "a time to book" } });
    expect(savedRecipe(projectA, "a-time")?.data).toEqual(sample);

    const args = { recipe: "a-time", data: { ...sample, selection: "1930" } };
    const filled = await show(ctxOf(SESSION_A), args);
    expect(filled.out.status).toBe("waiting");
    const shown = store.get(filled.out.uiId as string)!;
    expect(shown.data).not.toHaveProperty("selection");

    // The project replaces it with one whose sample carries the pick.
    await show(ctxOf(SESSION_A), { ...pickOne, save: { name: "a-time", hint: "a time to book" } });
    expect(savedRecipe(projectA, "a-time")?.data).toHaveProperty("selection");

    const cards = rebuilt(args, filled.text, filled.details);
    expect(cards).toEqual([{ ...shown, createdAt: SHOWN_AT, updatedAt: SHOWN_AT }]);
  });
});
