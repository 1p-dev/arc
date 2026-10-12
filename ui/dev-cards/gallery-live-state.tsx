/**
 * The live-state gallery (planning/ui-cards/live-check-2026-10-12.md, lane cards-live-state): the look of the state
 * faults the live check on mai found, drawn through the real `UiSurface` as the chat draws a card.
 *
 * - `deck-mid`: the operator's honeybee deck (the `flip-cards` recipe), five cards marked. The shooter opens the fan
 *   on card 6 and shoots its bar, where a phone hid the Knew and Not yet counts (fault 11), and marks a card from the
 *   keyboard to read where focus lands (fault 6).
 * - `rows-sending` and `rows-answered`: four kettles, a Shortlist button on each row with the row's name as its
 *   context; Smeg's pressed, on its way and then answered. Every row's button spun and then showed Done (fault 2).
 *
 * `?theme=dark`, `?only=<section>,<section>`. Built with `vite.gallery.config.ts` (GALLERY=gallery-live-state) and
 * served by `vite preview`. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { validateCardStructure } from "@canon/a2ui-chat-catalogue.mjs";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface from "../src/components/ui-cards/UiSurface";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";
import { CardHead } from "../src/components/ui-cards/chat/CardHead";
import { cardFrame } from "../src/components/ui-cards/chat/frame";
import { cardHead, withHeadLine } from "../src/components/ui-cards/chat/head";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";
import FLASHCARDS from "../../runtime/assets/ui-cards/recipes/flip-cards.json";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

const recipe = FLASHCARDS as { title: string; components: unknown[]; finalActions: string[] };

const HONEYBEES = [
  ["waggle", "What dance does a forager perform to tell her sisters the direction and distance of food more than 100 metres away?", "The waggle dance"],
  ["round", "Which dance tells the colony that food is close to the hive, without giving its direction?", "The round dance"],
  ["queen-eggs", "How many eggs can a healthy queen lay in a single day at the height of the season?", "Up to about 2,000"],
  ["drones", "What is the only job of the drones, the colony's male bees?", "Mating with a young queen from another colony"],
  ["royal-jelly", "What do nurse bees feed a larva so that it develops into a queen instead of a worker?", "Royal jelly"],
  ["propolis", "What is the resinous substance bees collect from tree buds to seal small gaps in the hive?", "Propolis"],
  ["lifespan", "How long does a worker bee usually live during the busy summer months?", "About five to six weeks"],
  ["flowers", "Roughly how many flowers must the foragers visit to make a single pound of honey?", "About two million"],
  ["hexagons", "Why do honeybees build the cells of their comb as hexagons?", "Hexagons tile with no gaps"],
  ["swarm", "What happens when a colony swarms in late spring?", "The old queen leaves with about half the workers"],
  ["sun", "What does a forager use as her point of reference when she gives a direction?", "The position of the sun"],
  ["wax", "Which glands on a worker's body produce the wax the colony builds its comb from?", "Four pairs of wax glands"],
].map(([value, front, back]) => ({ value, front, back, example: "" }));
const MARKS = { waggle: "knew", round: "not-yet", "queen-eggs": "knew", drones: "knew", "royal-jelly": "not-yet" };

const ROWS: unknown[] = [
  { id: "root", component: "Column", children: { componentId: "row", path: "/products" } },
  { id: "row", component: "Row", children: ["name", "price", "pick"] },
  { id: "name", component: "Text", text: { path: "name" } },
  { id: "price", component: "Text", text: { path: "price" } },
  { id: "pick", component: "Button", label: "Shortlist", action: { event: { name: "shortlist", context: { product: { path: "name" } } } } },
];
const KETTLES = {
  products: [
    { name: "Kestrel 1.7 l", price: "£39" },
    { name: "Smeg KLF03", price: "£149" },
    { name: "Bosch TWK3P420", price: "£45" },
    { name: "Dualit Classic", price: "£99" },
  ],
};

type Case = {
  id: string;
  note: string;
  title: string;
  summary?: string;
  components: unknown[];
  data: Record<string, unknown>;
  finalActions: string[];
  state?: CardRecord["state"];
  surface?: { answered?: string; sending?: string; pressContext?: Record<string, unknown> };
};

const CASES: Case[] = [
  { id: "deck-mid", note: "five of twelve marked, two not yet: the fan opens on card 6", title: "Honeybees", summary: "12 cards · turn each over, then mark it", components: recipe.components, data: { topic: "Honeybees", cards: HONEYBEES, marks: MARKS }, finalActions: recipe.finalActions },
  { id: "rows-sending", note: "Smeg's Shortlist pressed, its answer on its way", title: "Four kettles", components: ROWS, data: KETTLES, finalActions: ["shortlist"], state: "pending", surface: { sending: "shortlist", pressContext: { product: "Smeg KLF03" } } },
  { id: "rows-answered", note: "answered by Smeg's Shortlist", title: "Four kettles", components: ROWS, data: KETTLES, finalActions: ["shortlist"], state: "answered", surface: { answered: "shortlist", pressContext: { product: "Smeg KLF03" } } },
];

function recordOf(c: Case, serial: number): { record?: CardRecord; errors?: unknown } {
  const { marks, ...given } = c.data;
  const stored = validateCardStructure({ components: c.components, data: given });
  if (!stored.ok) return { errors: stored.errors };
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_livestategallerycas${String.fromCharCode(96 + serial)}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: c.title,
      ...(c.summary ? { summary: c.summary } : {}),
      spec: stored.card as unknown as CardSpec,
      data: { ...given, ...(marks !== undefined ? { marks } : {}) },
      finalActions: c.finalActions,
      wait: true,
      round: 1,
      revision: 1,
      state: c.state ?? "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-12T00:00:00.000Z",
      updatedAt: "2026-10-12T00:00:00.000Z",
      answeredEntryId: c.state === "answered" ? "entry-1" : null,
    } as CardRecord,
  };
}

const BUILT = CASES.map((c, i) => ({ c, ...recordOf(c, i + 1) }));

function Gallery() {
  const cases = BUILT.filter(({ c }) => !only || only.includes(c.id));
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, []);
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Live state gallery · {theme}</h1>
      </div>
      {cases.map(({ c, record, errors }) => {
        if (!record) {
          return (
            <pre key={c.id} className="g-log" role="alert">
              {JSON.stringify(errors, null, 1)}
            </pre>
          );
        }
        const head = cardHead(record);
        const frame = cardFrame(record);
        const settled = record.state !== "open";
        return (
          <section key={c.id} className="g-section g-chat" data-section={c.id}>
            <p className="g-label">
              {c.id}
              <small>{c.note}</small>
            </p>
            <div className="text-foreground text-base" data-reply>
              <div data-ui-cards="mount" data-ui-id={record.uiId} data-state={record.state} data-frame={frame} className={frame === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}>
                {head ? <CardHead head={head} /> : null}
                <UiSurface card={withHeadLine(record)} onAction={() => {}} readOnly={settled} density="comfortable" live {...(c.surface ?? {})} />
              </div>
            </div>
          </section>
        );
      })}
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
