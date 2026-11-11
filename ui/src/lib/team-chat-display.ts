/**
 * How the operator's chats draw messages between agents: the operator's own
 * setting, on their contact card, for the whole instance.
 *
 * - `show`: every team-chat card, as it has always been drawn.
 * - `compact`: each run of consecutive team-chat rows folds into one quiet line
 *   naming the agents and the count, which opens on a tap.
 * - `hide`: a run draws only a small marker with its count, which opens the
 *   same way.
 *
 * The vocabulary is the runtime's (`runtime/src/infra/team-chat-display.ts`),
 * copied across the wire and pinned by
 * `platform-tests/unit/team-chat-display-parity.test.ts`. The default is
 * `show`: nothing changes until the operator or an agent picks another mode.
 *
 * Pure: the thread feeds its messages in and reads the runs back
 * (`components/chat/TeamChatRuns.tsx`).
 */
import { isA2AAnnounceStepText, isA2AControlMessage } from "@/components/assistant-ui/thread/a2a-control";
import { isA2aHostedSessionKey } from "@/lib/a2a-connections";

export const TEAM_CHAT_DISPLAY_MODES = ["show", "compact", "hide"] as const;

export type TeamChatDisplayMode = (typeof TEAM_CHAT_DISPLAY_MODES)[number];

export const DEFAULT_TEAM_CHAT_DISPLAY: TeamChatDisplayMode = "show";

/** A value from the wire as the mode it means: anything unknown is the default. */
export function readTeamChatDisplayMode(value: unknown): TeamChatDisplayMode {
  return typeof value === "string" && (TEAM_CHAT_DISPLAY_MODES as readonly string[]).includes(value)
    ? (value as TeamChatDisplayMode)
    : DEFAULT_TEAM_CHAT_DISPLAY;
}

/**
 * Whether the setting applies in this chat: the operator's own chats only.
 *
 * A helper's chat (`:subagent:`) IS a team conversation, every row of it a
 * team card, and a chat another installation started (`agent:<id>:a2a:<ctx>`)
 * is a conversation with the other side. Folding or hiding there would empty
 * the very chat a marker leads to, so both always show every card.
 */
export function teamChatDisplayApplies(sessionKey: string | null | undefined): boolean {
  if (!sessionKey) return true;
  return !sessionKey.includes(":subagent:") && !isA2aHostedSessionKey(sessionKey);
}

/** The agent-to-agent tools, by their canonical names (`oc_` stripped). */
const TEAM_CHAT_TOOL_NAMES = new Set(["teammate", "teammate_send", "agent_chat", "sessions_send", "teammate_message"]);

/**
 * What a thread row is to a run.
 *
 * - `card`: a team-chat card (a row with a first-class team-chat record). It
 *   joins a run and is counted.
 * - `step`: the chat's own agent messaging a teammate and saying nothing else
 *   (only `teammate` calls, and thinking). It joins a run, uncounted: it is the
 *   agent's half of the same exchange.
 * - `quiet`: a row the thread draws as nothing (a bare `NO_REPLY`, the old
 *   ping-pong nudge). It sits inside a run without ending it, and never starts
 *   one.
 * - `other`: anything else the operator sees. It ends the run.
 *
 * Only first-class records count as cards. A row carrying only the older
 * `interSession` provenance is left alone: that path also carries task
 * completions, restarts and other marker cards that are not a conversation.
 */
export type TeamChatRowKind = "card" | "step" | "quiet" | "other";

export type TeamChatRowInput = {
  id: string;
  role: string;
  content: unknown;
  metadata?: { custom?: Record<string, unknown> } | undefined;
  status?: { type?: string } | undefined;
};

type RecordLike = { fromAgentId?: unknown; toAgentId?: unknown };

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const p = part as { type?: unknown; text?: unknown };
      return p?.type === "text" && typeof p.text === "string" ? p.text : "";
    })
    .join("");
}

function isTeammateStep(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  let calls = 0;
  for (const part of content) {
    const p = part as { type?: unknown; text?: unknown; toolName?: unknown };
    if (p?.type === "reasoning") continue;
    if (p?.type === "text" && typeof p.text === "string" && !p.text.trim()) continue;
    if (p?.type === "tool-call" && typeof p.toolName === "string") {
      if (!TEAM_CHAT_TOOL_NAMES.has(p.toolName.replace(/^oc_/, ""))) return false;
      calls += 1;
      continue;
    }
    return false;
  }
  return calls > 0;
}

export function classifyTeamChatRow(row: TeamChatRowInput): { kind: TeamChatRowKind; agentIds: string[] } {
  const custom = row.metadata?.custom;
  const record = custom?.teamChat as RecordLike | undefined;
  if (record && typeof record === "object") {
    const agentIds = [record.fromAgentId, record.toAgentId].filter(
      (id): id is string => typeof id === "string" && Boolean(id),
    );
    return { kind: "card", agentIds };
  }
  if (row.role === "assistant") {
    if (isA2AControlMessage(row.content)) return { kind: "quiet", agentIds: [] };
    // A step still running is the agent visibly at work: it stays in view
    // until it ends, then joins the run.
    if (row.status?.type !== "running" && isTeammateStep(row.content)) return { kind: "step", agentIds: [] };
    return { kind: "other", agentIds: [] };
  }
  if (row.role === "user" && custom?.interSession && isA2AAnnounceStepText(textOf(row.content))) {
    return { kind: "quiet", agentIds: [] };
  }
  return { kind: "other", agentIds: [] };
}

/** One run of consecutive team-chat rows, as its rows see it. */
export type TeamChatRun = {
  /** The first row's id: the run's identity, so a new card extends it. */
  headId: string;
  /** Every row inside the run, the head first. */
  memberIds: string[];
  /** How many team-chat cards it holds. */
  count: number;
  /** The agents taking part, the chat's own agent first. */
  agentIds: string[];
};

/**
 * The runs in a thread, keyed by each member row's id. A run needs at least
 * one card: the agent's own steps alone are not an exchange to fold.
 */
export function buildTeamChatRuns(
  rows: readonly TeamChatRowInput[],
  ownAgentId?: string | null,
): Map<string, TeamChatRun> {
  const byRow = new Map<string, TeamChatRun>();
  let open: { members: string[]; count: number; agents: string[] } | null = null;
  const close = () => {
    if (open && open.count > 0) {
      const agents = [...new Set(open.agents)];
      const ordered =
        ownAgentId && agents.includes(ownAgentId)
          ? [ownAgentId, ...agents.filter((id) => id !== ownAgentId)]
          : agents;
      const run: TeamChatRun = {
        headId: open.members[0],
        memberIds: open.members,
        count: open.count,
        agentIds: ordered,
      };
      for (const id of open.members) byRow.set(id, run);
    }
    open = null;
  };
  for (const row of rows) {
    const { kind, agentIds } = classifyTeamChatRow(row);
    if (kind === "other") {
      close();
      continue;
    }
    if (kind === "quiet") {
      open?.members.push(row.id);
      continue;
    }
    open ??= { members: [], count: 0, agents: [] };
    open.members.push(row.id);
    if (kind === "card") {
      open.count += 1;
      open.agents.push(...agentIds);
    } else if (ownAgentId) {
      open.agents.push(ownAgentId);
    }
  }
  close();
  return byRow;
}

/** Whether a thread holds any team-chat card at all (the menu offers the setting only then). */
export function threadHasTeamChat(rows: readonly TeamChatRowInput[]): boolean {
  return rows.some((row) => classifyTeamChatRow(row).kind === "card");
}
