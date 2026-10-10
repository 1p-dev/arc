/**
 * Rows with no picture (lane cards-steering-fixes, ruling 73: a placeholder box is a miss): the recipes whose items
 * carry a picture, filled with their own sample data and some pictures taken out, built into the card records
 * `ui_show` would store, for `make-recipe-cases.mts --extra`. Ids end in `-nopic`; `places-none` has no picture at
 * all (Opus's researched dinner, steering rounds 14 to 19), `choice-rows-nopic` is ChoiceCards' own rows. Nothing
 * here ships.
 *
 *   cd runtime && node --import tsx ../ui/dev-cards/make-nopicture-cases.mts <out.json>
 *   cd runtime && node --import tsx ../ui/dev-cards/make-recipe-cases.mts --extra <out.json>
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const load = (file: string) => import(pathToFileURL(path.join(root, file)).href);
const canon = await load("runtime/src/canon/a2ui-chat-catalogue.mjs");
const { createCardBuilder } = await load("runtime/src/ui-cards/build.ts");
const builder = createCardBuilder({
  validate: canon.validateCardStructure,
  validateDataModel: canon.validateDataModel,
  limits: canon.LIMITS,
  catalogue: `${canon.CATALOGUE_ID}@${canon.CATALOGUE_VERSION}`,
});

type Data = Record<string, any>;
const recipe = (name: string) => JSON.parse(fs.readFileSync(path.join(root, "runtime/assets/ui-cards/recipes", `${name}.json`), "utf8"));
/** The item with its picture (and the picture's words) taken out. */
const bare = (item: Data) => {
  const { image: _image, alt: _alt, images: _images, ...rest } = item;
  return rest;
};

/** Which items lose their picture, per recipe: the path to the list and the indexes. */
const CASES: Array<{ id: string; name: string; strip: (data: Data) => Data }> = [
  { id: "places-nopic", name: "rows-that-open", strip: (d) => ({ ...d, rows: d.rows.map((r: Data, i: number) => (i === 0 ? r : bare(r))) }) },
  { id: "places-none", name: "rows-that-open", strip: (d) => ({ ...d, rows: d.rows.map(bare) }) },
  {
    id: "menu-nopic",
    name: "sections",
    strip: (d) => ({ ...d, sections: d.sections.map((s: Data, si: number) => (si === 0 ? { ...s, items: s.items.map((it: Data, i: number) => (i === 1 ? bare(it) : it)) } : s)) }),
  },
  { id: "stays-nopic", name: "picture-tiles", strip: (d) => ({ ...d, stays: d.stays.map((s: Data, i: number) => (i === 1 ? bare(s) : s)) }) },
  { id: "accommodation-nopic", name: "tabbed-detail", strip: (d) => ({ ...d, stays: d.stays.map((s: Data, i: number) => (i === 0 ? bare(s) : s)) }) },
  { id: "results-nopic", name: "linked-rows", strip: (d) => ({ ...d, results: d.results.map((r: Data, i: number) => (i === 1 ? bare(r) : r)) }) },
  { id: "products-nopic", name: "product-tiles", strip: (d) => ({ ...d, products: d.products.map((p: Data, i: number) => (i === 1 ? bare(p) : p)) }) },
];

const cases: Array<{ id: string; record?: unknown; errors?: unknown }> = CASES.map(({ id, name, strip }) => {
  const r = recipe(name);
  const built = builder.build(
    { title: r.title, ...(r.summary ? { summary: r.summary } : {}), components: r.components, data: strip(r.data), ...(r.finalActions ? { finalActions: r.finalActions } : {}) },
    { sessionKey: "gallery" },
    { uiId: `ui_${id.replace(/[^a-z0-9]/g, "")}`, at: "2026-10-10T00:00:00Z" },
  );
  return built.ok ? { id, record: built.record } : { id, errors: built.errors };
});

// ChoiceCards' own rows (no row template): a picture on the first option only.
const pictured = recipe("rows-that-open").data.rows[0];
const choice = builder.build(
  {
    title: "Where to stay",
    components: [
      { id: "root", component: "Column", children: ["stay"] },
      {
        id: "stay",
        component: "ChoiceCards",
        label: "Stay",
        columns: 1,
        value: { path: "/selection" },
        variant: "mutuallyExclusive",
        options: [
          { value: "lindenhof", title: "The Lindenhof", image: pictured.image, alt: "A bright room", price: "£612", meta: "Altstadt · 4.6 ★", badge: "Free cancellation", tone: "success" },
          { value: "isarblick", title: "Hotel Isarblick", price: "£489", meta: "By the river · 4.3 ★", description: "Quiet rooms over the Isar, ten minutes to the old town." },
          { value: "kronprinz", title: "Kronprinz", price: "£455", meta: "Station · 4.1 ★" },
        ],
        action: { event: { name: "choose" } },
        chooseLabel: "Book",
      },
    ],
    data: {},
    finalActions: ["choose"],
  },
  { sessionKey: "gallery" },
  { uiId: "ui_choicerowsnopic", at: "2026-10-10T00:00:00Z" },
);
cases.push(choice.ok ? { id: "choice-rows-nopic", record: choice.record } : { id: "choice-rows-nopic", errors: choice.errors });

const out = path.resolve(process.argv[2] ?? path.join(root, "ui/dev-cards/nopicture-cases.json"));
fs.writeFileSync(out, `${JSON.stringify(cases, null, 1)}\n`);
console.log(`wrote ${cases.length} cases to ${out}`, cases.filter((c) => c.errors).map((c) => `${c.id}: ${JSON.stringify(c.errors)}`));
