import { breakLock, lockStatus } from "../../locks/service.js";
import { isLockRefusal, readLockBreakReason, readLockResource } from "../../locks/validate.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { formatControlPlaneActor, resolveControlPlaneActor } from "../control-plane-audit.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * `locks.*`: the installation's lock pool (`locks/service.ts`) for the
 * operator. `locks.status` is a READ: who holds what, why, and who waits.
 * `locks.break` is ADMIN: the operator releases a holder (every holder of the
 * resource, or the one `claimId` names) with a reason, which is recorded on
 * the claim and told to the holder; the next waiter is served and woken. The
 * agent tool's `break` is the same call, for a turn with the operator's
 * authority.
 */

const log = createSubsystemLogger("locks");

export const locksHandlers: GatewayRequestHandlers = {
  "locks.status": async ({ params, respond }) => {
    let resource: string | undefined;
    if (params.resource !== undefined) {
      const read = readLockResource(params.resource);
      if (isLockRefusal(read)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, read.error));
        return;
      }
      resource = read;
    }
    respond(true, { locks: await lockStatus(resource) }, undefined);
  },

  "locks.break": async ({ params, respond, client }) => {
    const resource = readLockResource(params.resource);
    if (isLockRefusal(resource)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, resource.error));
      return;
    }
    const reason = readLockBreakReason(params.reason);
    if (isLockRefusal(reason)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, reason.error));
      return;
    }
    const claimId = typeof params.claimId === "string" && params.claimId.trim() ? params.claimId.trim() : undefined;
    const outcome = await breakLock({ resource, reason, ...(claimId ? { claimId } : {}) });
    log.info(
      `evt=lock-break-requested resource=${resource} status=${outcome.status} ${formatControlPlaneActor(resolveControlPlaneActor(client))}`,
    );
    respond(true, outcome, undefined);
  },
};
