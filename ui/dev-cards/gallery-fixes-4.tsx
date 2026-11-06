/**
 * The fixes-4 gallery: the four UI faults of the live-agent check on mai at 478cef247 (private-repo/1p/plans/ui-cards/
 * live-check-3.md, private-repo/1p/plans/ui-cards/), drawn by the real chat mount (`UiCardEntry`, its lazy surface
 * and the card chunk) under an assistant-ui external store and a fake gateway that serves the live records. Nothing
 * here ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-fixes-4.html`.
 *
 * - `follow`: a column standing in for the thread's scroll viewport, holding the Valletta wake turn (chat f0429e84):
 *   the operator's ask, an earlier reply, a teammate's results, the reply that holds the card, a teammate's note
 *   after it and the reply's live tail. The card's record arrives after `?delay=` ms (default 1500), so the mount
 *   grows from its 96 px placeholder in one frame. The column follows the bottom as Thread.tsx's streaming follow
 *   does and asks `reply-start-hold.ts` whether to hold, wired as each tree's Thread.tsx wires it: where the module
 *   takes the turn (`holdsReplyStart(viewport, block)`, this lane) it reads every card after the operator's message;
 *   where it takes the reply (`holdsReplyStart(viewport, reply, block)`, main) it reads the newest assistant row,
 *   the live tail. Every animation frame is recorded in `window.__frames` for the shooter.
 * - `strip`: the headphones card (chat 97342039): a list row per product opening with a Row of a medium and a small
 *   picture.
 * - `tabs`: the Gozo card (chat 6eb63d60): four tabs over two-up tiles.
 * - `form`: the weekly report (chat 5029f8d8), a one-step form, as the agent sent it (`submitLabel: "Continue"`) and
 *   with no submit label, in the chat mount (read-only here, as no session answers it); and a form in two steps with
 *   no submit label, drawn by `UiSurface` live so its Continue can be pressed.
 *
 * The records are the live check's, read from `./fixes-4-cases.json` (untracked; written from
 * `.local/cards-shots/live-check-3/2026-10-08T18-25-49Z/<ask>-card-records.json`). `?only=<section>`, `?theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AssistantRuntimeProvider, useExternalStoreRuntime } from "@assistant-ui/react";
import "../src/index.css";
import { GatewayContext } from "../src/gateway/store";
import { UiCardEntry } from "../src/components/ui-cards/chat/UiCardEntry";
import UiSurface from "../src/components/ui-cards/UiSurface";
import type { CardRecord } from "../src/components/ui-cards/host/cardRecord";

type Tracker = { grown: (root: HTMLElement | null, after?: HTMLElement | null) => HTMLElement | null };
type HoldModule = {
  createBlockGrowthTracker: () => Tracker;
  /** This lane: `(viewport, block)`; main: `(viewport, reply, block)`. */
  holdsReplyStart: (viewport: HTMLElement, a: HTMLElement, b?: HTMLElement) => boolean;
};
const hold = Object.values(import.meta.glob<HoldModule>("../src/components/assistant-ui/thread/reply-start-hold.ts", { eager: true }))[0] ?? null;
/** Whether this tree's hold reads the whole turn (the fix) or the newest assistant row (before it). */
const scopesTurn = hold ? hold.holdsReplyStart.length === 2 : false;

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
const delay = Number(params.get("delay") ?? "1500");
/** The follow column's height in px (`?h=`); 714 is the live thread's viewport at 1280 by 900. */
const columnHeight = Number(params.get("h") ?? "714");
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

const OLD = new Date(0);

/** The least of a gateway the mount uses: `ui.cards.get` answered from the records, after a delay per card. */
function fakeGateway(records: Map<string, CardRecord>, delays: Map<string, number>) {
  return {
    status: "connected",
    error: null,
    features: { methods: ["ui.cards.get"], events: [] },
    request: async (method: string, params: { uiId?: string }) => {
      if (method !== "ui.cards.get" || !params.uiId) return { ok: true, payload: {} };
      await new Promise((resolve) => setTimeout(resolve, delays.get(params.uiId!) ?? 0));
      return { ok: true, payload: { card: records.get(params.uiId) ?? null } };
    },
    on: () => () => {},
    subscribe: () => () => {},
    onStatus: () => () => {},
  };
}

function Chat({ children }: { children: ReactNode }) {
  const runtime = useExternalStoreRuntime({ messages: [] as never[], isRunning: false, convertMessage: (m: never) => m, onNew: async () => {} });
  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}

function Card({ record, createdAt = OLD }: { record: CardRecord; createdAt?: Date }) {
  return <UiCardEntry args={{ title: record.title }} toolCallId={`call-${record.uiId}`} result={JSON.stringify({ uiId: record.uiId, status: "shown" })} isRunning={false} createdAt={createdAt} />;
}

function InReply({ record, before, after }: { record: CardRecord; before: string; after?: string }) {
  return (
    <div className="text-foreground text-base" data-reply>
      <div className={PROSE}>
        <p>{before}</p>
      </div>
      <Card record={record} />
      {after ? (
        <div className={PROSE} data-after>
          <p>{after}</p>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Stands in for the thread's viewport through the Valletta wake turn: follows the bottom as Thread.tsx's streaming
 * follow does (pinned while within 300 px of the bottom, released by a hold until the bottom is reached again) and
 * holds a tall card where this tree's module says to, wired as this tree's Thread.tsx wires it.
 */
function FollowColumn({ record }: { record: CardRecord }) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // The card is new to the page, as a card arriving mid-reply is: it enters with its move.
  const [createdAt] = useState(() => new Date());
  useEffect(() => {
    const el = viewport.current!;
    const growth = hold?.createBlockGrowthTracker() ?? null;
    let released = false;
    let stick = true;
    const onScroll = () => {
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (dist <= 2) released = false;
      stick = !released && dist <= 300;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(() => {
      const ask = el.querySelector<HTMLElement>('[data-message-id="ask"]');
      // Main's Thread.tsx reads the newest assistant row (`findCurrentAssistantReplyId`): the live tail.
      const tail = el.querySelector<HTMLElement>('[data-message-id="msg-17"]');
      const grown = scopesTurn ? (growth?.grown(content.current, ask) ?? null) : (growth?.grown(tail) ?? null);
      if (!stick) return;
      const holds = hold && grown ? (scopesTurn ? hold.holdsReplyStart(el, grown) : tail ? hold.holdsReplyStart(el, tail, grown) : false) : false;
      if (holds) {
        released = true;
        stick = false;
        el.dataset.follow = "held";
        return;
      }
      el.scrollTop = el.scrollHeight;
    });
    ro.observe(content.current!);
    el.scrollTop = el.scrollHeight;
    // Every frame: where the card's row (its first line), the card and the tail sit in the viewport.
    const frames: unknown[] = [];
    (window as unknown as { __frames: unknown[] }).__frames = frames;
    const t0 = performance.now();
    let raf = 0;
    const tick = () => {
      const top = el.getBoundingClientRect().top;
      const row = el.querySelector('[data-message-id="msg-seq-42"]')?.getBoundingClientRect();
      const card = el.querySelector('[data-ui-cards="mount"]')?.getBoundingClientRect();
      frames.push({
        t: Math.round(performance.now() - t0),
        scrollTop: Math.round(el.scrollTop),
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        firstLine: row ? Math.round(row.top - top) : null,
        cardTop: card ? Math.round(card.top - top) : null,
        cardHeight: card ? Math.round(card.height) : null,
        follow: el.dataset.follow ?? (stick ? "pinned" : "free"),
      });
      if (frames.length < 6000) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(raf);
    };
  }, []);
  return (
    <div ref={viewport} className="g-viewport" data-follow-viewport style={{ "--g-viewport-h": `${columnHeight}px` } as CSSProperties}>
      <div ref={content}>
        <div data-message-id="earlier" className={PROSE}>
          {Array.from({ length: 10 }, (_, i) => (
            <p key={i}>An earlier turn of the chat, a paragraph of the agent's reply, there so the column has something above the turn to scroll past.</p>
          ))}
        </div>
        <div data-message-id="ask" className="g-user">
          find me 4 or 5 nice hotels in Valletta for a weekend in November, with prices and pictures
        </div>
        <div data-message-id="msg-seq-39" className={PROSE}>
          <p>I’m using 13–15 November as a sample weekend for two adults. The travel specialist is checking five Valletta hotels for photos and current rates.</p>
        </div>
        <div data-message-id="msg-team-wanda" className="g-team">
          <b>Wanda</b>
          Final bounded research, checked 8 Oct 2026. No property has a defensible numerical, date-specific rate; the five sites and their photo handles are verified.
        </div>
        <div data-message-id="msg-seq-42" className="text-foreground text-base">
          <div className={PROSE}>
            <p>I have five good options and property photos. The booking sites didn’t expose reliable prices for the sample dates, so I’ll show the hotels without made-up rates.</p>
          </div>
          <Card record={record} createdAt={createdAt} />
        </div>
        <div data-message-id="msg-client-teammate" className="g-team">
          <b>Wanda</b>
          Memory suppressed (platform bug): the web_search tool returned a bot-detection challenge instead of ranked results during hotel research.
        </div>
        <div data-message-id="msg-17" className={PROSE}>
          <p>The five hotels and photos are in the card. Casa Ellul is my pick for a quiet weekend; The Embassy is better for a livelier stay.</p>
        </div>
      </div>
    </div>
  );
}

/** A form in two steps with no submit label: Continue on the first, the submit on the last. */
const TWO_STEPS = (sessionKey: string): CardRecord => ({
  version: "v0.9.1",
  catalogue: "player-one-chat@1",
  uiId: "ui_twostepstwostepstwo",
  sessionKey,
  projectId: null,
  title: "Weekly report schedule",
  spec: {
    components: [
      { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: ["who", "when"], title: "Weekly report" },
      { id: "who", component: "Column", children: ["recipient"] },
      { id: "recipient", component: "TextField", label: "Who does the report go to?", variant: "shortText", value: { path: "/answers/recipient" } },
      { id: "when", component: "Column", children: ["day"] },
      { id: "day", component: "TextField", label: "Which day of the week?", variant: "shortText", value: { path: "/answers/day" } },
    ],
  } as CardRecord["spec"],
  data: { answers: { recipient: "", day: "" } },
  finalActions: ["submit"],
  wait: true,
  round: 1,
  revision: 1,
  state: "open",
  allowedSenders: null,
  chatPending: false,
  ownerAgentId: null,
  notes: null,
  createdAt: "2026-10-08T18:30:00.000Z",
  updatedAt: "2026-10-08T18:30:00.000Z",
  answeredEntryId: null,
});

type Cases = Record<"valletta" | "headphones" | "gozo" | "report", { card: CardRecord }>;

/** The same record under another id, so two sections never share one mount. */
const copy = (record: CardRecord, uiId: string, change: (spec: CardRecord["spec"]) => CardRecord["spec"] = (spec) => spec): CardRecord => ({ ...record, uiId, spec: change(structuredClone(record.spec)) });

function Gallery() {
  const [cases, setCases] = useState<Cases | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    fetch("./fixes-4-cases.json")
      .then((response) => response.json() as Promise<Cases>)
      .then(setCases)
      .catch((error: unknown) => setFailed(String(error)));
  }, []);
  const setup = useMemo(() => {
    if (!cases) return null;
    const valletta = copy(cases.valletta.card, "ui_followfollowfollowf");
    const headphones = cases.headphones.card;
    const gozo = cases.gozo.card;
    const report = cases.report.card;
    // The report with no submit label: the form's own word for its submit.
    const reportDefault = copy(report, "ui_reportdefaultreport", (spec) => ({
      ...spec,
      components: spec.components.map((component) => {
        if (component.id !== "root") return component;
        const { submitLabel: _label, ...rest } = component as Record<string, unknown>;
        return rest as typeof component;
      }),
    }));
    const twoSteps = TWO_STEPS(report.sessionKey);
    const records = new Map([valletta, headphones, gozo, report, reportDefault, twoSteps].map((record) => [record.uiId, record]));
    const delays = new Map([[valletta.uiId, delay]]);
    return { valletta, headphones, gozo, report, reportDefault, twoSteps, gateway: fakeGateway(records, delays) };
  }, [cases]);
  useEffect(() => {
    if (!setup) return;
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, [setup]);
  const shows = (id: string) => !only || only.includes(id);
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>
          Fixes-4 gallery · {theme} · {scopesTurn ? "lane" : "main"}
        </h1>
      </div>
      {failed ? <p role="alert">{failed}</p> : null}
      {setup ? (
        <GatewayContext.Provider value={setup.gateway as never}>
          <Chat>
            {shows("follow") ? (
              <section className="g-section g-chat" data-section="follow">
                <p className="g-label">
                  follow<small>the Valletta wake turn: a tall card arrives with a teammate's note and the reply's tail after it</small>
                </p>
                <FollowColumn record={setup.valletta} />
              </section>
            ) : null}
            {shows("strip") ? (
              <section className="g-section g-chat" data-section="strip">
                <p className="g-label">
                  strip<small>a list row per product opening with a medium and a small picture</small>
                </p>
                <InReply record={setup.headphones} before="Here are three over-ear picks with Malta listings." />
              </section>
            ) : null}
            {shows("tabs") ? (
              <section className="g-section g-chat" data-section="tabs">
                <p className="g-label">
                  tabs<small>four tabs over two-up tiles</small>
                </p>
                <InReply record={setup.gozo} before="Ten Gozo hotels, by setting." />
              </section>
            ) : null}
            {shows("form") ? (
              <>
                <section className="g-section g-chat" data-section="form">
                  <p className="g-label">
                    form<small>one step, as the agent sent it: its own submit label</small>
                  </p>
                  <InReply record={setup.report} before="Tell me where the weekly report goes and when." />
                </section>
                <section className="g-section g-chat" data-section="form-default">
                  <p className="g-label">
                    form-default<small>one step, no submit label</small>
                  </p>
                  <InReply record={setup.reportDefault} before="Tell me where the weekly report goes and when." />
                </section>
                <section className="g-section g-chat" data-section="form-steps">
                  <p className="g-label">
                    form-steps<small>two steps, no submit label (drawn live, so Continue can be pressed)</small>
                  </p>
                  <div className="ui-card uc-mount uc-frame">
                    <UiSurface card={setup.twoSteps} onAction={() => {}} readOnly={false} live />
                  </div>
                </section>
              </>
            ) : null}
          </Chat>
        </GatewayContext.Provider>
      ) : null}
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
