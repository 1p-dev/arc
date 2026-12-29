import type { SessionGroupMemberRow } from "@/monitors/hooks";
import { isAcpHarnessSession } from "@/lib/agent-detail-policy";
import { harnessOfAgent, isRosterAgent } from "@/lib/harness-agents";

/**
 * Product identity for ACP coding-harness sessions (`agent:<harness>:acp:*`).
 * One map keeps the display name and the bundled brand mark in sync; both key
 * off the harness id segment of the session key. Harnesses without a bundled
 * asset fall back to the ordinary generated avatar, and unknown harness ids
 * fall back to the raw id -- nothing is invented.
 */
const ACP_HARNESS_INFO: Record<string, { displayName: string; avatarUrl?: string }> = {
  claude: { displayName: "Claude Code", avatarUrl: "/harness-logos/claude.svg" },
  codex: { displayName: "Codex", avatarUrl: "/harness-logos/codex.svg" },
  kimi: { displayName: "Kimi Code", avatarUrl: "/provider-logos/kimi.svg" },
  opencode: { displayName: "OpenCode" },
  copilot: { displayName: "GitHub Copilot CLI", avatarUrl: "/harness-logos/copilot.svg" },
  // A neutral letter mark, not Google's product icon, which needs Google's approval (canon `antigravity.ts`).
  antigravity: { displayName: "Antigravity CLI", avatarUrl: "/harness-logos/antigravity.svg" },
};

/** The agent a harness chat's key names: the harness itself, or a harness agent (`lib/harness-agents.ts`). */
function acpKeyAgentId(sessionKey: string | null | undefined): string | null {
  if (!isAcpHarnessSession(sessionKey)) return null;
  return /^agent:([^:]+):/.exec(sessionKey ?? "")?.[1] ?? null;
}

/**
 * The harness a chat runs on. A harness agent's chat is keyed by the agent
 * (`agent:robin:acp:<uuid>`), so its harness is the one the roster names for
 * it; a chat from before harness agents is keyed by the harness itself.
 */
export function acpHarnessIdFromSessionKey(
  sessionKey: string | null | undefined,
): string | null {
  const agentId = acpKeyAgentId(sessionKey);
  return agentId ? (harnessOfAgent(agentId) ?? agentId) : null;
}

/**
 * The source a message from another session of a chat's harness is written with (its own messaging, in a turn it
 * started itself): the runtime's `HARNESS_PEER_SOURCE_TOOL` (`gateway/harness-own-turn.ts`), pinned there.
 */
export const HARNESS_PEER_SOURCE_TOOL = "harness-peer";

/** What heads such a message when its process is no Arc chat's: an unverified peer of the harness, never the site. */
export function harnessPeerSenderName(viewedSessionKey: string | null | undefined): string {
  return `${acpHarnessDisplayName(acpHarnessIdFromSessionKey(viewedSessionKey))} session, not an Arc chat`;
}

export function acpHarnessDisplayName(harnessId: string | null | undefined): string {
  if (!harnessId) return "Coding session";
  return ACP_HARNESS_INFO[harnessId]?.displayName ?? harnessId;
}

export function acpHarnessAvatarUrl(harnessId: string | null | undefined): string | undefined {
  if (!harnessId) return undefined;
  return ACP_HARNESS_INFO[harnessId]?.avatarUrl;
}

/**
 * The harness session a message speaks for, from the peer id the runtime
 * stores on it (`mcp:<session key>`, `buildHarnessSessionRemoteAuthor`): the
 * session key, or null for any other speaker, a key's harness (`mcp:ak_...`)
 * included.
 */
export function harnessSessionKeyFromPeerId(peerId: string | null | undefined): string | null {
  const key = peerId?.startsWith("mcp:") ? peerId.slice("mcp:".length) : "";
  return key.startsWith("agent:") && isAcpHarnessSession(key) ? key : null;
}

/**
 * The short tag that tells two sessions of one harness apart: the last three
 * characters of the session's id.
 */
export function acpHarnessSessionTag(sessionKey: string): string {
  const id = sessionKey.split(":").pop() ?? "";
  return id.slice(-3);
}

/**
 * Agent-like identity for avatar/name surfaces when the chat is an ACP child.
 * Returns undefined for non-ACP sessions so callers can fall back to the
 * ordinary agent object. The avatar itself resolves through the central
 * `getAgentAvatarFallback` harness mapping (keyed on this id), so the bundled
 * asset is served same-origin and never rewritten to the runtime base URL.
 */
export function acpHarnessAgentLike(
  sessionKey: string | null | undefined,
): { id: string; name: string } | undefined {
  // Any roster agent's chat (a harness agent, or an ordinary agent running on a harness)
  // speaks as the agent, with its own name and picture: the caller's ordinary agent object is the right one.
  const agentId = acpKeyAgentId(sessionKey);
  if (!agentId || harnessOfAgent(agentId) || isRosterAgent(agentId)) return undefined;
  const harnessId = acpHarnessIdFromSessionKey(sessionKey);
  if (!harnessId) return undefined;
  return {
    id: harnessId,
    name: acpHarnessDisplayName(harnessId),
  };
}

/**
 * Who a harness chat's composer speaks to. A roster agent's chat (`agent:robin:acp:<uuid>`, an ordinary agent
 * running on a harness, or the seeded `claude` and `codex`) speaks to the agent: its own chip, and its name in the
 * placeholder, as any agent's chat. A chat of no roster agent speaks to its harness, by the harness's mark and name
 * (`badge`). Null for any other chat.
 */
export function harnessChatAddressee(
  sessionKey: string | null | undefined,
  chatAgent: { id: string; name?: string } | undefined,
): { name: string; badge?: { id: string; name: string } } | null {
  if (!isAcpHarnessSession(sessionKey)) return null;
  const agentId = acpKeyAgentId(sessionKey);
  if (agentId && chatAgent && chatAgent.id.toLowerCase() === agentId.toLowerCase()) {
    return { name: chatAgent.name || chatAgent.id };
  }
  const badge = acpHarnessAgentLike(sessionKey);
  if (badge) return { name: badge.name, badge };
  return { name: chatAgent ? chatAgent.name || chatAgent.id : acpHarnessDisplayName(acpHarnessIdFromSessionKey(sessionKey)) };
}

/**
 * Card subtitle for an ACP child row in the agent strip: what the process IS,
 * from data the row already carries (payload guardrail: no extra RPCs).
 * Preference: the spawn label (human-meaningful process name, e.g.
 * "codex-hello-world"), else the basename of the session's working directory
 * (the project it works in), else the short session id. Returns undefined for
 * non-ACP rows so those keep their existing subtitle behaviour.
 */
export function acpCardSubtitle(
  m: Pick<SessionGroupMemberRow, "key" | "label" | "acp">,
): string | undefined {
  if (!isAcpHarnessSession(m.key)) return undefined;
  const label = m.label?.trim();
  if (label) return label;
  const cwd = m.acp?.cwd?.trim().replace(/[\\/]+$/, "");
  const base = cwd?.split(/[\\/]/).pop();
  if (base) return base;
  const shortId = m.key.split(":").pop()?.slice(0, 8);
  return shortId || undefined;
}

/**
 * Whether an ACP child session has ENDED (composer must revert to read-only).
 *
 * Truth model (from the runtime's ACP runtime semantics):
 * - A DEAD QUEUE OWNER is NOT ended: the runtime metadata persists and the
 *   next prompt revives the session, so a persistent session stays live in
 *   every state (idle / running / error).
 * - Ended means deliberately finished: the session row exists but its ACP
 *   runtime metadata was cleared (`/acp close`, cleanup), or a one-shot
 *   (`mode: "run"` spawn) whose only task is no longer running.
 * - While the group data has not loaded (or the member is missing from the
 *   tree), fail OPEN to live: a wrong ended-flash would hide the composer,
 *   and a genuinely ended session still rejects sends server-side.
 */
export function isAcpSessionEnded(params: {
  sessionKey: string | null | undefined;
  group: { activeKey?: string; members: SessionGroupMemberRow[] } | null | undefined;
}): boolean {
  if (!isAcpHarnessSession(params.sessionKey)) return false;
  const group = params.group;
  if (!group) return false;
  const activeKey = group.activeKey ?? params.sessionKey ?? "";
  const member = group.members.find((row) => row.key === activeKey);
  if (!member) return false;
  if (!member.acp) return true;
  if (member.acp.mode === "oneshot" && member.acp.state !== "running") return true;
  return false;
}

/**
 * The harness subagent a chat is, read from its own row in the session group (runtime state the gateway sets on the
 * session it made for the subagent, `harnessSubagent`), or null for any other chat. Only its parent runs it, so it
 * takes no message.
 */
export function harnessSubagentOfChat(params: {
  sessionKey: string | null | undefined;
  group: { activeKey?: string; members: SessionGroupMemberRow[] } | null | undefined;
}): { harness: string; parentSessionKey: string } | null {
  const group = params.group;
  if (!group || !params.sessionKey) return null;
  const activeKey = group.activeKey ?? params.sessionKey;
  return group.members.find((row) => row.key === activeKey)?.harnessSubagent ?? null;
}

/** The notice where a harness subagent's composer would be, before its link to the main chat. */
export function harnessSubagentNoticeText(harness: string): { lead: string; link: string; tail: string } {
  return {
    lead: `${acpHarnessDisplayName(harness)} doesn't let you chat with its subagents directly. To change what this one is doing, message `,
    link: "the main chat",
    tail: ".",
  };
}
