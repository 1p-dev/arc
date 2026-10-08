/**
 * The recipe cases: every recipe under runtime/assets/ui-cards/recipes built
 * into the card record `ui_show` would store for it (its title, summary,
 * components, data and final actions through the runtime's own build, the
 * canon validating and normalising), with no template behind it, for
 * `gallery-recipes.html`. The reply lines around each card are the v3 demo's
 * for the same section (planning/ui-cards/demo/easy-cards-v2.html), so a card
 * can be set beside its demo section. Nothing here ships.
 *
 *   cd runtime && node --import tsx ../ui/dev-cards/make-recipe-cases.mts
 *   cd ui && VITE_NO_HTTPS=1 npx vite --port 3293 --strictPort --host 127.0.0.1
 *   open http://127.0.0.1:3293/dev-cards/gallery-recipes.html
 *
 * `--extra <file.json>` appends reference cases (`[{ id, record }]`, a card
 * record as `ui.cards.get` returned it), drawn by the same mount.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const load = (file: string) => import(pathToFileURL(path.join(root, file)).href);
const canon = await load("runtime/src/canon/a2ui-chat-catalogue.mjs");
const { createCardBuilder } = await load("runtime/src/ui-cards/build.ts");
const dir = path.join(root, "runtime/assets/ui-cards/recipes");

/** The demo's agent lines before and after the card, by recipe. */
const REPLY: Record<string, [string, string]> = {
  accommodation: ["Five different ways to stay in Gozo, each with room for three.", "Dar ta’ Betta is my pick for three; The Duke is easiest without a car."],
  places: ["Three good options with a table tonight. Tap one for details.", "All three can take four at 19:30; Ember & Rye is the shortest walk."],
  question: ["Which plan should I put it on?", "Pro has staging, which you'll want for the redesign."],
  form: ["I need the account details and two keys. The keys go straight into Easy Vault.", "Once it's connected I'll check the webhook with a test event."],
  results: ["Google's top hits are below.", "Want me to compare prices across them?"],
  deck: ["Google's top hits are below. Tap the stack to see them all.", "Want me to compare prices across them?"],
  menu: ["Tonight's menu, with the vegetarian and gluten-free dishes marked.", "The lamb shoulder is the one people come back for."],
  compare: ["Side by side. Best in each row is in green.", "The Arden is the all-rounder; the Vela if you want speed."],
  flights: ["Cheapest is the one-stop; the direct morning flight is the quickest.", "Prices change quickly; I'll hold off booking until you pick."],
  stays: ["Two well-rated options near the old town. The total is for all three nights.", "Both are a short walk from the station; the Lindenhof is on the quieter street."],
  schedule: ["Next week's ideas are ready.", "Approve and I'll write the posts."],
  "plan-review": ["Next week's ideas are ready. The week cards switch instantly; all three weeks came with the card.", "Approve and I'll write the posts."],
  status: ["On it. This card updates as I go; you can keep chatting.", "I'll tell you when the links are checked."],
};

const builder = createCardBuilder({
  validate: canon.validateCardStructure,
  validateDataModel: canon.validateDataModel,
  expand: () => ({ ok: false, errors: [{ path: "/template", message: "recipes are sent as components" }] }),
  limits: canon.LIMITS,
  catalogue: `${canon.CATALOGUE_ID}@${canon.CATALOGUE_VERSION}`,
});

const names = fs
  .readdirSync(dir)
  .filter((file) => file.endsWith(".json"))
  .map((file) => file.replace(/\.json$/, ""))
  .sort();
const cases = names.map((name) => {
  const recipe = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), "utf8"));
  const [before, after] = REPLY[name] ?? ["Here is what I found.", "Want me to look into any of these?"];
  const built = builder.build(
    {
      title: recipe.title,
      ...(recipe.summary ? { summary: recipe.summary } : {}),
      components: recipe.components,
      ...(recipe.data ? { data: recipe.data } : {}),
      ...(recipe.finalActions ? { finalActions: recipe.finalActions } : {}),
    },
    { sessionKey: "gallery" },
    { uiId: `ui_${name.replace(/[^a-z0-9]/g, "")}`, at: "2026-10-09T00:00:00Z" },
  );
  return built.ok ? { id: name, before, after, record: built.record } : { id: name, errors: built.errors };
});
const extraAt = process.argv.indexOf("--extra");
if (extraAt > 0) cases.push(...(JSON.parse(fs.readFileSync(process.argv[extraAt + 1], "utf8")) as typeof cases));
const out = path.join(root, "ui/dev-cards/recipe-cases.json");
fs.writeFileSync(out, `${JSON.stringify(cases, null, 1)}\n`);
console.log(`wrote ${cases.length} cases to ${out}`, cases.filter((c) => "errors" in c).map((c) => `${c.id}: ${JSON.stringify(c.errors)}`));
