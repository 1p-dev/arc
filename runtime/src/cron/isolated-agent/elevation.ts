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
 * The owner is read in one order, most specific first:
 *
 *   1. `job.createdBy` -- the channel identity stamped by the turn that created
 *      the task. This is the only thing that identifies the owner of a task
 *      created in a dashboard chat, whose session key names no person.
 *   2. the direct peer in `job.sessionKey` -- a task created in a channel DM.
 *   3. a dashboard or main session key, which is a webchat identity with NO
 *      sender. A sender-less identity is nobody, so it resolves only when the
 *      operator wrote a wildcard in `tools.elevated.allowFrom.webchat`; without
 *      one the run stays unresolved rather than denied, because there was never
 *      anybody to ask about.
 *
 * A scheduled run carries elevation only at level `full`. `on` and `ask` both
 * mean "ask the owner first", and `exec` asks by raising an approval on the
 * run's own channel -- which for a scheduled run is a dashboard with nobody in
 * front of it. The 0.3.205 shakedown recorded both halves of that on a live
 * tenant whose grant is the provisioned `allowFrom.webchat: ["*"]` wildcard:
 * two scheduled runs were held for an approval, each answering
 * `TASK FAILED: ... needs interactive approval ... and a scheduled run can't
 * grant it` before anybody had answered, and two approval cards were raised in
 * front of an operator who had scheduled nothing. So an owner who resolves at
 * `on` or `ask` yields NO elevation, exactly as an unresolvable owner does.
 * `full` is the level that runs without asking, and it is therefore the only
 * level a scheduled run can use.
 *
 * Fails closed on every uncertainty: a job whose owner is none of those (a group
 * or channel room, a subagent key, no session key at all) resolves nothing and
 * stays exactly as it was, and so does a job whose payload says
 * `elevated: "off"`.
 */
import type { ExecElevatedDefaults } from "../../agents/bash-tools.exec-types.js";
import { resolveElevatedPermissions } from "../../auto-reply/reply/reply-elevated.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import { normalizeElevatedLevel, type ElevatedLevel } from "../../auto-reply/thinking.js";
import type { EasyConfig } from "../../config/config.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { CronJob } from "../types.js";

/** The person a scheduled task belongs to, in the terms an allow-list names. */
export type CronOwnerIdentity = {
  /** Channel id, the key `tools.elevated.allowFrom` is written under. */
  provider: string;
  /**
   * The sender, as that channel spells it. Absent for a dashboard or main
   * session key, which names a channel but no person.
   */
  senderId?: string;
  /** Channel account id for a multi-account instance. */
  accountId?: string;
  /** Which of the three readings produced this, for the run's log line. */
  source: "createdBy" | "sessionKey" | "dashboard";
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
 * The session keys the web UI creates. Neither names a person, so both read as
 * a webchat identity with no sender.
 */
const SENDERLESS_WEBCHAT_SESSION_HEADS = new Set(["main", "dashboard"]);

/**
 * The owner read out of the session key a task is bound to.
 * `buildAgentPeerSessionKey` encodes a direct peer as `<channel>:direct:<peer>`
 * or `<channel>:<accountId>:direct:<peer>`; the web UI's own sessions are
 * `<agent>:main` and `<agent>:dashboard:<uuid>`.
 *
 * Anything else -- a subagent, an ACP key, a group or channel room, an
 * unidentified sender -- has no owner in it and returns undefined.
 */
function resolveOwnerFromSessionKey(sessionKey: string | undefined | null): CronOwnerIdentity | undefined {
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
 * The owner of a scheduled task: the identity the turn that created it stamped
 * on the job, else whatever its session key names.
 */
export function resolveCronJobOwnerIdentity(
  job: Pick<CronJob, "createdBy" | "sessionKey">,
): CronOwnerIdentity | undefined {
  const provider = job.createdBy?.provider?.trim().toLowerCase();
  const senderId = job.createdBy?.senderId?.trim();
  if (provider && senderId) {
    const accountId = job.createdBy?.accountId?.trim();
    return { provider, senderId, ...(accountId ? { accountId } : {}), source: "createdBy" };
  }
  return resolveOwnerFromSessionKey(job.sessionKey);
}

/**
 * The sender identity the elevated allow-list matcher reads, from an owner. A
 * sender-less owner produces an EMPTY context on purpose: the matcher answers
 * true for a `*` entry before it ever looks at the sender, and false for every
 * other entry when there are no sender tokens to match, which is exactly the
 * "only a wildcard grants this" rule the dashboard reading needs.
 */
function ownerMsgContext(owner: CronOwnerIdentity): MsgContext {
  const senderId = owner.senderId?.trim();
  if (!senderId) {
    return owner.accountId ? { AccountId: owner.accountId } : {};
  }
  return {
    SenderId: senderId,
    From: senderId,
    // Only a peer id that is already an E.164 number can answer an explicit
    // `e164:` allow entry. A Telegram user id is digits too, and treating it as
    // a phone number would match an entry written for somebody else.
    ...(/^\+\d{5,}$/.test(senderId) ? { SenderE164: senderId } : {}),
    ...(owner.accountId ? { AccountId: owner.accountId } : {}),
  };
}

export function resolveCronRunElevation(params: {
  cfg: EasyConfig;
  agentId: string;
  job: Pick<CronJob, "createdBy" | "sessionKey" | "payload">;
  /** A bound job's conversation may carry a level the operator set in chat. */
  sessionElevatedLevel?: string;
  /** `agents.defaults.elevatedDefault`, merged with the agent's own override. */
  agentElevatedDefault?: ElevatedLevel;
}): CronRunElevation {
  const jobMode = params.job.payload.kind === "agentTurn" ? params.job.payload.elevated : undefined;
  if (jobMode === "off") {
    return { decision: 'unresolved (job elevated="off")' };
  }
  const owner = resolveCronJobOwnerIdentity(params.job);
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
    // `full` is the only level that runs without asking, and asking is what a
    // scheduled run cannot do (see the note at the top of this file). Every
    // other level yields no elevation at all rather than an approval request
    // that ends the turn and lands a card in somebody else's dashboard.
    if (level !== "full") {
      const why = level === "off" ? "level off" : `level ${level} needs an approval nobody can answer`;
      return { decision: `unelevated (owner ${owner.provider}, ${owner.source}; ${why})` };
    }
    return { defaults, decision: `${level} (owner ${owner.provider}, ${owner.source})` };
  }
  // A dashboard identity has no sender, so a refusal here is not a refusal of
  // anybody: there was no person to put in front of the allow-list. Report it as
  // the absence it is, which is also what every scheduled run did before.
  if (owner.source === "dashboard") {
    return { decision: `unresolved (dashboard job: no sender and no ${INTERNAL_MESSAGE_CHANNEL} wildcard)` };
  }
  const gates = resolved.failures.map((failure) => failure.gate).join(", ") || "allowFrom";
  return { defaults, decision: `off (owner ${owner.provider} refused: ${gates})` };
}
