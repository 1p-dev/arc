/**
 * The canon-4b gallery: what lane cards-canon-4b added under DECISIONS 67, drawn as the chat draws a card, in the
 * mount (`ui-card uc-mount`, or the frame) through the real `UiSurface`, the engine, the binding and the registry,
 * with the record's head over it (chat/CardHead.tsx) and between two lines of a mock reply. Every card is the recipe
 * as it ships (runtime/assets/ui-cards/recipes), or a composed card, first stored as `ui_show` would store it: through
 * the canon's own `validateCardStructure` (`@canon`), so a refused card shows its errors here instead of drawing.
 *
 * - `flights`: the flights recipe, each row led by its carrier's Mark (the demo's `.airline`).
 * - `question`, `question-answered`: the question recipe, a one-tap question with no footer, open and answered.
 * - `compare`, `compare-answered`: the compare recipe, a Choose under each column of the table, open and answered.
 * - `places`, `places-open`: the places recipe, each row's detail (hours, Menu, Map, Call) unfolding when it is
 *   picked; the second drawn with Ember & Rye picked, as the shooter pairs it with the demo's opened row.
 * - `marks`: a Mark's states: every tone, initials, a code cut to three, a logo that loads, one that fails.
 *
 * `?theme=dark`, `?only=<section>,<section>`. Served by `vite` from `ui/` at `/dev-cards/gallery-canon-4b.html`;
 * `gallery-canon-4b.shoot.mjs` shoots it beside the demo and measures both. Pictures on images.example.com are the
 * parity lane's drawings of the demo's own, which the shooter serves. Nothing here ships.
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
import FLIGHTS from "../../runtime/assets/ui-cards/recipes/route-rows.json";
import QUESTION from "../../runtime/assets/ui-cards/recipes/one-tap.json";
import COMPARE from "../../runtime/assets/ui-cards/recipes/spec-table.json";
import PLACES from "../../runtime/assets/ui-cards/recipes/rows-that-open.json";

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

/** A recipe as an agent sends it unchanged, between the demo's reply lines for its section. */
const fromRecipe = (id: string, recipe: Recipe, note: string, before: string, after: string, extra: Partial<Case> = {}): Case => ({
  id,
  note,
  title: recipe.title,
  summary: recipe.summary,
  before,
  after,
  components: recipe.components,
  data: recipe.data,
  finalActions: recipe.finalActions,
  ...extra,
});

const mark = (id: string, props: Record<string, unknown>) => ({ id, component: "Mark", ...props });
const caption = (id: string, text: string) => ({ id, component: "Text", text, variant: "caption" });

const CASES: Case[] = [
  fromRecipe(
    "flights",
    FLIGHTS as Recipe,
    "the flights recipe, each row led by its carrier's mark",
    "Cheapest is the one-stop; the direct morning flight is the quickest.",
    "All three have seats today; prices move daily, so I'd book this week.",
  ),
  fromRecipe(
    "question",
    QUESTION as Recipe,
    "the question recipe: one tap answers, no footer",
    "Which plan should I put it on?",
    "Pro has staging, which you'll want for the redesign.",
  ),
  fromRecipe(
    "question-answered",
    QUESTION as Recipe,
    "the same question answered with Pro: the tag in the head, the pick ringed, the rest dimmed",
    "Which plan should I put it on?",
    "Pro has staging, which you'll want for the redesign.",
    { answered: "choose", data: { ...(QUESTION as Recipe).data, selection: "pro" } },
  ),
  fromRecipe(
    "compare",
    COMPARE as Recipe,
    "the compare recipe: a Choose under each column of the table",
    "Side by side. Best in each row is in green.",
    "The Arden is the all-rounder; the Vela if you want speed.",
  ),
  fromRecipe(
    "compare-answered",
    COMPARE as Recipe,
    "the same compare answered with the Arden: its button Done, the others gone",
    "Side by side. Best in each row is in green.",
    "The Arden is the all-rounder; the Vela if you want speed.",
    { answered: "choose", data: { ...(COMPARE as Recipe).data, selection: "arden" } },
  ),
  fromRecipe(
    "places",
    PLACES as Recipe,
    "the places recipe: picking a row opens its hours and its Menu, Map and Call",
    "Three good options with a table tonight. Tap one for details.",
    "All three can take four at 19:30; Ember & Rye is the shortest walk.",
  ),
  fromRecipe(
    "places-open",
    PLACES as Recipe,
    "the same with Ember & Rye picked: its detail open under its words, the footer naming it",
    "Three good options with a table tonight. Tap one for details.",
    "All three can take four at 19:30; Ember & Rye is the shortest walk.",
    { data: { ...(PLACES as Recipe).data, selection: "ember" } },
  ),
  {
    id: "marks",
    note: "every tone, initials, a code cut to three, a logo that loads and one that fails",
    title: "Marks",
    before: "Every way a mark can read.",
    after: "Nothing here moves at rest.",
    components: [
      { id: "root", component: "Column", children: ["k1", "tones", "k2", "people", "k3", "logos"] },
      caption("k1", "No tone, then neutral, brand, success, info, warning and danger"),
      { id: "tones", component: "Row", children: ["t0", "t1", "t2", "t3", "t4", "t5", "t6"] },
      mark("t0", { code: "NW" }),
      mark("t1", { code: "NW", tone: "neutral" }),
      mark("t2", { code: "LH", tone: "brand" }),
      mark("t3", { code: "SK", tone: "success" }),
      mark("t4", { code: "KL", tone: "info" }),
      mark("t5", { code: "EZ", tone: "warning" }),
      mark("t6", { code: "RY", tone: "danger" }),
      caption("k2", "Initials beside a name, and a bound name cut to three"),
      { id: "people", component: "List", children: { componentId: "person", path: "/people" } },
      { id: "person", component: "Row", children: ["person-mark", "person-name"], align: "center" },
      mark("person-mark", { code: { path: "initials" }, tone: { path: "tone" } }),
      { id: "person-name", component: "Text", text: { path: "name" }, variant: "h4" },
      caption("k3", "A logo that loads, and one that fails and keeps its letters"),
      { id: "logos", component: "Row", children: ["l1", "l2"] },
      mark("l1", { code: { path: "/logo/code" }, image: { path: "/logo/image" }, accessibility: { label: "mobile.de" } }),
      mark("l2", { code: "AS", tone: "info", image: { path: "/broken" } }),
    ],
    data: {
      people: [
        { initials: "JdV", tone: "brand", name: "Jan de Vries" },
        { initials: "MA", tone: "success", name: "Maria Azzopardi" },
        { initials: "Northwind", name: "Northwind Air (a name where the code goes, cut)" },
      ],
      logo: { code: "MD", image: "https://images.example.com/demo/favicon-mobile-de.png" },
      broken: "https://images.example.com/demo/no-such-logo.png",
    },
  },
];

function recordOf(c: Case, serial: number): { record?: CardRecord; errors?: unknown } {
  const stored = validateCardStructure({ components: c.components, data: c.data ?? {} });
  if (!stored.ok) return { errors: stored.errors };
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_canon4bcase${String(serial).padStart(6, "0")}`,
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
        <h1>Canon-4b gallery · {theme}</h1>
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
