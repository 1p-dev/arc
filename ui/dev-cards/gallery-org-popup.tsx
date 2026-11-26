/**
 * The org pop-up gallery: the map button above a stand-in composer, opening the real pop-up (`ShowHelpersButton`,
 * `ResponsivePopover` and `OrgPopupBody`) over a fake gateway, beside a stand-in for the asking chat that lists the
 * answers `operator.respondToRequest` delivered to its questions. A real browser can then lay out, measure and film
 * what jsdom cannot. `ui/e2e/org-popup.spec.ts` drives it. Nothing here ships; it sits outside the app's entry graph
 * and is served by `vite` from `ui/` at `/dev-cards/gallery-org-popup.html`.
 *
 * The questions come from `arc.needs`, as the runtime lists the operator inbox's open questions; the journal's
 * waiting entries (`arc.waiting`) are work status and are listed apart. The page exposes `window.orgGallery`:
 * `update({ sessions, waiting, needs })` is a live change in the arc (the gateway answers the next read with it and
 * announces `arc.changed`), `answers` is what reached `operator.respondToRequest`, `explains` the requests
 * `operator.explainRequest` was sent for, and `reads` counts the `arc.tree` reads made.
 *
 * Query parameters: `open=0` leaves the pop-up closed on load; `empty=1` starts the arc with no question and no
 * waiting entry; `plain=N` adds N waiting journal entries (agents' own notes, as the journal holds many);
 * `refuse=<code>` makes every answer fail with that runtime code (`already_answered`, `already_timed_out`, ...);
 * `stress=1` adds a question built to break a card: markup in its text, twelve choices, one of them very long;
 * `untitled=1` adds three chats with no title, named by a description, a first line and an agent;
 * `theme=dark` wears the dark theme.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { ShowHelpersButton } from "../src/components/chat/ShowHelpersButton";
import type { OrgNeedItem, OrgSession, OrgWaitingItem } from "../src/components/org-popup/org-types";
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
    divisionId: "mgmt", divisionName: "Management", leads: [], statusLine: null, description: null, firstLine: null,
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
  // `untitled=1`: chats with no title (A-1125-11). Each is named by its description, its first line, or its agent.
  ...(PARAMS.get("untitled") === "1"
    ? [
        session("agent:main:subagent:untitled-described", { parentKey: ARCM, depth: 2, description: "Collect the open review threads for #245" }),
        session("agent:main:subagent:untitled-first-line", { parentKey: ARCM, depth: 2, firstLine: "From the Arc lead: check the runner queue before noon" }),
        session("agent:record-keeper:subagent:a2a-untitled", { agentId: "record-keeper", parentKey: ARCM, depth: 2 }),
      ]
    : []),
];

function waiting(id: number, over: Partial<OrgWaitingItem>): OrgWaitingItem {
  return {
    id, taskId: `T-${id}`, sessionKey: ARCM, label: "arc-manager", divisionId: "mgmt", divisionName: "Management", status: "waiting",
    kind: "status", scale: "task", urgency: "routine", note: "", since: NOW - id * 60_000, ...over,
  };
}

/** Work status from the journal: listed under Waiting on others, never a question, whoever wrote it. */
const WAITS: OrgWaitingItem[] = [
  waiting(1, { headline: "Waiting on the runner for the compaction tests", urgency: "major", note: "Hawk queued the 41 files on afl." }),
  waiting(2, { headline: "Frank is away until the morning", urgency: "notable", sessionKey: UIM, label: "ui-manager", divisionId: "ui", divisionName: "Arc UI", note: "Nothing to ship until then." }),
];

/** Agents' own notes, at every urgency, from managers and workers: many, as the journal holds them. */
const NOTE_WRITERS = [ARCM, UIM, ADA];
const NOTES: OrgWaitingItem[] = Array.from({ length: Math.min(Number(PARAMS.get("plain")) || 0, 200) }, (_, i) =>
  waiting(100 + i, {
    headline: `Sam away until the morning (${i + 1})`, note: "Sam is away until the morning, so this waits.",
    urgency: (["major", "routine", "notable"] as const)[i % 3], sessionKey: NOTE_WRITERS[i % 3], since: NOW - (i + 1) * 3_600_000,
  }),
);

function need(id: string, over: Partial<OrgNeedItem>): OrgNeedItem {
  return {
    id, sessionKey: ARCM, label: "arc-manager", divisionId: "mgmt", divisionName: "Management", question: "", context: null, options: [],
    recommendation: null, explainRequestedAt: null, urgency: "normal", since: NOW - 10 * 60_000, deadline: null, ...over,
  };
}

/** What the agents asked through the operator inbox: one with choices and a recommendation, one free-text, one critical. */
const NEEDS: OrgNeedItem[] = [
  need("req-merge", {
    question: "Merge #178 into main?", since: NOW - 4 * 60_000, options: ["Merge", "Hold"], deadline: NOW + 3_600_000,
    context: "I recommend Merge: Hawk checked it on afl and all 41 files pass. With no answer by 22:00 I hold it, so the tenant roll waits until tomorrow.",
  }),
  need("req-reviewer", {
    question: "Who should review the vault migration before it ships?", since: NOW - 12 * 60_000,
    context: "I suggest Ada, who wrote the first migration. With no answer I ask her at 17:00.",
  }),
  need("req-release", {
    question: "Release v0.4.12 to every tenant now?", since: NOW - 30 * 60_000, sessionKey: UIM, label: "ui-manager", divisionId: "ui", divisionName: "Arc UI",
    urgency: "critical", options: ["Release now", "Wait for Sam's go"], recommendation: "Wait for Sam's go", deadline: NOW + 7_200_000,
    context: "I recommend waiting: the roll cannot be undone and two lanes have not run. With no answer by 18:00 I do not release.",
  }),
];

/** A question built to break a card: markup in its text, twelve choices, one over forty characters and one very long. */
const STRESS: OrgNeedItem[] =
  PARAMS.get("stress") === "1"
    ? [
        need("req-stress", {
          question: '<b>Ship</b> **now**? <img src=x onerror="alert(1)"> [docs](javascript:alert(1)) Then tell every tenant the release notes are ready.',
          since: NOW - 50 * 60_000,
          context: `<i>I recommend waiting.</i> **No answer** means nothing ships. ${"A long unbroken stretch of words about the roll and its checks. ".repeat(3)}${"x".repeat(80)}`,
          options: [
            ...Array.from({ length: 9 }, (_, i) => `Option ${i + 1}`),
            "Ship it to every tenant tonight, then tell the UI manager to start the next task",
            `Hold everything until the runner is back. ${"and then some more words ".repeat(12)}`,
            "<img src=x onerror=alert(1)>",
          ],
        }),
      ]
    : [];

type World = { sessions: OrgSession[]; waiting: OrgWaitingItem[]; needs: OrgNeedItem[] };
const EMPTY = PARAMS.get("empty") === "1";
const REFUSE = PARAMS.get("refuse");
let world: World = { sessions: SESSIONS, waiting: [...(EMPTY ? [] : WAITS), ...NOTES], needs: EMPTY ? [] : [...NEEDS, ...STRESS] };
const answers: Array<{ requestId: string; answer: string; via: string }> = [];
/** The requests "Explain more" was pressed on (`operator.explainRequest`). */
const explains: string[] = [];
const answerListeners = new Set<() => void>();
const changeListeners = new Set<(payload: unknown) => void>();
const reads = { tree: 0 };

/** What the runtime announces when a question is asked, answered, cancelled or times out. */
const QUESTION_CHANGE = { what: "session", sessionKey: ARCM, reason: "question" };
const JOURNAL_CHANGE = { what: "journal", rootKey: MAI, sessionKey: ARCM };

function announce(next: Partial<World>, payload: unknown = JOURNAL_CHANGE): void {
  world = { ...world, ...next };
  changeListeners.forEach((listener) => listener(payload));
}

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
    if (method === "arc.needs") return { ok: true, payload: { ok: true, rootKey: MAI, items: world.needs, truncated: false } };
    if (method === "operator.respondToRequest") {
      if (REFUSE) return { ok: false, payload: { ok: false, sourceHandled: false, error: REFUSE } };
      answers.push({ requestId: String(params.requestId), answer: String(params.answer), via: String(params.via) });
      answerListeners.forEach((listener) => listener());
      // As the runtime does: the request leaves the list and the asking chat's change is announced.
      announce({ needs: world.needs.filter((item) => item.id !== params.requestId) }, QUESTION_CHANGE);
      return { ok: true, payload: { ok: true, sourceHandled: true, request: { id: params.requestId, status: "answered" } } };
    }
    if (method === "operator.explainRequest") {
      // As the runtime does: not an answer; the question stays, marked with when it was asked to explain.
      explains.push(String(params.requestId));
      announce({ needs: world.needs.map((item) => (item.id === params.requestId ? { ...item, explainRequestedAt: Date.now() } : item)) }, QUESTION_CHANGE);
      return { ok: true, payload: { ok: true, explained: true } };
    }
    return { ok: false, error: { code: "unavailable", message: `The gallery does not answer ${method}.` } };
  },
} as unknown as GatewayClient;

declare global {
  interface Window {
    orgGallery: {
      update: (next: Partial<World>) => void;
      /** A new, older question arrives, so it lands above the others. */
      addQuestion: (question: string) => void;
      removeQuestion: (question: string) => void;
      /** Ada's line changes, as a live run's does. */
      setAdaLine: (line: string) => void;
      /** The records chat and the UI manager, both under the arc manager, swap places. */
      swapRows: () => void;
      answers: typeof answers;
      explains: typeof explains;
      reads: typeof reads;
    };
  }
}
window.orgGallery = {
  explains,
  update: (next) => announce(next, QUESTION_CHANGE),
  addQuestion: (question) => announce({ needs: [need("req-9", { question, since: NOW - 40 * 60_000, options: ["Yes", "No"] }), ...world.needs] }, QUESTION_CHANGE),
  removeQuestion: (question) => announce({ needs: world.needs.filter((item) => item.question !== question) }, QUESTION_CHANGE),
  setAdaLine: (line) => announce({ sessions: world.sessions.map((s) => (s.key === ADA ? { ...s, statusLine: line } : s)) }),
  // The tree lists a parent's chats running first, then by latest activity: the two swap rows when they swap how they
  // stand (the UI manager stops and goes quiet, Arc records starts and speaks), as a live update would bring.
  swapRows: () => {
    const records = world.sessions.find((s) => s.key === RECORDS);
    const uim = world.sessions.find((s) => s.key === UIM);
    if (!records || !uim) return;
    const standing = (s: OrgSession) => ({ state: s.state, lastActiveAt: s.lastActiveAt, latestEntry: s.latestEntry });
    announce({
      sessions: world.sessions.map((s) => (s.key === RECORDS ? { ...s, ...standing(uim) } : s.key === UIM ? { ...s, ...standing(records) } : s)),
    });
  },
  answers,
  reads,
};

const TEAM = { rootKey: MAI, depthMax: 3, leads: [], current: null, helpers: { active: [], moreCount: 0 }, totalHelpers: 5 } as unknown as SessionTeam;

function AskingChat() {
  useSyncExternalStore(
    (listener) => (answerListeners.add(listener), () => answerListeners.delete(listener)),
    () => answers.length,
  );
  return (
    <section aria-label="The asking chat" className="flex h-[26rem] w-80 flex-col gap-2 rounded-2xl bg-card p-4 shadow-surface">
      <h2 className="text-sm font-semibold">What the askers receive</h2>
      <p className="text-xs text-muted-foreground">The answers `operator.respondToRequest` took, as the person's own (via in-app), by request.</p>
      <ul className="grid gap-2 overflow-auto" data-testid="asking-chat">
        {answers.map((answer, index) => (
          <li key={index} className="ml-8 rounded-2xl bg-muted px-3 py-2 text-sm">
            <span className="block text-[11px] text-muted-foreground">{answer.requestId}</span>
            {answer.answer}
          </li>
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
