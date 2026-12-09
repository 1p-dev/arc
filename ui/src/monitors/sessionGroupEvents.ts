import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import { createThrottledTask, type ThrottledTask } from "@/lib/throttledTask";

/**
 * Which session-index events concern one open session group, and how often the
 * group may be read again because of them.
 *
 * The group used to be read again on any `session_index.updated` whose key
 * looked like a helper (`:subagent:` or `:acp:`), from any chat on the
 * install. On mai, with 116 agents and helpers busy all day, that was 15,889
 * slow `session_group.get` calls on 30 Nov, the largest RPC total (whole-scan
 * audit row 2, 1 Dec 2026). The runtime stamps each `message` and
 * `session_start` event with the chat's lineage (`leadKey`, `rootKey`), the
 * same facts the team strip reads (`concernsTeam` in hooks/useSessionTeam.ts),
 * so a helper spawned for this group is recognised before the group knows it,
 * and every other chat's messages are ignored.
 */
export type SessionGroupEventVerdict = "refetch" | "unknown-lineage" | "ignore";

export interface SessionGroupShape {
  rootKey?: string;
  activeKey?: string;
  members: ReadonlyArray<{ key: string }>;
}

function groupKeys(sessionKey: string, group: SessionGroupShape | null): Set<string> {
  const keys = new Set<string>([sessionKey]);
  if (!group) return keys;
  if (group.rootKey) keys.add(group.rootKey);
  if (group.activeKey) keys.add(group.activeKey);
  for (const member of group.members) keys.add(member.key);
  return keys;
}

function payloadText(event: OrchestrationEvent, field: string): string {
  const value = event.payload?.[field];
  return typeof value === "string" ? value : "";
}

/**
 * Session-index actions that can change a group's membership, parent/child
 * links, or liveness (mirroring `STRUCTURAL_ACTIONS` in `useSessionTeam.ts`).
 * Per-turn chatter (`message`, `append_message`, `after_compaction`, `title`,
 * `pin`, `unpin`, `project`, `message_delete`, `message_redact`, `rewind`)
 * never changes the group tree for already-known members.
 */
export const SESSION_GROUP_STRUCTURAL_ACTIONS: ReadonlySet<string> = new Set([
  "session_start",
  "session_end",
  "delete",
  "adopt",
  "restore",
  "trash_bulk",
  "restore_bulk",
  "archive",
  "unarchive",
  "archive_bulk",
  "reindex",
  "reconcile",
  "kind",
  "fork",
]);

/**
 * - `refetch`:
 *   - a structural bulk rewrite (`*` or no entityId with a structural or unspecified action);
 *   - a chat NOT yet in `group.members` whose lineage (`leadKey` or `rootKey`)
 *     points into this group (a newly spawned child, even if its first observed
 *     event is `message` rather than `session_start`);
 *   - a structural event (`session_start`, `session_end`, `delete`, `restore`,
 *     `trash_bulk`, `archive`, etc., or an event without an `action` field)
 *     about the open chat, the group's root, a member, or a lineage-matched key;
 * - `unknown-lineage`: a structural event for a helper-shaped key carrying no
 *   lineage at all (an older row, about 1 in 400 on mai): it might be a new
 *   member, so it is read on a slow gate;
 * - `ignore`: non-structural chatter (`message`, `append_message`, `title`,
 *   `pin`, `after_compaction`, ...) for already-known members or unrelated
 *   chats, and every event for unrelated chats.
 */
export function sessionGroupEventVerdict(
  event: OrchestrationEvent,
  sessionKey: string,
  group: SessionGroupShape | null,
): SessionGroupEventVerdict {
  if (event.type !== "session_index.updated") return "ignore";
  const action = payloadText(event, "action");
  const isStructural = action === "" || SESSION_GROUP_STRUCTURAL_ACTIONS.has(action);
  const id = event.entityId;
  if (!id || id === "*") return isStructural ? "refetch" : "ignore";

  const keys = groupKeys(sessionKey, group);
  const leadKey = payloadText(event, "leadKey");
  const rootKey = payloadText(event, "rootKey");
  const belongsToGroupByLineage = Boolean(
    (leadKey && keys.has(leadKey)) || (rootKey && keys.has(rootKey)),
  );

  // A child not yet in the cached group whose lineage points into it is always
  // structural (newly spawned), even when its first event is `message`. Once
  // the refetch adds it to `group.members`, subsequent `message` events hit
  // `keys.has(id)` and are ignored.
  if (!keys.has(id) && belongsToGroupByLineage) {
    return "refetch";
  }

  if (!isStructural) {
    return "ignore";
  }

  if (keys.has(id) || belongsToGroupByLineage) return "refetch";
  if (!leadKey && !rootKey && (id.includes(":subagent:") || id.includes(":acp:"))) return "unknown-lineage";
  return "ignore";
}

/** At most one group read per this window per open group (the first at once,
 *  the rest of a burst folded into one at its end). */
export const SESSION_GROUP_REFRESH_WINDOW_MS = 2_000;
/** A lineage-less helper event is let through at most this often. */
export const SESSION_GROUP_UNKNOWN_LINEAGE_GATE_MS = 15_000;

/**
 * One throttled read per group key (lib/throttledTask.ts). `run` does the
 * read; it is only a read (no writes, no events), so it cannot loop.
 */
export function createSessionGroupRefresher(run: (sessionKey: string) => void) {
  const tasks = new Map<string, { task: ThrottledTask; lastUnknownAt: number }>();
  const offer = (sessionKey: string, verdict: SessionGroupEventVerdict): void => {
    if (verdict === "ignore") return;
    let entry = tasks.get(sessionKey);
    if (!entry) {
      entry = {
        task: createThrottledTask(() => run(sessionKey), {
          windowMs: SESSION_GROUP_REFRESH_WINDOW_MS,
          leading: true,
        }),
        lastUnknownAt: Number.NEGATIVE_INFINITY,
      };
      tasks.set(sessionKey, entry);
    }
    if (verdict === "unknown-lineage") {
      const now = Date.now();
      if (now - entry.lastUnknownAt < SESSION_GROUP_UNKNOWN_LINEAGE_GATE_MS) return;
      entry.lastUnknownAt = now;
    }
    entry.task.request();
  };
  return { offer };
}
