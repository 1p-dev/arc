/**
 * The table gallery (DECISIONS 86, planning/ui-cards/lanes/table.md): the Table drawn as the chat draws a card, in the
 * mount with the chat's own head (`chat/CardHead.tsx`) and then the real `UiSurface`, the engine, the binding and the
 * registry, between two lines of a mock reply. Every card is first stored as `ui_show` would store it, through the
 * canon's own `validateCardStructure` (`@canon`), so a refused card shows its errors here instead of drawing.
 *
 * - `league`: a league table of ten rows, eight columns (position, the team with its mark, six figures), bound to the
 *   data, its caption under it: round 32's "how's the league looking?", which came out as strings.
 * - `statement`: a current account's month so far: the date, the payee taking the room left, the amount and the
 *   balance to the end, a pill on the payment still pending, its caption.
 * - `scores`: a scoreboard written in the card, the score centred between the two teams, a row written as a list of
 *   cells stored as its record.
 *
 * At 1280 the league and the statement draw as columns; at 390 the league's eight columns do not fit and each row is a
 * labelled block, while the statement's four fit with the payee wrapping. `?theme=dark`, `?only=<section>,<section>`.
 * Served by `vite` from `ui/` at `/dev-cards/gallery-table.html`; `gallery-table.shoot.mjs` shoots it beside the
 * demo's compare table and measures both. Nothing here ships.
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
  summary: string;
  before: string;
  after: string;
  components: unknown[];
  data?: Record<string, unknown>;
};

const CLUBS: Array<[string, string, number, number, number, number, string, number]> = [
  ["HAM", "Ħamrun Spartans", 18, 13, 3, 2, "+24", 42],
  ["FLO", "Floriana", 18, 12, 4, 2, "+19", 40],
  ["BKR", "Birkirkara", 18, 11, 3, 4, "+13", 36],
  ["VAL", "Valletta", 18, 10, 4, 4, "+11", 34],
  ["HIB", "Hibernians", 18, 9, 5, 4, "+8", 32],
  ["SLI", "Sliema Wanderers", 18, 8, 4, 6, "+3", 28],
  ["MXL", "Marsaxlokk", 18, 7, 4, 7, "0", 25],
  ["GZU", "Gżira United", 18, 5, 5, 8, "-6", 20],
  ["BAL", "Balzan", 18, 4, 4, 10, "-14", 16],
  ["MOS", "Mosta", 18, 2, 4, 12, "-27", 10],
];

const CASES: Case[] = [
  {
    id: "league",
    note: "ten rows, eight columns, bound to the data: columns at 1280, a labelled block per row at 390",
    title: "Premier League",
    summary: "After 18 games · 8 to play",
    before: "Here's the table this morning.",
    after: "Ħamrun are two clear of Floriana, and Mosta are six adrift at the bottom.",
    components: [
      {
        id: "root",
        component: "Table",
        columns: [
          { label: "Pos", key: "pos" },
          { label: "Team", key: "team" },
          { label: "P", key: "played" },
          { label: "W", key: "won" },
          { label: "D", key: "drawn" },
          { label: "L", key: "lost" },
          { label: "GD", key: "gd", align: "end" },
          { label: "Pts", key: "pts" },
        ],
        rows: { path: "/standings" },
        caption: "The top two go into the Conference League qualifiers; the bottom one goes down.",
      },
    ],
    data: {
      standings: CLUBS.map(([mark, team, played, won, drawn, lost, gd, pts], index) => ({
        pos: index + 1,
        team: { value: team, mark },
        played,
        won,
        drawn,
        lost,
        gd,
        pts,
        href: `https://league.example.com/clubs/${mark.toLowerCase()}`,
      })),
    },
  },
  {
    id: "statement",
    note: "a bank statement: the payee takes the room left, figures to the end, a pill on the pending payment",
    title: "Current account",
    summary: "1 to 3 October · opening balance -£464.55",
    before: "Here's October so far.",
    after: "You're back in credit since the salary landed on the 2nd.",
    components: [
      {
        id: "root",
        component: "Table",
        columns: [
          { label: "Date", key: "date" },
          { label: "Description", key: "desc", width: "fill" },
          { label: "Status", key: "status" },
          { label: "Amount", key: "amount", align: "end" },
          { label: "Balance", key: "balance", align: "end" },
        ],
        rows: { path: "/transactions" },
        caption: "A pending payment may still change or drop off.",
      },
    ],
    data: {
      transactions: [
        { date: "3 Oct", desc: "Tesco Stores Sliema", status: null, amount: "-£42.10", balance: "£1,204.55" },
        { date: "2 Oct", desc: "Salary, Harbour Health", status: null, amount: "+£2,850.00", balance: "£1,246.65" },
        { date: "2 Oct", desc: "Rent, Marina Court", status: null, amount: "-£1,100.00", balance: "-£1,603.35" },
        { date: "1 Oct", desc: "Gym membership", status: null, amount: "-£35.00", balance: "-£503.35" },
        { date: "1 Oct", desc: "Coffee at Fernandes", status: { value: "Pending", tone: "warning" }, amount: "-£3.80", balance: "-£468.35" },
      ],
    },
  },
  {
    id: "scores",
    note: "a scoreboard written in the card: the score centred, both teams taking the room, a row written as a list",
    title: "Saturday's results",
    summary: "Premier League · round 18",
    before: "All five games are done.",
    after: "Ħamrun's late winner kept them top.",
    components: [
      {
        id: "root",
        component: "Table",
        columns: [
          { label: "Home", key: "home", align: "end", width: "fill" },
          { label: "Score", key: "score", align: "center" },
          { label: "Away", key: "away", width: "fill" },
        ],
        rows: [
          { home: "Ħamrun Spartans", score: "2–1", away: "Valletta" },
          { home: "Floriana", score: "0–0", away: "Birkirkara" },
          { home: "Hibernians", score: "3–2", away: "Sliema Wanderers" },
          ["Marsaxlokk", "1–1", "Gżira United"],
          { home: "Balzan", score: "2–0", away: "Mosta" },
        ],
      },
    ],
  },
];

function recordOf(c: Case, serial: number): { record?: CardRecord; errors?: unknown } {
  const stored = validateCardStructure({ components: c.components, data: c.data ?? {} });
  if (!stored.ok) return { errors: stored.errors };
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_tablecase${String(serial).padStart(8, "0")}`,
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
        {head ? <CardHead head={head} /> : null}
        <UiSurface card={withHeadLine(record)} onAction={() => {}} readOnly={false} density="comfortable" live />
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
        <h1>Table gallery · {theme}</h1>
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
