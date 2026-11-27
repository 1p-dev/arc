/**
 * The provenance a channel or dashboard message carries when it is steered into a running turn
 * (`agent-runner.ts`), stamped with the origin its door gives it: the operator's only through the owner check
 * (`senderIsOwner` with a real `ownerAuthoritySource`, as `resolveEntryOrigin` decides), a contact for anyone else on
 * an external channel, and an API client's otherwise. The steer check (`steerInputIsOutside`, `agents/steering.ts`)
 * reads it, so a contact's message never joins an inside turn (PR #208 review P1, item 20).
 *
 * A provenance that already carries an origin keeps it; a message from another session or instance with none keeps
 * none, which is outside.
 */

import { type InputProvenance, readHttpApiSourceChannel } from "../../sessions/input-provenance.js";
import { resolveEntryOrigin } from "../../sessions/message-origin.js";
import { deriveSessionChatType } from "../../sessions/session-key-utils.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../../utils/message-channel.js";

/** What the queued run knows of the message's sender and door. */
export type SteerSenderFacts = {
  inputProvenance?: InputProvenance;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: string;
  messageProvider?: string;
  /**
   * A phone call's turn: never the operator's for a steer, the operator's own number included (item 38). Phone calls
   * reach a run through `agentCommandFromIngress`, which does not steer; this keeps any path that does from widening.
   */
  telephonyTurn?: boolean;
  /** The run's session, whose key says the chat's kind (a direct chat, a group): the kind of contact a steer is. */
  sessionKey?: string;
};

/** Pure. The steer's provenance, with the origin its door gives it. */
export function stampSteerProvenance(run: SteerSenderFacts): InputProvenance {
  const provenance: InputProvenance = run.inputProvenance ?? { kind: "external_user" };
  if (provenance.origin !== undefined) {
    return provenance;
  }
  if (
    provenance.kind === "inter_session" ||
    provenance.kind === "remote_peer" ||
    provenance.kind === "internal_system"
  ) {
    return provenance;
  }
  const channel = run.messageProvider ? normalizeMessageChannel(run.messageProvider) : undefined;
  const origin = resolveEntryOrigin({
    provenanceKind: provenance.kind,
    httpApi: Boolean(readHttpApiSourceChannel(provenance)),
    senderIsOwner: run.senderIsOwner,
    ownerAuthoritySource: run.ownerAuthoritySource,
    ...(run.telephonyTurn ? { telephonyTurn: true } : {}),
    externalChannel: Boolean(channel && isDeliverableMessageChannel(channel)),
    ...(run.sessionKey ? { chatType: deriveSessionChatType(run.sessionKey) } : {}),
  });
  return { ...provenance, origin };
}
