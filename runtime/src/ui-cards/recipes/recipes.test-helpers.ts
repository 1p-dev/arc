/**
 * Test-only: a recipe as an agent sends it once it has adapted it, the
 * `ui_show` arguments of the card it is (title, summary, components, data and
 * final actions), with any of them replaced.
 */

import { getRecipe } from "./index.js";

export function recipeShowArgs(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const recipe = getRecipe(name);
  if (!recipe) {
    throw new Error(`no recipe "${name}"`);
  }
  return {
    title: recipe.title,
    ...(recipe.summary ? { summary: recipe.summary } : {}),
    components: recipe.components,
    ...(recipe.data ? { data: recipe.data } : {}),
    ...(recipe.finalActions ? { finalActions: recipe.finalActions } : {}),
    ...overrides,
  };
}
