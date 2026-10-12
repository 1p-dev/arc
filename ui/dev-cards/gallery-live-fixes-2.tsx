/**
 * The live-fixes-2 gallery: the faults still open after the recheck of the live check on mai of 2026-10-12
 * (planning/ui-cards/live-check-2026-10-12.md, "Recheck after the fixes"; planning/ui-cards/lanes/live-fixes-2.md), each
 * drawn as the chat draws its card: the mount with the chat's own head (`chat/CardHead.tsx`) and the real `UiSurface`,
 * every card first stored through the canon's `validateCardStructure` as `ui_show` stores it. The cards are the ones mai
 * stored in the recheck, as read back with `ui.cards.get`, so what is drawn here is what failed there. Nothing here
 * ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-live-fixes-2.html`.
 *
 * Sections (`?only=<id>,<id>`, `?theme=dark`):
 * - `products` (fault 1, R13): the three desk lamps, a "Product page" link 2 px over a Shortlist button in each row's
 *   end-aligned side column. The shooter probes every control's press with elementFromPoint at 390 on a touch screen.
 * - `chart` (faults 2 and 3, R40 and R38): Priya's and Tomasz's quiz scores (a second line with gaps, values at S5 and
 *   S10) and the household spending (Jan 2025 alone before a gap, values at Jul and Sep), and the spending's first
 *   line on its own; and two round peaks on the top gridline (the skeptic's), a last value and a highlighted one.
 * - `slots` (fault 4, R18): the hamper shop's tasting slots, Thursday "Fully booked" and Sunday "Shop closed" with no
 *   entries; and the time-slots recipe's own sample.
 * - `deck` (fault 5, R15): a flashcards deck; the shooter focuses it, opens the fan with Enter and closes it with Escape,
 *   and reads the ring where focus lands.
 * - `checklist` (fault 6, R12): the marmalade checklist, its circles unticked.
 * - `fan` (fault 7, R19): twelve cards with tall faces (a picture, a name and a two-line credit); the shooter opens the
 *   fan at 1280 and reads every card's box against the viewport.
 *
 * Pictures are `https://images.example.com/live-fixes-2/*.png`, which the shooter draws and serves.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AssistantRuntimeProvider, useExternalStoreRuntime } from "@assistant-ui/react";
import { validateCardStructure } from "@canon/a2ui-chat-catalogue.mjs";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface from "../src/components/ui-cards/UiSurface";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";
import { CardHead } from "../src/components/ui-cards/chat/CardHead";
import { cardFrame } from "../src/components/ui-cards/chat/frame";
import { cardHead, withHeadLine } from "../src/components/ui-cards/chat/head";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";
import SLOTS_RECIPE from "../../runtime/assets/ui-cards/recipes/time-slots.json";
import FLASHCARDS from "../../runtime/assets/ui-cards/recipes/flip-cards.json";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

const PICTURES = "https://images.example.com/live-fixes-2";

type Shown = {
  title: string;
  summary?: string;
  components: unknown[];
  data: Record<string, unknown>;
  finalActions?: string[];
};
type Case = { id: string; note: string; cards: Shown[] };

/** The look group's products card in the recheck (ui_alhbz5htwetiq6cywf5g), its pictures drawn here. */
const PRODUCTS: Shown = {
  title: "Three desk lamps",
  components: [
    { id: "root", component: "List", children: { componentId: "product-card", path: "/products" } },
    { id: "product-card", component: "Card", child: "product-row" },
    { id: "product-row", component: "Row", align: "start", children: ["product-image", "product-details", "product-actions"] },
    { id: "product-image", component: "Image", url: { path: "image" }, description: { path: "alt" }, variant: "mediumFeature" },
    { id: "product-details", component: "Column", weight: 1, children: ["product-name", "product-price", "product-description"] },
    { id: "product-name", component: "Text", variant: "h4", text: { path: "name" } },
    { id: "product-price", component: "Text", text: { path: "price" } },
    { id: "product-description", component: "Text", text: { path: "description" } },
    { id: "product-actions", component: "Column", align: "end", children: ["product-link", "product-button"] },
    { id: "product-link", component: "Link", label: "Product page", href: { path: "url" } },
    { id: "product-button", component: "Button", variant: "primary", action: { event: { name: "shortlist", context: { product: { path: "name" } } } }, child: "product-button__label" },
    { id: "product-button__label", component: "Text", text: "Shortlist" },
  ],
  data: {
    products: [
      { name: "Brasslight Arc", price: "£64", description: "A brass arm lamp with a linen shade.", alt: "Brasslight Arc desk lamp", image: `${PICTURES}/lamp-1.png`, url: "https://example.com/brasslight-arc" },
      { name: "Pebble Glow", price: "£29", description: "A frosted glass lamp the size of a grapefruit.", alt: "Pebble Glow desk lamp", image: `${PICTURES}/lamp-2.png`, url: "https://example.com/pebble-glow" },
      { name: "Heronneck Task", price: "£48", description: "A clamp lamp with a long folding neck.", alt: "Heronneck Task desk lamp", image: `${PICTURES}/lamp-3.png`, url: "https://example.com/heronneck-task" },
    ],
  },
  finalActions: ["shortlist"],
};

/** The chart group's scores card in the recheck (ui_iyzjpy3t34kwgujrajsh): Tomasz missed S4 and S7. */
const SCORES: Shown = {
  title: "Quiz scores by session",
  summary: "Priya and Tomasz · scores out of 100 · S5 highlighted",
  components: [
    {
      id: "root",
      component: "Chart",
      kind: "line",
      points: [
        { label: "S1", value: 52 },
        { label: "S2", value: 58 },
        { label: "S3", value: 61 },
        { label: "S4", value: 57 },
        { label: "S5", value: 66 },
        { label: "S6", value: 70 },
        { label: "S7", value: 68 },
        { label: "S8", value: 74 },
        { label: "S9", value: 79 },
        { label: "S10", value: 83 },
      ],
      compare: [
        { label: "S1", value: 64 },
        { label: "S2", value: 60 },
        { label: "S3", value: 63 },
        { label: "S5", value: 69 },
        { label: "S6", value: 65 },
        { label: "S8", value: 71 },
        { label: "S9", value: 72 },
        { label: "S10", value: 76 },
      ],
      series: ["Priya", "Tomasz"],
      unit: "/100",
      highlight: "S5",
      caption: "Tomasz missed S4 and S7; no scores plotted for those sessions.",
    },
  ],
  data: {},
};

const THIS_YEAR = [
  { label: "Jan", value: 1412 },
  { label: "Feb", value: 1240.5 },
  { label: "Mar", value: 1105 },
  { label: "Apr", value: 1330 },
  { label: "May", value: 1198 },
  { label: "Jun", value: 1520 },
  { label: "Jul", value: 1610 },
  { label: "Aug", value: 1785 },
  { label: "Sep", value: 1262 },
];

/** The chart group's spending card in the recheck (ui_qox6jpu4at6spryl6kth): no 2025 February, so January 2025 stands alone. */
const SPENDING: Shown = {
  title: "Household spending, two years",
  summary: "Jan–Sep · 2026 versus 2025 · pounds per month",
  components: [
    { id: "root", component: "Column", children: ["chart", "july"] },
    { id: "chart", component: "Chart", kind: "line", points: { path: "/thisYear" }, compare: { path: "/lastYear" }, series: ["2026", "2025"], unit: "£", highlight: "Jul", caption: "Sample household figures; no 2025 February record." },
    {
      id: "july",
      component: "FactList",
      facts: [
        { label: "July 2026", value: "£1,610" },
        { label: "July 2025", value: "£1,490" },
        { label: "Difference", value: "+£120 (+8.1%)" },
      ],
    },
  ],
  data: {
    thisYear: THIS_YEAR,
    lastYear: [
      { label: "Jan", value: 1288 },
      { label: "Mar", value: 1160 },
      { label: "Apr", value: 1275 },
      { label: "May", value: 1402 },
      { label: "Jun", value: 1345 },
      { label: "Jul", value: 1490 },
      { label: "Aug", value: 1560 },
      { label: "Sep", value: 1318 },
    ],
  },
};

/** The spending's first line alone: one series keeps its values clear of its own line too. */
const ONE_LINE: Shown = {
  title: "Household spending, 2026",
  components: [{ id: "root", component: "Chart", kind: "line", points: { path: "/thisYear" }, unit: "£", highlight: "Aug" }],
  data: { thisYear: THIS_YEAR },
};

/** The skeptic's round peaks (2026-10-12): a last value and a highlighted one on the top gridline, written over their dots. */
const PEAK_LAST: Shown = {
  title: "Practice scores, five weeks",
  components: [{ id: "root", component: "Chart", kind: "line", points: [60, 72, 80, 90, 100].map((value, i) => ({ label: `W${i + 1}`, value })), unit: "/100" }],
  data: {},
};
const PEAK_HIGHLIGHT: Shown = {
  title: "Battery charge by month",
  components: [{ id: "root", component: "Chart", kind: "line", points: [40, 70, 100, 80, 75, 60].map((value, i) => ({ label: ["Jan", "Feb", "Mar", "Apr", "May", "Jun"][i], value })), unit: "%", highlight: "Mar" }],
  data: {},
};

/** The look group's time-slots card in the recheck (ui_vdjv64jc5z2dtkw64uzl): two days with news in their names and no entries. */
const SLOTS_LIVE: Shown = {
  title: "Hamper shop · tasting slots",
  summary: "Dates and availability as supplied.",
  components: [
    { id: "root", component: "Column", children: ["weeks"] },
    { id: "weeks", component: "Tabs", tabs: [{ title: { path: "/weeks/0/name" }, child: "week1", badge: { path: "/weeks/0/badge" } }] },
    { id: "week1", component: "Column", children: { componentId: "day", path: "/weeks/0/days" } },
    { id: "day", component: "Column", children: ["day-name", "day-entries"] },
    { id: "day-name", component: "Text", text: { path: "name" }, variant: "overline" },
    { id: "day-entries", component: "ChoiceCards", label: { path: "name" }, options: { path: "entries" }, value: { path: "/selection" }, variant: "mutuallyExclusive", autoSubmit: true, action: { event: { name: "choose" } } },
  ],
  data: {
    weeks: [
      {
        name: "16–19 October",
        badge: { label: "5 slots", tone: "info" },
        days: [
          { name: "Thursday 16 October · Fully booked (no tasting slots)", entries: [] },
          {
            name: "Friday 17 October",
            entries: [
              { value: "fri17-1000", title: "Tasting at the hamper shop", meta: "10:00" },
              { value: "fri17-1130", title: "Tasting at the hamper shop", meta: "11:30" },
              { value: "fri17-1400", title: "Tasting at the hamper shop", meta: "14:00" },
            ],
          },
          {
            name: "Saturday 18 October",
            entries: [
              { value: "sat18-1000", title: "Tasting at the hamper shop", meta: "10:00" },
              { value: "sat18-1200", title: "Tasting at the hamper shop", meta: "12:00" },
            ],
          },
          { name: "Sunday 19 October · Shop closed (no tasting slots)", entries: [] },
        ],
      },
    ],
  },
  finalActions: ["choose"],
};

type Recipe = { title: string; summary?: string; components: unknown[]; data: Record<string, unknown>; finalActions?: string[] };
const recipe = (r: Recipe, over: Partial<Shown> = {}): Shown => ({ title: r.title, summary: r.summary, components: r.components, data: r.data, finalActions: r.finalActions, ...over });

/** The look group's checklist in the recheck (ui_yfqm3thwbc5mzrdd6rmu), nothing ticked. */
const CHECKLIST: Shown = {
  title: "Before potting the marmalade",
  summary: "Five things to do",
  components: [
    { id: "root", component: "Column", children: ["steps", "submit"] },
    { id: "steps", component: "ChoiceCards", options: { path: "/steps" }, value: { path: "/done" }, variant: "multipleSelection", columns: 1 },
    { id: "submit", component: "Button", action: { event: { name: "submit" } }, variant: "primary", child: "submit__label" },
    { id: "submit__label", component: "Text", text: "Done" },
  ],
  data: {
    steps: [
      { value: "1", title: "Sterilise the jars in a low oven" },
      { value: "2", title: "Put a saucer in the freezer" },
      { value: "3", title: "Warm the sugar" },
      { value: "4", title: "Cut the wax discs" },
      { value: "5", title: "Write the labels" },
    ],
    done: [],
  },
  finalActions: ["submit"],
};

/** The flashcards recipe's deck, its one picture drawn here. */
const flashData = FLASHCARDS.data as { topic: string; cards: Array<Record<string, unknown>> };
const DECK = recipe(FLASHCARDS as Recipe, {
  data: { ...flashData, topic: "Spanish food words", cards: flashData.cards.map((card) => (card.image ? { ...card, image: `${PICTURES}/lamp-1.png` } : card)) },
});

const NAMES = ["Griffon vulture", "Grey heron", "Otter", "Red deer", "Highland cow", "Walrus", "Lioness", "Jellyfish", "Brown bear", "Lynx", "Fox", "Badger"];
/** Twelve cards with tall faces (the first pass's fault 13 deck had a picture, a heading and a caption, about 186 px). */
const TWELVE: Shown = {
  title: "Twelve wildlife photographs",
  components: [
    { id: "root", component: "CardStack", label: "Twelve wildlife photographs", children: { componentId: "face", path: "/cards" } },
    { id: "face", component: "Column", children: ["face-image", "face-name", "face-credit"] },
    { id: "face-image", component: "Image", url: { path: "image" }, description: { path: "name" }, variant: "mediumFeature" },
    { id: "face-name", component: "Text", text: { path: "name" }, variant: "h3" },
    { id: "face-credit", component: "Text", text: { path: "credit" }, variant: "caption" },
  ],
  data: {
    cards: NAMES.map((name, i) => ({
      value: name.toLowerCase().replace(/\W+/g, "-"),
      name,
      credit: `Photographed at dawn by Niko Virtanen, plate ${i + 1} of the winter series`,
      image: `${PICTURES}/lamp-${(i % 3) + 1}.png`,
    })),
  },
};

const CASES: Case[] = [
  { id: "products", note: "fault 1: a link 2 px over a button in a side column; on a touch screen no press covers another control's face or press", cards: [PRODUCTS] },
  { id: "chart", note: "faults 2 and 3: a lone second-series point is drawn as its dot; no line runs through a value", cards: [SCORES, SPENDING, ONE_LINE, PEAK_LAST, PEAK_HIGHLIGHT] },
  { id: "slots", note: "fault 4: a day with no slots still shows its name, and its note when it has one", cards: [SLOTS_LIVE, recipe(SLOTS_RECIPE as Recipe)] },
  { id: "deck", note: "fault 5: the deck's ring where focus lands after the fan closes", cards: [DECK] },
  { id: "checklist", note: "fault 6: unticked circles at 3:1 or more", cards: [CHECKLIST] },
  { id: "fan", note: "fault 7: twelve tall faces; the fan keeps every card inside the viewport", cards: [TWELVE] },
];

let serial = 0;
function recordOf(shown: Shown): { record?: CardRecord; errors?: unknown } {
  const stored = validateCardStructure({ components: shown.components, data: shown.data });
  if (!stored.ok) return { errors: stored.errors };
  serial += 1;
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_livefixes2${String(serial).padStart(7, "0")}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: shown.title,
      ...(shown.summary ? { summary: shown.summary } : {}),
      spec: stored.card as unknown as CardSpec,
      data: shown.data,
      finalActions: shown.finalActions ?? [],
      wait: (shown.finalActions ?? []).length > 0,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-12T00:00:00.000Z",
      updatedAt: "2026-10-12T00:00:00.000Z",
      answeredEntryId: null,
    } as CardRecord,
  };
}

const BUILT = CASES.map((c) => ({ c, cards: c.cards.map((shown) => ({ shown, ...recordOf(shown) })) }));

function Chat({ children }: { children: ReactNode }) {
  const runtime = useExternalStoreRuntime({ messages: [] as never[], isRunning: false, convertMessage: (m: never) => m, onNew: async () => {} });
  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}

function Mount({ record }: { record: CardRecord }) {
  const [sending, setSending] = useState<string | undefined>(undefined);
  const head = cardHead(record);
  const frame = cardFrame(record);
  return (
    <div className="text-foreground text-base" data-reply>
      <div data-ui-cards="mount" data-ui-id={record.uiId} data-state={record.state} data-frame={frame} className={frame === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}>
        {head ? <CardHead head={head} /> : null}
        <UiSurface
          card={withHeadLine(record)}
          // A press is recorded on the mount, never sent: the shooter reads which control a tap reached.
          onAction={(press) => {
            document.body.setAttribute("data-last-press", press.name);
            if (record.finalActions.includes(press.name)) setSending(press.name);
          }}
          readOnly={false}
          sending={sending}
          density="comfortable"
          live
        />
      </div>
    </div>
  );
}

function Gallery() {
  const cases = BUILT.filter(({ c }) => !only || only.includes(c.id));
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, []);
  return (
    <Chat>
      <div className="g-wrap">
        <div className="g-top">
          <h1>Live fixes 2 gallery · {theme}</h1>
        </div>
        {cases.map(({ c, cards }) => (
          <section key={c.id} className="g-section g-chat" data-section={c.id}>
            <p className="g-label">
              {c.id}
              <small>{c.note}</small>
            </p>
            {cards.map(({ record, errors }, index) =>
              record ? (
                <div key={index} style={{ marginTop: index ? 18 : 0 }}>
                  <Mount record={record} />
                </div>
              ) : (
                <pre key={index} className="g-log" role="alert">
                  {JSON.stringify(errors, null, 1)}
                </pre>
              ),
            )}
          </section>
        ))}
      </div>
    </Chat>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
