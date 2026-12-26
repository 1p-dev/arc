/**
 * Thread layout gallery: an agent's turn split by messages between agents, in the real `Thread`, over the shell
 * gallery's stand-in gateway, in the mode `?mode=show|compact|hide` (the operator card's teamChatDisplay) and the
 * theme `?theme=dark`. `?thread=steps` (default) is the turn of the report: replies with only a `tools_load` between
 * the messages, then the answer; `?thread=reply` has the agent say a line first; `?thread=solo` is the operator and the
 * agent and nobody else, where no name is needed. Nothing here ships.
 *
 * `?thread=frank` is shaped like Frank's screenshot of 25 Nov 09:55: replies with words, each keeping its own footer;
 * replies with nothing to read folded into the footer beside them; a timer notice between replies; runs of messages
 * between agents after a reply, after a reply carrying a notice, after the operator's own bubble and after a row of
 * replies with nothing to read, each with its chip on the footer row just above it; and two of the operator's messages
 * in a row, merged. `?thread=running` has a run above a reply still running with words (the chip stays on the settled
 * footer above, never beside the progress line), and `?thread=starting` the same with a reply that has no words yet.
 * `?squeezed=1` is the narrow chat beside the tabs: 480 px, no avatar gutter. `?thread=guided` is Frank's 25 Nov 11:28
 * shot: two empty replies with a folded message and its unseen guidance line between them, one footer for both.
 * `?thread=long` is thirty exchanges, many screens tall, for the scroll bar: whether it takes room, and dragging it
 * with a mouse (`gallery-thread-layout.scroll.mjs`). `?thread=todo-*` are the to-do lists of `gallery-thread-todos.ts`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import "../src/index.css";
import Thread from "../src/components/assistant-ui/thread";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { GatewayContext } from "../src/gateway/store";
import { agentsMonitor } from "../src/monitors/instances";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import { ChatModelProvider } from "../src/contexts/ChatModelContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { SidebarCollapseProvider } from "../src/contexts/SidebarCollapseContext";
import { AudioRecordingProvider } from "../src/contexts/AudioRecordingContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";
import { TODO_SCENES } from "./gallery-thread-todos";
import type { GatewayClient } from "../src/gateway/client";

const params = new URLSearchParams(window.location.search);
const mode = params.get("mode") ?? "show";
const squeezed = params.get("squeezed") === "1";
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const base = createShellGateway();
const baseRequest = base.request.bind(base);
// The stand-in gateway, with the operator's card carrying the mode for every chat and the reviewer among the agents.
(base as unknown as { request: (m: string, p?: Record<string, unknown>) => Promise<unknown> }).request = async (method, p = {}) => {
  const res = (await baseRequest(method, p)) as { payload: Record<string, unknown> };
  if (method === "contacts.operator.get") {
    return { ...res, payload: { identity: { contactId: "contact-sam", handle: "sam", displayName: "Sam", name: "Sam" }, teamChatDisplay: mode } };
  }
  if (method === "agents.list") {
    const agents = (res.payload.agents as unknown[]) ?? [];
    return {
      ...res,
      payload: {
        ...res.payload,
        agents: [
          ...agents,
          { id: "reviewer", name: "Reviewer", identity: { name: "Reviewer" } },
          { id: "lumi", name: "Lumi", identity: { name: "Lumi" } },
        ],
      },
    };
  }
  return res;
};
const gateway = base as GatewayClient;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

const MODEL = "anthropic/claude-opus-5-5";
const ACCOUNTING = { version: 1 as const, epoch: 1, sinceCompaction: { input: 9_400, output: 3_120, cacheRead: 402_000, cacheWrite: 6_100 } };
const t0 = Date.now() - 5 * 60_000;
let seq = 0;
/** The reply's usage: what one model call of it cost, so a turn's sum is the sum of its replies'. */
const usage = (input: number, output: number, cacheRead: number, calls = 1) => ({ input, output, cacheRead, cacheWrite: 120, calls, last: { input, cacheRead } });
/**
 * The transcript's own coordinates. The runtime stamps a turn on the operator's row and on a message that comes in
 * (it wakes the agent, so the answer to a message the agent sent is a turn of its own), and on no reply.
 */
const meta = (id: string, turnNo: number | undefined, extra: Record<string, unknown> = {}) => {
  seq += 1;
  return { custom: { transcriptSeqs: [seq], entryLocators: [{ entryId: `entry-${id}`, ...(turnNo === undefined ? {} : { turnNo }) }], ...extra } };
};
const at = (i: number) => new Date(t0 + i * 4000);
// The agent that wrote it: the gallery's composer has no agent of its own, so a reply names it, as a transcript row does.
const reply = (cost: ReturnType<typeof usage>) => ({ model: MODEL, provider: "anthropic", usage: cost, usageAccounting: ACCOUNTING, agentId: "main" });
const loadStep = (id: string) => [
  { type: "reasoning" as const, text: "Load the teammate tool first." },
  { type: "tool-call" as const, toolCallId: `${id}-tl`, toolName: "tools_load", args: { name: "teammate" }, argsText: "{}", result: "ok" },
];
const stepTools = (id: string, count: number) =>
  Array.from({ length: count }, (_, idx) => ({
    type: "tool-call" as const,
    toolCallId: `${id}-step-${idx + 1}`,
    toolName: idx === 0 ? "journal" : "context_search",
    args: idx === 0 ? { action: "read" } : { query: `check ${idx + 1}` },
    argsText: "{}",
    result: "ok",
  }));
const assistant = (i: number, id: string, content: ThreadMessageLike["content"], cost: ReturnType<typeof usage>, extra: Record<string, unknown> = {}): ThreadMessageLike => ({
  id, role: "assistant", content, createdAt: at(i), status: { type: "complete", reason: "stop" }, metadata: meta(id, undefined, { ...reply(cost), ...extra }),
});
const SK_MAIN = "agent:main:chat-2";
const SK_REV = "agent:reviewer:team-main";
const record = (outgoing: boolean) => ({
  threadId: "tc-1",
  fromAgentId: outgoing ? "main" : "reviewer",
  fromSessionKey: outgoing ? SK_MAIN : SK_REV,
  toAgentId: outgoing ? "reviewer" : "main",
  toSessionKey: outgoing ? SK_REV : SK_MAIN,
  deliveryMode: "wake" as const,
  direction: outgoing ? ("outgoing" as const) : ("incoming" as const),
});
/** What the agent sends a teammate is stored as its own message; what the teammate answers comes in as a user row. */
const sent = (i: number, id: string, text: string): ThreadMessageLike =>
  assistant(i, id, [{ type: "text", text }], usage(0, 0, 0), { teamChat: record(true), usage: undefined, model: undefined, provider: undefined, usageAccounting: undefined });
const received = (i: number, turnNo: number, id: string, text: string): ThreadMessageLike => ({
  id, role: "user", content: [{ type: "text", text }], createdAt: at(i), metadata: meta(id, turnNo, { teamChat: record(false) }),
});

const ASK = { id: "u1", role: "user" as const, content: [{ type: "text" as const, text: "Ask the reviewer to check the branch, then summarise." }], createdAt: at(0), metadata: meta("u1", 1) };
const TEAMMATE = assistant(2, "a2", [{ type: "tool-call", toolCallId: "a2-tm", toolName: "teammate", args: { to: "reviewer", message: "Please review branch X" }, argsText: "{}", result: "sent" }], usage(300, 40, 9_000));
const ANSWER = assistant(8, "a5", [{ type: "text", text: "Reviewer approved with two nits; summary: the branch is sound, the two nits are a missing null check in the loader and a stale comment, and it merges once they are fixed." }], usage(500, 130, 21_000));
/** What the operator writes, stamped with the turn it opens. */
const operator = (i: number, turnNo: number, id: string, text: string): ThreadMessageLike => ({
  id, role: "user", content: [{ type: "text", text }], createdAt: at(i), metadata: meta(id, turnNo),
});
/** A reply with words, and a notice the converter folded onto it (`timelineAfter`): a timer's callback. */
const said = (i: number, id: string, text: string, cost: ReturnType<typeof usage>, notice?: string): ThreadMessageLike =>
  assistant(i, id, [{ type: "text", text }], cost, notice ? {
    timelineAfter: [{
      id: `${id}-notice`,
      content: [{ type: "text", text: notice }],
      createdAt: at(i + 0.5),
      custom: { system: { type: "timer-callback", data: { uiMessage: notice, setBy: "person" } } },
    }],
  } : {});
/** A reply still being produced: its words so far, and a step still running. */
const producing = (i: number, id: string, text: string | null): ThreadMessageLike => ({
  id,
  role: "assistant",
  content: [
    ...(text ? [{ type: "text" as const, text }] : []),
    { type: "tool-call" as const, toolCallId: `${id}-run`, toolName: "exec", args: { command: "bash run-checks.sh" }, argsText: "{}" },
  ],
  createdAt: at(i),
  status: { type: "running" },
  metadata: meta(id, undefined, { agentId: "main", model: MODEL, provider: "anthropic" }),
});

const FRANK: ThreadMessageLike[] = [
  operator(0, 1, "u1", "Check the runner queue and start one clean test of the branch."),
  said(1, "a1", "Asking the reviewer which runner is free.", usage(400, 60, 12_000)),
  sent(2, "c1", "Which runner is free for a ten minute test?"),
  received(3, 2, "c2", "afl is free until 11:00."),
  assistant(4, "a2", loadStep("a2"), usage(300, 30, 13_000)),
  said(5, "a3", "One clean test is running on afl. I'll tell you when it ends.", usage(450, 80, 15_000), "Scheduled callback: check the test on afl"),
  assistant(6, "a4", loadStep("a4"), usage(320, 35, 16_000)),
  received(7, 3, "c3", "Test passed on afl: 412 tests, no failures."),
  said(8, "a5", "The test passed: 412 tests, no failures. The branch is ready to merge.", usage(500, 90, 18_000)),
  operator(9, 4, "u2", "Great."),
  operator(10, 5, "u3", "Merge it and tell the reviewer afl is free."),
  sent(11, "c4", "Merging the branch now; afl is free again."),
  said(12, "a6", "Merged, and the reviewer knows afl is free. I'll check the deploy in a minute.", usage(520, 70, 19_000), "Scheduled callback: check the deploy"),
  assistant(13, "a7", loadStep("a7"), usage(330, 30, 20_000)),
  assistant(14, "a8", loadStep("a8"), usage(340, 30, 21_000)),
  received(15, 6, "c5", "Deploy is green."),
  operator(16, 7, "u4", "Thanks."),
];
const RUNNING_HEAD: ThreadMessageLike[] = [
  operator(0, 1, "u1", "Run the full checks on the branch."),
  said(1, "a1", "Starting the checks. The reviewer holds the runner, so I'm asking for it first.", usage(400, 60, 12_000)),
  sent(2, "c1", "Can I take afl for twenty minutes?"),
  received(3, 2, "c2", "Yes, afl is yours until 11:20."),
];

/**
 * Frank's 25 Nov 11:28 shot: under his message, two empty replies with a folded message between them, which carries the
 * team chat's guidance line to the agent (a system entry the chat draws nothing for). One footer row stands for both.
 */
const GUIDED: ThreadMessageLike[] = [
  operator(0, 1, "u1", "Did you send the UI changes yet?"),
  assistant(1, "a1", loadStep("a1"), usage(300, 30, 12_000)),
  {
    ...received(2, 2, "c1", "The footer fix is merged and goes in the next roll."),
    metadata: meta("c1", 2, {
      teamChat: record(false),
      timelineAfter: [{ id: "c1-guidance", content: [{ type: "text", text: "Reply with teammate to answer the reviewer." }], createdAt: at(2.5), custom: { system: { type: "team-chat-guidance", severity: "info" } } }],
    }),
  },
  assistant(3, "a2", loadStep("a2"), usage(320, 30, 13_000)),
];

/**
 * Frank's 14 Dec 16:59 shot (T-1214): 8 consecutive silent turns spanning ~1h, carrying 21 team-chat messages across
 * them, two agent-set "Coder check: repo search and seats" timer callbacks (one with explicit `setBy: "agent"`, one
 * omitting `setBy` to verify the defensive default), and invisible runtime notices (`wait-ended`, `session-end`,
 * `run-result`) between middle turns — followed by a person-set timer and a reply with words.
 */
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const silentTurn = (
  minsAgo: number,
  id: string,
  steps: number,
  cost: ReturnType<typeof usage>,
  extra: Record<string, unknown> = {},
): ThreadMessageLike => ({
  id,
  role: "assistant",
  content: stepTools(id, steps),
  createdAt: ago(minsAgo),
  status: { type: "complete", reason: "stop" },
  metadata: meta(id, undefined, { ...reply(cost), ...extra }),
});
const teamCardAt = (
  minsAgo: number,
  turnNo: number,
  id: string,
  text: string,
  timelineAfter?: Array<{ id: string; content: ThreadMessageLike["content"]; createdAt: Date; custom: Record<string, unknown> }>,
): ThreadMessageLike => ({
  id,
  role: "user",
  content: [{ type: "text", text }],
  createdAt: ago(minsAgo),
  metadata: meta(id, turnNo, { teamChat: record(false), ...(timelineAfter ? { timelineAfter } : {}) }),
});
const timerEntry = (id: string, minsAgo: number, uiMessage: string, setBy?: "person" | "agent") => ({
  id,
  content: [{ type: "text" as const, text: `Internal callback instructions: ${uiMessage}` }],
  createdAt: ago(minsAgo),
  custom: { system: { type: "timer-callback", severity: "info", data: { uiMessage, ...(setBy ? { setBy } : {}) } } },
});
const hiddenEntry = (id: string, minsAgo: number, type: string) => ({
  id,
  content: [{ type: "text" as const, text: `Internal ${type} notice` }],
  createdAt: ago(minsAgo),
  custom: { system: { type, severity: "info", data: {} } },
});
const teamRun = (
  minsAgo: number,
  startTurnNo: number,
  prefix: string,
  count: number,
  lastTimelineAfter?: Array<{ id: string; content: ThreadMessageLike["content"]; createdAt: Date; custom: Record<string, unknown> }>,
): ThreadMessageLike[] =>
  Array.from({ length: count }, (_, idx) =>
    teamCardAt(
      minsAgo,
      startTurnNo + idx,
      `${prefix}-${idx + 1}`,
      `Worker update ${prefix}-${idx + 1}: repo search and build queue check.`,
      idx === count - 1 ? lastTimelineAfter : undefined,
    ),
  );

const SILENT_STACK: ThreadMessageLike[] = [
  {
    id: "ss-u1",
    role: "user",
    content: [{ type: "text", text: "Keep checking the repo search and build seats, tell me when it's ready." }],
    createdAt: ago(110),
    metadata: meta("ss-u1", 1),
  },
  silentTurn(105, "ss-s1", 12, usage(9_500, 4_400, 940_000, 6)),
  ...teamRun(104, 2, "ss-c1", 5, [timerEntry("ss-timer-1", 90, "Coder check: repo search and seats", "agent")]),
  silentTurn(87, "ss-s2", 8, usage(3_900, 1_900, 390_000, 4)),
  ...teamRun(86, 7, "ss-c2", 1, [hiddenEntry("ss-wait-1", 84, "wait-ended")]),
  silentTurn(82, "ss-s3", 2, usage(493, 461, 49_000, 1)),
  ...teamRun(82, 8, "ss-c3", 2, [hiddenEntry("ss-end-1", 82, "session-end")]),
  silentTurn(82, "ss-s4", 4, usage(1_300, 1_300, 130_000, 2)),
  ...teamRun(80, 10, "ss-c4", 7, [hiddenEntry("ss-run-1", 60, "run-result")]),
  silentTurn(57, "ss-s5", 11, usage(3_900, 3_200, 390_000, 5)),
  ...teamRun(57, 17, "ss-c5", 4, [hiddenEntry("ss-wait-2", 56, "wait-ended")]),
  silentTurn(56, "ss-s6", 7, usage(4_200, 2_900, 420_000, 4), {
    timelineAfter: [timerEntry("ss-timer-2", 52, "Coder check: repo search and seats")],
  }),
  silentTurn(51, "ss-s7", 4, usage(2_300, 682, 230_000, 2), {
    timelineAfter: [hiddenEntry("ss-end-2", 50, "session-end")],
  }),
  silentTurn(49, "ss-s8", 1, usage(286, 233, 28_600, 1)),
  ...teamRun(49, 21, "ss-c6", 2, [timerEntry("ss-timer-person", 46, "Reminder: check the release notes at 17:00", "person")]),
  {
    id: "ss-a9",
    role: "assistant",
    content: [
      ...stepTools("ss-a9", 2),
      { type: "text", text: "Repo search is back and the runner is free — ready to run the checks." },
    ],
    createdAt: ago(45),
    status: { type: "complete", reason: "stop" },
    metadata: meta("ss-a9", undefined, reply(usage(640, 180, 64_000, 1))),
  },
];

/**
 * T-d6b0946e8efd item (d) / D-f4ec315b9104: compact-mode chat with the operator, the chat's own agent (Mai), a folded
 * teammate exchange (chip on operator's footer), another agent's own message (Lumi — whose name stays shown), and
 * consecutive merged operator bubbles. Own names never show in compact/hide; show mode is unchanged.
 */
const SK_LUMI = "agent:lumi:team-main";
const lumiRecord = {
  threadId: "tc-names",
  fromAgentId: "lumi",
  fromSessionKey: SK_LUMI,
  toAgentId: "main",
  toSessionKey: SK_MAIN,
  deliveryMode: "wake" as const,
  direction: "incoming" as const,
};
const COMPACT_NAMES: ThreadMessageLike[] = [
  operator(0, 1, "cn-u1", "Are we ready for tonight's 01:00 roll? Can you check with Lumi on the UI queue?"),
  {
    id: "cn-c1",
    role: "user",
    content: [{ type: "text", text: "Footer spacing and mobile checks are all green on the build." }],
    createdAt: at(1),
    metadata: meta("cn-c1", 2, { teamChat: lumiRecord }),
  },
  assistant(
    2,
    "cn-lumi",
    [{ type: "text", text: "Footer spacing and mobile checks are all green. Everything from UI is ready to go whenever you give the word." }],
    usage(340, 55, 11_000),
    { agentId: "lumi" },
  ),
  said(
    3,
    "cn-a1",
    "Checked with Lumi — all UI checks are green and nothing is holding up tonight's roll. Ready to ship at 01:00 unless you want to hold anything back.",
    usage(480, 84, 18_500),
  ),
  operator(4, 3, "cn-u2", "Sounds good — go ahead with the 01:00 roll."),
  operator(5, 4, "cn-u3", "Send me a quick summary once it's live."),
  said(
    6,
    "cn-a2",
    "Will do. I'll kick off the roll at 01:00 and leave a short summary in your inbox once it's live.",
    usage(420, 36, 14_200),
  ),
];

/** Thirty exchanges of a few lines each: many screens of chat, so the stream scrolls a long way. */
const LONG: ThreadMessageLike[] = Array.from({ length: 30 }, (_, n) => [
  operator(n * 2, n + 1, `l${n}u`, `Question ${n + 1}: how does part ${n + 1} of the build fit with the rest?`),
  assistant(n * 2 + 1, `l${n}a`, [{ type: "text", text: `Part ${n + 1} reads its settings at start, checks them against the schema, and hands the rest of the build a frozen copy. Nothing after that point can change them, so a later step that needs a different value asks for a new build instead. That keeps every step of the build seeing the same settings, which is what made the earlier failures hard to reproduce.` }], usage(400, 90, 12_000)),
]).flat();

const thread = params.get("thread") ?? "steps";
const running = thread === "running" || thread === "starting";
const todoScene = TODO_SCENES[thread];
const MESSAGES: ThreadMessageLike[] =
  todoScene
    ? [operator(0, 1, "u1", todoScene.ask), assistant(1, "a1", todoScene.reply, usage(3_400, 1_100, 52_000, 5))]
    : thread === "compact-names"
    ? COMPACT_NAMES
    : thread === "silent-stack"
    ? SILENT_STACK
    : thread === "long"
    ? LONG
    : thread === "guided"
    ? GUIDED
    : thread === "frank"
    ? FRANK
    : thread === "running"
    ? [...RUNNING_HEAD, producing(4, "a2", "The checks are running on afl: lint and format passed, the tests are next.")]
    : thread === "starting"
    ? [...RUNNING_HEAD, producing(4, "a2", null)]
    : thread === "solo"
    ? [
        ASK,
        assistant(1, "a1", loadStep("a1"), usage(380, 45, 11_000)),
        assistant(2, "a2", [{ type: "text", text: "Nobody else is in this chat, so no name sits over this reply or over the message above it." }], usage(450, 90, 15_000)),
      ]
    : thread === "reply"
    ? [
        ASK,
        assistant(1, "a1", [{ type: "text", text: "On it: I'll ask the reviewer to look at the branch, and come back with a summary." }], usage(400, 60, 12_000)),
        TEAMMATE,
        sent(3, "c1", "Please review branch X"),
        received(5, 2, "c2", "Looks good, two nits."),
        ANSWER,
      ]
    : [
        ASK,
        assistant(1, "a1", loadStep("a1"), usage(380, 45, 11_000)),
        TEAMMATE,
        sent(3, "c1", "Please review branch X"),
        assistant(4, "a3", loadStep("a3"), usage(350, 40, 14_000)),
        received(5, 2, "c2", "Looks good, two nits."),
        assistant(6, "a4", loadStep("a4"), usage(360, 42, 17_000)),
        sent(7, "c3", "Thanks, merging after nits."),
        ANSWER,
      ];

function Providers({ children }: { children: ReactNode }) {
  return (
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/chat/agent/main/chat-2"]}>
              <SiteSettingsProvider>
                <OperatorIdentityProvider>
                  <ProjectProvider>
                    <SessionProvider>
                      <TrashActionProvider>
                        <HeaderSearchProvider>
                          <SidebarCollapseProvider>{children}</SidebarCollapseProvider>
                        </HeaderSearchProvider>
                      </TrashActionProvider>
                    </SessionProvider>
                  </ProjectProvider>
                </OperatorIdentityProvider>
              </SiteSettingsProvider>
            </MemoryRouter>
          </TooltipProvider>
        </SiteAssistProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  );
}

/**
 * Local external-store wrapper for the thread-layout gallery, exposing `window.__galleryPushTeammate` so browser
 * checks can deliver a live teammate message while the operator types in the composer (D-bfd604cdaa2b).
 */
function LiveGalleryChat({
  messages: initial,
  running = false,
  children,
}: {
  messages: ThreadMessageLike[];
  running?: boolean;
  children: ReactNode;
}) {
  const [messages, setMessages] = useState<ThreadMessageLike[]>(initial);
  useEffect(() => {
    const win = window as unknown as { __galleryPushTeammate?: (text?: string) => void };
    let pushed = 0;
    win.__galleryPushTeammate = (body = "Live update from Lumi: roll checklist confirmed.") => {
      pushed += 1;
      const id = `live-tc-${pushed}`;
      setMessages((current) => [
        ...current,
        {
          id,
          role: "user",
          content: [{ type: "text", text: body }],
          createdAt: new Date(),
          metadata: meta(id, 100 + pushed, { teamChat: lumiRecord }),
        },
      ]);
    };
    return () => {
      delete win.__galleryPushTeammate;
    };
  }, []);
  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: running,
    convertMessage: (m: ThreadMessageLike) => m,
    onNew: async (message) => {
      setMessages((current) => [...current, { ...message, id: `u${current.length + 1}`, createdAt: new Date() } as ThreadMessageLike]);
    },
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <AudioRecordingProvider onSendAudio={async () => {}} onSendAudioChunk={async () => {}}>
        {children}
      </AudioRecordingProvider>
    </AssistantRuntimeProvider>
  );
}

agentsMonitor.start(gateway);
const noop = () => {};
createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Providers>
      <div className="bg-background text-foreground" style={{ height: "100dvh" }}>
        <VoiceSettingsProvider>
          <ChatModelProvider agentId="main">
            <LiveGalleryChat messages={MESSAGES} running={running}>
              {/* Beside the tabs the chat is a narrow column at the page's left (an inline width: Tailwind does not scan dev-cards). */}
              <div className="relative h-full min-h-0 overflow-hidden" style={{ width: squeezed ? 480 : "100%" }}>
                <div className="flex h-full min-h-0 flex-col">
                  <Thread placeholder="Write to Mai..." agentName="main" squeezed={squeezed} onForkAtMessage={noop} onDeleteMessage={noop} onRewindToMessage={noop} />
                </div>
              </div>
            </LiveGalleryChat>
          </ChatModelProvider>
        </VoiceSettingsProvider>
      </div>
    </Providers>
  </StrictMode>,
);
