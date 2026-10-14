/**
 * The settle gallery: one card loading into a thread, frame by frame (planning/ui-cards/lanes/settle.md). The operator's
 * chat 8885b3a2 on mai "is all over the place" when it loads; the shell session's probe found the card side of it in
 * the mount (the empty first render, the chunk loaded only after the record, the rounded remembered height, the
 * reserve on the placeholder rather than the mount). This page draws the same load locally, with nothing of mai: the
 * real chat mount (`UiCardEntry`, its surface and the card chunk) under an assistant-ui external store and a fake
 * gateway whose `ui.cards.get` answers after `?delay=` ms (default 160, the gap between the chat's open and the card's
 * read in the probe's trace), inside one scroller pinned to its bottom as the thread is (Thread.tsx's content
 * ResizeObserver) and hidden until its height has held three frames (useThreadReveal.ts).
 *
 * - `?card=bare` (default): the operator's card rebuilt from the probe's DOM (a head, a line, two rows of facts and a
 *   link), about 648 px tall in the operator's 720 px column, unframed.
 * - `?card=framed`: a form of about the same height (the facts, a pick and a note with a submit), in the frame.
 *
 * Every animation frame records the mount's box, whether the placeholder, the surface or the empty text is drawn, the
 * places of the line before the card, the line after it and the notice under the reply, and the scroller's offset, in
 * `window.__frames`; `window.__inserted` counts the empty text and placeholders put into the page; `window.__shifts`
 * holds the layout-shift entries. `gallery-settle.measure.mjs` reads them. Nothing here ships: it sits outside the
 * app's entry graph and is built with `vite.gallery.config.ts`.
 */
/* eslint-disable react-refresh/only-export-components */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AssistantRuntimeProvider, useExternalStoreRuntime } from "@assistant-ui/react";
import "../src/index.css";
import { GatewayContext } from "../src/gateway/store";
import { UiCardEntry } from "../src/components/ui-cards/chat/UiCardEntry";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const which = params.get("card") === "framed" ? "framed" : "bare";
const delay = Number(params.get("delay") ?? "160");
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

const SESSION_KEY = "agent:main:aa:settle-gallery";

function record(uiId: string, title: string, summary: string, spec: CardSpec, data: Record<string, unknown>, finalActions: string[]): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
    uiId,
    sessionKey: SESSION_KEY,
    projectId: null,
    title,
    summary,
    spec,
    data,
    finalActions,
    wait: finalActions.length > 0,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-13T00:00:00.000Z",
    updatedAt: "2026-10-13T00:00:00.000Z",
    answeredEntryId: null,
  } as CardRecord;
}

/** One shortlisted machine: its name and price, five facts, a line and the seller's link, as the operator's card drew them. */
function machine(prefix: string, name: string, facts: Array<[string, string]>, note: string) {
  return [
    { id: prefix, component: "Card", child: `${prefix}-col` },
    { id: `${prefix}-col`, component: "Column", children: [`${prefix}-name`, `${prefix}-facts`, `${prefix}-note`, `${prefix}-link`] },
    { id: `${prefix}-name`, component: "Text", variant: "h4", text: name },
    { id: `${prefix}-facts`, component: "FactList", facts: facts.map(([label, value]) => ({ label, value })) },
    { id: `${prefix}-note`, component: "Text", text: note },
    { id: `${prefix}-link`, component: "Link", href: "https://example.com/listing", label: "See seller listing" },
  ];
}

const SCAN = machine(
  "scan",
  "SCAN 3XS Phantom: €1,749",
  [
    ["Graphics", "RTX 5060 Ti · 16 GB VRAM"],
    ["Processor", "Intel Core i5-14400F"],
    ["RAM as sold", "16 GB DDR5 (one 16 GB module)"],
    ["Storage / OS", "1 TB NVMe · Windows 11 Home"],
    ["Warranty", "2 years · listed in stock"],
  ],
  "Leaves €251 for a matching 16 GB RAM module and delivery to Malta, which the seller quotes at €35 for a tower of this size with two days to Valletta.",
);
const ZONE = machine(
  "zone",
  "PC Zone GZ1: €1,985",
  [
    ["Graphics", "RTX 5070 · 12 GB VRAM"],
    ["Processor", "Intel Core Ultra 5 245K"],
    ["RAM as sold", "16 GB DDR5"],
    ["Storage / OS", "1 TB SSD · Windows 11"],
    ["Warranty", "2 years"],
  ],
  "The faster card, at the top of the budget: €15 left, so the second RAM module would take it over the ceiling unless the seller fits it at cost.",
);

/** The operator's card: a list of two rows of facts under a line, with no frame (DECISIONS 46, 47). */
const BARE = record(
  "ui_settlebaregalleryaaa",
  "Malta gaming desktop shortlist",
  "Windows · €2,000 ceiling · prices checked 12 October",
  {
    components: [
      { id: "root", component: "Column", children: ["intro", "list", "footnote"] },
      { id: "intro", component: "Text", text: "Neither ships with 32 GB. Ask the seller to fit a second 16 GB module before it ships; both have a free slot." },
      { id: "list", component: "List", children: ["scan", "zone"] },
      { id: "footnote", component: "Text", variant: "caption", text: "Prices are the sellers' own this morning, with Windows and delivery to Malta; both quote two days. Neither listing says which RAM kit is fitted, so the matching module is an estimate." },
      ...SCAN,
      ...ZONE,
    ],
  } as CardSpec,
  {},
  [],
);

/** A form of about the same height: the facts, a pick and a note with a submit, in the frame (chat/frame.ts). */
const FRAMED = record(
  "ui_settleframedgalleryb",
  "Which one should I order?",
  "Both fit the €2,000 ceiling; I'll ask the seller about the second RAM module.",
  {
    components: [
      { id: "root", component: "Column", children: ["intro", "scan-facts", "zone-facts", "pick", "note", "send"] },
      { id: "intro", component: "Text", text: "Neither ships with 32 GB. Ask the seller to fit a second 16 GB module before it ships; both have a free slot." },
      { id: "scan-facts", component: "FactList", facts: [
        { label: "SCAN 3XS Phantom", value: "€1,749 · RTX 5060 Ti · 16 GB VRAM" },
        { label: "Processor", value: "Intel Core i5-14400F" },
        { label: "RAM as sold", value: "16 GB DDR5 (one 16 GB module)" },
        { label: "Storage / OS", value: "1 TB NVMe · Windows 11 Home" },
      ] },
      { id: "zone-facts", component: "FactList", facts: [
        { label: "PC Zone GZ1", value: "€1,985 · RTX 5070 · 12 GB VRAM" },
        { label: "Processor", value: "Intel Core Ultra 5 245K" },
        { label: "RAM as sold", value: "16 GB DDR5" },
        { label: "Storage / OS", value: "1 TB SSD · Windows 11" },
      ] },
      { id: "pick", component: "ChoicePicker", label: "Order", options: { path: "/options" }, value: { path: "/selection" }, variant: "mutuallyExclusive" },
      { id: "note", component: "TextField", label: "Anything for the seller?", description: "Sent with the order, word for word.", value: { path: "/note" }, variant: "longText" },
      { id: "send", component: "Button", label: "Send", variant: "primary", action: { event: { name: "send" } } },
    ],
  } as CardSpec,
  {
    options: [
      { value: "scan", label: "SCAN 3XS Phantom" },
      { value: "zone", label: "PC Zone GZ1" },
      { value: "neither", label: "Neither yet" },
    ],
    selection: "",
    note: "",
  },
  ["send"],
);

const CARD = which === "framed" ? FRAMED : BARE;

/** The least of a gateway the mount uses: `ui.cards.get`, answered after the delay. */
const gateway = {
  status: "connected",
  error: null,
  features: { methods: ["ui.cards.get"], events: ["ui.cards.changed"] },
  request: async (method: string, req: { uiId?: string }) => {
    if (method !== "ui.cards.get" || !req.uiId) return { ok: true, payload: {} };
    (window as unknown as { __readAt: number }).__readAt = performance.now();
    await new Promise((resolve) => setTimeout(resolve, delay));
    (window as unknown as { __recordAt: number }).__recordAt = performance.now();
    return { ok: true, payload: { card: req.uiId === CARD.uiId ? CARD : null } };
  },
  on: () => () => {},
  subscribe: () => () => {},
  onStatus: () => () => {},
};

type Frame = {
  t: number;
  revealed: boolean;
  mount: { y: number; h: number; w: number } | null;
  skeleton: boolean;
  surface: boolean;
  empty: boolean;
  before: number | null;
  after: number | null;
  notice: number | null;
  scrollTop: number;
  scrollHeight: number;
};

/** Every frame from the module's start: the mount's box, what it draws, and where the reply's lines are. */
function recordFrames() {
  const w = window as unknown as { __frames: Frame[]; __inserted: { empty: number[]; skeleton: number[]; surface: number[] }; __shifts: unknown[] };
  const frames: Frame[] = (w.__frames = []);
  const inserted = (w.__inserted = { empty: [] as number[], skeleton: [] as number[], surface: [] as number[] });
  const shifts: unknown[] = (w.__shifts = []);
  const top = (selector: string) => {
    const el = document.querySelector(selector);
    return el ? el.getBoundingClientRect().top : null;
  };
  const tick = () => {
    // The thread's pin runs later in this same frame (its ResizeObserver, before paint): taken first here, so the
    // sample is the frame the browser paints.
    const scroller = document.querySelector<HTMLElement>(".g-scroller");
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
    const mount = document.querySelector<HTMLElement>('[data-ui-cards="mount"]');
    const box = mount?.getBoundingClientRect();
    frames.push({
      t: Math.round(performance.now() * 10) / 10,
      revealed: document.body.dataset.revealed === "true",
      mount: box ? { y: box.top, h: box.height, w: box.width } : null,
      skeleton: mount?.querySelector('[data-ui-cards="skeleton"]') != null,
      surface: mount?.querySelector('[data-ui-cards="surface"]') != null,
      empty: mount?.querySelector('[data-ui-cards="empty"]') != null,
      before: top('[data-g="before"]'),
      after: top('[data-g="after"]'),
      notice: top('[data-g="notice"]'),
      scrollTop: scroller?.scrollTop ?? 0,
      scrollHeight: scroller?.scrollHeight ?? 0,
    });
    if (frames.length < 1200) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  // A node put in and taken out again before this observer runs shows only in the removal's record (the empty text
  // replaced by the card in the next commit), so both sides are read, each node once.
  const seen = new WeakSet<Element>();
  new MutationObserver((records) => {
    const t = Math.round(performance.now() * 10) / 10;
    for (const record of records) {
      for (const node of [...record.addedNodes, ...record.removedNodes]) {
        if (!(node instanceof HTMLElement)) continue;
        for (const [kind, selector] of [
          ["empty", '[data-ui-cards="empty"]'],
          ["skeleton", '[data-ui-cards="skeleton"]'],
          ["surface", '[data-ui-cards="surface"]'],
        ] as const) {
          for (const el of [node, ...node.querySelectorAll(selector)]) {
            if (!el.matches(selector) || seen.has(el)) continue;
            seen.add(el);
            inserted[kind].push(t);
          }
        }
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Array<PerformanceEntry & { value: number; sources?: Array<{ node?: Node; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }> }>) {
        shifts.push({
          t: Math.round(entry.startTime * 10) / 10,
          value: entry.value,
          sources: (entry.sources ?? []).map((source) => ({
            node: source.node instanceof HTMLElement ? `${source.node.tagName.toLowerCase()}${source.node.dataset.g ? `[data-g=${source.node.dataset.g}]` : ""}${source.node.dataset.uiCards ? `[data-ui-cards=${source.node.dataset.uiCards}]` : ""}` : String(source.node?.nodeName),
            from: [source.previousRect.y, source.previousRect.height],
            to: [source.currentRect.y, source.currentRect.height],
          })),
        });
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {
    /* no layout-shift entries in this browser */
  }
}
function Chat({ children }: { children: React.ReactNode }) {
  const runtime = useExternalStoreRuntime({ messages: [] as never[], isRunning: false, convertMessage: (m: never) => m, onNew: async () => {} });
  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}

const EARLIER = [
  "I'm after a gaming desktop I can buy in Malta for under €2,000, Windows, ready to play out of the box.",
  "I looked at the three shops that deliver to Malta with stock this week and kept the two that fit the budget with Windows included. Prices are from their own listings this morning, with delivery.",
  "Both are towers with a free RAM slot and a 750 W supply, so a second memory module or a bigger card later is a screwdriver job, not a rebuild. Neither ships with 32 GB, which matters for the games you named.",
  "The third shop's machine was cheaper but came without Windows and with a 550 W supply, so it would cost more to finish than either of these.",
];

/** The thread: earlier messages, then the reply that carries the card, pinned to the bottom and hidden until its height holds. */
function Thread() {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [revealed, setRevealed] = useState(false);
  // The content ResizeObserver pin (Thread.tsx): a thread stuck to its bottom stays there as anything grows.
  useLayoutEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!el || !inner) return;
    el.scrollTop = el.scrollHeight;
    const observer = new ResizeObserver(() => {
      el.scrollTop = el.scrollHeight;
    });
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);
  // The reveal (useThreadReveal.ts): held at the bottom until its height has held three frames, or 450 ms.
  useEffect(() => {
    let raf = 0;
    let stable = 0;
    let last = -1;
    const start = performance.now();
    const tick = () => {
      const el = scroller.current;
      if (!el) return;
      el.scrollTop = el.scrollHeight;
      if (el.scrollHeight === last) stable += 1;
      else {
        stable = 0;
        last = el.scrollHeight;
      }
      if (stable >= 3 || performance.now() - start > 450) {
        document.body.dataset.revealed = "true";
        (window as unknown as { __revealAt: number }).__revealAt = performance.now();
        setRevealed(true);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  const result = useMemo(() => JSON.stringify({ uiId: CARD.uiId, status: "shown" }), []);
  return (
    <div ref={scroller} className="g-scroller">
      <div ref={content} className="g-content" style={{ opacity: revealed ? 1 : 0 }}>
        <div className="g-user">{EARLIER[0]}</div>
        <div className={PROSE}>
          {EARLIER.slice(1).map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
        <div className="g-user">Can you put the two side by side?</div>
        <div className="text-foreground text-base" data-reply>
          <div className={PROSE}>
            <p data-g="before">Here they are side by side, with what each leaves in the budget.</p>
          </div>
          <UiCardEntry args={{ title: CARD.title }} toolCallId={`call-${CARD.uiId}`} result={result} isRunning={false} createdAt={new Date(0)} />
          <div className={PROSE}>
            <p data-g="after">If the seller can fit the second module, the SCAN is the better buy.</p>
          </div>
        </div>
        <p className="g-notice" data-g="notice">
          17 steps · 34.9k in · 3.1k out · 10 calls
        </p>
      </div>
    </div>
  );
}

/** The thread mounts once the fonts are in, as the app's first thread frame finds them (the probe): time 0 is the mount. */
const FONTS = ["400 15px Inter", "500 15px Inter", "600 15px Inter", "700 15px Inter", "400 15px Newsreader"];
void Promise.race([Promise.all(FONTS.map((font) => document.fonts.load(font))).then(() => document.fonts.ready), new Promise((resolve) => setTimeout(resolve, 3000))]).then(() => {
  (window as unknown as { __t0: number }).__t0 = performance.now();
  recordFrames();
  createRoot(document.getElementById("root")!).render(
    <GatewayContext.Provider value={gateway as never}>
      <Chat>
        <Thread />
      </Chat>
    </GatewayContext.Provider>,
  );
});
