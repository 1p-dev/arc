/**
 * The chart gallery (DECISIONS 92, planning/ui-cards/lanes/chart.md): the Chart drawn as the chat draws a card, in the
 * mount with the chat's own head (`chat/CardHead.tsx`) and then the real `UiSurface`, the engine, the binding and the
 * registry, between two lines of a mock reply. Every card is first stored as `ui_show` would store it, through the
 * canon's own `validateCardStructure` (`@canon`), so a refused card shows its errors here instead of drawing.
 *
 * - `spending`: September's spending by category, six bars bound to the data, groceries highlighted, in pounds.
 * - `scores`: quiz scores over ten sessions, a line written in the card, session 8 highlighted, in per cent.
 * - `poll`: a lunch poll of four options with long names, bars in votes, so they lie along rows at every width.
 * - `scores-two`: two people's quiz scores over ten sessions, a second series written in the card (lanes/chart.md,
 *   "Second series"), the last session dotted on both lines.
 * - `spending-years`: this year's spending against last year's by month, both bound to the data, in pounds, this month
 *   highlighted.
 *
 * At 1280 the spending's bars stand as columns; at 390 they lie along rows under their labels. `?theme=dark`,
 * `?only=<section>,<section>`, `?entrance=move` draws each card as one arriving after load (`chat/CardEntrance.tsx`), so
 * the draw-in runs. Served by `vite` from `ui/` at `/dev-cards/gallery-chart.html`; `gallery-chart.shoot.mjs` shoots
 * it and measures it. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { validateCardStructure } from "@canon/a2ui-chat-catalogue.mjs";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface from "../src/components/ui-cards/UiSurface";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";
import { CardEntrance } from "../src/components/ui-cards/chat/CardEntrance";
import { CardHead } from "../src/components/ui-cards/chat/CardHead";
import { cardFrame } from "../src/components/ui-cards/chat/frame";
import { cardHead, withHeadLine } from "../src/components/ui-cards/chat/head";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
const entrance = params.get("entrance") === "move";
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

type Case = {
  id: string;
  note: string;
  title: string;
  summary: string;
  before: string;
  after: string;
  components: unknown[];
  data?: Record<string, unknown>;
};

const CASES: Case[] = [
  {
    id: "spending",
    note: "six bars bound to the data, one highlighted: columns at 1280, rows under their labels at 390",
    title: "September's spending",
    summary: "£2,070.50 across six categories",
    before: "Here's where it went.",
    after: "Groceries came in about £60 under August; rent is most of it, as ever.",
    components: [{ id: "root", component: "Chart", kind: "bar", points: { path: "/spending" }, unit: "£", highlight: "Groceries", caption: "From the current account, 1 to 30 September" }],
    data: {
      spending: [
        { label: "Rent", value: 1100 },
        { label: "Groceries", value: 412.5 },
        { label: "Eating out", value: 186 },
        { label: "Bills", value: 158 },
        { label: "Fun", value: 120 },
        { label: "Transport", value: 94 },
      ],
    },
  },
  {
    id: "scores",
    note: "a line over ten sessions written in the card: the last point and session 8 dotted with their values",
    title: "Spanish quiz scores",
    summary: "Ten sessions · best 86% this morning",
    before: "You're getting steadily better.",
    after: "The dips after sessions 3 and 6 were the subjunctive; it has stuck since.",
    components: [
      {
        id: "root",
        component: "Chart",
        kind: "line",
        unit: "%",
        highlight: "S8",
        points: [55, 60, 58, 66, 70, 68, 75, 80, 78, 86].map((value, i) => ({ label: `S${i + 1}`, value })),
        caption: "Score out of 100, one quiz a session",
      },
    ],
  },
  {
    id: "poll",
    note: "four options with long names: rows under their labels at every width, the leader highlighted",
    title: "Where for Friday's lunch",
    summary: "15 of 18 voted",
    before: "The votes so far:",
    after: "The Thai place is ahead by two; voting closes at noon.",
    components: [
      {
        id: "root",
        component: "Chart",
        kind: "bar",
        unit: "votes",
        highlight: "Thai place on Merchant Street",
        points: [
          { label: "Thai place on Merchant Street", value: 7 },
          { label: "Pizza by the harbour", value: 5 },
          { label: "Sushi bar in the square", value: 2 },
          { label: "Bring something from home", value: 1 },
        ],
      },
    ],
  },
  {
    id: "scores-two",
    note: "two people's scores over ten sessions: a second line, dashed with hollow dots, a legend of the two names",
    title: "Spanish quiz: you and Sam",
    summary: "Ten sessions each · you 86%, Sam 79% this morning",
    before: "Here's how the two of you are doing.",
    after: "Sam started stronger; you passed him at session 7 and have stayed ahead.",
    components: [
      {
        id: "root",
        component: "Chart",
        kind: "line",
        unit: "%",
        series: ["You", "Sam"],
        points: [55, 60, 58, 66, 70, 68, 75, 80, 78, 86].map((value, i) => ({ label: `S${i + 1}`, value })),
        compare: [64, 66, 61, 69, 71, 70, 72, 74, 77, 79].map((value, i) => ({ label: `S${i + 1}`, value })),
        caption: "Score out of 100, one quiz a session",
      },
    ],
  },
  {
    id: "spending-years",
    note: "this year's spending against last year's by month, both bound to the data, September highlighted",
    title: "Spending, this year and last",
    summary: "£10,925 so far, £405 more than by September last year",
    before: "Month by month against last year:",
    after: "Most of the gap is August's holiday; the rest of the year has tracked last year closely.",
    components: [
      {
        id: "root",
        component: "Chart",
        kind: "line",
        unit: "£",
        series: ["This year", "Last year"],
        points: { path: "/thisYear" },
        compare: { path: "/lastYear" },
        highlight: "Sep",
        caption: "From the current account, January to September",
      },
    ],
    data: {
      thisYear: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep"].map((label, i) => ({ label, value: [1180, 1040, 1105, 990, 1150, 1210, 1260, 1640, 1350][i] })),
      lastYear: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep"].map((label, i) => ({ label, value: [1210, 1010, 1160, 1045, 1100, 1180, 1290, 1220, 1305][i] })),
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
      uiId: `ui_chartcase${String(serial).padStart(8, "0")}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: c.title,
      summary: c.summary,
      spec: stored.card as unknown as CardSpec,
      data: c.data ?? {},
      finalActions: [],
      wait: false,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-11T00:00:00.000Z",
      updatedAt: "2026-10-11T00:00:00.000Z",
      answeredEntryId: null,
    } as CardRecord,
  };
}

/** Each case stored once, as `ui_show` would store it. */
const BUILT = CASES.map((c, index) => ({ c, ...recordOf(c, index + 1) }));

function Mount({ c, record }: { c: Case; record: CardRecord }) {
  const head = cardHead(record);
  const frame = cardFrame(record);
  return (
    <div className="text-foreground text-base" data-reply>
      <div className={PROSE}>
        <p>{c.before}</p>
      </div>
      <div data-ui-cards="mount" data-ui-id={record.uiId} data-state={record.state} data-frame={frame} className={frame === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}>
        <CardEntrance animate={entrance}>
          {head ? <CardHead head={head} /> : null}
          <UiSurface card={withHeadLine(record)} onAction={() => {}} readOnly={false} density="comfortable" live />
        </CardEntrance>
      </div>
      <div className={PROSE}>
        <p>{c.after}</p>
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
    <div className="g-wrap">
      <div className="g-top">
        <h1>Chart gallery · {theme}</h1>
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
