/**
 * One owner-identity resolver and one pure elevation function, for every entry
 * point.
 *
 * Elevation is a per-run decision (`ExecToolDefaults.elevated`), and until
 * 0.3.206 every entry point resolved it its own way: the auto-reply path from
 * the message sender, a scheduled run from the job owner, a spawned child from
 * a 30-minute in-process record of its parent's decision, and the agent RPC not
 * at all. That asymmetry is the whole of the 2026-09-07 incident: the SAME
 * dashboard chat answered a command one way through the channel path and
 * another through the agent RPC, and a message queued while a run was busy
 * arrived through the channel path with a stale sender block and changed the
 * policy mid-chat.
 *
 * So the decision is now one pure function of three things: the config, the
 * agent, and the SESSION's owner identity -- never how the message arrived. The
 * owner is resolved from the session, and the three ways to read it all produce
 * the same shape:
 *
 *   - a dashboard or channel turn: the sender identity, exactly as
 *     `resolveElevatedPermissions` reads it (the auto-reply path builds this
 *     from the message ctx);
 *   - a scheduled run: the `createdBy` / direct-peer / dashboard ladder off the
 *     job (`resolveSessionOwnerIdentity`);
 *   - a spawned child: its PARENT session's owner, resolved again off the
 *     parent session key -- never a copied decision, never a caller-supplied
 *     parent -- so removing an allow-list entry takes effect on the next run
 *     with no cache to wait out.
 *
 * What a resolved level MEANS is the exec table's business
 * (`bash-tools.exec-elevation.ts`): an inherited level is availability, so only
 * `full` elevates a command the run did not ask to elevate, and an unattended
 * run that does ask at `on` or `ask` is refused by name rather than held for an
 * approval it has no channel to raise.
 *
 * Fails closed: a run with no resolvable owner resolves nothing, and the exec
 * table cannot elevate a run that resolved nothing.
 */
import { resolveElevatedPermissions } from "../auto-reply/reply/reply-elevated.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { normalizeElevatedLevel, type ElevatedLevel } from "../auto-reply/thinking.js";
import type { PlayerOneConfig } from "../config/config.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";
import { resolveAgentConfig } from "./agent-scope.js";
import type { ExecElevatedDefaults } from "./bash-tools.exec-types.js";

/** How an owner was read, for the run's start log line. */
export type ExecElevationOwnerSource = "createdBy" | "sessionKey" | "dashboard" | "sender" | "operator";

/**
 * The session's owner, in the terms the elevated allow-list matcher reads: a
 * channel and a message context carrying whatever sender tokens the owner has.
 * A dashboard owner is sender-less (`source: "dashboard"`), so its context is
 * empty and only a `*` allow entry admits it.
 */
export type ExecElevationOwner = {
  provider: string;
  ctx: MsgContext;
  source: ExecElevationOwnerSource;
};

/** A channel identity stamped on a job, the most specific way to read an owner. */
export type ExecElevationCreatedBy = {
  provider?: string;
  senderId?: string;
  accountId?: string;
};

export type OwnerExecElevation = {
  /** What the run passes to the embedded runner. `undefined` = resolved none. */
  defaults?: ExecElevatedDefaults;
  /** One phrase for the run's start log line. */
  decision: string;
};

/**
 * A direct peer is a person; a group or channel peer is a room. An allow-list
 * entry names a person, so only a direct key yields an owner. Legacy keys spell
 * it `dm`.
 */
const DIRECT_PEER_MARKERS = new Set(["direct", "dm"]);

/**
 * The session keys the web UI creates. Neither names a person, so both read as
 * a webchat identity with no sender.
 */
const SENDERLESS_WEBCHAT_SESSION_HEADS = new Set(["main", "dashboard"]);

/**
 * The operator, assumed.
 *
 * Work the platform starts on the operator's behalf has nobody else it could
 * belong to: a scheduled job that carries no owner identity (created before
 * 0.3.205 stamped one, or through a route that stamped none) and a flow run
 * (the operator wrote the schedule or accepted the flow). Before this, such
 * work resolved nothing, and since 0.3.205 every command of it that missed the
 * allowlist was refused with "nobody to ask" (seen 2026-09-11). Operator ruling the same day: the operator is the owner of older jobs, and the job records it from then on.
 *
 * The identity is sender-less like a dashboard chat, so a written
 * `tools.elevated.allowFrom.webchat` list still governs it (a wildcard admits
 * it, a named-client list refuses it). Only an instance that never wrote one
 * falls open: see `elevationAllowFromWritten`.
 */
export const OPERATOR_SENDER_ID = "operator";
const FLOW_SESSION_PREFIXES = ["flow-run:", "flow-healing:", "flow-build:"] as const;

export function operatorOwner(): ExecElevationOwner {
  return { provider: INTERNAL_MESSAGE_CHANNEL, ctx: {}, source: "operator" };
}

/** The stamp a job carries once the operator has been assumed for it. */
export function operatorCreatedBy(): { provider: string; senderId: string } {
  return { provider: INTERNAL_MESSAGE_CHANNEL, senderId: OPERATOR_SENDER_ID };
}

/** A flow run's session (`flow-run:`, `flow-healing:`, `flow-build:`): the operator's automation. */
export function isFlowOwnedSessionKey(sessionKey: string | undefined | null): boolean {
  const raw = (sessionKey ?? "").trim().toLowerCase();
  return FLOW_SESSION_PREFIXES.some((prefix) => raw.startsWith(prefix));
}

/**
 * Whether anyone ever wrote an elevation allow-list for this provider, globally
 * or on the agent. An instance with none has never been asked the question,
 * which is not the same as having answered "nobody".
 */
export function elevationAllowFromWritten(cfg: PlayerOneConfig, agentId: string, provider: string): boolean {
  const key = provider.trim().toLowerCase();
  const globalList = (cfg.tools?.elevated?.allowFrom as Record<string, unknown> | undefined)?.[key];
  const agentList = (
    resolveAgentConfig(cfg, agentId)?.tools?.elevated?.allowFrom as Record<string, unknown> | undefined
  )?.[key];
  return Array.isArray(globalList) || Array.isArray(agentList);
}

/** Threaded sessions append `:thread:<id>`; the owner is the parent peer. */
function stripThreadSuffix(sessionKey: string): string {
  const idx = sessionKey.toLowerCase().lastIndexOf(":thread:");
  if (idx <= 0) {
    return sessionKey;
  }
  return sessionKey.slice(0, idx).trim() || sessionKey;
}

type OwnerParts = {
  provider: string;
  senderId?: string;
  accountId?: string;
  source: "sessionKey" | "dashboard";
};

/**
 * The owner read out of a session key. `buildAgentPeerSessionKey` encodes a
 * direct peer as `<channel>:direct:<peer>` or
 * `<channel>:<accountId>:direct:<peer>`; the web UI's own sessions are
 * `<agent>:main` and `<agent>:dashboard:<uuid>`.
 *
 * Anything else -- a subagent, an ACP key, a group or channel room, an
 * unidentified sender -- has no owner in it and returns undefined.
 */
function resolveOwnerPartsFromSessionKey(sessionKey: string | undefined | null): OwnerParts | undefined {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return undefined;
  }
  const parsed = parseAgentSessionKey(stripThreadSuffix(raw));
  if (!parsed?.rest) {
    return undefined;
  }
  const parts = parsed.rest.split(":").filter(Boolean);
  const markerIndex = parts.findIndex((part) => DIRECT_PEER_MARKERS.has(part));
  // 1 = <channel>:direct:<peer>, 2 = <channel>:<account>:direct:<peer>. Index 0
  // is a channel-less legacy key, which names no provider to look the sender up
  // under, and anything deeper is not a shape this platform writes.
  if (markerIndex === 1 || markerIndex === 2) {
    const provider = parts[0]?.trim();
    const senderId = parts
      .slice(markerIndex + 1)
      .join(":")
      .trim();
    if (!provider || !senderId || senderId.startsWith("unidentified-")) {
      return undefined;
    }
    const accountId = markerIndex === 2 ? parts[1]?.trim() : undefined;
    return { provider, senderId, ...(accountId ? { accountId } : {}), source: "sessionKey" };
  }
  const head = parts[0]?.trim();
  if (head && SENDERLESS_WEBCHAT_SESSION_HEADS.has(head)) {
    return { provider: INTERNAL_MESSAGE_CHANNEL, source: "dashboard" };
  }
  return undefined;
}

/**
 * The message context the elevated allow-list matcher reads, from owner parts. A
 * sender-less owner produces an EMPTY context on purpose: the matcher answers
 * true for a `*` entry before it ever looks at the sender, and false for every
 * other entry when there are no sender tokens to match, which is exactly the
 * "only a wildcard grants this" rule the dashboard reading needs.
 */
function ownerMsgContext(parts: { senderId?: string; accountId?: string }): MsgContext {
  const senderId = parts.senderId?.trim();
  if (!senderId) {
    return parts.accountId ? { AccountId: parts.accountId } : {};
  }
  return {
    SenderId: senderId,
    From: senderId,
    // Only a peer id that is already an E.164 number can answer an explicit
    // `e164:` allow entry. A Telegram user id is digits too, and treating it as
    // a phone number would match an entry written for somebody else.
    ...(/^\+\d{5,}$/.test(senderId) ? { SenderE164: senderId } : {}),
    ...(parts.accountId ? { AccountId: parts.accountId } : {}),
  };
}

/**
 * The owner of a session: the channel identity stamped on it, else whatever its
 * session key names. `createdBy` is the only thing that identifies the owner of
 * a session whose key names no person (a dashboard chat), so it wins when it
 * carries both a provider and a sender.
 */
export function resolveSessionOwnerIdentity(params: {
  sessionKey?: string | null;
  createdBy?: ExecElevationCreatedBy;
}): ExecElevationOwner | undefined {
  const provider = params.createdBy?.provider?.trim().toLowerCase();
  const senderId = params.createdBy?.senderId?.trim();
  if (provider === INTERNAL_MESSAGE_CHANNEL && senderId === OPERATOR_SENDER_ID) {
    return operatorOwner();
  }
  if (provider && senderId) {
    const accountId = params.createdBy?.accountId?.trim();
    return { provider, ctx: ownerMsgContext({ senderId, accountId }), source: "createdBy" };
  }
  const parts = resolveOwnerPartsFromSessionKey(params.sessionKey);
  if (!parts) {
    return isFlowOwnedSessionKey(params.sessionKey) ? operatorOwner() : undefined;
  }
  return { provider: parts.provider, ctx: ownerMsgContext(parts), source: parts.source };
}

/** True when this owner is a webchat identity with no sender (a dashboard). */
/** A dashboard chat's owner or the assumed operator: webchat with no sender behind it. */
export function isSenderlessDashboardOwner(owner: ExecElevationOwner): boolean {
  return owner.source === "dashboard" || owner.source === "operator";
}

/**
 * The agent's configured elevation level, list-entry override before the shared
 * default. This is the last rung of the level ladder every entry point applies,
 * and it is read the same way whether the run is a chat turn, a scheduled run or
 * a spawned child.
 */
export function resolveAgentElevatedDefault(cfg: PlayerOneConfig, agentId: string): ElevatedLevel | undefined {
  const id = agentId.trim();
  const list = cfg.agents?.list;
  const entry = Array.isArray(list)
    ? (list as Array<{ id?: string; elevatedDefault?: unknown }>).find((candidate) => candidate?.id === id)
    : undefined;
  const raw =
    entry?.elevatedDefault ?? (cfg.agents?.defaults as { elevatedDefault?: unknown } | undefined)?.elevatedDefault;
  return normalizeElevatedLevel(typeof raw === "string" ? raw : undefined) ?? undefined;
}

/**
 * The one pure function: the config, the agent, and the session's owner in;
 * this run's exec elevation out. The gates come from the shared allow-list
 * resolver read against the owner, and the level from the ladder every entry
 * point shares -- an explicit directive, then the session's stored level, then
 * the agent default, then `on`.
 *
 * It ALWAYS returns `defaults` when there is an owner, even a refused one, so an
 * attended run reaches the exec layer's config-naming refusal rather than the
 * "this run resolved no elevation" one. A caller with nobody to ask (a
 * scheduled run, a spawned child) may drop a refused sender-less owner to
 * "unresolved" itself; that is a caller policy, not this function's.
 */
export function resolveOwnerExecElevation(params: {
  cfg: PlayerOneConfig;
  agentId: string;
  owner: ExecElevationOwner | undefined;
  /** A stored per-conversation level, e.g. from an earlier `/elevated`. */
  sessionElevatedLevel?: string;
  /** `agents.list[].elevatedDefault` merged with `agents.defaults`. */
  agentElevatedDefault?: ElevatedLevel;
  /** A level the caller already resolved (the auto-reply directive ladder). */
  directiveLevel?: ElevatedLevel;
  /**
   * The level at the bottom of the ladder when nothing named one. "on" for a
   * person (availability that still asks); "full" for the assumed operator,
   * whose work is unattended and only runs at all when nothing asks. An
   * unattended caller with a dashboard owner (cron) passes "full" too.
   */
  fallbackLevel?: ElevatedLevel;
}): OwnerExecElevation {
  const { owner } = params;
  if (!owner) {
    return { decision: "unresolved (no owner identity)" };
  }
  const resolved = resolveElevatedPermissions({
    cfg: params.cfg,
    agentId: params.agentId,
    ctx: owner.ctx,
    provider: owner.provider,
  });
  // Fail open for the operator's own sender-less identity on an instance that
  // never wrote an allow-list for the channel: the gates are on, nobody was
  // ever named, and the operator is the one person the instance has.
  const assumedOpen =
    !resolved.allowed &&
    resolved.enabled &&
    isSenderlessDashboardOwner(owner) &&
    !elevationAllowFromWritten(params.cfg, params.agentId, owner.provider);
  const allowed = resolved.allowed || assumedOpen;
  const fallbackLevel: ElevatedLevel = params.fallbackLevel ?? (owner.source === "operator" ? "full" : "on");
  const level: ElevatedLevel = allowed
    ? (params.directiveLevel ??
      normalizeElevatedLevel(params.sessionElevatedLevel) ??
      params.agentElevatedDefault ??
      fallbackLevel)
    : "off";
  const defaults: ExecElevatedDefaults = {
    enabled: resolved.enabled,
    allowed,
    defaultLevel: level,
  };
  if (allowed) {
    const note = assumedOpen ? `; no allowFrom.${owner.provider} written, operator assumed` : "";
    return { defaults, decision: `${level} (owner ${owner.provider}, ${owner.source}${note})` };
  }
  const gates = resolved.failures.map((failure) => failure.gate).join(", ") || "allowFrom";
  return { defaults, decision: `off (owner ${owner.provider} refused: ${gates})` };
}
