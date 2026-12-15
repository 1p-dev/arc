/**
 * Agents hidden wholesale, whatever the session key.
 *
 * Empty, and deliberately kept: the gateway supports the axis and Trash sends
 * it too, so this is where a future agent-wide hide goes. `passthrough` used to
 * live here and no longer can. That agent is one agent with many callers --
 * Fold's file summaries, the chat auto-titler, provider probes -- plus the
 * operator's own chats, and only the id is common to them. The key's scope
 * segment is what separates them, so the rule moved to the fragment axis below.
 */
export const SIDEBAR_HIDDEN_AGENTS: string[] = [];

/**
 * The passthrough agent's hide, named because it is not structural like the
 * other three: a subagent, a flowdown run and a cron run are not chats
 * anywhere, while a passthrough session is a chat whose caller is usually
 * infrastructure. Trash opts out of this one by name.
 */
export const PASSTHROUGH_HIDDEN_KEY_FRAGMENT = "agent:passthrough:";

/** The operator's own passthrough chats, carved back out of the hide above. */
export const PASSTHROUGH_OPERATOR_KEY_FRAGMENT = "agent:passthrough:aa:";

/**
 * Fragments hidden only while the row sits below a lead.
 *
 * A `:subagent:` key names a helper, and whether a row is a helper is the
 * tree's to say, not the key's: a detached helper (operator ruling, 24 Nov
 * 2026) keeps its `agent:<id>:subagent:<uuid>` key but is re-rooted as a
 * top-level chat, and shows in the All view like any other. The gateway
 * applies this on its side by the catalogue's `depth`
 * (HIDDEN_ONLY_BELOW_A_LEAD_KEY_FRAGMENTS in runtime/src/sidebar/store.ts); a
 * fetched row carries that as its `chatKind`, which is `helper` exactly when
 * the row is below a lead.
 */
export const SIDEBAR_HIDDEN_BELOW_LEAD_KEY_FRAGMENTS = [":subagent:"];

/** Fragments hidden by key shape alone: infrastructure that is never a chat. */
export const SIDEBAR_ALWAYS_HIDDEN_KEY_FRAGMENTS = [
  ":flowdown:",
  ":cron:",
  PASSTHROUGH_HIDDEN_KEY_FRAGMENT,
];

/**
 * Every fragment the sidebar sends the gateway. The gateway tells the two kinds
 * apart itself, so the wire and Trash (which takes these less passthrough) are
 * unchanged.
 */
export const SIDEBAR_HIDDEN_KEY_FRAGMENTS = [
  ...SIDEBAR_HIDDEN_BELOW_LEAD_KEY_FRAGMENTS,
  ...SIDEBAR_ALWAYS_HIDDEN_KEY_FRAGMENTS,
];

/**
 * Exceptions carved out of the fragments above. `agent:passthrough:aa:` is a
 * chat the operator started from the chat UI in passthrough mode: `aa` is the
 * scope the browser chat surface mints and nothing internal uses it. The
 * gateway mirror of this rule is isOperatorPassthroughSessionKey in
 * runtime/src/agents/policy/system-agents.ts, which also keeps these chats out
 * of the retention reaper.
 */
export const SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS = [
  ":subagent:a2a-",
  ":subagent:job-",
  PASSTHROUGH_OPERATOR_KEY_FRAGMENT,
];

/**
 * A passthrough session that is infrastructure rather than a person's chat.
 *
 * Derived from the two constants above so there is exactly one list of scopes
 * in the UI. Surfaces that list chats but do NOT take the sidebar's structural
 * hides -- the dashboard's Recent chats shows subagent, cron and flowdown rows
 * today, and that is a separate question -- ask this instead of
 * `isSidebarSessionVisible`, so the passthrough rule is shared without dragging
 * three unrelated hides along with it.
 */
export function isInternalPassthroughSession(sessionKey: string): boolean {
  return (
    sessionKey.includes(PASSTHROUGH_HIDDEN_KEY_FRAGMENT)
    && !sessionKey.includes(PASSTHROUGH_OPERATOR_KEY_FRAGMENT)
  );
}

/**
 * The row's kind as the catalogue classified it. Absent when the caller does
 * not know it, in which case a below-a-lead fragment hides as it always did.
 */
export type SidebarRowChatKind = string | null | undefined;

export function isSidebarSessionKeyVisible(sessionKey: string, chatKind?: SidebarRowChatKind): boolean {
  const explicitlyAllowed = SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS.some((fragment) =>
    sessionKey.includes(fragment),
  );
  if (explicitlyAllowed) return true;
  if (SIDEBAR_ALWAYS_HIDDEN_KEY_FRAGMENTS.some((fragment) => sessionKey.includes(fragment))) return false;
  const topLevel = typeof chatKind === "string" && chatKind !== "helper";
  return topLevel || !SIDEBAR_HIDDEN_BELOW_LEAD_KEY_FRAGMENTS.some((fragment) => sessionKey.includes(fragment));
}

export function isSidebarAgentVisible(
  sessionKey: string,
  agentId: string | null | undefined,
): boolean {
  const indexedAgentId = agentId ?? /^agent:([^:]+):/.exec(sessionKey)?.[1];
  return !(indexedAgentId && SIDEBAR_HIDDEN_AGENTS.includes(indexedAgentId));
}

export function isSidebarSessionVisible(
  sessionKey: string,
  agentId: string | null | undefined,
  chatKind?: SidebarRowChatKind,
): boolean {
  return isSidebarAgentVisible(sessionKey, agentId) && isSidebarSessionKeyVisible(sessionKey, chatKind);
}

export type SidebarRowVisibility = (
  sessionKey: string,
  agentId: string | null | undefined,
  chatKind?: SidebarRowChatKind,
) => boolean;

/**
 * The row filter for a fetched sidebar page.
 *
 * An explicit kinds ask names rows the standing key hiding exists to hide
 * (scheduled runs are `:cron:` keys, flow runs `:flowdown:`, helpers
 * `:subagent:`), and the gateway lifts that hiding for such an ask. The client
 * re-applied it to every page it received, so Scheduled runs and Flow runs
 * were empty on every install however the server answered. Hidden agents stay
 * hidden under any ask.
 */
export function sidebarRowVisibility(
  kinds: readonly string[] | undefined,
  participated?: boolean,
): SidebarRowVisibility {
  return (kinds && kinds.length > 0) || participated === true ? isSidebarAgentVisible : isSidebarSessionVisible;
}

export function isEngramTerminalSessionChange(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as { sessionKey?: unknown; phase?: unknown };
  const engramSleepPrefix = "agent:engram:sleep:";
  return (
    typeof event.sessionKey === "string" &&
    event.sessionKey.startsWith(engramSleepPrefix) &&
    event.sessionKey.length > engramSleepPrefix.length &&
    (event.phase === "end" || event.phase === "error")
  );
}
