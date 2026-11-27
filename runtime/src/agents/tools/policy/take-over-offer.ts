import { readJobOriginForSession } from "../../../jobs/store/job-origin.js";
import type { TurnOrigin } from "../../../sessions/message-origin.js";
import { readSessionOrigin } from "../../../sessions/session-origin.js";
import { chatIsHosted, insideSessionPassesOn, isSharedChatKey } from "./inside-session.js";
import { resolveOperatorDeviceDenial } from "./operator-devices.js";

/**
 * Whether an inside agent may take one call over as its own work (Frank, 27 Nov 2026 01:05, T-f86d570f6129): a
 * harness send (`harness-permissions/take-over.ts`), and with PR 2 a call on the operator's paired computer or
 * browser, refused by the inside rule for the turn's outside label alone.
 *
 * Here, beside the inside rule it reads, rather than in `harness-permissions/`: exec, the browser tool and `nodes`
 * will ask it, and importing that folder's index would pull its whole graph into exec's path (the plugin
 * import-graph budget, `plugin-sdk/plugin-graph-budget.test.ts`). `harness-permissions/take-over.ts` imports it
 * from here.
 */

/**
 * OFF until Frank answers (the Arc lead, 27 Nov 2026 05:15, from the #484 review): a turn's origin does not say what
 * kind of outside source a relay began with. A group member, a contact's own DM and a phone caller all reach an inside
 * session as plain `contact`, so Frank's list (contacts' chats, groups, hosted, phone and sandboxed never get the step)
 * cannot hold through a relay. Until the source kind travels with the origin, no turn is offered the take-over and the
 * inside rule's refusal stands as it did before #460.
 */
export const TAKE_OVER_OFFER_ENABLED = false;

/** The refusals of the inside rule that come from the turn's outside label alone, which an agent may take over. */
const TAKE_OVER_DENIALS: ReadonlySet<string> = new Set(["passed-on", "channel-stranger", "outside-entry"]);

/**
 * Pure but for the session reads of the inside rule. Whether this turn's refusal comes from its outside label alone,
 * in a session the inside rule lets drive. Never for a sandboxed or public agent, a turn whose records do not show its
 * origin (`unreadable`, `doorDefault`, `sessionRefused`), a hosted chat, a phone turn, or a contact's or group chat;
 * nor for a turn with no origin, or one that carries a scheduled job (the job rule decides those, unchanged); nor in a
 * session an outside turn started, one working for a job an outside turn made, or one descended from a group's,
 * contact's or hosted chat (`insideSessionPassesOn`): the whole session is that party's work.
 */
export function outsideLabelTakeOverOffered(sender: {
  sessionKey: string;
  sandboxed: boolean;
  origin: TurnOrigin;
  agentId?: string;
  harnessMessage?: boolean;
  telephonyTurn?: boolean;
  /** The session that started this one, as the turn states it, read with the stored rows. */
  spawnedBy?: string | null;
}): boolean {
  if (!TAKE_OVER_OFFER_ENABLED) {
    return false;
  }
  const { origin } = sender;
  if (
    sender.sandboxed ||
    sender.telephonyTurn ||
    origin.unreadable ||
    origin.doorDefault ||
    origin.sessionRefused ||
    // An unknown origin is not an outside label passed on: nothing shows where the turn came from.
    origin.origin === undefined ||
    (origin.scheduledJobs?.length ?? 0) > 0
  ) {
    return false;
  }
  // A session a group's, contact's or hosted chat started, as the turn names its parent.
  const parent = sender.spawnedBy?.trim();
  if (
    chatIsHosted({ sessionKey: sender.sessionKey, spawnedBy: parent }) ||
    (parent && (isSharedChatKey(parent) || !insideSessionPassesOn(parent)))
  ) {
    return false;
  }
  try {
    // A session an outside turn started, or one working for a job an outside turn made, is that party's work.
    for (const started of [readSessionOrigin(sender.sessionKey), readJobOriginForSession(sender.sessionKey)]) {
      if (started !== undefined && started !== "operator") {
        return false;
      }
    }
  } catch {
    return false;
  }
  const denial = resolveOperatorDeviceDenial({
    sessionKey: sender.sessionKey,
    ...(sender.agentId ? { agentId: sender.agentId } : {}),
    origin,
    turnAct: true,
    ...(sender.harnessMessage ? { harnessMessage: true } : {}),
    ...(sender.telephonyTurn ? { telephonyTurn: true } : {}),
  });
  // The stricter session half: not a group's, contact's or hosted chat, nor a session descended from one.
  return denial !== undefined && TAKE_OVER_DENIALS.has(denial) && insideSessionPassesOn(sender.sessionKey);
}
