/**
 * The compare-rows gallery: the compare recipe whose table rows come from the data (a row per item of `/rows`, lane
 * cards-compare-rows), drawn as the chat draws a card, in the mount (`ui-card uc-mount`) through the real `UiSurface`,
 * the engine, the binding and the registry, with the record's head over it (chat/CardHead.tsx) and between two lines
 * of a mock reply. Every card is first stored as `ui_show` would store it: through the canon's own
 * `validateCardStructure` (`@canon`), so a refused card shows its errors here instead of drawing.
 *
 * - `demo`: the recipe filled with the demo's own compare (planning/ui-cards/demo/player-one-cards-v2.html, section 6: the
 *   three cars, five rows, the best of each in green), the pair the shooter measures against the demo.
 * - `before`: the compare recipe as `main` shipped it before this lane (five rows written as fixed components), with
 *   the same cars, when the shooter hands it in as `window.__COMPARE_MAIN`; its pixels are set against `demo`'s.
 * - `eight`: the recipe as it ships, its sample: three laptops, eight specs.
 * - `three`: the same three laptops with three of their specs.
 * - `eight-answered`: the eight answered with the Corvo: its button Done, the others gone.
 *
 * `?theme=dark`, `?only=<case>,<case>`. Served by `vite` from `ui/` at `/dev-cards/gallery-compare-rows.html`;
 * `gallery-compare-rows.shoot.mjs` shoots it beside the demo and measures both. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { validateCardStructure } from "@canon/a2ui-chat-catalogue.mjs";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface, { type UiPress } from "../src/components/ui-cards/UiSurface";
import AnsweredTag from "../src/components/ui-cards/components/AnsweredTag";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";
import { CardHead } from "../src/components/ui-cards/chat/CardHead";
import { cardFrame } from "../src/components/ui-cards/chat/frame";
import { cardHead } from "../src/components/ui-cards/chat/head";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";
import COMPARE from "../../runtime/assets/ui-cards/recipes/spec-table.json";

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

type Recipe = { title: string; summary?: string; components: unknown[]; data?: Record<string, unknown>; finalActions?: string[] };

type Case = {
  id: string;
  note: string;
  title: string;
  summary?: string;
  before: string;
  after: string;
  components: unknown[];
  data?: Record<string, unknown>;
  finalActions?: string[];
  /** The action that settled the card: drawn answered, its tag in the head, as the chat draws it. */
  answered?: string;
};

const recipe = COMPARE as Recipe;
const sample = recipe.data as { products: unknown[]; rows: Array<{ label: string; cells: unknown[] }>; verdict: string };

/** The demo's compare (section 6): its cars, its rows and the best of each, as the recipe's data. */
const CAR = "https://upload.wikimedia.org/wikipedia/commons/thumb/";
const DEMO_DATA = {
  products: [
    { value: "kestrel", title: "Kestrel EV", picture: `${CAR}7/7c/Volkswagen_ID.3_Neo_IMG_7255.jpg/960px-Volkswagen_ID.3_Neo_IMG_7255.jpg`, alt: "Kestrel EV", href: "https://www.kestrelcars.co.uk/kestrel-ev" },
    {
      value: "arden",
      title: "Arden Hybrid",
      picture: `${CAR}e/ed/2021_Volvo_V60_Polestar_Engineered_T8_Recharge_AWD_Auto.jpg/960px-2021_Volvo_V60_Polestar_Engineered_T8_Recharge_AWD_Auto.jpg`,
      alt: "Arden Hybrid",
      href: "https://www.arden-cars.co.uk/arden-hybrid",
    },
    {
      value: "vela",
      title: "Vela Sport",
      picture: `${CAR}f/f9/2018_Alpine_A110_Premiere_Edition_Auto_%2831415%29.jpg/960px-2018_Alpine_A110_Premiere_Edition_Auto_%2831415%29.jpg`,
      alt: "Vela Sport",
      href: "https://www.vela-auto.com/uk/vela-sport",
    },
  ],
  rows: [
    { label: "Price", cells: [{ value: "£31,400" }, { best: "£28,950" }, { value: "£36,200" }] },
    { label: "Range", cells: [{ value: "312 mi" }, { best: "640 mi" }, { value: "280 mi" }] },
    { label: "0 to 62 mph", cells: [{ value: "6.9 s" }, { value: "8.4 s" }, { best: "5.2 s" }] },
    { label: "Boot", cells: [{ value: "470 L" }, { best: "510 L" }, { value: "395 L" }] },
    { label: "Battery warranty", cells: [{ best: "8 yrs" }, { value: "5 yrs" }, { value: "4 yrs" }] },
  ],
  verdict: "**Verdict:** the Arden Hybrid wins on price, range and boot. Pick the Kestrel if you mostly drive in town.",
};
const DEMO_HEAD = { title: "Your shortlist", summary: "Prices are on-the-road, from the makers' sites today" };
const DEMO_LINES = { before: "Side by side. Best in each row is in green.", after: "The Arden is the all-rounder; the Vela if you want speed." };
const LAPTOP_LINES = { before: "Side by side, every spec you gave me. Best in each row is in green.", after: "For travel the Corvo; for the longest day on one charge, the Fenwick." };

/** The recipe as main shipped it, handed in by the shooter so a before and after can be set side by side. */
const MAIN = (window as unknown as { __COMPARE_MAIN?: Recipe }).__COMPARE_MAIN;

const CASES: Case[] = [
  {
    id: "demo",
    note: "the recipe filled with the demo's compare: three cars, five rows, the best of each in green",
    ...DEMO_HEAD,
    ...DEMO_LINES,
    components: recipe.components,
    data: DEMO_DATA,
    finalActions: recipe.finalActions,
  },
  ...(MAIN
    ? [
        {
          id: "before",
          note: "the compare recipe as main shipped it: five rows written as fixed components",
          ...DEMO_HEAD,
          ...DEMO_LINES,
          components: MAIN.components,
          data: MAIN.data,
          finalActions: MAIN.finalActions,
        },
      ]
    : []),
  {
    id: "eight",
    note: "the recipe as it ships: three laptops, eight specs, a row each",
    title: recipe.title,
    summary: recipe.summary,
    ...LAPTOP_LINES,
    components: recipe.components,
    data: sample,
    finalActions: recipe.finalActions,
  },
  {
    id: "three",
    note: "the same laptops with three of their specs: three rows",
    title: recipe.title,
    summary: recipe.summary,
    ...LAPTOP_LINES,
    components: recipe.components,
    data: { ...sample, rows: sample.rows.filter((row) => ["Price", "Weight", "Battery"].includes(row.label)) },
    finalActions: recipe.finalActions,
  },
  {
    id: "eight-answered",
    note: "the eight answered with the Corvo: its button Done, the others gone",
    title: recipe.title,
    summary: recipe.summary,
    ...LAPTOP_LINES,
    components: recipe.components,
    data: { ...sample, selection: "corvo" },
    finalActions: recipe.finalActions,
    answered: "choose",
  },
];

function recordOf(c: Case, serial: number): { record?: CardRecord; errors?: unknown } {
  const stored = validateCardStructure({ components: c.components, data: c.data ?? {} });
  if (!stored.ok) return { errors: stored.errors };
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_comparerows${String(serial).padStart(6, "0")}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: c.title,
      summary: c.summary,
      spec: stored.card as unknown as CardSpec,
      data: c.data ?? {},
      finalActions: c.finalActions ?? [],
      wait: (c.finalActions ?? []).length > 0,
      round: 1,
      revision: 1,
      state: c.answered ? "answered" : "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-09T00:00:00.000Z",
      updatedAt: "2026-10-09T00:00:00.000Z",
      answeredEntryId: c.answered ? "entry-1" : null,
    } as CardRecord,
  };
}

/** Each case stored once, as `ui_show` would store it. */
const BUILT = CASES.map((c, index) => ({ c, ...recordOf(c, index + 1) }));

function Mount({ c, record }: { c: Case; record: CardRecord }) {
  const [log, setLog] = useState<string[]>([]);
  const onAction = (press: UiPress) => setLog((lines) => [...lines, JSON.stringify({ name: press.name, values: press.values })].slice(-3));
  const framing = cardFrame(record);
  const head = cardHead(record);
  return (
    <>
      <div className="text-foreground text-base" data-reply>
        <div className={PROSE}>
          <p>{c.before}</p>
        </div>
        <div
          data-ui-cards="mount"
          data-ui-id={record.uiId}
          data-state={record.state}
          data-tag={c.answered ? "answered" : undefined}
          data-frame={framing}
          className={framing === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}
        >
          {head ? <CardHead head={head} /> : null}
          <UiSurface card={record} onAction={onAction} readOnly={false} density="comfortable" answered={c.answered} live />
          {c.answered ? <AnsweredTag id="answered" text="Answered" reopenable onAction={() => {}} readOnly={false} density="comfortable" live /> : null}
        </div>
        <div className={PROSE}>
          <p>{c.after}</p>
        </div>
      </div>
      {log.length ? <pre className="g-log text-muted-foreground" data-log>{log.join("\n")}</pre> : null}
    </>
  );
}

function Gallery() {
  const cases = BUILT.filter(({ c }) => !only || only.includes(c.id));
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, []);
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Compare rows gallery · {theme}</h1>
      </div>
      {cases.map(({ c, record, errors }) => (
        <section key={c.id} className="g-section g-chat" data-section={c.id}>
          <p className="g-label">
            {c.id}
            <small>{c.note}</small>
          </p>
          {record ? <Mount c={c} record={record} /> : <pre className="g-log" role="alert">{JSON.stringify(errors, null, 1)}</pre>}
        </section>
      ))}
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
