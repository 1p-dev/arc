/* eslint-disable react-refresh/only-export-components */
// How a chat draws a run of messages between agents, by the operator's
// setting (`lib/team-chat-display.ts`): every card (`show`), one quiet line
// that opens on a tap (`compact`), or a small marker that opens the same way
// (`hide`).
//
// The thread wraps its message list in `TeamChatRunsProvider`, which reads the
// chat's own mode, else the operator's for every chat
// (`hooks/useChatTeamChatDisplay.ts`), and works the runs out from the thread's
// messages once; each row goes through `TeamChatFold`, which draws the run's
// line on its first row, the row itself when the run is open, and nothing
// otherwise. A run is known by its first row, so a card that arrives later
// joins the same line, open or closed as it was.
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { MessagePrimitive, useMessage } from "@assistant-ui/react";
import { useAuiState } from "@assistant-ui/store";
import { ChevronDown, MessagesSquare } from "lucide-react";
import { useHostedChat } from "@/components/chat/hosted-chat-context";
import { useChatTeamChatDisplay } from "@/hooks/useChatTeamChatDisplay";
import { cn } from "@/lib/utils";
import { useAgentList } from "@/monitors/hooks";
import {
  buildTeamChatRuns,
  teamChatDisplayApplies,
  threadHasTeamChat,
  type TeamChatDisplayMode,
  type TeamChatRun,
} from "@/lib/team-chat-display";

type TeamChatRunsValue = {
  /** The mode this chat draws with: its own, else the operator's for every chat, or `show` where it does not apply. */
  mode: TeamChatDisplayMode;
  /** Whether the chat's menu offers the setting: it applies here and there are team messages. */
  offered: boolean;
  runs: ReadonlyMap<string, TeamChatRun>;
  open: ReadonlySet<string>;
  toggle: (headId: string) => void;
};

const NO_RUNS: ReadonlyMap<string, TeamChatRun> = new Map();
const NONE_OPEN: ReadonlySet<string> = new Set();

const TeamChatRunsContext = createContext<TeamChatRunsValue>({
  mode: "show",
  offered: false,
  runs: NO_RUNS,
  open: NONE_OPEN,
  toggle: () => {},
});

export function useTeamChatRuns(): TeamChatRunsValue {
  return useContext(TeamChatRunsContext);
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
  const offered = useMemo(() => applies && threadHasTeamChat(messages), [applies, messages]);
  const mode: TeamChatDisplayMode = applies ? chat.mode : "show";
  const runs = useMemo(
    () => (mode === "show" ? NO_RUNS : buildTeamChatRuns(messages, agentId)),
    [mode, messages, agentId],
  );
  const [open, setOpen] = useState<ReadonlySet<string>>(NONE_OPEN);
  const toggle = useCallback((headId: string) => {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(headId)) next.delete(headId);
      else next.add(headId);
      return next;
    });
  }, []);
  const value = useMemo(() => ({ mode, offered, runs, open, toggle }), [mode, offered, runs, open, toggle]);
  return <TeamChatRunsContext.Provider value={value}>{children}</TeamChatRunsContext.Provider>;
}

/** One thread row, drawn as the run it belongs to says. */
export function TeamChatFold({ children }: { children: ReactNode }) {
  const message = useMessage();
  const { mode, runs, open, toggle } = useTeamChatRuns();
  const run = mode === "show" ? undefined : runs.get(message.id);
  if (!run) return <>{children}</>;
  const isOpen = open.has(run.headId);
  if (message.id !== run.headId) return isOpen ? <>{children}</> : null;
  const onToggle = () => toggle(run.headId);
  return (
    <>
      <MessagePrimitive.Root className="flex">
        {mode === "hide" ? (
          <TeamChatRunMarker run={run} open={isOpen} onToggle={onToggle} />
        ) : (
          <TeamChatRunLine run={run} open={isOpen} onToggle={onToggle} />
        )}
      </MessagePrimitive.Root>
      {isOpen ? <div className="animate-in fade-in-0 duration-200 motion-reduce:animate-none">{children}</div> : null}
    </>
  );
}

function useRunNames(run: TeamChatRun): string[] {
  const agents = useAgentList();
  return useMemo(() => {
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    const own = run.agentIds.map((id) => {
      const agent = byId.get(id);
      return agent?.name ?? id;
    });
    return [...own, ...run.names];
  }, [agents, run.agentIds, run.names]);
}

function messagesLabel(count: number): string {
  return `${count} ${count === 1 ? "message" : "messages"}`;
}

function namesLabel(names: string[]): string {
  if (names.length === 0) return "Team messages";
  if (names.length === 1) return names[0];
  return `${names[0]} ↔ ${names.slice(1).join(", ")}`;
}

/** `compact`: one quiet line, "main ↔ researcher · 6 messages", that opens the run. */
export function TeamChatRunLine({ run, open, onToggle }: { run: TeamChatRun; open: boolean; onToggle: () => void }) {
  const names = namesLabel(useRunNames(run));
  const count = messagesLabel(run.count);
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
 * nowhere and a stuck helper can still be found. It opens the run on a tap.
 */
export function TeamChatRunMarker({ run, open, onToggle }: { run: TeamChatRun; open: boolean; onToggle: () => void }) {
  const names = namesLabel(useRunNames(run));
  const count = messagesLabel(run.count);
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
      <span>{run.count}</span>
    </button>
  );
}
