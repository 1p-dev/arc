import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import { isSidebarAgentVisible } from "@/lib/sidebarSessions";

/** How many of the person's own chats hold something unread, in all and per project (`runtime/src/sidebar/unread-summary.ts`). */
export const UNREAD_SUMMARY_METHOD = "sidebar.chats.unread_summary";

export interface UnreadChats {
  all: number;
  byProject: Record<string, number>;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Null for an answer that is not one: no count is drawn then. */
export function readUnreadSummary(payload: unknown): UnreadChats | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { all, byProject } = payload as { all?: unknown; byProject?: unknown };
  if (!isCount(all) || typeof byProject !== "object" || byProject === null) return null;
  return { all, byProject: Object.fromEntries(Object.entries(byProject).filter((line): line is [string, number] => isCount(line[1]))) };
}

/** Changes to a chat that leave its unread replies, its project and its place among the live chats as they were. */
const NO_COUNT_ACTIONS: ReadonlySet<unknown> = new Set(["title", "pin", "unpin", "picture", "operator_message", "message_redact", "after_compaction"]);

/**
 * Whether an event can change a count. Nothing says that a chat became unread, only that a message came, and that fires
 * for every message in every chat: whoever reads again on this has to gather them.
 */
export function mayChangeUnread(event: OrchestrationEvent): boolean {
  if (event.type === "session_index.read" || event.type === "session_index.read_scope") return true;
  if (event.type !== "session_index.updated" || NO_COUNT_ACTIONS.has(event.payload?.action)) return false;
  const agentId = event.payload?.agentId;
  return isSidebarAgentVisible(event.entityId, typeof agentId === "string" ? agentId : undefined);
}
