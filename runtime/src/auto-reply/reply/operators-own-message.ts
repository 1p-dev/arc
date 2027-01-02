/**
 * Whether the operator wrote this message themselves, for a choice that is theirs alone: the account a harness chat is
 * paid from (`directive-handling.harness-model.ts`).
 *
 * Stricter than `senderIsOwner`, which is also true for a turn that only runs in the operator's session
 * (`session-stamp`) or that a connected harness sends for them (`delegated`): another agent can write those.
 *
 * A command the operator queued runs without their connection, under `session-stamp`. It is told by its provenance:
 * an external user's with the origin `operator`, which the gateway stamps from the connection that queued or last
 * edited the row (`chat-queue-executors.ts`) and takes from no caller.
 */

import type { SessionOwnerAuthoritySource } from "../../agents/session-owner-authority.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";

export function isOperatorsOwnMessage(message: {
  senderIsOwner?: boolean;
  /** Absent for a command run on this machine, which is the operator's. */
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  inputProvenance?: Pick<InputProvenance, "kind" | "origin">;
}): boolean {
  const { ownerAuthoritySource: source, inputProvenance } = message;
  const stampedAsOperators = inputProvenance?.kind === "external_user" && inputProvenance.origin === "operator";
  return (
    message.senderIsOwner === true &&
    (source === undefined ||
      source === "connection" ||
      source === "owner-turn" ||
      source === "queued-owner" ||
      (source === "session-stamp" && stampedAsOperators)) &&
    (inputProvenance === undefined || inputProvenance.kind === "external_user")
  );
}
