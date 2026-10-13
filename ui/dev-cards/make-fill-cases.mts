/**
 * Recipes filled as the agents of steering round 24 filled them (lane cards-recipe-fixes), through `ui_show`'s own
 * fill and build, for `make-recipe-cases.mts --extra`: time-slots as one week to read, sections as a changelog with
 * no prices or pictures, progress as a live job beside the recipe's own snapshot, and the tiles and rows used for the
 * kind they were not drawn for, their links with no words of their own; then the Table's and the Chart's recipes filled
 * for other kinds (lane cards-table-recipes). Ids start `fill-`. Nothing here ships.
 *
 *   cd runtime && node --import tsx ../ui/dev-cards/make-fill-cases.mts <out.json>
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

// A school week to read: one week, so one tile, and nothing to answer.
fill(
  "fill-time-slots-week",
  "time-slots",
  {
    title: "Ella's school week",
    summary: "Year 5 · Oak class",
    finalActions: [],
    data: {
      weeks: [
        {
          name: "This week · Oct 13 to 17",
          badge: { label: "Week B", tone: "info" },
          days: [
            { name: "Mon 13 Oct", entries: [{ value: "mon-1", title: "Maths", meta: "09:00 to 10:00", description: "Fractions, Mr Hale." }, { value: "mon-2", title: "Swimming", meta: "13:30 to 14:30", description: "Bring a towel and goggles.", badge: "Kit", tone: "warning" }] },
            { name: "Tue 14 Oct", entries: [{ value: "tue-1", title: "Science", meta: "09:00 to 10:30", description: "Forces and magnets." }] },
            { name: "Fri 17 Oct", entries: [{ value: "fri-1", title: "Harvest assembly", meta: "14:00 to 14:45", description: "Parents welcome in the hall.", badge: "Visitors", tone: "success" }] },
          ],
        },
      ],
    },
  },
  "Here is Ella's week.",
  "Swimming is on Monday, so the kit goes in on Sunday night.",
);

// A changelog: rows under headings with no prices, pictures or marks.
fill(
  "fill-sections-changelog",
  "sections",
  {
    title: "What's new in Inkwell",
    finalActions: [],
    data: {
      sections: [
        { name: "2.4 · 8 Oct", items: [{ title: "Added", description: "Dark mode for the reader; export to EPUB." }, { title: "Fixed", description: "Sync no longer duplicates highlights." }] },
        { name: "2.3 · 24 Sep", items: [{ title: "Changed", description: "Faster search across large libraries." }] },
        { name: "2.2 · 2 Sep", items: [{ title: "Added", description: "Collections can be shared by link." }, { title: "Fixed", description: "Covers load on slow connections." }] },
      ],
      href: "https://example.com/inkwell/changelog",
      link: "The full changelog",
    },
  },
  "Three releases since you last looked.",
  "Dark mode is the big one.",
);

// A job the agent runs: the pill busy and the phase spinning, as the demo's status card.
const progress = getRecipe("progress");
const { asOf: _asOf, ...live } = progress.data as Data;
fill(
  "fill-progress-live",
  "progress",
  { title: "Site move", data: { ...live, description: "About 4 min left", state: { label: "Running", tone: "info", busy: true }, current: 2, progress: 0.6 } },
  "On it. This card updates as I go; you can keep chatting.",
  "I'll tell you when the links are checked.",
);

// Restaurants in the tiles drawn for stays, and hotels in the rows drawn for restaurants: no words for their links.
const tiles = getRecipe("picture-tiles");
fill(
  "fill-picture-tiles-dinner",
  "picture-tiles",
  {
    title: "Dinner near Marienplatz",
    finalActions: [],
    data: {
      stays: (tiles.data.stays as Data[]).map((stay, index) => ({
        value: stay.value,
        title: ["Ember & Rye", "Luca"][index] ?? stay.title,
        image: stay.image,
        alt: stay.alt,
        area: "Modern European · 0.4 mi",
        rating: stay.rating,
        href: "https://example.com/dinner",
      })),
    },
  },
  "Two well-rated places for dinner near Marienplatz.",
  "Ember & Rye has a table at 19:30.",
);
const rows = getRecipe("rows-that-open");
fill(
  "fill-rows-that-open-hotels",
  "rows-that-open",
  {
    title: "Where to stay in Munich",
    data: {
      rows: (rows.data.rows as Data[]).map((row, index) => ({
        value: row.value,
        title: ["The Lindenhof", "Hotel Isarblick", "Kronprinz"][index] ?? row.title,
        image: row.image,
        alt: row.alt,
        meta: "Hotel ·",
        rating: row.rating,
        reviews: row.reviews,
        distance: row.distance,
        href: "https://example.com/hotel",
        hours: "Check-in from 15:00",
        map: row.map,
      })),
    },
  },
  "Three hotels near the station. Tap one for details.",
  "The Lindenhof is on the quietest street.",
);

// The Table's and the Chart's recipes filled for other kinds (lane cards-table-recipes): a short league with its own
// pill and no caption, a poll whose long labels lay its bars along rows, and one line with no second series, so no
// legend, under finalActions: [] as a display.
fill(
  "fill-table-rows-five-a-side",
  "table-rows",
  {
    title: "Five-a-side, Thursday league",
    summary: "After 10 games · the top one goes up",
    finalActions: [],
    data: {
      rows: [
        ["Late Tackles", 8, 1, 1, "+21", 25],
        ["Back of the Net", 6, 2, 2, "+9", 20],
        ["Nutmeg United", 5, 1, 4, "+3", 16],
        ["Offside Trap", 4, 1, 5, "-4", 13],
        ["Sunday Legs", 3, 0, 7, "-11", 9],
        ["Real Ale Madrid", 1, 1, 8, "-18", 4],
      ].map(([team, won, drawn, lost, gd, points], index) => ({ pos: index === 0 ? { value: 1, tone: "success" } : index + 1, team, played: 10, won, drawn, lost, gd, points })),
    },
  },
  "The table after Thursday:",
  "Late Tackles are five clear with two to play.",
);
fill(
  "fill-bar-chart-poll",
  "bar-chart",
  {
    title: "Where for Friday's lunch",
    summary: "15 of 18 voted",
    finalActions: [],
    data: {
      points: [
        { label: "Thai place on Merchant Street", value: 7 },
        { label: "Pizza by the harbour", value: 5 },
        { label: "Sushi bar in the square", value: 2 },
        { label: "Bring something from home", value: 1 },
      ],
      unit: "votes",
      highlight: "Thai place on Merchant Street",
    },
  },
  "The votes so far:",
  "The Thai place is ahead by two; voting closes at noon.",
);
fill(
  "fill-line-chart-one-line",
  "line-chart",
  {
    title: "Flat white at the corner café",
    summary: "Eight weeks of the price you paid",
    finalActions: [],
    data: {
      points: [3.2, 3.2, 3.3, 3.3, 3.35, 3.4, 3.4, 3.5].map((value, index) => ({ label: `W${index + 1}`, value })),
      unit: "£",
      highlight: "W5",
      caption: "From your card payments there",
    },
  },
  "It has crept up:",
  "Up 30p in eight weeks, most of it since week 4.",
);

const out = path.resolve(process.argv[2] ?? path.join(root, "ui/dev-cards/fill-cases.json"));
fs.writeFileSync(out, `${JSON.stringify(cases, null, 1)}\n`);
console.log(`wrote ${cases.length} cases to ${out}`, cases.filter((c) => c.errors).map((c) => `${c.id}: ${JSON.stringify(c.errors)}`));
