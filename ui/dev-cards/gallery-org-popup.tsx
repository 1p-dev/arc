/**
 * The organisation pop-up gallery: the real helpers strip (`AgentSlider`,
 * `ShowHelpersButton`, `ResponsivePopover`, `OrgPopupBody`) docked above a
 * stand-in chat composer over a fake gateway. `ui/e2e/org-popup.spec.ts`
 * drives it in a real browser. Served by `vite` from `ui/` at
 * `/dev-cards/gallery-org-popup.html`.
 *
 * Query parameters:
 * - `open=0`: leaves the pop-up closed on load;
 * - `empty=1`: starts with nothing working and no completed tasks;
 * - `calm=1`: no working chat is paused or blocked (neutral icon count, no amber dot);
 * - `theme=dark`: wears the dark theme.
 */
/* eslint-disable react-refresh/only-export-components -- standalone gallery entry */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ArrowUp, Paperclip } from "lucide-react";
import "../src/index.css";
import { AgentSlider } from "../src/components/chat/AgentSlider";
import type { OrgJournalEntry, OrgSession } from "../src/components/org-popup/org-types";
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/protocol";
import { GatewayContext } from "../src/gateway/store";
import { useAgentList } from "../src/monitors/hooks";
import { agentsMonitor } from "../src/monitors/instances";
import { createShellGateway } from "./gallery-shell-gateway";

const PARAMS = new URLSearchParams(window.location.search);
if (PARAMS.get("theme") === "dark") document.documentElement.classList.add("dark");
const EMPTY = PARAMS.get("empty") === "1";
const CALM = PARAMS.get("calm") === "1";

const NOW = Date.now();
const MIN = 60_000;
const HOUR = 3_600_000;

function face(letter: string, fill: string, ink = "#2b2824"): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="${fill}"/><text x="16" y="21" text-anchor="middle" font-family="Inter, sans-serif" font-size="14" font-weight="600" fill="${ink}">${letter}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const AGENTS = [
  { id: "main", name: "Mai", isDefault: true, identity: { name: "Mai" } },
  { id: "arc-ui-manager", name: "Lumi", isDefault: false, identity: { name: "Lumi", avatarUrl: face("L", "#dfd5ee") } },
  { id: "arc-runtime-manager", name: "Wren", isDefault: false, identity: { name: "Wren", avatarUrl: face("W", "#cfe3d4") } },
  { id: "ops-manager", name: "Moss", isDefault: false, identity: { name: "Moss", avatarUrl: face("M", "#e8dcc6") } },
  { id: "arc-coder", name: "Ada", isDefault: false, identity: { name: "Ada", avatarUrl: face("A", "#cfe0f0") } },
  { id: "arc-reviewer", name: "Hawk", isDefault: false, identity: { name: "Hawk", avatarUrl: face("H", "#edd6c8") } },
  { id: "arc-channels-manager", name: "Pip", isDefault: false, identity: { name: "Pip", avatarUrl: face("P", "#e7d4dc") } },
  { id: "arc-flows-manager", name: "Rio", isDefault: false, identity: { name: "Rio", avatarUrl: face("R", "#d2e5e3") } },
  { id: "claude", name: "Claude Code", isDefault: false, identity: { name: "Claude Code", avatarUrl: face("C", "#e8d5c4") } },
  { id: "codex", name: "Codex", isDefault: false, identity: { name: "Codex", avatarUrl: face("X", "#d7dfe8") } },
  { id: "antigravity", name: "Antigravity", isDefault: false, identity: { name: "Antigravity", avatarUrl: face("A", "#d5e4ee") } },
];

const MAI = "agent:main:aa:arc-1p";
const LUMI = "agent:arc-ui-manager:subagent:lead-ui";
const WREN = "agent:arc-runtime-manager:subagent:lead-runtime";
const MOSS = "agent:ops-manager:subagent:lead-ops";

const W_POPUP = "agent:antigravity:acp:org-popup";
const W_INBOX = "agent:arc-coder:acp:inbox-reply-bar";
const W_COMPACT = "agent:arc-reviewer:acp:compaction-checks";
const W_CURSOR = "agent:arc-coder:acp:journal-cursor";
const W_REFRESH = "agent:claude:acp:token-refresh";
const W_ROLL = "agent:codex:acp:batch-3-roll";

const D_SIDEBAR = "agent:antigravity:acp:sidebar-four-helpers";
const D_ACTIVITY = "agent:arc-coder:acp:activity-feed";

function session(key: string, over: Partial<OrgSession>): OrgSession {
  return {
    key,
    parentKey: null,
    depth: 0,
    agentId: "main",
    label: null,
    title: null,
    description: null,
    firstLine: null,
    state: "done",
    pauseReason: null,
    halted: false,
    role: null,
    divisionId: null,
    divisionName: null,
    leads: [],
    statusLine: null,
    lastActiveAt: new Date(NOW - 2 * MIN).toISOString(),
    latestEntry: null,
    ...over,
  };
}

const DEFAULT_SESSIONS: OrgSession[] = [
  session(MAI, { agentId: "main", title: "ARC 1p", role: "main", state: "done", statusLine: "Coordinating afternoon release work" }),
  session(LUMI, {
    parentKey: MAI,
    depth: 1,
    agentId: "arc-ui-manager",
    title: "Arc UI lead",
    role: "manager",
    divisionId: "arc-ui",
    divisionName: "Arc UI",
    leads: ["arc-ui"],
    state: "done",
  }),
  session(WREN, {
    parentKey: MAI,
    depth: 1,
    agentId: "arc-runtime-manager",
    title: "Arc Runtime lead",
    role: "manager",
    divisionId: "arc-runtime",
    divisionName: "Arc Runtime",
    leads: ["arc-runtime"],
    state: "done",
  }),
  session(MOSS, {
    parentKey: MAI,
    depth: 1,
    agentId: "ops-manager",
    title: "Ops lead",
    role: "manager",
    divisionId: "ops",
    divisionName: "Ops",
    leads: ["ops"],
    state: "done",
  }),
  ...(EMPTY
    ? []
    : [
        session(W_POPUP, {
          parentKey: LUMI,
          depth: 2,
          agentId: "antigravity",
          title: "Org pop-up redesign",
          role: "worker",
          divisionId: "arc-ui",
          divisionName: "Arc UI",
          state: "running",
          statusLine: "Drawing before and after mockups",
          lastActiveAt: new Date(NOW - MIN).toISOString(),
        }),
        session(W_INBOX, {
          parentKey: LUMI,
          depth: 2,
          agentId: "arc-coder",
          title: "Inbox reply bar",
          role: "worker",
          divisionId: "arc-ui",
          divisionName: "Arc UI",
          state: "running",
          statusLine: "Wiring quick reply buttons into thread",
          lastActiveAt: new Date(NOW - 2 * MIN).toISOString(),
        }),
        session(W_COMPACT, {
          parentKey: WREN,
          depth: 2,
          agentId: "arc-reviewer",
          title: "Session compaction checks",
          role: "worker",
          divisionId: "arc-runtime",
          divisionName: "Arc Runtime",
          state: "running",
          statusLine: CALM ? "Running compaction suite on runner" : "Blocked on the test runner image",
          lastActiveAt: new Date(NOW - (CALM ? MIN : 26 * MIN)).toISOString(),
          latestEntry: CALM
            ? null
            : {
                id: 903,
                at: NOW - 34 * MIN,
                kind: "status",
                status: "blocked",
                taskId: "session-compaction-checks",
                headline: "Blocked on the test runner image",
                note: "The runner image is missing, so the compaction suite cannot start.",
              },
        }),
        session(W_CURSOR, {
          parentKey: WREN,
          depth: 2,
          agentId: "arc-coder",
          title: "Journal cursor paging",
          role: "worker",
          divisionId: "arc-runtime",
          divisionName: "Arc Runtime",
          state: "running",
          statusLine: "Running unit tests on cursor reads",
          lastActiveAt: new Date(NOW - MIN).toISOString(),
        }),
        session(W_REFRESH, {
          parentKey: WREN,
          depth: 2,
          agentId: "claude",
          title: "Provider token refresh",
          role: "worker",
          divisionId: "arc-runtime",
          divisionName: "Arc Runtime",
          state: "running",
          statusLine: "Checking renewal window edge cases",
          lastActiveAt: new Date(NOW - 30_000).toISOString(),
        }),
        session(W_ROLL, {
          parentKey: MOSS,
          depth: 2,
          agentId: "codex",
          title: "Batch 3 roll prep",
          role: "worker",
          divisionId: "ops",
          divisionName: "Ops",
          state: "running",
          statusLine: "Checking build slots before merge",
          lastActiveAt: new Date(NOW - 2 * MIN).toISOString(),
        }),
      ]),
  session(D_SIDEBAR, {
    parentKey: LUMI,
    depth: 2,
    agentId: "antigravity",
    title: "Sidebar helper limit",
    role: "worker",
    divisionId: "arc-ui",
    divisionName: "Arc UI",
    state: "done",
    lastActiveAt: new Date(NOW - 14 * MIN).toISOString(),
  }),
  session(D_ACTIVITY, {
    parentKey: LUMI,
    depth: 2,
    agentId: "arc-coder",
    title: "Activity feed layout",
    role: "worker",
    divisionId: "arc-ui",
    divisionName: "Arc UI",
    state: "done",
    lastActiveAt: new Date(NOW - 38 * MIN).toISOString(),
  }),
];

const DIVISIONS = [
  { id: "arc-ui", name: "Arc UI", leadKey: LUMI },
  { id: "arc-runtime", name: "Arc Runtime", leadKey: WREN },
  { id: "ops", name: "Ops", leadKey: MOSS },
];

function entry(id: number, over: Partial<OrgJournalEntry>): OrgJournalEntry {
  return {
    id,
    at: NOW - 5 * MIN,
    who: "Worker",
    sessionKey: W_INBOX,
    managerKey: LUMI,
    rootKey: MAI,
    kind: "status",
    scale: "task",
    urgency: "routine",
    status: "active",
    taskId: null,
    note: "Run started.",
    headline: null,
    waitsOn: null,
    role: "worker",
    divisions: ["arc-ui"],
    currentStatus: null,
    runtime: false,
    ...over,
  };
}

const DEFAULT_ENTRIES: OrgJournalEntry[] = EMPTY
  ? []
  : [
      entry(1020, { at: NOW - 3 * MIN, sessionKey: W_REFRESH, managerKey: WREN, divisions: ["arc-runtime"], runtime: true }),
      entry(1019, { at: NOW - 6 * MIN, sessionKey: W_CURSOR, managerKey: WREN, divisions: ["arc-runtime"], runtime: true }),
      entry(1018, { at: NOW - 8 * MIN, sessionKey: W_INBOX, managerKey: LUMI, divisions: ["arc-ui"], runtime: true }),
      entry(1017, { at: NOW - 12 * MIN, sessionKey: W_POPUP, managerKey: LUMI, divisions: ["arc-ui"], runtime: true }),
      entry(1016, {
        at: NOW - 14 * MIN,
        who: "Sidebar helper limit",
        sessionKey: D_SIDEBAR,
        managerKey: LUMI,
        urgency: "notable",
        status: "completed",
        taskId: "sidebar-four-helpers",
        headline: "Sidebar shows four helpers before More",
        note: "Limited default helper rows to four with More helpers revealing the rest in place.",
        divisions: ["arc-ui"],
      }),
      entry(1015, { at: NOW - 19 * MIN, sessionKey: W_ROLL, managerKey: MOSS, divisions: ["ops"], runtime: true }),
      entry(1013, {
        at: NOW - 38 * MIN,
        who: "Activity feed layout",
        sessionKey: D_ACTIVITY,
        managerKey: LUMI,
        urgency: "notable",
        status: "completed",
        taskId: "activity-feed-grouped",
        headline: "Activity feed grouped by day",
        note: "Moved Activity tab to plain task summaries grouped under day headings.",
        divisions: ["arc-ui"],
      }),
      entry(1012, { at: NOW - 42 * MIN, sessionKey: W_COMPACT, managerKey: WREN, divisions: ["arc-runtime"], runtime: true }),
      entry(1011, {
        at: NOW - 68 * MIN,
        who: "Arc Runtime lead",
        sessionKey: WREN,
        managerKey: MAI,
        kind: "event",
        scale: "milestone",
        urgency: "major",
        status: "completed",
        taskId: "unified-inbox-milestone",
        headline: "Unified inbox ready for review",
        note: "Operator inbox queries, reply routing, and live notices passed checks.",
        role: "manager",
        divisions: ["arc-runtime"],
      }),
    ];

const STRIP_HELPER_AGENTS = [
  { agentId: "arc-ui-manager", name: "Arc UI lead", running: true },
  { agentId: "arc-runtime-manager", name: "Arc Runtime lead", running: true },
  { agentId: "ops-manager", name: "Ops lead", running: true },
  { agentId: "arc-coder", name: "Inbox reply bar", running: true },
  { agentId: "antigravity", name: "Org pop-up redesign", running: true },
  { agentId: "arc-reviewer", name: "Session compaction checks", running: false },
  { agentId: "arc-channels-manager", name: "Arc Channels lead", running: false },
  { agentId: "arc-flows-manager", name: "Arc Flows lead", running: false },
];

const ACTIVE_HELPERS = [
  ...STRIP_HELPER_AGENTS.map((h, i) => ({
    key: i === 0 ? LUMI : i === 1 ? WREN : i === 2 ? MOSS : `agent:${h.agentId}:subagent:h-${i}`,
    parentKey: MAI,
    rootKey: MAI,
    agentId: h.agentId,
    displayName: h.name,
    status: h.running ? "running" : "done",
    startedAt: NOW - (i + 3) * MIN,
    endedAt: h.running ? undefined : NOW - (i + 10) * MIN,
    lastActiveAt: new Date(NOW - (i + 1) * MIN).toISOString(),
    messageCount: 12 + i * 3,
    count: 12 + i * 3,
  })),
  ...Array.from({ length: 19 }, (_, idx) => {
    const pick = AGENTS[(idx + 1) % AGENTS.length];
    return {
      key: `agent:${pick.id}:subagent:older-${idx + 1}`,
      parentKey: MAI,
      rootKey: MAI,
      agentId: pick.id,
      displayName: `Previous task ${idx + 1}`,
      status: "done",
      startedAt: NOW - (idx + 30) * HOUR,
      endedAt: NOW - (idx + 28) * HOUR,
      lastActiveAt: new Date(NOW - (idx + 28) * HOUR).toISOString(),
      messageCount: 8,
      count: 8,
    };
  }),
];

const SESSION_TEAM = {
  rootKey: MAI,
  depthMax: 3,
  leads: [],
  current: {
    key: MAI,
    parentKey: null,
    rootKey: MAI,
    agentId: "main",
    displayName: "ARC 1p",
    status: "done",
    startedAt: NOW - 4 * HOUR,
    lastActiveAt: new Date(NOW - 2 * MIN).toISOString(),
    messageCount: 84,
    count: 84,
  },
  helpers: { active: ACTIVE_HELPERS, moreCount: 0 },
  totalHelpers: ACTIVE_HELPERS.length,
};

let world = { sessions: DEFAULT_SESSIONS, entries: DEFAULT_ENTRIES };
const changeListeners = new Set<(payload: unknown) => void>();

declare global {
  interface Window {
    orgGallery: {
      update: (next: Partial<typeof world>) => void;
    };
  }
}

window.orgGallery = {
  update: (next) => {
    world = { ...world, ...next };
    for (const listener of changeListeners) listener({ what: "journal", rootKey: MAI, sessionKey: W_INBOX });
  },
};

const base = createShellGateway({ chats: false });
const baseRequest = base.request.bind(base) as (method: string, params?: Record<string, unknown>) => Promise<ResponseFrame>;
const baseOn = base.on.bind(base) as (event: string, handler: (payload: unknown) => void) => () => void;
const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload }) as ResponseFrame;

(base as unknown as { on: typeof baseOn }).on = (event, handler) => {
  if (event === "arc.changed") {
    changeListeners.add(handler);
    return () => changeListeners.delete(handler);
  }
  return baseOn(event, handler);
};

(base as unknown as { request: typeof baseRequest }).request = async (method, requestParams = {}) => {
  if (method === "agents.list") return reply(method, { agents: AGENTS, defaultId: "main" });
  if (method === "agents.profiles") return reply(method, { profiles: [] });
  if (method === "session_team.get") return reply(method, { ok: true, team: SESSION_TEAM });
  if (method === "chat.shares.list") return reply(method, { ok: true, shares: [] });
  if (method === "arc.tree") {
    return reply(method, { ok: true, rootKey: MAI, sessions: world.sessions, divisions: DIVISIONS, truncated: false });
  }
  if (method === "journal.query") {
    return reply(method, { ok: true, scope: "tree", project: "player-one", entries: world.entries, nextCursor: null });
  }
  return baseRequest(method, requestParams);
};

const gateway = base as unknown as GatewayClient;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function ChatGallery() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  const agents = useAgentList();
  if (agents.length === 0) return null;

  return (
    <div className="flex h-dvh flex-col bg-background text-foreground">
      <main className="mx-auto flex h-full w-full max-w-[760px] flex-1 flex-col justify-end px-4 pb-6 pt-8">
        <div className="mb-10 space-y-5">
          <div className="ml-auto max-w-[78%] rounded-[20px] bg-muted px-4 py-2.5 text-sm leading-6 text-foreground">
            What is running across the team right now?
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <span>Mai</span>
            </div>
            <p className="max-w-[62ch] text-[15px] leading-6 text-foreground">
              Six helpers are active across Arc UI, Arc Runtime, and Ops. One runtime check is blocked on the runner image, and three tasks finished in the last hour.
            </p>
          </div>
        </div>

        <div className="relative w-full">
          <AgentSlider sessionKey={MAI} />
          <div className="relative z-30 rounded-[26px] bg-card px-4 pb-3 pt-3.5 shadow-raised">
            <div className="min-h-[28px] text-sm text-muted-foreground">Message Mai...</div>
            <div className="mt-3 flex items-center justify-between">
              <span className="inline-flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground">
                <Paperclip className="h-4 w-4" aria-hidden />
              </span>
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Sonnet 5.5</span>
                <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-primary text-primary-foreground">
                  <ArrowUp className="h-4 w-4" aria-hidden />
                </span>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <GatewayContext.Provider value={gateway}>
        <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
          <ChatGallery />
        </MemoryRouter>
      </GatewayContext.Provider>
    </QueryClientProvider>
  </StrictMode>,
);
