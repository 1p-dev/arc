/* eslint-disable react-refresh/only-export-components */
// How a chat draws its messages between agents, by the operator's setting
// (`lib/team-chat-display.ts`): every card (`show`), or each run of them folded
// behind a chip on the footer row above it (`compact`, muted in `hide`), with a
// quiet line (`compact`) or a small marker (`hide`) in the flow where no footer
// row stands above the run. A tap opens the run's messages in place.
//
// The thread wraps its message list in `TeamChatRunsProvider`, which reads the
// chat's own mode, else the operator's for every chat
// (`hooks/useChatTeamChatDisplay.ts`), and lays the thread out again for every
// change (`lib/thread-layout`). Each row asks for its own part of the layout
// (`useThreadRowView`) and draws that: `TeamChatFold` the line, the card or
// nothing, `AssistantMessage` and `UserMessage` their footers and the chip. A run
// is known by its first message, so a card that arrives later joins the same
// run, open or closed as it was.
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { MessagePrimitive, useMessage, type ThreadMessage } from "@assistant-ui/react";
import { useAuiState } from "@assistant-ui/store";
import { ChevronDown, MessagesSquare } from "lucide-react";
import { CurrentReplyContext, LatestTodoCallContext } from "@/components/assistant-ui/thread/contexts";
import { layoutRowOf, settledLog } from "@/components/assistant-ui/thread/thread-layout-rows";
import { useHostedChat } from "@/components/chat/hosted-chat-context";
import { useChatTeamChatDisplay } from "@/hooks/useChatTeamChatDisplay";
import { cn } from "@/lib/utils";
import type { AssistantUsageBuckets } from "@/lib/message-converter";
import { teamChatDisplayApplies, threadHasTeamChat, type TeamChatDisplayMode } from "@/lib/team-chat-display";
import { buildThreadLayout, MODE_RULES, type RowPlan, type TeamTally } from "@/lib/thread-layout";
import { messagesLabel, namesLabel, useRunNames } from "./team-chat-labels";
import { RowViewStore, useRowView, type RowView, type TurnPieceLog } from "./thread-layout-store";

type TeamChatRunsValue = {
  /** The mode this chat draws with: its own, else the operator's for every chat, or `show` where it does not apply. */
  mode: TeamChatDisplayMode;
  /** Whether the chat's menu offers the setting: it applies here and there are team messages. */
  offered: boolean;
  open: ReadonlySet<string>;
  /** Opens or folds a run of messages between agents, by `TeamTally.runId`. */
  toggle: (runId: string) => void;
  /** What the layout says about each row. */
  views: RowViewStore;
};

const NONE_OPEN: ReadonlySet<string> = new Set();
const NO_VIEWS: ReadonlyMap<string, RowView> = new Map();

const TeamChatRunsContext = createContext<TeamChatRunsValue>({
  mode: "show",
  offered: false,
  open: NONE_OPEN,
  toggle: () => {},
  views: new RowViewStore(),
});

export function useTeamChatRuns(): TeamChatRunsValue {
  return useContext(TeamChatRunsContext);
}

/** What the thread's layout says this row draws: as it always did, in `show` and for a row the layout leaves alone. */
export function useThreadRowView(rowId: string): RowView {
  return useRowView(useTeamChatRuns().views, rowId);
}

function pieceLog(message: ThreadMessage | undefined, rowId: string): TurnPieceLog {
  const custom = message?.metadata?.custom as { usage?: AssistantUsageBuckets } | undefined;
  return { rowId, at: message?.createdAt, usage: custom?.usage, entries: message ? settledLog(message) : [] };
}

/** The views of the rows the layout does not leave alone; a footer that folds in replies carries each one's log. */
function viewsOf(plans: ReadonlyMap<string, RowPlan>, byId: ReadonlyMap<string, ThreadMessage>): ReadonlyMap<string, RowView> {
  if (plans.size === 0) return NO_VIEWS;
  const views = new Map<string, RowView>();
  for (const [rowId, plan] of plans) {
    views.set(rowId, plan.turn ? { ...plan, logs: plan.turn.pieceIds.map((id) => pieceLog(byId.get(id), id)) } : plan);
  }
  return views;
}

/** Whether the message is the reply being produced now, as the card itself reads it (`useMessageSegments`). */
function isRunningReply(message: ThreadMessage, index: number, count: number, running: boolean, currentReplyId: string | null) {
  if (!running) return false;
  if (currentReplyId !== null) return message.id === currentReplyId;
  return (message as { status?: { type?: string } }).status?.type === "running" && index === count - 1;
}

export function TeamChatRunsProvider({
  sessionKey,
  agentId,
  children,
}: {
  sessionKey?: string | null;
  /** The chat's own agent: named first on a line, and the author of its steps. */
  agentId?: string | null;
  children: ReactNode;
}) {
  const chat = useChatTeamChatDisplay(sessionKey);
  const hosted = useHostedChat();
  const applies = !hosted && teamChatDisplayApplies(sessionKey, { harnessChat: chat.harnessChat });
  const messages = useAuiState((s) => s.thread.messages);
  const threadIsRunning = useAuiState((s) => s.thread.isRunning) === true;
  const currentReplyId = useContext(CurrentReplyContext);
  const latestTodoCallKey = useContext(LatestTodoCallContext);
  const offered = useMemo(() => applies && threadHasTeamChat(messages), [applies, messages]);
  const mode: TeamChatDisplayMode = applies ? chat.mode : "show";
  const [open, setOpen] = useState<ReadonlySet<string>>(NONE_OPEN);
  const [store] = useState(() => new RowViewStore());
  const toggle = useCallback((runId: string) => {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(runId)) next.delete(runId);
      else next.add(runId);
      return next;
    });
  }, []);

  // Worked out again for every change to the thread, and handed to the rows that it changes something for.
  // Names that have shown over the operator's words and the agent's stay for as long as this chat is open: the thread
  // holds only what has loaded and the runtime does not say who takes part, so they would otherwise go when the window
  // slides past the page that showed them, and come back with it.
  const chatKey = sessionKey ?? "";
  const names = useRef({ chatKey, seen: false });
  if (names.current.chatKey !== chatKey) names.current = { chatKey, seen: false };
  const namesSticky = names.current.seen;
  const laid = useMemo(() => {
    if (!MODE_RULES[mode].aggregate) return { views: NO_VIEWS, namesNeeded: false };
    const rows = messages.map((message, index) =>
      layoutRowOf(message, {
        latestTodoCallKey,
        isRunning: isRunningReply(message, index, messages.length, threadIsRunning, currentReplyId),
      }),
    );
    const layout = buildThreadLayout(rows, { mode, exempt: false, ownAgentId: agentId, open, namesSticky });
    return {
      views: viewsOf(layout.plans, new Map(messages.map((message) => [message.id, message]))),
      namesNeeded: layout.namesNeeded,
    };
  }, [mode, messages, threadIsRunning, currentReplyId, latestTodoCallKey, agentId, open, namesSticky]);
  const { views } = laid;
  // Before paint, so a row never draws a frame of what the layout has just changed.
  useLayoutEffect(() => store.replace(views), [store, views]);
  useLayoutEffect(() => {
    if (MODE_RULES[mode].hideObviousNames && laid.namesNeeded) names.current.seen = true;
  }, [mode, laid.namesNeeded]);

  const value = useMemo(() => ({ mode, offered, open, toggle, views: store }), [mode, offered, open, toggle, store]);
  return <TeamChatRunsContext.Provider value={value}>{children}</TeamChatRunsContext.Provider>;
}

/** What a message between agents does as its run opens: a quick fade, off under `prefers-reduced-motion`. */
const REVEAL_CLASS = "animate-in fade-in-0 duration-200 motion-reduce:animate-none";

/** One thread row, drawn as the layout says: its run's line before it, the row itself, or nothing. */
export function TeamChatFold({ children }: { children: ReactNode }) {
  const message = useMessage();
  const { mode, toggle } = useTeamChatRuns();
  const view = useThreadRowView(message.id);
  const body = view.draw === "row" ? children : null;
  const tally = view.line;
  // A message that draws because its run was opened fades in, with the line's own body when there is one.
  if (!tally) return view.reveal && body ? <div className={REVEAL_CLASS}>{body}</div> : <>{body}</>;
  const onToggle = () => toggle(tally.runId);
  return (
    <>
      <MessagePrimitive.Root className="flex">
        {MODE_RULES[mode].quietTally ? (
          <TeamChatRunMarker tally={tally} open={tally.open} onToggle={onToggle} />
        ) : (
          <TeamChatRunLine tally={tally} open={tally.open} onToggle={onToggle} />
        )}
      </MessagePrimitive.Root>
      {tally.open ? <div className={REVEAL_CLASS}>{body}</div> : null}
    </>
  );
}

/** `compact`: one quiet line, "main ↔ researcher · 6 messages", that opens the run's messages. */
export function TeamChatRunLine({ tally, open, onToggle }: { tally: TeamTally; open: boolean; onToggle: () => void }) {
  const names = namesLabel(useRunNames(tally));
  const count = messagesLabel(tally.count);
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      aria-label={`${open ? "Fold" : "Show"} team messages: ${names}, ${count}`}
      data-team-chat-run="compact"
      className="flex min-h-8 max-w-full items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      <MessagesSquare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">{names}</span>
      <span aria-hidden="true">·</span>
      <span className="shrink-0">{count}</span>
      <ChevronDown
        className={cn("h-3.5 w-3.5 shrink-0 transition-transform duration-200", open && "rotate-180")}
        aria-hidden="true"
      />
    </button>
  );
}

/**
 * `hide`: a small marker with the count, so an answer never appears from
 * nowhere and a stuck helper can still be found. It opens the run's messages on a tap.
 */
export function TeamChatRunMarker({ tally, open, onToggle }: { tally: TeamTally; open: boolean; onToggle: () => void }) {
  const names = namesLabel(useRunNames(tally));
  const count = messagesLabel(tally.count);
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      aria-label={`${open ? "Hide" : "Show"} ${count} between agents: ${names}`}
      title={`${names} · ${count}`}
      data-team-chat-run="hide"
      className="flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-muted-foreground/70 transition-colors hover:bg-muted/60 hover:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      <MessagesSquare className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{tally.count}</span>
    </button>
  );
}
