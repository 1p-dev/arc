/**
 * Rows with and without something behind their disclosure or detail (DECISIONS 79, lane cards-row-details), through
 * `ui_show`'s own fill and build, for `make-recipe-cases.mts --extra`: route-rows with two fares that carry rules and
 * one that carries none, the same with labels of the agent's own, and rows-that-open with a picked row that has its
 * hours and links and a picked row that has none. Ids start `rows-`. The pictures are the demo's, served locally by
 * the shot script. Nothing here ships.
 *
 *   cd runtime && node --import tsx ../ui/dev-cards/make-row-details-cases.mts <out.json>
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

/** A fill as `ui_show` makes it; `picked` sets the row a person has picked, as the card's own selection would. */
function fill(id: string, name: string, args: Data, before: string, after: string, picked?: string) {
  const filled = fillRecipe(getRecipe(name), { recipe: name, ...args });
  if (!filled.ok) {
    cases.push({ id, errors: filled.errors });
    return;
  }
  const built = builder.build(filled.show, { sessionKey: "gallery" }, { uiId: `ui_${id.replace(/[^a-z0-9]/g, "")}`.slice(0, 23), at: "2026-10-11T00:00:00Z" });
  if (built.ok && picked) {
    built.record.data.selection = picked;
  }
  cases.push(built.ok ? { id, before, after, record: built.record } : { id, errors: built.errors });
}

const routes = getRecipe("route-rows").data.flights as Data[];
/** The sample's fares as an agent sends them: no words for the disclosure, and the last fare with nothing to open. */
const fares = routes.map(({ detailsLabel: _label, ...fare }, index) => {
  if (index !== 2) {
    return fare;
  }
  const { rules: _rules, ...bare } = fare;
  return bare;
});
fill(
  "rows-route-rows-mixed",
  "route-rows",
  { title: "London → Munich · Fri 17 Oct", summary: "1 adult · economy", data: { flights: fares } },
  "Cheapest is the one-stop; the direct morning flight is the quickest.",
  "The evening flight's fare came with nothing more to say.",
);
fill(
  "rows-route-rows-labelled",
  "route-rows",
  {
    title: "London → Munich · Fri 17 Oct",
    summary: "1 adult · economy",
    data: {
      flights: fares.map((fare, index) =>
        index === 0
          ? { ...fare, detailsLabel: "Bags and changes" }
          : index === 1
            ? { ...fare, detailsLabel: "Before you book", rules: [{ label: "Connection", value: "1h 20m in Amsterdam, same terminal" }, { label: "Note", value: "Seats are assigned at check-in" }] }
            : fare,
      ),
    },
  },
  "Each fare says what is behind it.",
  "The evening flight's fare came with nothing more to say.",
);

const places = (getRecipe("rows-that-open").data.rows as Data[]).map((row, index) => ({
  ...row,
  image: `https://images.example.com/demo/${["food-at-ember-rye", "food-at-little-saffron", "food-at-harbour-noodle-bar"][index]}.png`,
}));
/** The rows with the second one bare: no hours, no menu, no map, no phone. */
const bare = places.map((row, index) => {
  if (index !== 1) {
    return row;
  }
  const { hours: _hours, menu: _menu, map: _map, phone: _phone, ...rest } = row;
  return rest;
});
fill(
  "rows-rows-that-open-full",
  "rows-that-open",
  { title: "Dinner near Borough", data: { rows: bare } },
  "Ember & Rye is picked: its hours and links open under it.",
  "Nothing changes for a row with something to open.",
  "ember",
);
fill(
  "rows-rows-that-open-bare",
  "rows-that-open",
  { title: "Dinner near Borough", data: { rows: bare } },
  "Little Saffron is picked: it has no hours or links to open.",
  "Nothing opens under it.",
  "saffron",
);

const out = path.resolve(process.argv[2] ?? path.join(root, "ui/dev-cards/row-details-cases.json"));
fs.writeFileSync(out, `${JSON.stringify(cases, null, 1)}\n`);
console.log(`wrote ${cases.length} cases to ${out}`, cases.filter((c) => c.errors).map((c) => `${c.id}: ${JSON.stringify(c.errors)}`));
