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
 *
 * The records are the live check's, read from `./thread-2-cases.json` (untracked; copy it from
 * `.local/cards-shots/live-check/2026-10-08T09-33-55Z/card-records.json`). `?only=<section>`, `?theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AssistantRuntimeProvider, useExternalStoreRuntime } from "@assistant-ui/react";
import "../src/index.css";
import { GatewayContext } from "../src/gateway/store";
import { UiCardEntry } from "../src/components/ui-cards/chat/UiCardEntry";
import type { CardRecord } from "../src/components/ui-cards/host/cardRecord";

type HoldModule = {
  createBlockGrowthTracker: () => { grown: (reply: HTMLElement | null) => HTMLElement | null };
  holdsReplyStart: (viewport: HTMLElement, reply: HTMLElement, block: HTMLElement) => boolean;
};
// Present on this lane, absent on main: the "before" shots run this page against main's tree.
const hold = Object.values(import.meta.glob<HoldModule>("../src/components/assistant-ui/thread/reply-start-hold.ts", { eager: true }))[0] ?? null;

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
const delay = Number(params.get("delay") ?? "1500");
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

const OLD = new Date(0);
const SHORT: Omit<CardRecord, "uiId" | "sessionKey"> = {
  version: "v0.9.1",
  catalogue: "easy-chat@1",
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

/** Stands in for the thread's viewport: follows the bottom as Thread.tsx's streaming follow does, and holds where the lane's module says to. */
function FollowColumn({ record }: { record: CardRecord }) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // The card is new to the page, as a card arriving mid-reply is: it enters with its move.
  const [createdAt] = useState(() => new Date());
  useEffect(() => {
    const el = viewport.current!;
    const growth = hold?.createBlockGrowthTracker() ?? null;
    let stick = true;
    const ro = new ResizeObserver(() => {
      const reply = el.querySelector<HTMLElement>('[data-message-id="reply"]');
      const grown = growth?.grown(reply) ?? null;
      if (!stick) return;
      if (hold && grown && reply && hold.holdsReplyStart(el, reply, grown)) {
        stick = false;
        el.dataset.follow = "held";
        return;
      }
      el.scrollTop = el.scrollHeight;
    });
    ro.observe(content.current!);
    el.scrollTop = el.scrollHeight;
    // Every frame: where the reply and the card sit in the viewport, for the shooter.
    const frames: unknown[] = [];
    (window as unknown as { __frames: unknown[] }).__frames = frames;
    const t0 = performance.now();
    let raf = 0;
    const tick = () => {
      const top = el.getBoundingClientRect().top;
      const reply = el.querySelector('[data-message-id="reply"]')?.getBoundingClientRect();
      const card = el.querySelector('[data-ui-cards="mount"]')?.getBoundingClientRect();
      frames.push({
        t: Math.round(performance.now() - t0),
        scrollTop: Math.round(el.scrollTop),
        scrollHeight: el.scrollHeight,
        replyTop: reply ? Math.round(reply.top - top) : null,
        cardTop: card ? Math.round(card.top - top) : null,
        cardHeight: card ? Math.round(card.height) : null,
        follow: el.dataset.follow ?? "pinned",
      });
      if (frames.length < 600) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  }, []);
  return (
    <div ref={viewport} className="g-viewport" data-follow-viewport>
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
      </div>
    </div>
  );
}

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
