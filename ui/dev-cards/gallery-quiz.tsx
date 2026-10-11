/**
 * The quiz gallery (DECISIONS 88, planning/ui-cards/lanes/quiz.md): the quiz skill's three recipes drawn as the chat
 * draws a card, in the mount with the chat's own head (`chat/CardHead.tsx`) and then the real `UiSurface`, between
 * lines of a mock reply. Every card is first stored as `ui_show` would store it, through the canon's own
 * `validateCardStructure` (`@canon`), so a refused card shows its errors here instead of drawing. A mount holds the
 * press it is sending, as the chat's does, so a tap on an open question shows its answer here as in the chat.
 *
 * Sections: a question before the pick, with and without its picture; right and wrong as the tap is sent; several
 * right, checked; closed with no pick; answered at rest; a five-question round mid-way (one right, one wrong, the
 * next open under the note); the score with its misses and a perfect round; flashcards unmarked, part marked and all
 * marked. The fan, the turn and the back are reached by `gallery-quiz.shoot.mjs`, which clicks. `?theme=dark`,
 * `?only=<section>,<section>`. Built with `vite.gallery.config.ts` (GALLERY=gallery-quiz) and served by `vite preview`.
 * Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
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
import QUESTION from "../../runtime/assets/ui-cards/recipes/pick-and-reveal.json";
import FLASHCARDS from "../../runtime/assets/ui-cards/recipes/flip-cards.json";
import SCORE from "../../runtime/assets/ui-cards/recipes/score-review.json";

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

type Recipe = { title: string; summary?: string; components: unknown[]; data: Record<string, unknown>; finalActions: string[] };

/** One card of a section: the recipe's components (or adapted ones), its data, how it stands, the words around it. */
type Shown = {
  title: string;
  summary?: string;
  components: unknown[];
  data: Record<string, unknown>;
  finalActions: string[];
  state?: CardRecord["state"];
  /** The press the chat is sending: the question shows its answer in that frame. */
  sending?: string;
  before?: string;
  after?: string;
};

type Case = { id: string; note: string; cards: Shown[] };

const question = QUESTION as Recipe;
const flashcards = FLASHCARDS as Recipe;
const score = SCORE as Recipe;

const plain = {
  question: "Which city is the capital of Malta?",
  options: [
    { value: "mdina", title: "Mdina" },
    { value: "rabat", title: "Rabat" },
    { value: "valletta", title: "Valletta" },
    { value: "victoria", title: "Victoria" },
  ],
  reveal: { answer: "valletta", note: "Valletta since 1571; Mdina, the old capital, is the likeliest slip." },
};

/** The question adapted for several right: a multi-pick checked from the footer, as the skill teaches it. */
const several = question.components.map((component) =>
  (component as { id: string }).id === "choices"
    ? { ...(component as object), variant: "multipleSelection", autoSubmit: undefined, chooseLabel: "Check", min: 1 }
    : component,
);

/** A perfect round, as a fill with finalActions ["more"] draws it: no retry, and no misses. */
const perfect = score.components
  .filter((component) => (component as { id: string }).id !== "retry")
  .map((component) => ((component as { id: string }).id === "actions" ? { ...(component as object), children: ["more"] } : component));

const ask = (overrides: Partial<Shown> & { data?: Record<string, unknown> }): Shown => ({
  title: question.title,
  summary: question.summary,
  components: question.components,
  finalActions: question.finalActions,
  ...overrides,
  data: { ...question.data, ...overrides.data },
});

const allMarked = Object.fromEntries((flashcards.data.cards as Array<{ value: string }>).map((card, i) => [card.value, i === 4 || i === 6 ? "not-yet" : "knew"]));

const CASES: Case[] = [
  { id: "question", note: "one question with its picture, before the pick: nothing of the answer drawn", cards: [ask({ before: "Five questions on Maltese landmarks. Tap your answer." })] },
  {
    id: "question-plain",
    note: "a question with no picture, before the pick",
    cards: [ask({ title: "Question 2 of 5", summary: "Maltese landmarks · 1 right so far", data: { ...plain, image: undefined, alt: undefined } })],
  },
  { id: "right", note: "a right pick as the tap is sent: the tick, the success ring, the note", cards: [ask({ data: { pick: "valletta" }, sending: "answer" })] },
  { id: "wrong", note: "a wrong pick as the tap is sent: the pick crossed, the right one ticked, the note", cards: [ask({ data: { pick: "kotor" }, sending: "answer" })] },
  {
    id: "multi",
    note: "several right, checked from the footer: two right, one picked wrong",
    cards: [
      ask({
        title: "Question 4 of 5",
        components: several,
        state: "answered",
        data: {
          question: "Which of these are Maltese islands?",
          image: undefined,
          alt: undefined,
          options: [
            { value: "gozo", title: "Gozo" },
            { value: "comino", title: "Comino" },
            { value: "corfu", title: "Corfu" },
            { value: "capri", title: "Capri" },
          ],
          reveal: { answer: ["gozo", "comino"], note: "Gozo and Comino; Corfu is Greek and Capri Italian." },
          pick: ["gozo", "capri"],
        },
      }),
    ],
  },
  { id: "closed", note: "closed with no pick (I don't know): the answer shown, nothing crossed", cards: [ask({ state: "closed" })] },
  { id: "answered", note: "answered, drawn at rest after a reload: the pick a list, as a channel writes it", cards: [ask({ state: "answered", data: { pick: ["kotor"] } })] },
  {
    id: "round",
    note: "a five-question round mid-way: one right, one wrong with its note, the next question open under it",
    cards: [
      ask({ title: "Question 1 of 5", summary: "Maltese landmarks", state: "answered", data: { ...plain, image: undefined, alt: undefined, pick: "valletta" }, before: "Five questions on Maltese landmarks. Tap your answer." }),
      ask({ title: "Question 2 of 5", summary: "Maltese landmarks · 1 right so far", state: "answered", data: { pick: "kotor" } }),
      ask({
        title: "Question 3 of 5",
        summary: "Maltese landmarks · 1 right so far",
        data: {
          question: "Which temples on Gozo are older than the pyramids?",
          image: undefined,
          alt: undefined,
          options: [
            { value: "ggantija", title: "Ġgantija" },
            { value: "hagar-qim", title: "Ħaġar Qim" },
            { value: "mnajdra", title: "Mnajdra" },
            { value: "tarxien", title: "Tarxien" },
          ],
          reveal: { answer: "ggantija", note: "Ġgantija, on Gozo, about 3600 BC; the other three are on Malta." },
        },
      }),
    ],
  },
  { id: "score", note: "the score with its change since last time, the miss with its answer and pick, retry or go on", cards: [{ ...score, before: "That's the round." }] },
  {
    id: "score-perfect",
    note: "a perfect round: no misses, one button",
    cards: [
      {
        ...score,
        title: "5 of 5 on Maltese landmarks",
        summary: "Two better than last time",
        components: perfect,
        finalActions: ["more"],
        data: { stats: [{ label: "Score", value: "5 of 5", change: { label: "+2", tone: "success" }, changeLabel: "since 4 Oct" }], moreLabel: "Five more" },
      },
    ],
  },
  { id: "deck", note: "flashcards before any card is turned: the fronts, Done held", cards: [{ ...flashcards, before: "Eight food words. Turn each card over, then say whether you knew it." }] },
  { id: "deck-marked", note: "three cards marked: a dot on each, the counts, Done ready", cards: [{ ...flashcards, data: { ...flashcards.data, marks: { manzana: "knew", pan: "not-yet", queso: "knew" } } }] },
  { id: "deck-all", note: "every card marked", cards: [{ ...flashcards, data: { ...flashcards.data, marks: allMarked } }] },
  {
    id: "deck-10",
    note: "ten cards, the skill's default: within a 390 phone at rest, the cards past the sixth under the last pose",
    cards: [
      {
        ...flashcards,
        title: "Spanish: ten words",
        summary: "10 cards · turn each over, then mark it",
        data: {
          topic: "Ten words",
          cards: Array.from({ length: 10 }, (_, i) => {
            const card = (flashcards.data.cards as Array<Record<string, unknown>>)[i % 8];
            return { ...card, value: `${card.value}-${i}` };
          }),
        },
      },
    ],
  },
  {
    id: "deck-20",
    note: "twenty cards, for the turn's frames",
    cards: [
      {
        ...flashcards,
        title: "Spanish: twenty words",
        data: {
          topic: "Twenty words",
          cards: Array.from({ length: 20 }, (_, i) => {
            const card = (flashcards.data.cards as Array<Record<string, unknown>>)[i % 8];
            return { ...card, value: `${card.value}-${i}` };
          }),
        },
      },
    ],
  },
];

let serial = 0;
function recordOf(shown: Shown): { record?: CardRecord; errors?: unknown } {
  const { marks, pick, ...given } = shown.data;
  const shownData = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined));
  // Stored as ui_show stores it: a question starts unpicked, a deck unmarked; the pick and the marks come after.
  const stored = validateCardStructure({ components: shown.components, data: shownData });
  if (!stored.ok) return { errors: stored.errors };
  serial += 1;
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_quizcase${String(serial).padStart(9, "0")}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: shown.title,
      ...(shown.summary ? { summary: shown.summary } : {}),
      spec: stored.card as unknown as CardSpec,
      data: { ...shownData, ...(pick !== undefined ? { pick } : {}), ...(marks !== undefined ? { marks } : {}) },
      finalActions: shown.finalActions,
      wait: true,
      round: 1,
      revision: 1,
      state: shown.state ?? "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-11T00:00:00.000Z",
      updatedAt: "2026-10-11T00:00:00.000Z",
      answeredEntryId: shown.state === "answered" ? "entry-1" : null,
    } as CardRecord,
  };
}

const BUILT = CASES.map((c) => ({ c, cards: c.cards.map((shown) => ({ shown, ...recordOf(shown) })) }));

function Mount({ shown, record }: { shown: Shown; record: CardRecord }) {
  // The chat's mount holds the press it is sending; here a tap on an open question shows its answer the same way.
  const [sending, setSending] = useState<string | undefined>(shown.sending);
  const head = cardHead(record);
  const frame = cardFrame(record);
  const answered = record.state === "answered" ? record.finalActions[0] : record.state === "closed" ? true : undefined;
  return (
    <div className="text-foreground text-base" data-reply>
      {shown.before ? (
        <div className={PROSE}>
          <p>{shown.before}</p>
        </div>
      ) : null}
      <div data-ui-cards="mount" data-ui-id={record.uiId} data-state={record.state} data-frame={frame} className={frame === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}>
        {head ? <CardHead head={head} /> : null}
        <UiSurface
          card={withHeadLine(record)}
          onAction={(press) => (record.finalActions.includes(press.name) ? setSending(press.name) : undefined)}
          readOnly={answered !== undefined}
          answered={answered}
          sending={sending}
          density="comfortable"
          live
        />
      </div>
      {shown.after ? (
        <div className={PROSE}>
          <p>{shown.after}</p>
        </div>
      ) : null}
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
        <h1>Quiz gallery · {theme}</h1>
      </div>
      {cases.map(({ c, cards }) => (
        <section key={c.id} className="g-section g-chat" data-section={c.id}>
          <p className="g-label">
            {c.id}
            <small>{c.note}</small>
          </p>
          {cards.map(({ shown, record, errors }, index) =>
            record ? (
              <div key={index} style={{ marginTop: index ? 18 : 0 }}>
                <Mount shown={shown} record={record} />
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
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
