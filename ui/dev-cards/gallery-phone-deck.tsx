/**
 * The deck on a phone (DECISIONS 95 and 96, planning/ui-cards/lanes/phone-deck.md): three decks as the chat draws them,
 * in a stream that scrolls on its own container, for the strip under the phone breakpoint and the fan above it.
 *
 * - `five`: the fanned-cards record stored before the recipe was retired (`retired-fanned-cards.json`), five car sites
 *   with pictures, as the live check opened it at 390.
 * - `twelve`: the same twelve times over, each repeat a picture address of its own, with Choose (the deck's action).
 * - `flash`: the operator's honeybee flashcards (`flip-cards`, twelve cards with long questions), marked as the chat
 *   marks them: a press that settles the card is sent, then answers it; Start over after the answer reopens it.
 *
 * Every press is logged on its section (`data-presses`). `?theme=dark`. Shot and measured by
 * `gallery-phone-deck.shoot.mjs`; served by `vite` from `ui/` at `/dev-cards/gallery-phone-deck.html`. Nothing here ships.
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
import { REOPEN_ACTION } from "../src/components/ui-cards/host/canon";
import retiredFan from "../../runtime/src/ui-cards/fixtures/retired-fanned-cards.json";
import FLASHCARDS from "../../runtime/assets/ui-cards/recipes/flip-cards.json";

const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

type Item = Record<string, unknown> & { title: string; value: string; image?: string; images?: Array<{ image: string; alt: string }> };

/** A picture address of its own for the k-th repeat, so each face decodes its own bitmap. */
const again = (url: string | undefined, k: number) => (url && k > 0 ? `${url}${url.includes("?") ? "&" : "?"}deck=${k}` : url);

const fan = retiredFan.record as unknown as CardRecord;

/** The car sites with `count` items, the five repeated and named apart; with `choose`, the deck offers Choose. */
function cars(count: number, choose: boolean, uiId: string): CardRecord {
  const base = (fan.data as { items: Item[] }).items;
  const items = Array.from({ length: count }, (_, i) => {
    const k = Math.floor(i / base.length);
    const item = base[i % base.length];
    if (k === 0) return item;
    return { ...item, value: `${item.value} ${k + 1}`, title: `${item.title} (${k + 1})`, image: again(item.image, k), images: item.images?.map((p) => ({ ...p, image: again(p.image, k) as string })) };
  });
  const components = (fan.spec.components as Array<Record<string, unknown>>).map((c) =>
    c.component === "CardStack" && choose ? { ...c, label: `${count} car sites in Germany`, choose: true, action: { event: { name: "choose" } } } : c.component === "CardStack" ? { ...c, label: `${count} car sites in Germany` } : c,
  );
  return { ...fan, uiId, title: `${count} car sites in Germany`, spec: { ...fan.spec, components } as CardSpec, data: { ...fan.data, items }, finalActions: choose ? ["choose"] : fan.finalActions, wait: choose };
}

type Recipe = { title: string; components: unknown[]; data: Record<string, unknown>; finalActions: string[] };
const recipe = FLASHCARDS as Recipe;
/** The operator's deck (gallery-flashcards.tsx): a short value, a long question, the answer, an example. */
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

function flashcards(): CardRecord {
  const data = { topic: "Honeybees", cards: HONEYBEES };
  const stored = validateCardStructure({ components: recipe.components, data });
  if (!stored.ok) throw new Error(JSON.stringify(stored.errors));
  return { ...fan, uiId: "ui_phonedeckflash00001", title: "Honeybees", summary: "12 cards · turn each over, then mark it", spec: stored.card as unknown as CardSpec, data, recipe: { name: "flip-cards" }, finalActions: recipe.finalActions, wait: true } as CardRecord;
}

const CASES: Array<{ id: string; note: string; before: string; record: CardRecord }> = [
  { id: "five", note: "five car sites with pictures, as the live check opened them at 390", before: "Google's top hits are below. Tap the stack to see them all.", record: cars(5, false, "ui_phonedeckfive000001") },
  { id: "twelve", note: "twelve, with Choose", before: "Twelve sites; pick the one you want me to look at closely.", record: cars(12, true, "ui_phonedecktwelve0001") },
  { id: "flash", note: "the honeybee flashcards, twelve long questions", before: "Twelve cards from your passage on honeybees. Turn each card over, then say whether you knew it.", record: flashcards() },
];

/** How long the stand-in runtime takes to settle a press, as a round trip would. */
const ROUND_TRIP_MS = 250;

/** The chat's mount, as far as a deck needs it (gallery-flashcards.tsx): a press settles the card, a reopen opens it again. */
function Mount({ id, before, initial }: { id: string; before: string; initial: CardRecord }) {
  const [record, setRecord] = useState(initial);
  const [sending, setSending] = useState<string | undefined>();
  const [presses, setPresses] = useState<Array<{ name: string; values: Record<string, unknown> }>>([]);
  const send = (press: UiPress) => {
    if (sending) return;
    setPresses((was) => [...was, { name: press.name, values: press.values }]);
    setSending(press.name);
    setTimeout(() => {
      setSending(undefined);
      if (press.name === REOPEN_ACTION) setRecord((was) => ({ ...was, state: "open", round: was.round + 1, revision: was.revision + 1, answeredEntryId: null, data: { ...was.data, ...press.values } }));
      else if (record.finalActions.includes(press.name)) setRecord((was) => ({ ...was, state: "answered", data: { ...was.data, ...press.values }, answeredEntryId: "entry" }));
    }, ROUND_TRIP_MS);
  };
  const reopen = (values?: Record<string, unknown>) => send({ name: REOPEN_ACTION, values: values ?? {} });
  const head = cardHead(record);
  const frame = cardFrame(record);
  const settled = record.state === "answered" || record.state === "closed";
  return (
    <div className="text-foreground text-base" data-reply data-presses={JSON.stringify(presses)} data-mount-state={record.state}>
      <div className={PROSE}>
        <p>{before}</p>
      </div>
      <div data-ui-cards="mount" data-ui-id={record.uiId} data-state={record.state} data-frame={frame} className={frame === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}>
        {head ? <CardHead head={head} /> : null}
        <UiSurface
          card={withHeadLine(record)}
          onAction={send}
          readOnly={settled || sending !== undefined}
          answered={record.state === "answered" ? (record.finalActions[0] ?? true) : undefined}
          sending={sending}
          density="comfortable"
          live
          reopen={record.state === "answered" ? reopen : undefined}
        />
        {settled ? <AnsweredTag id="answered" text="Answered" reopenable onAction={() => reopen()} readOnly={false} density="comfortable" live /> : null}
      </div>
      <span hidden data-section-mount={id} />
    </div>
  );
}

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, []);
  return (
    <div className="g-stream">
      <div className="g-chat">
        {CASES.map((c) => (
          <section key={c.id} data-section={c.id}>
            <p className="g-label">
              {c.id}
              <small>{c.note}</small>
            </p>
            <Mount id={c.id} before={c.before} initial={c.record} />
          </section>
        ))}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
