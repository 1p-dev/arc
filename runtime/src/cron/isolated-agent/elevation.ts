/**
 * What elevation a scheduled run carries, and who granted it.
 *
 * Elevation is a per-run decision (`ExecToolDefaults.elevated`). Until now only
 * the auto-reply chat path resolved it, so every scheduled run reached `exec`
 * with the field undefined: an explicit `elevated: true` was refused as
 * unresolved, and an agent's own default never applied. A tenant read that as
 * "the isolated cron session doesn't inherit host shell access".
 *
 * The fix is not a new grant. It is the SAME pure resolver a chat turn uses
 * (`resolveElevatedPermissions`, a function of the config, the agent and the
 * sender), asked about the job's OWNER: the channel identity the task is bound
 * to. So a scheduled run gets exactly what that person gets typing the same
 * command in their own chat, and the thing that grants it is the
 * `tools.elevated.allowFrom.<provider>` entry the operator already wrote. There
 * is no cron-shaped provider key, because inventing one would be a grant nobody
 * asked for.
 *
 * Fails closed on every uncertainty: a job whose `sessionKey` names no channel
 * peer (created from the dashboard, a web chat or the CLI) resolves nothing and
 * stays exactly as it was, and so does a job whose payload says
 * `elevated: "off"`.
 */
import type { ExecElevatedDefaults } from "../../agents/bash-tools.exec-types.js";
import { resolveElevatedPermissions } from "../../auto-reply/reply/reply-elevated.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import { normalizeElevatedLevel, type ElevatedLevel } from "../../auto-reply/thinking.js";
import type { EasyConfig } from "../../config/config.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import type { CronJob } from "../types.js";

/** The person a scheduled task belongs to, in the terms an allow-list names. */
export type CronOwnerIdentity = {
  /** Channel id, the key `tools.elevated.allowFrom` is written under. */
  provider: string;
  /** The direct peer id: the sender, as that channel spells it. */
  senderId: string;
  /** Channel account id for a multi-account instance. */
  accountId?: string;
};

export type CronRunElevation = {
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

/** Threaded sessions append `:thread:<id>`; the owner is the parent peer. */
function stripThreadSuffix(sessionKey: string): string {
  const idx = sessionKey.toLowerCase().lastIndexOf(":thread:");
  if (idx <= 0) {
    return sessionKey;
  }
  return sessionKey.slice(0, idx).trim() || sessionKey;
}

/**
 * The owner of a scheduled task, read back out of the session key it is bound
 * to. `oc_cron` stamps the creating conversation onto the job at creation, and
 * `buildAgentPeerSessionKey` encodes a direct peer as
 * `<channel>:direct:<peerId>` or `<channel>:<accountId>:direct:<peerId>`.
 *
 * Anything else -- a main session, a subagent, an ACP or dashboard key, a group
 * or channel room, an unidentified sender -- has no person in it and returns
 * undefined.
 */
export function resolveCronJobOwnerIdentity(sessionKey: string | undefined | null): CronOwnerIdentity | undefined {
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
  if (markerIndex !== 1 && markerIndex !== 2) {
    return undefined;
  }
  const provider = parts[0]?.trim();
  const senderId = parts
    .slice(markerIndex + 1)
    .join(":")
    .trim();
  if (!provider || !senderId || senderId.startsWith("unidentified-")) {
    return undefined;
  }
  const accountId = markerIndex === 2 ? parts[1]?.trim() : undefined;
  return { provider, senderId, ...(accountId ? { accountId } : {}) };
}

/** The sender identity the elevated allow-list matcher reads, from an owner. */
function ownerMsgContext(owner: CronOwnerIdentity): MsgContext {
  return {
    SenderId: owner.senderId,
    From: owner.senderId,
    // Only a peer id that is already an E.164 number can answer an explicit
    // `e164:` allow entry. A Telegram user id is digits too, and treating it as
    // a phone number would match an entry written for somebody else.
    ...(/^\+\d{5,}$/.test(owner.senderId) ? { SenderE164: owner.senderId } : {}),
    ...(owner.accountId ? { AccountId: owner.accountId } : {}),
  };
}

export function resolveCronRunElevation(params: {
  cfg: EasyConfig;
  agentId: string;
  job: Pick<CronJob, "sessionKey" | "payload">;
  /** A bound job's conversation may carry a level the operator set in chat. */
  sessionElevatedLevel?: string;
  /** `agents.defaults.elevatedDefault`, merged with the agent's own override. */
  agentElevatedDefault?: ElevatedLevel;
}): CronRunElevation {
  const jobMode = params.job.payload.kind === "agentTurn" ? params.job.payload.elevated : undefined;
  if (jobMode === "off") {
    return { decision: 'unresolved (job elevated="off")' };
  }
  const owner = resolveCronJobOwnerIdentity(params.job.sessionKey);
  if (!owner) {
    return { decision: "unresolved (no owner identity on the job)" };
  }
  const resolved = resolveElevatedPermissions({
    cfg: params.cfg,
    agentId: params.agentId,
    ctx: ownerMsgContext(owner),
    provider: owner.provider,
  });
  // Same order as a chat turn (get-reply-directives): the session's own level,
  // then the agent default, then `on`. A cron run has no inline directive.
  const level: ElevatedLevel = resolved.allowed
    ? (normalizeElevatedLevel(params.sessionElevatedLevel) ?? params.agentElevatedDefault ?? "on")
    : "off";
  const defaults: ExecElevatedDefaults = {
    enabled: resolved.enabled,
    allowed: resolved.allowed,
    defaultLevel: level,
  };
  if (resolved.allowed) {
    return { defaults, decision: `${level} (owner ${owner.provider})` };
  }
  const gates = resolved.failures.map((failure) => failure.gate).join(", ") || "allowFrom";
  return { defaults, decision: `off (owner ${owner.provider} refused: ${gates})` };
}
