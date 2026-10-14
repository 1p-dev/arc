/**
 * The components-3 gallery: the components added under DECISIONS 61 (Route, Rating), drawn as the chat draws a card,
 * in the mount (`ui-card uc-mount`, or the frame) through the real `UiSurface`, the engine, the binding and the
 * registry, between two lines of a mock reply. Every card is first stored as `ui_show` would store it: through the
 * canon's own `validateCardStructure` (`@canon`), so a refused card shows its errors here instead of drawing.
 *
 * - `legs`: the demo's three flight legs as bare Routes, for the leg's measurements against the demo's `.leg`.
 * - `flights`: the live proof's card, a selector of flights composed from components, each row a Route, the
 *   airline's Rating beside the fare line, the rules, and the price.
 * - `routes`: a Route's states: trains, a ferry, a delivery, counts with no words, a label that starts with its
 *   count, a long place that wraps at a phone's width, and a route that says neither duration nor stops.
 * - `stays`: the demo's two stays, each Rating beside its perk, for the rating's measurements against `.stars`.
 * - `ratings`: a Rating's states: a word, a count, a half, a score out of ten, a bound value off its scale.
 *
 * `?theme=dark`, `?only=<section>,<section>`. Served by `vite` from `ui/` at `/dev-cards/gallery-components-3.html`;
 * `gallery-components-3.shoot.mjs` shoots it beside the demo and measures both. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { validateCardStructure } from "@canon/a2ui-chat-catalogue.mjs";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface, { type UiPress } from "../src/components/ui-cards/UiSurface";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";
import { cardFrame } from "../src/components/ui-cards/chat/frame";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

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
  wait?: boolean;
};

/** The demo's flights (planning/ui-cards/demo/player-one-cards-v2.html, section 7), as an agent would carry them. */
export const FLIGHTS = [
  {
    from: { label: "07:15", sublabel: "LHR" },
    to: { label: "10:05", sublabel: "MUC" },
    duration: "1h 50m",
    stops: "Direct",
    price: "£142",
    priceNote: "return £263",
    rating: 4.2,
    reviews: 8412,
    fine: "Light · cabin bag only · no refunds",
    rules: [
      { label: "Bags", value: "1 cabin bag up to 8 kg; checked bags from £28 each way" },
      { label: "Changes", value: "Not permitted" },
      { label: "Refunds", value: "Not permitted" },
    ],
  },
  {
    from: { label: "09:40", sublabel: "LGW" },
    to: { label: "14:55", sublabel: "MUC" },
    duration: "4h 15m",
    stops: "1 stop",
    price: "£98",
    priceNote: "return £175",
    rating: 3.9,
    reviews: 5127,
    fine: "Basic · 1 stop in AMS · cabin bag",
    rules: [
      { label: "Connection", value: "1h 20m in Amsterdam, same terminal" },
      { label: "Bags", value: "1 cabin bag; checked bags from £35" },
      { label: "Changes", value: "£60 plus fare difference" },
    ],
  },
  {
    from: { label: "18:20", sublabel: "LHR" },
    to: { label: "21:10", sublabel: "MUC" },
    duration: "1h 50m",
    stops: "Direct",
    price: "£176",
    priceNote: "return £331",
    rating: 4.2,
    reviews: 8412,
    fine: "Classic · 23 kg bag · changes allowed",
    rules: [
      { label: "Bags", value: "1 cabin bag and 1 checked bag up to 23 kg" },
      { label: "Changes", value: "Free up to 24 hours before departure" },
      { label: "Refunds", value: "Full refund minus £40" },
    ],
  },
];

/** The flights card the live proof sends: a selector whose rows are composed from components (ruling 57's way). */
export const FLIGHTS_CARD = {
  title: "London → Munich · Fri 17 Oct",
  summary: "1 adult · economy · prices from the airline sites, 3 min ago",
  components: [
    { id: "root", component: "Column", children: ["choices"] },
    { id: "leg-route", component: "Route", from: { path: "from" }, to: { path: "to" }, duration: { path: "duration" }, stops: { path: "stops" }, icon: "plane", weight: 1 },
    { id: "leg-price", component: "Text", text: { path: "price" }, variant: "h4" },
    { id: "leg-price-note", component: "Text", text: { path: "priceNote" }, variant: "caption" },
    { id: "leg-side", component: "Column", children: ["leg-price", "leg-price-note"], align: "end" },
    { id: "leg-row", component: "Row", children: ["leg-route", "leg-side"], align: "center" },
    { id: "leg-rating", component: "Rating", value: { path: "rating" }, count: { path: "reviews" } },
    { id: "leg-fine", component: "Text", text: { path: "fine" }, variant: "caption" },
    { id: "leg-meta", component: "Row", children: ["leg-rating", "leg-fine"], align: "center" },
    { id: "leg-rules-facts", component: "FactList", facts: { path: "rules" } },
    { id: "leg-rules", component: "Disclosure", summary: "Fare rules", child: "leg-rules-facts" },
    { id: "leg-body", component: "Column", children: ["leg-row", "leg-meta", "leg-rules"] },
    {
      id: "choices",
      component: "ChoiceCards",
      options: { path: "/options" },
      value: { path: "/selection" },
      variant: "mutuallyExclusive",
      columns: 1,
      action: { event: { name: "choose" } },
      chooseLabel: "Book",
      children: { componentId: "leg-body", path: "/flights" },
    },
  ],
  data: {
    flights: FLIGHTS,
    options: FLIGHTS.map((flight) => ({ value: `${flight.from.label}-${flight.from.sublabel}`, title: `${flight.from.label} from ${flight.from.sublabel}, ${flight.priceNote}` })),
    selection: [],
  },
  finalActions: ["choose"],
  wait: true,
};

/** The demo's stays (section 8), as an agent would carry them. */
const STAYS = [
  { name: "The Lindenhof", area: "Altstadt · 0.3 mi from Marienplatz", total: "£612 total · £204 a night", rating: 4.6, perk: "Free cancellation", tone: "success" },
  { name: "Hotel Isarblick", area: "Au-Haidhausen · riverside", total: "£489 total · £163 a night", rating: 4.4, perk: "Breakfast included", tone: "info" },
];

const route = (id: string, props: Record<string, unknown>) => ({ id, component: "Route", ...props });
const rating = (id: string, props: Record<string, unknown>) => ({ id, component: "Rating", ...props });
const caption = (id: string, text: string) => ({ id, component: "Text", text, variant: "caption" });

const CASES: Case[] = [
  {
    id: "legs",
    note: "the demo's three legs as bare Routes",
    title: "Legs",
    before: "The three flights, leg by leg.",
    after: "The leg alone, for its measurements.",
    components: [
      { id: "root", component: "Column", children: ["l1", "l2", "l3"] },
      route("l1", { from: "07:15", to: "10:05", duration: "1h 50m", stops: "Direct" }),
      route("l2", { from: "09:40", to: "14:55", duration: "4h 15m", stops: "1 stop" }),
      route("l3", { from: "18:20", to: "21:10", duration: "1h 50m", stops: "Direct" }),
    ],
  },
  {
    id: "flights",
    note: "the live proof's card, composed from components",
    title: FLIGHTS_CARD.title,
    summary: FLIGHTS_CARD.summary,
    before: "Cheapest is the one-stop; the direct morning flight is the quickest.",
    after: "All three have seats today; prices move daily, so I'd book this week.",
    components: FLIGHTS_CARD.components,
    data: FLIGHTS_CARD.data,
    finalActions: FLIGHTS_CARD.finalActions,
    wait: FLIGHTS_CARD.wait,
  },
  {
    id: "routes",
    note: "trains, a ferry, a delivery, counts, a long place",
    title: "Routes",
    before: "Every way a route can read.",
    after: "Nothing here moves.",
    components: [
      { id: "root", component: "Column", children: ["c1", "r1", "c2", "r2", "c3", "r3", "c4", "r4", "c5", "r5", "c6", "r6", "c7", "r7"] },
      caption("c1", "A train, places under the times, no icon"),
      route("r1", { from: { label: "08:01", sublabel: "London St Pancras" }, to: { label: "11:47", sublabel: "Paris Gare du Nord" }, duration: "3h 46m", stops: "Direct" }),
      caption("c2", "A ferry, a count of none"),
      route("r2", { from: { label: "Dover", sublabel: "10:30" }, to: { label: "Calais", sublabel: "13:00 local" }, duration: "1h 30m", stops: 0 }),
      caption("c3", "A delivery, two depots counted, the home icon"),
      route("r3", { from: { label: "Leeds depot", sublabel: "Mon 09:00" }, to: { label: "Your door", sublabel: "Tue by 18:00" }, duration: "1 day", stops: 2, icon: "home" }),
      caption("c4", "A label that starts with its count, in French"),
      route("r4", { from: { label: "06:05", sublabel: "CDG" }, to: { label: "22:40", sublabel: "HND" }, duration: "16h 35m", stops: "2 escales", icon: "plane" }),
      caption("c5", "Seven stops: three dots, no words"),
      route("r5", { from: "Stop 1", to: "Stop 9", duration: "52 min", stops: 7 }),
      caption("c6", "Long places wrap at a phone's width"),
      route("r6", { from: { label: "Llanfairpwllgwyngyll", sublabel: "Platform 1" }, to: { label: "Machynlleth", sublabel: "Platform 2" }, duration: "2h 58m", stops: "1 change" }),
      caption("c7", "Neither duration nor stops: the rows are kept"),
      route("r7", { from: "Warehouse", to: "Store 12" }),
    ],
  },
  {
    id: "stays",
    note: "the demo's stays, each rating beside its perk",
    title: "Three nights in Munich",
    summary: "Fri 17 to Mon 20 Oct · 1 room",
    before: "Two well-rated options near the old town. The total is for all three nights.",
    after: "Both are a short walk from the station; the Lindenhof is on the quieter street.",
    components: [
      { id: "root", component: "Grid", columns: 2, children: { componentId: "stay", path: "/stays" } },
      { id: "stay", component: "Card", child: "stay-body" },
      { id: "stay-body", component: "Column", children: ["stay-name", "stay-area", "stay-total", "stay-line"] },
      { id: "stay-name", component: "Text", text: { path: "name" }, variant: "h4" },
      { id: "stay-area", component: "Text", text: { path: "area" }, variant: "caption" },
      { id: "stay-total", component: "Text", text: { path: "total" } },
      rating("stay-rating", { value: { path: "rating" } }),
      { id: "stay-perk", component: "Badge", label: { path: "perk" }, tone: { path: "tone" } },
      { id: "stay-line", component: "Row", children: ["stay-rating", "stay-perk"], align: "center" },
    ],
    data: { stays: STAYS },
  },
  {
    id: "ratings",
    note: "a word, a count, halves, a score out of ten, a bound value off its scale",
    title: "Ratings",
    before: "Every way a rating can read.",
    after: "Nothing here moves either.",
    components: [
      { id: "root", component: "Column", children: ["k1", "g1", "k2", "g2", "k3", "g3", "k4", "g4", "k5", "g5", "k6", "g6"] },
      caption("k1", "The demo's stays rating"),
      rating("g1", { value: 4.6 }),
      caption("k2", "With its word and its count"),
      rating("g2", { value: 4.6, count: 1204, label: "Excellent" }),
      caption("k3", "A half, and no reviews yet"),
      rating("g3", { value: 3.5, count: 0 }),
      caption("k4", "A score out of ten"),
      rating("g4", { value: 8.6, scale: 10, count: 2310, label: "Fabulous" }),
      caption("k5", "A bound value above its scale is held to it"),
      rating("g5", { value: { path: "/high" }, count: { path: "/many" } }),
      caption("k6", "A long word wraps under the value at a phone's width"),
      rating("g6", { value: 4.9, count: 18250, label: "Exceptional for families with young children" }),
    ],
    data: { high: 7.2, many: 1250000 },
  },
];

function recordOf(c: Case, serial: number): { record?: CardRecord; errors?: unknown } {
  const stored = validateCardStructure({ components: c.components, data: c.data ?? {} });
  if (!stored.ok) return { errors: stored.errors };
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_components3case${String(serial).padStart(3, "0")}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: c.title,
      summary: c.summary,
      spec: stored.card as unknown as CardSpec,
      data: c.data ?? {},
      finalActions: c.finalActions ?? [],
      wait: c.wait ?? false,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-09T00:00:00.000Z",
      updatedAt: "2026-10-09T00:00:00.000Z",
      answeredEntryId: null,
    } as CardRecord,
  };
}

/** Each case stored once, as `ui_show` would store it. */
const BUILT = CASES.map((c, index) => ({ c, ...recordOf(c, index + 1) }));

function Mount({ c, record }: { c: Case; record: CardRecord }) {
  const [log, setLog] = useState<string[]>([]);
  const onAction = (press: UiPress) => setLog((lines) => [...lines, JSON.stringify({ name: press.name, values: press.values })].slice(-3));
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
          data-frame={cardFrame(record)}
          className={cardFrame(record) === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}
        >
          <UiSurface card={record} onAction={onAction} readOnly={false} density="comfortable" live />
        </div>
        <div className={PROSE}>
          <p>{c.after}</p>
        </div>
      </div>
      {log.length ? <pre className="g-log text-muted-foreground">{log.join("\n")}</pre> : null}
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
        <h1>Components-3 gallery · {theme}</h1>
      </div>
      {cases.map(({ c, record, errors }) => {
        return (
          <section key={c.id} className="g-section g-chat" data-section={c.id}>
            <p className="g-label">
              {c.id}
              <small>{c.note}</small>
            </p>
            {record ? <Mount c={c} record={record} /> : <pre className="g-log" role="alert">{JSON.stringify(errors, null, 1)}</pre>}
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
