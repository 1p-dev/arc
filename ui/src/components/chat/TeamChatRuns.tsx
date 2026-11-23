/* eslint-disable react-refresh/only-export-components */
// How a chat draws what a turn holds of messages between agents, by the
// operator's setting (`lib/team-chat-display.ts`): every card (`show`), one quiet
// line that opens on a tap (`compact`), or a small marker that opens the same
// way (`hide`).
//
// The thread wraps its message list in `TeamChatRunsProvider`, which reads the
// chat's own mode, else the operator's for every chat
// (`hooks/useChatTeamChatDisplay.ts`), and lays the thread out again for every
// change (`lib/thread-layout`). Each row asks for its own part of the layout
// (`useThreadRowView`) and draws that: `TeamChatFold` the line, the card or
// nothing, `AssistantMessage` its footer. A turn is known by its first row, so a
// card that arrives later joins the same line, open or closed as it was.
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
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
import { useAgentList } from "@/monitors/hooks";
import type { AssistantUsageBuckets } from "@/lib/message-converter";
import { teamChatDisplayApplies, threadHasTeamChat, type TeamChatDisplayMode } from "@/lib/team-chat-display";
import { buildThreadLayout, MODE_RULES, type RowPlan, type TeamTally } from "@/lib/thread-layout";
import { RowViewStore, useRowView, type RowView, type TurnPieceLog } from "./thread-layout-store";

type TeamChatRunsValue = {
  /** The mode this chat draws with: its own, else the operator's for every chat, or `show` where it does not apply. */
  mode: TeamChatDisplayMode;
  /** Whether the chat's menu offers the setting: it applies here and there are team messages. */
  offered: boolean;
  open: ReadonlySet<string>;
  toggle: (turnId: string) => void;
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

/** The views of the rows the layout does not leave alone; a row that draws a turn's footer carries every reply's log. */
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
  const toggle = useCallback((turnId: string) => {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  }, []);

  // Worked out again for every change to the thread, and handed to the rows that it changes something for.
  const views = useMemo(() => {
    if (!MODE_RULES[mode].aggregate) return NO_VIEWS;
    const rows = messages.map((message, index) =>
      layoutRowOf(message, {
        latestTodoCallKey,
        isRunning: isRunningReply(message, index, messages.length, threadIsRunning, currentReplyId),
      }),
    );
    const layout = buildThreadLayout(rows, { mode, exempt: false, ownAgentId: agentId, open });
    return viewsOf(layout.plans, new Map(messages.map((message) => [message.id, message])));
  }, [mode, messages, threadIsRunning, currentReplyId, latestTodoCallKey, agentId, open]);
  // Before paint, so a row never draws a frame of what the layout has just changed.
  useLayoutEffect(() => store.replace(views), [store, views]);

  const value = useMemo(() => ({ mode, offered, open, toggle, views: store }), [mode, offered, open, toggle, store]);
  return <TeamChatRunsContext.Provider value={value}>{children}</TeamChatRunsContext.Provider>;
}

/** One thread row, drawn as the layout says: its turn's line before it, the row itself, or nothing. */
export function TeamChatFold({ children }: { children: ReactNode }) {
  const message = useMessage();
  const { mode, toggle } = useTeamChatRuns();
  const view = useThreadRowView(message.id);
  const body = view.draw === "row" ? children : null;
  const tally = view.line;
  if (!tally) return <>{body}</>;
  const onToggle = () => toggle(tally.turnId);
  return (
    <>
      <MessagePrimitive.Root className="flex">
        {MODE_RULES[mode].tally === "marker" ? (
          <TeamChatRunMarker tally={tally} open={tally.open} onToggle={onToggle} />
        ) : (
          <TeamChatRunLine tally={tally} open={tally.open} onToggle={onToggle} />
        )}
      </MessagePrimitive.Root>
      {tally.open ? <div className="animate-in fade-in-0 duration-200 motion-reduce:animate-none">{body}</div> : null}
    </>
  );
}

function useRunNames(tally: TeamTally): string[] {
  const agents = useAgentList();
  return useMemo(() => {
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    const own = tally.agentIds.map((id) => {
      const agent = byId.get(id);
      return agent?.name ?? id;
    });
    return [...own, ...tally.names];
  }, [agents, tally.agentIds, tally.names]);
}

function messagesLabel(count: number): string {
  return `${count} ${count === 1 ? "message" : "messages"}`;
}

function namesLabel(names: string[]): string {
  if (names.length === 0) return "Team messages";
  if (names.length === 1) return names[0];
  return `${names[0]} ↔ ${names.slice(1).join(", ")}`;
}

/** `compact`: one quiet line, "main ↔ researcher · 6 messages", that opens the turn's messages. */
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
 * nowhere and a stuck helper can still be found. It opens the turn's messages on a tap.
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
