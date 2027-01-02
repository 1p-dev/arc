import type { SessionOwnerAuthoritySource } from "../../agents/session-owner-authority.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { channelCanAnswerAsOperator } from "./inbound-authority.js";

/**
 * Is this exact turn the primary operator's own message? Moved here unchanged from `own-questions.ts`, where it
 * decides who may settle a held question, so the Vault's agent delete (`oc_vault` delete) can ask the same thing
 * without loading the question store. One predicate, so the two never drift.
 */

const NON_USER_TURN_CHANNELS: ReadonlySet<string> = new Set([
  "cron-event",
  "exec-event",
  "heartbeat",
  "cron",
  "sentry",
]);

const NON_USER_PROVENANCE_KINDS: ReadonlySet<string> = new Set(["internal_system", "inter_session", "remote_peer"]);

/**
 * Server-side caller context for verifying that this exact turn carries a
 * verified user message from the instance's primary operator when settling a
 * held live question via `answered_here`.
 */
export type HeldAnswerOwnerContext = {
  messageChannel?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  /**
   * True strictly when this exact turn was initiated by a verified user
   * message from the instance's primary operator (never a co-admin, non-owner,
   * cron/system wake, email, or telephony caller).
   */
  primaryOperatorTurn?: boolean;
  inputProvenanceKind?: string;
  telephonyTurn?: boolean;
};

export function currentTurnCarriesOperatorAuthority(owner?: HeldAnswerOwnerContext): boolean {
  if (!owner || owner.primaryOperatorTurn !== true) {
    return false;
  }
  if (owner.senderIsOwner !== true) {
    return false;
  }
  if (
    owner.ownerAuthoritySource !== "connection" &&
    owner.ownerAuthoritySource !== "owner-turn" &&
    owner.ownerAuthoritySource !== "queued-owner"
  ) {
    return false;
  }
  if (owner.telephonyTurn === true) {
    return false;
  }
  const provenanceKind = owner.inputProvenanceKind?.trim().toLowerCase();
  if (provenanceKind && NON_USER_PROVENANCE_KINDS.has(provenanceKind)) {
    return false;
  }
  const channel = owner.messageChannel?.trim().toLowerCase() ?? "";
  if (channel && NON_USER_TURN_CHANNELS.has(channel)) {
    return false;
  }
  if (channel && !isInternalMessageChannel(channel) && channel !== "voice") {
    if (!channelCanAnswerAsOperator(channel)) {
      return false;
    }
  }
  return true;
}
