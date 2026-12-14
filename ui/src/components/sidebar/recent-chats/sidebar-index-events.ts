/**
 * What the sidebar's chat list does with one session-index event.
 *
 * It used to read the whole list again (`sidebar.chats.list`, plus the pinned
 * pager) on every `session_index.updated`, and that event fires for every
 * message in every chat. On mai, with about 10,000 chats, that was 8,447 slow
 * list reads on 30 Nov, from every open tab (whole-scan audit row 5,
 * 1 Dec 2026). Now a message updates the one row it is about, and only a
 * change to which chats are listed reads the list again:
 *
 * - `patched`: a rename or a read, which the title and read patches in
 *   session-rows.ts have already applied;
 * - `ignore`: a chat this view cannot show (another agent, a hidden agent or
 *   key, a helper under a lead in a view of lead chats, a chat a recent read
 *   showed is not in this scope);
 * - `patch-row`: a message in a chat the view holds: re-read that row alone
 *   (`session_index.get`) and move it;
 * - `maybe-new`: a message in a chat the view may show but does not hold yet
 *   (a new chat, an older one coming back to the top): read the list, on a
 *   slower throttle;
 * - `structural`: anything that changes which chats are listed or where (a
 *   pin, an archive, a move to another project, a start, a delete), or an
 *   event this code does not know: read the list soon.
 */
import { isSidebarAgentVisible, isSidebarSessionVisible } from "@/lib/sidebarSessions";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";

export type SidebarIndexEventVerdict =
  | { kind: "ignore" }
  | { kind: "patched" }
  | { kind: "patch-row"; sessionKey: string }
  | { kind: "maybe-new"; sessionKey: string }
  | { kind: "structural" };

/** Actions that change one row's text, time or unread state, never which
 *  chats are listed. */
const ROW_ACTIONS: ReadonlySet<string> = new Set([
  "message",
  "operator_message",
  "append_message",
  "message_delete",
  "message_redact",
  "rewind",
  "after_compaction",
]);

export interface SidebarIndexEventContext {
  /** The agent the view is narrowed to, if any. */
  filterAgentId: string | null | undefined;
  /** The kinds the view asks for; none for every kind. */
  kinds: readonly string[] | undefined;
  /** True when the view is "My chats" (participated by the current operator). */
  participated?: boolean;
  /** Whether the view holds this chat (Recent, Pinned or a folder page). */
  isLoaded: (sessionKey: string) => boolean;
  /** Whether a list read since the last structural change showed this chat is
   *  not in the view. */
  isKnownOutOfScope: (sessionKey: string) => boolean;
  /** Whether the title or read patch already applied this event. */
  patchedLocally: boolean;
}

function agentOf(event: OrchestrationEvent, sessionKey: string): string | undefined {
  const fromPayload = event.payload?.agentId;
  if (typeof fromPayload === "string" && fromPayload) return fromPayload;
  return /^agent:([^:]+):/.exec(sessionKey)?.[1];
}

/** Could a view with these kinds show the chat this event is about? A helper
 *  is exactly a chat under a lead, and `message` events carry the lead. */
function kindsAdmit(event: OrchestrationEvent, kinds: readonly string[]): boolean {
  if (!event.payload || !("leadKey" in event.payload)) return true;
  const isHelper = typeof event.payload.leadKey === "string" && event.payload.leadKey !== "";
  if (isHelper) return kinds.includes("helper");
  return kinds.some((kind) => kind !== "helper");
}

export function sidebarIndexEventVerdict(
  event: OrchestrationEvent,
  ctx: SidebarIndexEventContext,
): SidebarIndexEventVerdict {
  if (event.type === "session_index.read" || event.type === "session_index.read_scope") {
    return ctx.patchedLocally ? { kind: "patched" } : { kind: "structural" };
  }
  if (event.type !== "session_index.updated") return { kind: "ignore" };
  const action = typeof event.payload?.action === "string" ? event.payload.action : "";
  if (action === "title" && ctx.patchedLocally) return { kind: "patched" };
  if (!ROW_ACTIONS.has(action)) return { kind: "structural" };
  const sessionKey = event.entityId;
  if (!sessionKey || sessionKey === "*") return { kind: "structural" };

  const agentId = agentOf(event, sessionKey);
  if (ctx.filterAgentId && agentId && agentId !== ctx.filterAgentId) return { kind: "ignore" };
  if (action === "operator_message") {
    if (!ctx.participated) return { kind: "ignore" };
    if (!isSidebarAgentVisible(sessionKey, agentId)) return { kind: "ignore" };
    return ctx.isLoaded(sessionKey) ? { kind: "patch-row", sessionKey } : { kind: "maybe-new", sessionKey };
  }
  if (ctx.participated) {
    if (!isSidebarAgentVisible(sessionKey, agentId)) return { kind: "ignore" };
    // In My chats, an agent reply in an already-loaded chat patches unread/preview in place;
    // background activity in chats the operator hasn't written in never triggers a list refetch.
    return ctx.isLoaded(sessionKey) ? { kind: "patch-row", sessionKey } : { kind: "ignore" };
  }
  const kinds = ctx.kinds ?? [];
  const visible =
    kinds.length > 0
      ? isSidebarAgentVisible(sessionKey, agentId) && kindsAdmit(event, kinds)
      : isSidebarSessionVisible(sessionKey, agentId);
  if (!visible) return { kind: "ignore" };
  if (ctx.isLoaded(sessionKey)) return { kind: "patch-row", sessionKey };
  if (ctx.isKnownOutOfScope(sessionKey)) return { kind: "ignore" };
  return { kind: "maybe-new", sessionKey };
}
