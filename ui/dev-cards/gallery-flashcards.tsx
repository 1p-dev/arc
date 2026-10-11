/**
 * The flashcards gallery (DECISIONS 93, planning/ui-cards/lanes/flashcards.md): the operator's live deck, twelve
 * honeybee cards from a pasted passage with long questions, drawn through the `flip-cards` recipe as the chat draws a
 * card: stored as `ui_show` stores it (the canon's own `validateCardStructure`), in the mount with the chat's head, then
 * the real `UiSurface`. The mount stands in for the chat's (chat/UiCardEntry.tsx): a press that settles the card is
 * sent, then answers it (its values written into the data, as the runtime does); the answered tag's round x and the
 * deck's Start over reopen it (the next round and revision, the answer's data kept, as the runtime's reopen does).
 * Every press is logged on its section (`data-presses`), so the shooter can say what each press does.
 *
 * Sections: the deck unmarked; five marked; every card marked; answered with Done; a deck stored before this lane
 * (the recipe's Spanish words, answered with Done after three marks). The fan, the turn, the marks and the end are
 * reached by `gallery-flashcards.shoot.mjs`, which clicks. `?theme=dark`, `?only=<section>,<section>`. Built with
 * `vite.gallery.config.ts` (GALLERY=gallery-flashcards) and served by `vite preview`. Nothing here ships.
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
import { cardHead, withHeadLine } from "../src/components/ui-cards/chat/head";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION, REOPEN_ACTION } from "../src/components/ui-cards/host/canon";
import FLASHCARDS from "../../runtime/assets/ui-cards/recipes/flip-cards.json";

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

type Recipe = { title: string; summary?: string; components: unknown[]; data: Record<string, unknown>; finalActions: string[] };
const recipe = FLASHCARDS as Recipe;

/** The operator's deck as the agent filled it from the passage: a short value, a long question, the answer, an example. */
const HONEYBEES = [
  ["waggle", "What dance does a forager perform to tell her sisters the direction and distance of a food source more than about 100 metres away?", "The waggle dance", "The angle of the waggle run from vertical is the angle of the food from the sun."],
  ["round", "Which dance tells the colony that food is close to the hive, without giving its direction?", "The round dance", "Used for food within about 50 metres."],
  ["queen-eggs", "How many eggs can a healthy queen lay in a single day at the height of the season?", "Up to about 2,000", "More than her own body weight in eggs."],
  ["drones", "What is the only job of the drones, the colony's male bees?", "Mating with a young queen from another colony", "They are driven out of the hive in autumn."],
  ["royal-jelly", "What do nurse bees feed a larva so that it develops into a queen instead of a worker?", "Royal jelly, for its whole larval life", "Worker larvae get it only for their first three days."],
  ["propolis", "What is the resinous substance bees collect from tree buds and use to seal small gaps in the hive?", "Propolis", "Sometimes called bee glue."],
  ["lifespan", "How long does a worker bee usually live during the busy summer months?", "About five to six weeks", "Winter bees can live for several months."],
  ["flowers", "Roughly how many flowers must the foragers visit to make a single pound of honey?", "About two million", "Flying around 55,000 miles between them."],
  ["hexagons", "Why do honeybees build the cells of their comb as hexagons rather than circles or squares?", "Hexagons tile with no gaps and hold the most honey for the least wax", "A shape mathematicians call the honeycomb conjecture."],
  ["swarm", "What happens when a colony swarms in late spring?", "The old queen leaves with about half the workers to found a new colony", "A new queen takes over the old hive."],
  ["sun", "What does a forager use as her point of reference when she gives the direction of a food source?", "The position of the sun", "She corrects for its movement during the day."],
  ["wax", "Which glands on a worker's body produce the wax the colony builds its comb from?", "Four pairs of wax glands under the abdomen", "Workers make most wax at 12 to 18 days old."],
].map(([value, front, back, example]) => ({ value, front, back, example }));

const values = HONEYBEES.map((card) => card.value);
const markOf = (count: number, misses: string[] = []) => Object.fromEntries(values.slice(0, count).map((value) => [value, misses.includes(value) ? "not-yet" : "knew"]));
const MISSES = ["round", "royal-jelly", "flowers"];

type Shown = {
  title: string;
  summary?: string;
  data: Record<string, unknown>;
  state?: CardRecord["state"];
  before?: string;
  /** The deck stored before this lane: the recipe's own data. */
  components?: unknown[];
};
type Case = { id: string; note: string; shown: Shown };

const honeybees = (data: Record<string, unknown> = {}, state?: CardRecord["state"], before?: string): Shown => ({
  title: "Honeybees",
  summary: "12 cards · turn each over, then mark it",
  data: { topic: "Honeybees", cards: HONEYBEES, ...data },
  state,
  before,
});

const CASES: Case[] = [
  { id: "deck", note: "the live deck before any card is turned", shown: honeybees({}, undefined, "Twelve cards from your passage on honeybees. Turn each card over, then say whether you knew it.") },
  { id: "deck-mid", note: "five cards marked, two not yet: mid-deck", shown: honeybees({ marks: markOf(5, MISSES) }) },
  { id: "deck-all", note: "every card marked, three not yet: the end, before the deck's answer is sent", shown: honeybees({ marks: markOf(12, MISSES) }) },
  { id: "deck-answered", note: "answered with every card marked: the result at rest", shown: honeybees({ marks: markOf(12, MISSES) }, "answered") },
  {
    id: "deck-stored",
    note: "a deck stored before this lane, answered with Done after three marks (the recipe's Spanish words)",
    shown: { title: recipe.title, summary: recipe.summary, data: { ...recipe.data, marks: { manzana: "knew", pan: "not-yet", queso: "knew" } }, state: "answered" },
  },
];

let serial = 0;
function recordOf(shown: Shown): { record?: CardRecord; errors?: unknown } {
  const { marks, ...given } = shown.data;
  // Stored as ui_show stores it: a deck starts unmarked; the marks come after.
  const stored = validateCardStructure({ components: shown.components ?? recipe.components, data: given });
  if (!stored.ok) return { errors: stored.errors };
  serial += 1;
  const answered = shown.state === "answered";
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_flashcase${String(serial).padStart(8, "0")}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: shown.title,
      ...(shown.summary ? { summary: shown.summary } : {}),
      spec: stored.card as unknown as CardSpec,
      data: { ...given, ...(marks !== undefined ? { marks } : {}) },
      finalActions: recipe.finalActions,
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
      answeredEntryId: answered ? "entry-1" : null,
    } as CardRecord,
  };
}

const BUILT = CASES.map((c) => ({ c, ...recordOf(c.shown) }));

/** How long the stand-in runtime takes to settle a press, as a round trip would. */
const ROUND_TRIP_MS = 250;

/**
 * The chat's mount, as far as a deck needs it (chat/UiCardEntry.tsx): read-only while a press is on its way or once the
 * card is settled; the press's action shows its spinner, then the card is answered with the press's values in its data;
 * the answered tag's round x, or the deck's own reopen, opens it again at the next round and revision.
 */
function Mount({ id, shown, initial }: { id: string; shown: Shown; initial: CardRecord }) {
  const [record, setRecord] = useState(initial);
  const [sending, setSending] = useState<string | undefined>();
  const [answeredBy, setAnsweredBy] = useState<string | undefined>(initial.state === "answered" ? initial.finalActions[0] : undefined);
  const [presses, setPresses] = useState<Array<{ name: string; values: Record<string, unknown> }>>([]);
  const send = (press: UiPress) => {
    if (sending) return;
    setPresses((was) => [...was, { name: press.name, values: press.values }]);
    setSending(press.name);
    setTimeout(() => {
      setSending(undefined);
      if (press.name === REOPEN_ACTION) {
        setAnsweredBy(undefined);
        setRecord((was) => ({ ...was, state: "open", round: was.round + 1, revision: was.revision + 1, answeredEntryId: null }));
      } else if (record.finalActions.includes(press.name)) {
        setAnsweredBy(press.name);
        setRecord((was) => ({ ...was, state: "answered", data: { ...was.data, ...press.values }, answeredEntryId: "entry" }));
      }
    }, ROUND_TRIP_MS);
  };
  const reopen = () => send({ name: REOPEN_ACTION, values: {} });
  const head = cardHead(record);
  const frame = cardFrame(record);
  const settled = record.state === "answered" || record.state === "closed";
  const answered = record.state === "answered" ? (answeredBy ?? true) : record.state === "closed" ? true : undefined;
  const surface = {
    card: withHeadLine(record),
    onAction: send,
    readOnly: settled || sending !== undefined,
    answered,
    sending,
    density: "comfortable" as const,
    live: true,
    // The chat lends the reopen to an answered card it may change (chat/UiCardEntry.tsx).
    reopen: record.state === "answered" ? reopen : undefined,
  };
  return (
    <div className="text-foreground text-base" data-reply data-presses={JSON.stringify(presses)} data-mount-state={record.state} data-revision={record.revision} data-section-mount={id}>
      {shown.before ? (
        <div className={PROSE}>
          <p>{shown.before}</p>
        </div>
      ) : null}
      <div data-ui-cards="mount" data-ui-id={record.uiId} data-state={record.state} data-frame={frame} className={frame === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}>
        {head ? <CardHead head={head} /> : null}
        <UiSurface {...surface} />
        {settled ? <AnsweredTag id="answered" text="Answered" reopenable onAction={reopen} readOnly={false} density="comfortable" live /> : null}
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
        <h1>Flashcards gallery · {theme}</h1>
      </div>
      {cases.map(({ c, record, errors }) => (
        <section key={c.id} className="g-section g-chat" data-section={c.id}>
          <p className="g-label">
            {c.id}
            <small>{c.note}</small>
          </p>
          {record ? (
            <Mount id={c.id} shown={c.shown} initial={record} />
          ) : (
            <pre className="g-log" role="alert">
              {JSON.stringify(errors, null, 1)}
            </pre>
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
