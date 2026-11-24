/**
 * The org pop-up gallery: the map button above a stand-in composer, opening the real pop-up (`ShowHelpersButton`,
 * `ResponsivePopover` and `OrgPopupBody`) over a fake gateway, beside a stand-in for the asking chat that lists what
 * `chat.send` delivers into it. A real browser can then lay out, measure and film what jsdom cannot.
 * `ui/e2e/org-popup.spec.ts` drives it. Nothing here ships; it sits outside the app's entry graph and is served by
 * `vite` from `ui/` at `/dev-cards/gallery-org-popup.html`.
 *
 * The page exposes `window.orgGallery`: `update({ sessions, waiting })` is a live change in the arc (the gateway
 * answers the next read with it and announces `arc.changed`), `sent` is what reached the asking chat, and
 * `reads` counts the `arc.tree` reads made.
 *
 * Query parameters: `open=0` leaves the pop-up closed on load; `empty=1` starts the arc with no question waiting;
 * `plain=N` adds N plain waiting entries (agents' own notes, with none of the question fields, as the journal holds
 * many); `theme=dark` wears the dark theme.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { ShowHelpersButton } from "../src/components/chat/ShowHelpersButton";
import type { OrgSession, OrgWaitingItem } from "../src/components/org-popup/org-types";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { SessionTeam } from "../src/hooks/useSessionTeam";

const PARAMS = new URLSearchParams(window.location.search);
if (PARAMS.get("theme") === "dark") document.documentElement.classList.add("dark");
const NOW = Date.now();
const MAI = "agent:main:chat:mai";
const ARCM = "agent:manager:chat:arc-manager";
const UIM = "agent:manager:chat:ui-manager";
const ADA = "agent:coder:subagent:ada";
const RECORDS = "agent:records:chat:records";

function session(key: string, over: Partial<OrgSession>): OrgSession {
  return {
    key, parentKey: null, depth: 0, agentId: "main", label: null, title: null, state: "done", halted: false, role: null,
    divisionId: "mgmt", divisionName: "Management", leads: [], statusLine: null,
    lastActiveAt: new Date(NOW - 60_000).toISOString(), latestEntry: null, ...over,
  };
}

const SESSIONS: OrgSession[] = [
  session(MAI, { title: "Mai", role: "main", state: "running", statusLine: "Briefing the UI manager on the org tree" }),
  session(ARCM, { title: "Arc manager", role: "manager", parentKey: MAI, depth: 1, state: "running", statusLine: "Collecting what waits on Sam: 1 merge", lastActiveAt: new Date(NOW - 4 * 60_000).toISOString() }),
  session(RECORDS, { title: "Arc records", role: "records", parentKey: ARCM, depth: 2, statusLine: "Filed the 11.23 decisions", lastActiveAt: new Date(NOW - 3_600_000).toISOString() }),
  session(UIM, { title: "UI manager", role: "manager", parentKey: ARCM, depth: 2, divisionId: "ui", divisionName: "Arc UI", state: "running", statusLine: "Directing Ada on the chat layout", lastActiveAt: new Date(NOW - 2 * 60_000).toISOString() }),
  session(ADA, { title: "Ada", role: "worker", parentKey: UIM, depth: 3, divisionId: "ui", divisionName: "Arc UI", state: "running", statusLine: "Building the org pop-up", lastActiveAt: new Date(NOW - 30_000).toISOString() }),
  session("agent:coder:subagent:hawk", { title: "Hawk", role: "worker", parentKey: UIM, depth: 3, divisionId: "ui", divisionName: "Arc UI", state: "failed", statusLine: "Lint failed on three files", lastActiveAt: new Date(NOW - 9 * 60_000).toISOString() }),
];

function waiting(id: number, over: Partial<OrgWaitingItem>): OrgWaitingItem {
  return {
    id, taskId: `T-${id}`, sessionKey: ARCM, label: "arc-manager", divisionId: "mgmt", divisionName: "Management", status: "waiting",
    kind: "status", scale: "task", urgency: "routine", note: "", since: NOW - id * 60_000, ...over,
  };
}

const WAITS: OrgWaitingItem[] = [
  waiting(1, {
    headline: "Waits on Sam: merge #178", urgency: "major", since: NOW - 4 * 60_000,
    note: "Compaction cache reuse is green and checked by Hawk. The merge is not undoable once the tenants roll.\nTests ran on afl, 41 files.",
    options: ["Merge", "Hold"], recommendation: "Merge", default: "Hold", defaultBy: new Date(NOW + 3_600_000).toISOString(),
  }),
  waiting(2, { headline: "Release v0.4.12 to tenants?", urgency: "major", since: NOW - 12 * 60_000, note: "Going live is hard to undo.", options: ["Release now", "Wait for Sam's go"], recommendation: "Wait for Sam's go" }),
];

/** Agents' own notes: waiting, some at every urgency, from managers and workers, none with a choice to answer. */
const NOTE_WRITERS = [ARCM, UIM, ADA];
const NOTES: OrgWaitingItem[] = Array.from({ length: Math.min(Number(PARAMS.get("plain")) || 0, 200) }, (_, i) =>
  waiting(100 + i, {
    headline: `Sam away until the morning (${i + 1})`, note: "Sam is away until the morning, so this waits.",
    urgency: (["major", "routine", "notable"] as const)[i % 3], sessionKey: NOTE_WRITERS[i % 3], since: NOW - (i + 1) * 3_600_000,
  }),
);

type World = { sessions: OrgSession[]; waiting: OrgWaitingItem[] };
let world: World = { sessions: SESSIONS, waiting: [...(PARAMS.get("empty") === "1" ? [] : WAITS), ...NOTES] };
const sent: Array<{ sessionKey: string; message: string }> = [];
const sentListeners = new Set<() => void>();
const changeListeners = new Set<(payload: unknown) => void>();
const reads = { tree: 0 };

const gateway = {
  status: "connected",
  error: null,
  onStatus: () => () => {},
  on: (_event: string, handler: (payload: unknown) => void) => {
    changeListeners.add(handler);
    return () => changeListeners.delete(handler);
  },
  request: async (method: string, params: Record<string, unknown>) => {
    if (method === "arc.tree") {
      reads.tree += 1;
      return { ok: true, payload: { ok: true, rootKey: MAI, sessions: world.sessions, divisions: [{ id: "ui", name: "Arc UI" }], truncated: false } };
    }
    if (method === "arc.waiting") return { ok: true, payload: { ok: true, rootKey: MAI, items: world.waiting, truncated: false } };
    if (method === "chat.send") {
      sent.push({ sessionKey: String(params.sessionKey), message: String(params.message) });
      sentListeners.forEach((listener) => listener());
      return { ok: true, payload: { status: "started" } };
    }
    return { ok: false, error: { code: "unavailable", message: `The gallery does not answer ${method}.` } };
  },
} as unknown as GatewayClient;

function announce(next: Partial<World>): void {
  world = { ...world, ...next };
  changeListeners.forEach((listener) => listener({ what: "journal", rootKey: MAI, sessionKey: ARCM }));
}

declare global {
  interface Window {
    orgGallery: {
      update: (next: Partial<World>) => void;
      /** A new, older question arrives, so it lands above the others. */
      addQuestion: (headline: string) => void;
      removeQuestion: (headline: string) => void;
      /** Ada's line changes, as a live run's does. */
      setAdaLine: (line: string) => void;
      /** The records chat and the UI manager, both under the arc manager, swap places. */
      swapRows: () => void;
      sent: typeof sent;
      reads: typeof reads;
    };
  }
}
window.orgGallery = {
  update: announce,
  addQuestion: (headline) =>
    announce({ waiting: [waiting(9, { headline, urgency: "major", since: NOW - 30 * 60_000, note: "", options: ["Yes", "No"] }), ...world.waiting] }),
  removeQuestion: (headline) => announce({ waiting: world.waiting.filter((item) => item.headline !== headline) }),
  setAdaLine: (line) => announce({ sessions: world.sessions.map((s) => (s.key === ADA ? { ...s, statusLine: line } : s)) }),
  swapRows: () => {
    const next = [...world.sessions];
    const a = next.findIndex((s) => s.key === RECORDS);
    const b = next.findIndex((s) => s.key === UIM);
    [next[a], next[b]] = [next[b], next[a]];
    announce({ sessions: next });
  },
  sent,
  reads,
};

const TEAM = { rootKey: MAI, depthMax: 3, leads: [], current: null, helpers: { active: [], moreCount: 0 }, totalHelpers: 5 } as unknown as SessionTeam;

function AskingChat() {
  useSyncExternalStore(
    (listener) => (sentListeners.add(listener), () => sentListeners.delete(listener)),
    () => sent.length,
  );
  return (
    <section aria-label="The asking chat" className="flex h-[26rem] w-80 flex-col gap-2 rounded-2xl bg-card p-4 shadow-surface">
      <h2 className="text-sm font-semibold">Arc manager (the asking chat)</h2>
      <p className="text-xs text-muted-foreground">What `chat.send` delivered here, as the person's own message.</p>
      <ul className="grid gap-2 overflow-auto" data-testid="asking-chat">
        {sent.filter((message) => message.sessionKey === ARCM).map((message, index) => (
          <li key={index} className="ml-8 rounded-2xl bg-muted px-3 py-2 text-sm">{message.message}</li>
        ))}
      </ul>
    </section>
  );
}

function Page() {
  const [open, setOpen] = useState(PARAMS.get("open") !== "0");
  return (
    <div className="flex min-h-screen items-end justify-center gap-6 bg-background p-6 text-foreground">
      <AskingChat />
      <div className="relative w-full max-w-[34rem]">
        <div className="absolute -top-9 right-6">
          <TooltipProvider delayDuration={300}>
            <ShowHelpersButton team={TEAM} popup={{ open, onOpenChange: setOpen, sessionKey: UIM }} />
          </TooltipProvider>
        </div>
        <div className="rounded-[28px] bg-card p-4 shadow-raised">
          <input aria-label="Message" placeholder="Message Mai…" className="w-full bg-transparent text-sm outline-none" />
          <div className="mt-6 flex justify-end text-xs text-muted-foreground">Sonnet 5.5</div>
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <Page />
      </MemoryRouter>
    </GatewayContext.Provider>
  </StrictMode>,
);
