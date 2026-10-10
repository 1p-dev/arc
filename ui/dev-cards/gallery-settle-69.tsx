/**
 * The settle-69 gallery: rulings 69 and 70 drawn as the chat draws a card, in the mount (`ui-card uc-mount`, or the
 * frame) through the real `UiSurface`, the engine, the binding and the registry, with the record's head over it and
 * between two lines of a mock reply. Every card is the recipe as it ships (runtime/assets/ui-cards/recipes), first
 * stored as `ui_show` would store it, through the canon's own `validateCardStructure`.
 *
 * - `status-running`: the status recipe while the job runs (its pill busy): the current phase's spinner turns.
 * - `status-settled`: the same card paused (its pill not busy): the same arc stands still.
 * - `places`: the places recipe with Ember & Rye picked, its detail open; Answer settles it as the chat does once
 *   the record is answered (the detail folds), Reopen gives it back (the detail shows again on the picked row).
 * - `places-thread`: the same card last in a short scrolling thread at its bottom, the scroller's hold registered
 *   with the thread's own helpers (lib/keep-in-place.ts, `createBottomSpacer` from reply-start-hold.ts), so the
 *   shooter can read every frame of the fold and see that nothing above the card moves.
 * - `products`: the products recipe, each picture square at the tile's width and filled (DECISIONS 70).
 *
 * `?theme=dark`, `?only=<section>,<section>`. Served by `vite` from `ui/` at `/dev-cards/gallery-settle-69.html`;
 * `gallery-settle-69.shoot.mjs` shoots it beside the demo, measures both and records the frames. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useRef, useState } from "react";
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
import { registerScrollerHold } from "../src/lib/keep-in-place";
import { createBottomSpacer } from "../src/components/assistant-ui/thread/reply-start-hold";
import STATUS from "../../runtime/assets/ui-cards/recipes/progress.json";
import PLACES from "../../runtime/assets/ui-cards/recipes/rows-that-open.json";
import PRODUCTS from "../../runtime/assets/ui-cards/recipes/product-tiles.json";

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
  recipe: Recipe;
  data?: Record<string, unknown>;
  before: string;
  after: string;
  /** Drawn with Answer and Reopen under it: the chat's answered and reopened states, as the record moves. */
  answerable?: boolean;
  /** Drawn last in a short scrolling thread, at its bottom, with the thread's hold registered. */
  thread?: boolean;
};

const status = STATUS as Recipe;
const RUNNING = { ...status.data, description: "About 4 min left", state: { label: "Running", tone: "info", busy: true }, current: 2, progress: 0.5 };
const PAUSED = { ...RUNNING, description: "Paused at 14:32", state: { label: "Paused", tone: "warning", busy: false } };
const PICKED = { ...(PLACES as Recipe).data, selection: "ember" };

const CASES: Case[] = [
  { id: "status-running", note: "the job running, its pill busy: the current phase's spinner turns", recipe: status, data: RUNNING, before: "On it. This card updates as I go; you can keep chatting.", after: "Broken links get fixed before I switch the domain over." },
  { id: "status-settled", note: "the same card paused, its pill not busy: the same arc stands still", recipe: status, data: PAUSED, before: "On it. This card updates as I go; you can keep chatting.", after: "Broken links get fixed before I switch the domain over." },
  { id: "places", note: "Ember & Rye picked, its detail open; Answer folds it, Reopen shows it again", recipe: PLACES as Recipe, data: PICKED, answerable: true, before: "Three good options with a table tonight. Tap one for details.", after: "All three can take four at 19:30; Ember & Rye is the shortest walk." },
  { id: "places-thread", note: "the same card last in a thread at its bottom: the fold moves nothing above it", recipe: PLACES as Recipe, data: PICKED, answerable: true, thread: true, before: "Three good options with a table tonight. Tap one for details.", after: "All three can take four at 19:30; Ember & Rye is the shortest walk." },
  { id: "products", note: "each picture square at the tile's width and filled (DECISIONS 70)", recipe: PRODUCTS as Recipe, before: "Three top-spec desktops, one of each kind, with the makers' own UK prices.", after: "The Legion is the best value for games and creative work; the P8 if you need ECC memory and on-site support." },
];

function recordOf(c: Case, serial: number, answered: boolean, revision: number): { record?: CardRecord; errors?: unknown } {
  const data = c.data ?? c.recipe.data ?? {};
  const stored = validateCardStructure({ components: c.recipe.components, data });
  if (!stored.ok) return { errors: stored.errors };
  const finalActions = c.recipe.finalActions ?? [];
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_settle69case${String(serial).padStart(7, "0")}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: c.recipe.title,
      summary: c.recipe.summary,
      spec: stored.card as unknown as CardSpec,
      data,
      finalActions,
      wait: finalActions.length > 0,
      round: 1,
      revision,
      state: answered ? "answered" : "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-10T00:00:00.000Z",
      updatedAt: "2026-10-10T00:00:00.000Z",
      answeredEntryId: answered ? "entry-1" : null,
    } as CardRecord,
  };
}

function Mount({ c, serial }: { c: Case; serial: number }) {
  const [answered, setAnswered] = useState(false);
  const [revision, setRevision] = useState(1);
  const [log, setLog] = useState<string[]>([]);
  const { record, errors } = recordOf(c, serial, answered, revision);
  if (!record) return <pre className="g-log" role="alert">{JSON.stringify(errors, null, 1)}</pre>;
  const onAction = (press: UiPress) => setLog((lines) => [...lines, JSON.stringify({ name: press.name, values: press.values })].slice(-3));
  const framing = cardFrame(record);
  const head = cardHead(record);
  const reply = (
    <div className="text-foreground text-base" data-reply>
      <div className={PROSE}>
        <p data-above>{c.before}</p>
      </div>
      <div
        data-ui-cards="mount"
        data-ui-id={record.uiId}
        data-state={record.state}
        data-tag={answered ? "answered" : undefined}
        data-frame={framing}
        className={framing === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}
      >
        {head ? <CardHead head={head} /> : null}
        <UiSurface card={record} onAction={onAction} readOnly={answered} density="comfortable" answered={answered ? "choose" : undefined} live />
        {answered ? <AnsweredTag id="answered" text="Booked" reopenable onAction={() => {}} readOnly={false} density="comfortable" live /> : null}
      </div>
      <div className={PROSE}>
        <p>{c.after}</p>
      </div>
    </div>
  );
  return (
    <>
      {c.thread ? <Thread>{reply}</Thread> : reply}
      {c.answerable ? (
        <div className="g-controls">
          <button type="button" data-answer onClick={() => setAnswered(true)}>
            Answer
          </button>
          <button
            type="button"
            data-reopen
            onClick={() => {
              setAnswered(false);
              setRevision((r) => r + 1);
            }}
          >
            Reopen
          </button>
        </div>
      ) : null}
      {log.length ? <pre className="g-log text-muted-foreground" data-log>{log.join("\n")}</pre> : null}
    </>
  );
}

/** A short thread: earlier lines, then the reply with its card last, scrolled to the bottom, the thread's hold registered. */
function Thread({ children }: { children: React.ReactNode }) {
  const scroller = useRef<HTMLDivElement>(null);
  const spacer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroller.current;
    const room = spacer.current;
    if (!el || !room) return;
    const bottom = createBottomSpacer(room);
    const off = registerScrollerHold(el, { skipFollow: () => {}, extendBottom: (px) => bottom.extend(px) });
    const onScroll = () => bottom.trim(el);
    el.addEventListener("scroll", onScroll, { passive: true });
    // At the bottom once the card has drawn its rows.
    const settle = requestAnimationFrame(() => requestAnimationFrame(() => (el.scrollTop = el.scrollHeight)));
    return () => {
      off();
      el.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(settle);
    };
  }, []);
  return (
    <div ref={scroller} className="g-thread" data-thread>
      {["Somewhere for dinner tonight near Borough, for four.", "Looking now: places with a table for four at 19:30, within a short walk."].map((line) => (
        <div key={line} className={PROSE} data-earlier>
          <p>{line}</p>
        </div>
      ))}
      {children}
      <div ref={spacer} data-spacer />
    </div>
  );
}

function Gallery() {
  const cases = CASES.map((c, index) => ({ c, serial: index + 1 })).filter(({ c }) => !only || only.includes(c.id));
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, []);
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Settle-69 gallery · {theme}</h1>
      </div>
      {cases.map(({ c, serial }) => (
        <section key={c.id} className="g-section g-chat" data-section={c.id}>
          <p className="g-label">
            {c.id}
            <small>{c.note}</small>
          </p>
          <Mount c={c} serial={serial} />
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
