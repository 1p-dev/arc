/**
 * Recipes filled with a list left out (lane cards-row-details-2), through `ui_show`'s own fill and build, for
 * `make-recipe-cases.mts --extra`: a how-to with no ingredients in method-card, a product with no cons and no sources
 * in one-thing, the same product to read with no offers, a menu with a section that has no dishes, and a week of
 * swimming lessons with a day that has none left; beside them the same recipes filled in full. Ids start `heads-`. The
 * pictures are the demo's, served locally by the shot script. Nothing here ships.
 *
 *   cd runtime && node --import tsx ../ui/dev-cards/make-section-headings-cases.mts <out.json>
 *   cd runtime && node --import tsx ../ui/dev-cards/make-recipe-cases.mts --extra <out.json>
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const load = (file: string) => import(pathToFileURL(path.join(root, file)).href);
const canon = await load("runtime/src/canon/a2ui-chat-catalogue.mjs");
const { createCardBuilder } = await load("runtime/src/ui-cards/build.ts");
const { fillRecipe } = await load("runtime/src/ui-cards/recipes/fill.ts");
const { getRecipe, resetRecipes } = await load("runtime/src/ui-cards/recipes/index.ts");
resetRecipes(path.join(root, "runtime/assets/ui-cards/recipes"));
const builder = createCardBuilder({
  validate: canon.validateCardStructure,
  validateDataModel: canon.validateDataModel,
  limits: canon.LIMITS,
  catalogue: `${canon.CATALOGUE_ID}@${canon.CATALOGUE_VERSION}`,
});

type Data = Record<string, any>;
const cases: Array<{ id: string; before?: string; after?: string; record?: unknown; errors?: unknown }> = [];

function fill(id: string, name: string, args: Data, before: string, after: string) {
  const filled = fillRecipe(getRecipe(name), { recipe: name, ...args });
  if (!filled.ok) {
    cases.push({ id, errors: filled.errors });
    return;
  }
  const built = builder.build(filled.show, { sessionKey: "gallery" }, { uiId: `ui_${id.replace(/[^a-z0-9]/g, "")}`.slice(0, 23), at: "2026-10-11T00:00:00Z" });
  cases.push(built.ok ? { id, before, after, record: built.record } : { id, errors: built.errors });
}

const without = (data: Data, ...keys: string[]) => Object.fromEntries(Object.entries(data).filter(([key]) => !keys.includes(key)));

const method = { ...getRecipe("method-card").data, image: "https://images.example.com/demo/burnt-honey-tart.png", alt: "A burnt honey tart" } as Data;
fill("heads-method-full", "method-card", { title: "Cardamom buns", data: method }, "The buns, step by step.", "Every list given: both headings.");
fill(
  "heads-method-no-ingredients",
  "method-card",
  {
    title: "Proving dough in a cold oven",
    data: {
      ...without(method, "ingredients"),
      facts: [
        { label: "Time", value: "1 h 30 min" },
        { label: "Oven", value: "Off, light on" },
      ],
    },
  },
  "A how-to with no ingredients of its own.",
  "No Ingredients heading over nothing.",
);

const one = { ...getRecipe("one-thing").data, image: "https://images.example.com/demo/arden-hybrid.png" } as Data;
fill("heads-one-full", "one-thing", { title: "Arden Hybrid", data: one }, "The Arden, everything I found.", "Every list given: all four headings.");
fill("heads-one-no-cons-sources", "one-thing", { title: "Arden Hybrid", data: without(one, "cons", "sources") }, "No cons were found, and no sources kept.", "No Cons and no Sources over nothing.");
fill("heads-one-to-read-no-offers", "one-thing", { title: "Arden Hybrid", finalActions: [], data: without(one, "rows") }, "Not on sale yet, so nowhere to buy it.", "No Where to buy over nothing.");

const menu = getRecipe("sections").data as Data;
const sections = (menu.sections as Data[]).map((section) => ({
  ...section,
  items: (section.items as Data[]).map((item) => ({ ...item, image: `https://images.example.com/demo/${String(item.alt ?? item.title).toLowerCase().replace(/[^a-z]+/g, "-").replace(/^-|-$/g, "")}.png` })),
}));
fill(
  "heads-sections-empty-section",
  "sections",
  { title: "Ember & Rye · Dinner", data: { ...menu, sections: [sections[0], { name: "Specials", items: [] }, ...sections.slice(1)] } },
  "Tonight's menu; the specials are not up yet.",
  "No Specials heading over nothing.",
);

const slots = getRecipe("time-slots").data as Data;
const [week] = slots.weeks as Data[];
fill(
  "heads-time-slots-empty-day",
  "time-slots",
  { title: "Swimming lessons", data: { weeks: [{ ...week, days: [...(week.days as Data[]), { name: "Sat 18 Oct", entries: [] }] }] } },
  "This week's lessons; Saturday is full.",
  "No Saturday heading over nothing.",
);

const out = path.resolve(process.argv[2] ?? path.join(root, "ui/dev-cards/section-headings-cases.json"));
fs.writeFileSync(out, `${JSON.stringify(cases, null, 1)}\n`);
console.log(`wrote ${cases.length} cases to ${out}`, cases.filter((c) => c.errors).map((c) => `${c.id}: ${JSON.stringify(c.errors)}`));
