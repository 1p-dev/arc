/**
 * `arc.approve` (ADMIN): the operator gives an arc their go-ahead, or it is
 * withdrawn (`arc-approval.ts`). `{ sessionKey, approved }` names the arc's top
 * session, the main chat that leads it.
 *
 * Only the operator gives it: `approved: true` from anything but an operator
 * connection (the owner's own dashboard or CLI, `isOperatorCaller`) is refused
 * `operator_only`, so an agent's tool, a plugin or a coding harness on the
 * runtime's backend client cannot. Anyone with the scope may withdraw it, like
 * any move down. A session with a manager above it is not an arc's top and is
 * refused `not_arc_top`; a session the store does not hold is an answer
 * `{ ok: false, code: "unknown_session" }`, as `pins.*` answers.
 */

import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { isOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import { invalidRequest, readRequestParams, readSessionKeyParam } from "../gateway/server-methods/request-params.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { writeArcApproval } from "./arc-approval.js";
import { leadKeyOf } from "./session-lineage.js";

export const ARC_APPROVE_METHOD = "arc.approve";

const PARAMS: ReadonlySet<string> = new Set(["sessionKey", "approved"]);

const log = createSubsystemLogger("arc");

export function createArcApprovalHandlers(): GatewayRequestHandlers {
  return {
    [ARC_APPROVE_METHOD]: async ({ params: raw, respond, client }) => {
      const params = readRequestParams(raw, PARAMS, ARC_APPROVE_METHOD);
      if (!params.ok) {
        return invalidRequest(respond, params.message);
      }
      const sessionKey = readSessionKeyParam(
        params.value.sessionKey,
        `${ARC_APPROVE_METHOD} needs sessionKey: the arc's top session, the main chat that leads it.`,
      );
      if (!sessionKey.ok) {
        return invalidRequest(respond, sessionKey.message);
      }
      const approved = params.value.approved;
      if (typeof approved !== "boolean") {
        return invalidRequest(
          respond,
          `${ARC_APPROVE_METHOD} needs approved: true gives the arc the operator's go-ahead, false withdraws it.`,
        );
      }
      if (approved && !isOperatorCaller(client)) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "only the operator gives an arc their go-ahead, from their own connection; an agent can only withdraw it",
            { details: { reason: "operator_only" } },
          ),
        );
        return;
      }
      try {
        const { entry, canonicalKey } = loadSessionEntry(sessionKey.value);
        if (!entry) {
          return respond(true, { ok: false, code: "unknown_session", message: "No session has that key." });
        }
        const lead = leadKeyOf(entry);
        if (approved && lead) {
          return respond(true, {
            ok: false,
            code: "not_arc_top",
            message: `An arc is approved at its top, the main chat that leads it; this session sits below ${lead}.`,
          });
        }
        const written = await writeArcApproval({ sessionKey: canonicalKey, approved, now: Date.now() });
        if (!written) {
          return respond(true, { ok: false, code: "unknown_session", message: "No session has that key." });
        }
        if (written.changed) {
          log.info(`arc ${approved ? "approved" : "approval withdrawn"}: ${canonicalKey}`, {
            evt: "arc-approval",
            session: canonicalKey,
            approved,
            operator: isOperatorCaller(client),
          });
        }
        respond(true, { ok: true, sessionKey: canonicalKey, approved, ...written });
      } catch (error) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
        );
      }
    },
  };
}
