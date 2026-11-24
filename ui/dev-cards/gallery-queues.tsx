/**
 * The Queues card gallery: the Resources page's Queues section body (`components/system-queues/QueuesCard.tsx`)
 * drawn from fixture readings of `system.queues.status`, with no gateway. The card is presentational (the page's
 * `useSystemQueues` owns the poll), so the gallery hands it a reading directly.
 *
 * - `busy`: every table filled: six queues (one idle, so left out), twelve methods (the top ten by count shown, in
 *   name order), five broadcast events, three busy lanes, three event-loop blocks, one with a long suspect.
 * - `empty`: nothing queued, busy or stalled: the card's EmptyState.
 * - `poll`: the busy reading, and a Swap button (`data-swap`) that hands the card a second poll's reading: depths
 *   changed, `lane:subagent` added, `session-input` gone idle (removed), so rows keep their name order, update in
 *   place, and the arriving and leaving rows fade. `?poll=b` starts on the second reading.
 *
 * The theme is the app's own: next-themes with the `class` attribute under the `aa-theme` key, as `App.tsx` sets it;
 * `?theme=dark` writes that key before the first render. `?only=<section>,<section>` draws only those. Served by
 * `vite` from `ui/` at `/dev-cards/gallery-queues.html`; `gallery-queues.shoot.mjs` shoots it and checks the swap.
 * Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ThemeProvider } from "next-themes";
import "../src/index.css";
import { QueuesCard } from "../src/components/system-queues/QueuesCard";
import type {
  QueueWindow,
  SystemQueuesStatus,
  WindowSummary,
  WsEventWindow,
  WsMethodWindow,
} from "../src/monitors/system-queues";

const params = new URLSearchParams(window.location.search);
const themeParam = params.get("theme");
if (themeParam === "dark" || themeParam === "light") window.localStorage.setItem("aa-theme", themeParam);
const only = params.get("only")?.split(",").filter(Boolean);
const startOnB = params.get("poll") === "b";
document.body.classList.add("bg-background", "text-foreground", "font-sans");

const NOW = Date.now();

function summary(count: number, p50 = 0, p90 = 0, max = 0): WindowSummary {
  return { count, p50, p90, max, mean: p50 };
}
const IDLE = summary(0);

function queue(name: string, depth: number, moved: Partial<QueueWindow> = {}): QueueWindow {
  return { name, depth, depthMax: depth, enqueued: 0, started: 0, finished: 0, dropped: 0, waitMs: IDLE, runMs: IDLE, ...moved };
}

function method(name: string, calls: number, p90: number, max: number): WsMethodWindow {
  return {
    method: name,
    errors: 0,
    handlerMs: summary(calls, p90 / 4, p90, max),
    sendMs: summary(calls, 0.1, 0.4, 2.2),
    flushMs: calls >= 32 ? summary(Math.floor(calls / 32), 0.6, 1.8, 3) : IDLE,
  };
}

function event(name: string, events: number, recipients: number, costP90: number, dropped = 0, slowClosed = 0): WsEventWindow {
  return {
    event: name,
    dropped,
    slowClosed,
    recipients: summary(events, recipients, recipients + 1, recipients + 3),
    costMs: summary(events, costP90 / 3, costP90, costP90 * 4),
  };
}

const LAST_QUEUES: QueueWindow[] = [
  queue("lane:session", 2, { depthMax: 6, enqueued: 41, started: 39, finished: 38, waitMs: summary(39, 0.4, 85, 2_500), runMs: summary(38, 900, 14_000, 61_000) }),
  queue("lane:cron", 0, { enqueued: 4, started: 4, finished: 4, waitMs: summary(4, 0.2, 0.9, 1.1), runMs: summary(4, 120, 400, 450) }),
  queue("session-input", 1, { depthMax: 3, enqueued: 12, started: 11, finished: 11, waitMs: summary(11, 3, 40, 380), runMs: summary(11, 2, 6, 9) }),
  queue("delivery", 0, { enqueued: 30, started: 30, finished: 29, dropped: 1, waitMs: summary(30, 0.1, 0.3, 4), runMs: summary(29, 40, 220, 1_300) }),
  queue("engram:organise", 3, { depthMax: 3, enqueued: 3, waitMs: IDLE, runMs: IDLE }),
  queue("lane:main", 0, { enqueued: 7, started: 7, finished: 7, waitMs: summary(7, 0.3, 1.2, 1.4), runMs: summary(7, 3_200, 9_800, 12_400) }),
  // Idle all minute: left out of the table.
  queue("lane:subagent", 0),
];

const METHODS: WsMethodWindow[] = [
  method("chat.history", 210, 18, 640),
  method("sessions.list", 160, 42, 1_900),
  method("session_group.get", 96, 380, 16_000),
  method("system.queues.status", 12, 2.4, 6),
  method("system.resources.status", 4, 9, 14),
  method("panels.get", 44, 1.2, 3.5),
  method("agents.list", 38, 6, 22),
  method("chat.send", 21, 35, 120),
  method("models.list", 18, 12, 48),
  method("ui.prefs.get", 15, 0.6, 1.4),
  // The two quietest fall off the top ten.
  method("health", 2, 0.3, 0.5),
  method("tts.status", 1, 0.8, 0.8),
];

const EVENTS: WsEventWindow[] = [
  event("chat", 420, 3, 0.9, 0, 1),
  event("agent", 160, 3, 1.6),
  event("presence", 12, 4, 0.4),
  event("system.resources.pressure", 1, 4, 0.2),
  event("tick", 2, 4, 0.3, 2, 0),
];

function reading(queues: QueueWindow[], currentQueues: QueueWindow[]): SystemQueuesStatus {
  return {
    nowMs: NOW,
    windowMs: 60_000,
    current: {
      startedAtMs: NOW - 24_000,
      queues: currentQueues,
      ws: { methods: [], events: [], connections: [], connectionCount: 3 },
    },
    last: {
      startedAtMs: NOW - 84_000,
      endedAtMs: NOW - 24_000,
      queues,
      ws: { methods: METHODS, events: EVENTS, connections: [], connectionCount: 3 },
    },
    lanes: [
      {
        lane: "session:agent:main:main",
        queued: 3,
        active: 1,
        maxConcurrent: 1,
        oldestWaitMs: 48_000,
        holders: [{ source: "agent-turn", heldMs: 132_000 }],
        waiters: [{ source: "steer", waitedMs: 48_000 }],
      },
      {
        lane: "cron",
        queued: 0,
        active: 2,
        maxConcurrent: 4,
        oldestWaitMs: 0,
        holders: [{ source: "cron:daily-digest", heldMs: 8_400 }, { source: "cron:backup", heldMs: 2_100 }],
        waiters: [],
      },
      {
        lane: "subagent",
        queued: 1,
        active: 2,
        maxConcurrent: 2,
        oldestWaitMs: 3_200,
        holders: [{ source: "subagent:research-the-quarterly-numbers-and-write-them-up", heldMs: 64_000 }],
        waiters: [{ source: "subagent:review", waitedMs: 3_200 }],
      },
    ],
    blocks: [
      { endedAtMs: NOW - 4_000, lagMs: 1_840, suspect: "lane session held the loop 1.7 s (3 tasks, 1.6 s synchronous); deepest queue lane:session (2); busiest method session_group.get (16 s handler); fan-out chat to 3 recipients" },
      { endedAtMs: NOW - 61_000, lagMs: 420, suspect: "workspace crawl" },
      { endedAtMs: NOW - 300_000, lagMs: 260, suspect: "" },
    ],
  };
}

/** Live depths for the busy reading: what is waiting right now. */
const CURRENT_A = LAST_QUEUES.map((q) => queue(q.name, q.depth));

const BUSY = reading(LAST_QUEUES, CURRENT_A);

/**
 * The next poll: depths changed (lane:session deeper, engram:organise drained), lane:subagent added (it moved), and
 * session-input removed (idle in both windows now).
 */
const POLL_B = reading(
  LAST_QUEUES.map((q) => {
    if (q.name === "session-input") return queue(q.name, 0);
    if (q.name === "lane:subagent") return queue(q.name, 0, { depthMax: 2, enqueued: 2, started: 2, finished: 1, waitMs: summary(2, 15, 30, 30), runMs: summary(1, 4_000, 4_000, 4_000) });
    return q;
  }),
  LAST_QUEUES.map((q) => {
    const depth = { "lane:session": 9, "engram:organise": 0, "lane:subagent": 2, "session-input": 0, delivery: 4 }[q.name];
    return queue(q.name, depth ?? q.depth);
  }),
);

const EMPTY: SystemQueuesStatus = {
  nowMs: NOW,
  windowMs: 60_000,
  current: {
    startedAtMs: NOW - 12_000,
    queues: [queue("lane:session", 0), queue("session-input", 0)],
    ws: { methods: [], events: [], connections: [], connectionCount: 0 },
  },
  last: null,
  lanes: [],
  blocks: [],
};

/** The page's section around the card: its title, and the body inset to the title (`SECTION_BODY_CLASS`). */
function PageSection({ status }: { status: SystemQueuesStatus }) {
  return (
    <div>
      <h2 className="text-lg font-semibold leading-tight text-foreground">Queues</h2>
      <QueuesCard status={status} error={null} className="mt-6 sm:pl-12" />
    </div>
  );
}

function PollCase() {
  const [onB, setOnB] = useState(startOnB);
  return (
    <>
      <p className="g-label">
        poll
        <small>{onB ? "second reading" : "first reading"}</small>
        <button type="button" className="g-swap" data-swap onClick={() => setOnB((b) => !b)}>
          Swap
        </button>
      </p>
      <div data-poll-state={onB ? "b" : "a"}>
        <PageSection status={onB ? POLL_B : BUSY} />
      </div>
    </>
  );
}

const CASES: Array<{ id: string; note: string; render: () => JSX.Element }> = [
  { id: "busy", note: "every table filled", render: () => <PageSection status={BUSY} /> },
  { id: "empty", note: "nothing queued, busy or stalled", render: () => <PageSection status={EMPTY} /> },
];

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, []);
  const show = (id: string) => !only || only.includes(id);
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Queues gallery</h1>
      </div>
      {CASES.filter((c) => show(c.id)).map((c) => (
        <section key={c.id} className="g-section" data-section={c.id}>
          <p className="g-label">
            {c.id}
            <small>{c.note}</small>
          </p>
          {c.render()}
        </section>
      ))}
      {show("poll") ? (
        <section className="g-section" data-section="poll">
          <PollCase />
        </section>
      ) : null}
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <ThemeProvider attribute="class" defaultTheme="light" storageKey="aa-theme">
      <Gallery />
    </ThemeProvider>
  </StrictMode>,
);
