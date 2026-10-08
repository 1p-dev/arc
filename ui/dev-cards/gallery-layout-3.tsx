/**
 * The layout-3 gallery: the four faults of the second live check on mai (planning/ui-cards/lanes/layout-3.md), drawn
 * by the real chat mount (`UiCardEntry`, its lazy surface and the card chunk) under an assistant-ui external store and
 * a fake gateway that serves the live check's records and announces their moves. Nothing here ships; it sits outside
 * the app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-layout-3.html`.
 *
 * - `grid`: turn 1's card, the agent's `Grid` with `columns: 2` of picture tiles (fault 1).
 * - `stats`: the stats template's demo card, whose stat tiles stay four to a row (fault 1's control).
 * - `update`: the live check's form and turn 1's card in one reply. At `?at=` ms (default 1500) the form is answered
 *   (the page's first answered tag), and 1500 ms later turn 1's card is closed at revision 2, as the agent's
 *   `ui_update { close: true }` left it on mai (fault 2). Every animation frame records each mount's height, whether
 *   the placeholder is drawn, the tag's words and whether the surface is the one first drawn, in `window.__frames`.
 * - `deck`: the deck card (items, `layout: "deck"`), to open and read (fault 3), with its head (fault 4).
 * - `head`: the status card, whose record has a summary and whose data has a description of its own (fault 4).
 *
 * The records are the live check's (`.local/cards-shots/live-check-2/2026-10-08T10-56-48Z/card-records-deck.json`)
 * plus the stats demo fixture, written to the untracked `./layout-3-cases.json` by `gallery-layout-3.shoot.mjs`.
 * `?only=<section>`, `?theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { AssistantRuntimeProvider, useExternalStoreRuntime } from "@assistant-ui/react";
import "../src/index.css";
import { GatewayContext } from "../src/gateway/store";
import { UiCardEntry } from "../src/components/ui-cards/chat/UiCardEntry";
import type { CardRecord } from "../src/components/ui-cards/host/cardRecord";

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
const at = Number(params.get("at") ?? "1500");
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

const OLD = new Date(0);

type Cases = { turn1: CardRecord; status: CardRecord; deck: CardRecord; form: CardRecord; stats: CardRecord };

/** The least of a gateway the mount uses: `ui.cards.get` answered from the records, and `ui.cards.changed` when one moves. */
function fakeGateway(records: Map<string, CardRecord>) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  return {
    status: "connected",
    error: null,
    features: { methods: ["ui.cards.get"], events: ["ui.cards.changed"] },
    request: async (method: string, req: { uiId?: string }) => {
      if (method !== "ui.cards.get" || !req.uiId) return { ok: true, payload: {} };
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { ok: true, payload: { card: records.get(req.uiId) ?? null } };
    },
    on: (event: string, cb: (payload: unknown) => void) => {
      const set = listeners.get(event) ?? new Set();
      listeners.set(event, set);
      set.add(cb);
      return () => set.delete(cb);
    },
    subscribe: () => () => {},
    onStatus: () => () => {},
    /** The runtime moves a card: the record changes, and the chat's connections hear of it. */
    move(uiId: string, next: Partial<CardRecord>) {
      const card = { ...records.get(uiId)!, ...next };
      records.set(uiId, card);
      for (const cb of [...(listeners.get("ui.cards.changed") ?? [])]) cb({ uiId, sessionKey: card.sessionKey, state: card.state, round: card.round, revision: card.revision });
    },
  };
}

function Chat({ children }: { children: React.ReactNode }) {
  const runtime = useExternalStoreRuntime({ messages: [] as never[], isRunning: false, convertMessage: (m: never) => m, onNew: async () => {} });
  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}

function Card({ record }: { record: CardRecord }) {
  return <UiCardEntry args={{ title: record.title }} toolCallId={`call-${record.uiId}`} result={JSON.stringify({ uiId: record.uiId, status: "shown" })} isRunning={false} createdAt={OLD} />;
}

function InReply({ records, before, after }: { records: CardRecord[]; before: string; after: string }) {
  return (
    <div className="text-foreground text-base" data-reply>
      <div className={PROSE}>
        <p>{before}</p>
      </div>
      {records.map((record) => (
        <Card key={record.uiId} record={record} />
      ))}
      <div className={PROSE} data-after>
        <p>{after}</p>
      </div>
    </div>
  );
}

/** Every frame: each mount's height, the placeholder, the tag's words, and whether its surface is the one first drawn. */
function recordFrames() {
  const frames: unknown[] = [];
  (window as unknown as { __frames: unknown[] }).__frames = frames;
  const t0 = performance.now();
  const tick = () => {
    const mounts = [...document.querySelectorAll<HTMLElement>('[data-section="update"] [data-ui-cards="mount"]')].map((mount) => {
      const surface = mount.querySelector<HTMLElement>('[data-ui-cards="surface"]');
      if (surface && !surface.dataset.gFirst && !mount.dataset.gDrawn) {
        surface.dataset.gFirst = "true";
        mount.dataset.gDrawn = "true";
      }
      const skeleton = mount.querySelector('[data-ui-cards="skeleton"]');
      return {
        uiId: mount.getAttribute("data-ui-id"),
        state: mount.getAttribute("data-state"),
        height: Math.round(mount.getBoundingClientRect().height),
        skeleton: skeleton !== null,
        surfaceShown: surface !== null && surface.offsetParent !== null,
        sameSurface: mount.dataset.gDrawn ? surface?.dataset.gFirst === "true" : null,
        tag: mount.querySelector(".uc-answered")?.textContent ?? null,
      };
    });
    frames.push({ t: Math.round(performance.now() - t0), mounts });
    if (frames.length < 2400) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function Gallery() {
  const [cases, setCases] = useState<Cases | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    fetch("./layout-3-cases.json")
      .then((response) => response.json() as Promise<Cases>)
      .then(setCases)
      .catch((error: unknown) => setFailed(String(error)));
  }, []);
  const setup = useMemo(() => {
    if (!cases) return null;
    const records = new Map(Object.values(cases).map((record) => [record.uiId, record]));
    return { ...cases, gateway: fakeGateway(records) };
  }, [cases]);
  const shows = (id: string) => !only || only.includes(id);
  useEffect(() => {
    if (!setup) return;
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
    if (!shows("update")) return;
    recordFrames();
    const answer = setTimeout(() => {
      setup.gateway.move(setup.form.uiId, { state: "answered", answeredEntryId: "entry-1" });
      document.body.setAttribute("data-answered", "true");
    }, at);
    const close = setTimeout(() => {
      setup.gateway.move(setup.turn1.uiId, { state: "closed", revision: 2 });
      document.body.setAttribute("data-closed", "true");
    }, at + 1500);
    return () => {
      clearTimeout(answer);
      clearTimeout(close);
    };
  }, [setup]);
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Layout-3 gallery · {theme}</h1>
      </div>
      {failed ? <p role="alert">{failed}</p> : null}
      {setup ? (
        <GatewayContext.Provider value={setup.gateway as never}>
          <Chat>
            {shows("grid") ? (
              <section className="g-section g-chat" data-section="grid">
                <p className="g-label">grid<small>turn 1: a Grid with columns 2 of picture tiles</small></p>
                <InReply records={[setup.turn1]} before="Here are five distinctive stays for a weekend in Valletta." after="Want me to check rates for any of these?" />
              </section>
            ) : null}
            {shows("stats") ? (
              <section className="g-section g-chat" data-section="stats">
                <p className="g-label">stats<small>the stats template's stat tiles</small></p>
                <InReply records={[setup.stats]} before="This week's numbers." after="Revenue is up on last week." />
              </section>
            ) : null}
            {shows("update") ? (
              <section className="g-section g-chat" data-section="update">
                <p className="g-label">update<small>the form is answered, then turn 1 is closed by the agent</small></p>
                <InReply records={[setup.form, setup.turn1]} before="A few details first, and the stays from before." after="I'll take it from here." />
              </section>
            ) : null}
            {shows("deck") ? (
              <section className="g-section g-chat" data-section="deck">
                <p className="g-label">deck<small>items as a deck: open it, open a card</small></p>
                <InReply records={[setup.deck]} before="The same stays as a deck to flip through." after="Open a card for its photos and the hotel's link." />
              </section>
            ) : null}
            {shows("head") ? (
              <section className="g-section g-chat" data-section="head">
                <p className="g-label">head<small>a template card whose record has a summary</small></p>
                <InReply records={[setup.status]} before="Here's where the import stands." after="I'll tell you when it finishes." />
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
