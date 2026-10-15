/**
 * Test-only: a real main db for saved recipes, built by the real migrator, and a save of a card made from a bundled
 * recipe through the real canon build, as `ui_show` saves one.
 */

import {
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  LIMITS,
  validateCardStructure,
  validateDataModel,
} from "../../canon/a2ui-chat-catalogue.mjs";
import commonTypes from "../../canon/a2ui/common_types.json" with { type: "json" };
import serverToClient from "../../canon/a2ui/server_to_client.json" with { type: "json" };
import { claimGatewayProcessOwnership } from "../../infra/gateway-process-context.js";
import { migration as uiInstancesMigration } from "../../migrations/2026-10-07-ui-instances.js";
import { migration as uiRecipesMigration } from "../../migrations/2026-10-14-ui-recipes.js";
import { runPlayerOneMigrations } from "../../migrations/index.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { type CardBuildDeps, createCardBuilder } from "../build.js";
import { playerOneCatalogueSchema } from "../catalogue-schema.js";
import { recipeShowArgs } from "./recipes.test-helpers.js";
import { type RecipeBuildCheck, recipeFromCard, type SaveRecipeOutcome, saveRecipe } from "./saved.js";

/** The build deps as the boot wires them. */
export const TEST_BUILD: CardBuildDeps = {
  validate: validateCardStructure,
  validateDataModel,
  limits: LIMITS,
  catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
  schemas: { serverToClient, commonTypes, catalog: playerOneCatalogueSchema(serverToClient) },
};

const builder = createCardBuilder(TEST_BUILD);

/** `ui_show`'s own build, as the save checks take it. */
export const testBuildCheck: RecipeBuildCheck = (args) =>
  builder.build(
    args,
    { sessionKey: "agent:main:main" },
    { uiId: "ui_aaaaaaaaaaaaaaaaaaaa", at: "2026-10-14T00:00:00.000Z" },
  );

let claim: ReturnType<typeof claimGatewayProcessOwnership> | null = null;

/** A fresh `:memory:` main db with the cards' and the saved recipes' tables, made by `runPlayerOneMigrations`. */
export function openSavedRecipesDb(): void {
  // A new connection empties the saved recipes' map (`saved.ts`), so nothing of the last test's db is served.
  setPlayerOneDbPathForTests(":memory:");
  claim = claimGatewayProcessOwnership();
  const summary = runPlayerOneMigrations({
    migrations: [uiInstancesMigration, uiRecipesMigration],
    log: { info() {}, warn() {} },
  });
  const outcomes = summary.results.map((result) => `${result.id} ${result.outcome}`);
  if (summary.results.some((result) => result.outcome !== "ran")) {
    throw new Error(`the migrations did not run: ${outcomes.join(", ")}`);
  }
  getPlayerOneDb();
}

export function closeSavedRecipesDb(): void {
  claim?.release();
  claim = null;
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
}

/** The card a bundled recipe draws, as `ui_show` stores it, the parts a saved recipe keeps. */
export function cardFrom(recipeName: string, overrides: Record<string, unknown> = {}) {
  const args = recipeShowArgs(recipeName, overrides);
  return {
    title: args.title as string,
    ...(typeof args.summary === "string" ? { summary: args.summary } : {}),
    spec: { components: args.components as unknown[] },
    data: (args.data ?? {}) as Record<string, unknown>,
    finalActions: (args.finalActions ?? []) as string[],
  };
}

/** Save the card `recipeName` draws as `name` in the project, through the real checks. */
export function saveFrom(
  projectId: string,
  name: string,
  hint: string,
  recipeName = "figures",
  overrides: Record<string, unknown> = {},
): SaveRecipeOutcome {
  return saveRecipe({
    projectId,
    recipe: recipeFromCard(cardFrom(recipeName, overrides), { name, hint }),
    build: testBuildCheck,
    now: () => Date.parse("2026-10-14T00:00:00.000Z"),
  });
}
