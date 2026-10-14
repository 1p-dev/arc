/**
 * The thread-2 gallery: the three faults of the live hotels check (planning/ui-cards/lanes/thread-2.md), drawn by
 * the real chat mount (`UiCardEntry`, its lazy surface and the card chunk) under an assistant-ui external store
 * and a fake gateway that serves the records. Nothing here ships; it sits outside the app's entry graph and is
 * served by `vite` from `ui/` at `/dev-cards/gallery-thread-2.html`.
 *
 * - `head`: the turn-1 card (composed from components) between two lines of a mock reply.
 * - `tabs`: the turn-2 card (Tabs, a tab per hotel) between two lines of a mock reply.
 * - `follow` and `follow-short`: a column standing in for the thread's scroll viewport, following the bottom the
 *   way Thread.tsx's streaming follow does (a ResizeObserver on the content re-pins while within the lock band),
 *   with a reply whose card record arrives after `?delay=` ms (default 1500), so the mount grows from its 96 px
 *   placeholder in one frame. Where `src/components/assistant-ui/thread/reply-start-hold.ts` exists (this lane),
 *   the column asks it whether to hold, as Thread.tsx does; where it does not (main), the column only pins. Every
 *   animation frame is recorded in `window.__frames` for the shooter.
 * - `tabs-last` and `tabs-middle`: the same column with the turn-2 card (Tabs) as the last message, or with a later
 *   turn under it. Where `src/lib/keep-in-place.ts` exists (lane cards-tabs-2), the column offers a tab switch the
 *   thread's hold (a one-frame skip of the follow and a spacer under the last message), as Thread.tsx does; each
 *   frame records the track's place and the column's height. Shot by `gallery-tabs-2.shoot.mjs`.
 *
 * The records are the live check's, read from `./thread-2-cases.json` (untracked; copy it from
 * `.local/cards-shots/live-check/2026-10-08T09-33-55Z/card-records.json`). `?only=<section>`, `?theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AssistantRuntimeProvider, useExternalStoreRuntime } from "@assistant-ui/react";
import "../src/index.css";
import { GatewayContext } from "../src/gateway/store";
import { UiCardEntry } from "../src/components/ui-cards/chat/UiCardEntry";
import type { CardRecord } from "../src/components/ui-cards/host/cardRecord";

type HoldModule = {
  createBlockGrowthTracker: () => { grown: (root: HTMLElement | null, after?: HTMLElement | null) => HTMLElement | null };
  /** `(viewport, block)` since lane cards-fixes-4 (the row is read from the block); `(viewport, reply, block)` before. */
  holdsReplyStart: (viewport: HTMLElement, a: HTMLElement, b?: HTMLElement) => boolean;
  // The tab switch's hold (lane cards-tabs-2); absent before it.
  createFollowSkip?: () => { set(): void; take(): boolean };
  createBottomSpacer?: (spacer: HTMLElement) => { extend(px: number): void; trim(viewport: HTMLElement): void; height(): number };
};
type KeepModule = { registerScrollerHold: (scroller: Element, hold: { skipFollow(): void; extendBottom(px: number): void }) => () => void };
// Present on this lane, absent on main: the "before" shots run this page against main's tree.
const hold = Object.values(import.meta.glob<HoldModule>("../src/components/assistant-ui/thread/reply-start-hold.ts", { eager: true }))[0] ?? null;
const keep = Object.values(import.meta.glob<KeepModule>("../src/lib/keep-in-place.ts", { eager: true }))[0] ?? null;

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
const delay = Number(params.get("delay") ?? "1500");
/** The follow column's height in px (`?h=`), so a tabs card's track can be in view while the column is at its bottom. */
const columnHeight = params.get("h");
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

const OLD = new Date(0);
const SHORT: Omit<CardRecord, "uiId" | "sessionKey"> = {
  version: "v0.9.1",
  catalogue: "player-one-chat@1",
  projectId: null,
  title: "Two stays to compare",
  summary: "Fri 13 to Sun 15 November · 2 adults, 1 room",
  spec: {
    components: [
      { id: "root", component: "Column", children: ["a", "b"] },
      { id: "a", component: "Card", child: "a1" },
      { id: "a1", component: "Column", children: ["an", "ad"] },
      { id: "an", component: "Text", variant: "h4", text: "Casa Ellul" },
      { id: "ad", component: "Text", variant: "body", text: "A quiet Victorian townhouse, eight rooms." },
      { id: "b", component: "Card", child: "b1" },
      { id: "b1", component: "Column", children: ["bn", "bd"] },
      { id: "bn", component: "Text", variant: "h4", text: "The Embassy Valletta" },
      { id: "bd", component: "Text", variant: "body", text: "A lively rooftop and a pool over the city." },
    ],
  } as CardRecord["spec"],
  data: {},
  finalActions: [],
  wait: false,
  round: 1,
  revision: 1,
  state: "open",
  allowedSenders: null,
  chatPending: false,
  ownerAgentId: null,
  notes: null,
  createdAt: "2026-10-08T09:40:00.000Z",
  updatedAt: "2026-10-08T09:40:00.000Z",
  answeredEntryId: null,
};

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

function InReply({ record }: { record: CardRecord }) {
  return (
    <div className="text-foreground text-base" data-reply>
      <div className={PROSE}>
        <p>Wanda found five stays in Valletta for a weekend in November. Here they are.</p>
      </div>
      <Card record={record} />
      <div className={PROSE} data-after>
        <p>Want me to check live rates for any of these?</p>
      </div>
    </div>
  );
}

/**
 * Stands in for the thread's viewport: follows the bottom as Thread.tsx's streaming follow does (pinned while within
 * 300 px of the bottom, released by a hold until the bottom is reached again), holds a tall card where the lane's
 * module says to, and offers a tab switch the thread's hold (a one-frame skip and a bottom spacer) where those
 * exist. `after` is what follows the card in the thread (a card in the middle); without it the card is last.
 */
function FollowColumn({ record, after }: { record: CardRecord; after?: ReactNode }) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const spacerEl = useRef<HTMLDivElement>(null);
  // The card is new to the page, as a card arriving mid-reply is: it enters with its move.
  const [createdAt] = useState(() => new Date());
  useEffect(() => {
    const el = viewport.current!;
    const growth = hold?.createBlockGrowthTracker() ?? null;
    const skip = hold?.createFollowSkip?.() ?? null;
    const bottom = hold?.createBottomSpacer && spacerEl.current ? hold.createBottomSpacer(spacerEl.current) : null;
    const off = keep && skip && bottom ? keep.registerScrollerHold(el, { skipFollow: skip.set, extendBottom: bottom.extend }) : () => {};
    let released = false;
    let stick = true;
    const onScroll = () => {
      bottom?.trim(el);
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (dist <= 2) released = false;
      stick = !released && dist <= 300;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(() => {
      const reply = el.querySelector<HTMLElement>('[data-message-id="reply"]');
      const grown = growth?.grown(reply) ?? null;
      if (skip?.take()) return;
      if (!stick) return;
      if (hold && grown && reply && (hold.holdsReplyStart.length === 2 ? hold.holdsReplyStart(el, grown) : hold.holdsReplyStart(el, reply, grown))) {
        released = true;
        stick = false;
        el.dataset.follow = "held";
        return;
      }
      el.scrollTop = el.scrollHeight;
    });
    ro.observe(content.current!);
    el.scrollTop = el.scrollHeight;
    // Every frame: where the reply, the card and its track sit in the viewport, and the column's height.
    const frames: unknown[] = [];
    (window as unknown as { __frames: unknown[] }).__frames = frames;
    const t0 = performance.now();
    let raf = 0;
    const tick = () => {
      const top = el.getBoundingClientRect().top;
      const reply = el.querySelector('[data-message-id="reply"]')?.getBoundingClientRect();
      const card = el.querySelector('[data-ui-cards="mount"]')?.getBoundingClientRect();
      const track = el.querySelector(".uc-tabs > .uc-track")?.getBoundingClientRect();
      frames.push({
        t: Math.round(performance.now() - t0),
        scrollTop: Math.round(el.scrollTop),
        scrollHeight: el.scrollHeight,
        replyTop: reply ? Math.round(reply.top - top) : null,
        cardTop: card ? Math.round(card.top - top) : null,
        cardHeight: card ? Math.round(card.height) : null,
        trackTop: track ? Math.round((track.top - top) * 10) / 10 : null,
        spacer: bottom?.height() ?? 0,
        follow: el.dataset.follow ?? (stick ? "pinned" : "free"),
      });
      if (frames.length < 6000) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      off();
      ro.disconnect();
      el.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(raf);
    };
  }, []);
  return (
    <div ref={viewport} className="g-viewport" data-follow-viewport style={columnHeight ? ({ "--g-viewport-h": `${Number(columnHeight)}px` } as CSSProperties) : undefined}>
      <div ref={content}>
        <div data-message-id="earlier" className={PROSE}>
          {Array.from({ length: 14 }, (_, i) => (
            <p key={i}>An earlier turn of the chat, a paragraph of the agent's reply, there so the column has something above the reply to scroll past.</p>
          ))}
        </div>
        <div data-message-id="user" className="g-user">
          find me 4 or 5 nice hotels in Valletta for a weekend in November, with prices and pictures
        </div>
        <div data-message-id="reply" className="text-foreground text-base">
          <div className={PROSE}>
            <p>Wanda found five stays in Valletta for a weekend in November. Here they are.</p>
          </div>
          <Card record={record} createdAt={createdAt} />
        </div>
        {after}
      </div>
      <div ref={spacerEl} data-thread-spacer aria-hidden />
    </div>
  );
}

/** A later turn, so the card sits in the middle of the thread. */
const LATER = (
  <>
    <div data-message-id="user-2" className="g-user">
      which of these is quietest?
    </div>
    <div data-message-id="reply-2" className={PROSE}>
      <p>Casa Ellul: eight rooms on a side street, and no bar.</p>
    </div>
  </>
);

type Cases = Record<string, { card: CardRecord }>;

function Gallery() {
  const [cases, setCases] = useState<Cases | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    fetch("./thread-2-cases.json")
      .then((response) => response.json() as Promise<Cases>)
      .then(setCases)
      .catch((error: unknown) => setFailed(String(error)));
  }, []);
  const setup = useMemo(() => {
    if (!cases) return null;
    const [stays, tabs] = Object.values(cases).map((c) => c.card);
    const follow: CardRecord = { ...stays, uiId: "ui_followfollowfollowf" };
    const short: CardRecord = { ...SHORT, uiId: "ui_shortshortshortshor", sessionKey: stays.sessionKey };
    const records = new Map([stays, tabs, follow, short].map((record) => [record.uiId, record]));
    const delays = new Map([
      [follow.uiId, delay],
      [short.uiId, delay],
    ]);
    return { stays, tabs, follow, short, gateway: fakeGateway(records, delays) };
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
        <h1>Thread-2 gallery · {theme} · {hold ? "lane" : "main"}</h1>
      </div>
      {failed ? <p role="alert">{failed}</p> : null}
      {setup ? (
        <GatewayContext.Provider value={setup.gateway as never}>
          <Chat>
            {shows("head") ? (
              <section className="g-section g-chat" data-section="head">
                <p className="g-label">head<small>a card composed from components: the record's title and summary</small></p>
                <InReply record={setup.stays} />
              </section>
            ) : null}
            {shows("tabs") ? (
              <section className="g-section g-chat" data-section="tabs">
                <p className="g-label">tabs<small>a tab per hotel, each a different height</small></p>
                <InReply record={setup.tabs} />
              </section>
            ) : null}
            {shows("follow") ? (
              <section className="g-section g-chat" data-section="follow">
                <p className="g-label">follow<small>a tall card arrives while the column follows the bottom</small></p>
                <FollowColumn record={setup.follow} />
              </section>
            ) : null}
            {shows("follow-short") ? (
              <section className="g-section g-chat" data-section="follow-short">
                <p className="g-label">follow-short<small>a short card arrives while the column follows the bottom</small></p>
                <FollowColumn record={setup.short} />
              </section>
            ) : null}
            {shows("tabs-last") ? (
              <section className="g-section g-chat" data-section="tabs-last">
                <p className="g-label">tabs-last<small>the tabs card is the last message, the column pinned to its bottom</small></p>
                <FollowColumn record={setup.tabs} />
              </section>
            ) : null}
            {shows("tabs-middle") ? (
              <section className="g-section g-chat" data-section="tabs-middle">
                <p className="g-label">tabs-middle<small>the tabs card with a later turn under it</small></p>
                <FollowColumn record={setup.tabs} after={LATER} />
              </section>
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
