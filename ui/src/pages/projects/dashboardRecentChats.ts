/**
 * When the project dashboard's "recent chats" are read again.
 *
 * They were read again (`session_index.list` with a total) on every
 * `session_index.updated`, and that event fires for every message in every
 * chat on the install. Now only an event that can change this project's list
 * counts, and at most one read per window:
 *
 * - a message, rename or edit in a chat the list shows;
 * - a message in a chat it does not show yet (a new chat, an older one coming
 *   back to the top). If the read that follows still does not list it, the
 *   chat is in another project, and its later messages are ignored until
 *   something structural changes;
 * - anything structural (a start, a move between projects, a trash, a pin).
 *
 * The passthrough agent's chats are never listed, so they never count.
 */
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import { createThrottledTask } from "@/lib/throttledTask";

export const RECENT_CHATS_REFRESH_WINDOW_MS = 2_000;
/** How long a chat a read showed is in another project stays ignored. Short,
 *  because a chat whose first message here was bookkeeping (which moves no
 *  list) would otherwise be ignored when its real messages come. */
export const RECENT_CHATS_ELSEWHERE_TTL_MS = 60_000;

/** Actions that change one chat's text or time, never which project it is in. */
const ROW_ACTIONS: ReadonlySet<string> = new Set([
  "message",
  "append_message",
  "message_delete",
  "message_redact",
  "rewind",
  "after_compaction",
  "title",
]);

export interface RecentChatsWatch {
  /** Feed every orchestration event. */
  offer(event: OrchestrationEvent): void;
  /** The keys the list shows after each read. */
  listed(keys: readonly string[]): void;
  cancel(): void;
}

export function createRecentChatsWatch(
  refresh: () => void,
  options: { passthroughAgentId?: string } = {},
): RecentChatsWatch {
  let held = new Set<string>();
  const elsewhere = new Map<string, number>();
  const awaiting = new Set<string>();
  let asked: Set<string> | null = null;
  const task = createThrottledTask(
    () => {
      asked = new Set(awaiting);
      awaiting.clear();
      refresh();
    },
    { windowMs: RECENT_CHATS_REFRESH_WINDOW_MS, leading: true },
  );

  const offer = (event: OrchestrationEvent): void => {
    if (event.type !== "session_index.updated") return;
    const action = typeof event.payload?.action === "string" ? event.payload.action : "";
    const key = event.entityId;
    if (!ROW_ACTIONS.has(action) || !key || key === "*") {
      elsewhere.clear();
      task.request();
      return;
    }
    if (options.passthroughAgentId && key.startsWith(`agent:${options.passthroughAgentId}:`)) return;
    if (held.has(key)) {
      task.request();
      return;
    }
    // A rename of a chat the list does not show changes nothing here.
    if (action === "title") return;
    const seenElsewhereAt = elsewhere.get(key);
    if (seenElsewhereAt !== undefined && Date.now() - seenElsewhereAt < RECENT_CHATS_ELSEWHERE_TTL_MS) return;
    elsewhere.delete(key);
    awaiting.add(key);
    task.request();
  };

  const listed = (keys: readonly string[]): void => {
    held = new Set(keys);
    for (const key of held) elsewhere.delete(key);
    if (!asked) return;
    const now = Date.now();
    for (const key of asked) if (!held.has(key)) elsewhere.set(key, now);
    asked = null;
  };

  return { offer, listed, cancel: () => task.cancel() };
}
