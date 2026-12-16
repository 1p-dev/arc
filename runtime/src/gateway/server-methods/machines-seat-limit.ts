import { settleLockResource } from "../../locks/service.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { setMachineSeatLimit, type MachineDeps } from "../../machines/service.js";
import { machineSeatResource } from "../../machines/types.js";
import { isMachineRefusal, readMachineName, readSeatLimit } from "../../machines/validate.js";
import { formatControlPlaneActor, resolveControlPlaneActor } from "../control-plane-audit.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * `machines.seatLimit.set`: ADMIN-scoped, operator-only RPC that sets or clears
 * a machine's optional concurrent seat ceiling (D-95190464dc7b refinement: unset
 * by default; when set, shared `machine:<name>` lock claims never exceed it).
 */

const log = createSubsystemLogger("machines");

export function createMachineSeatLimitHandlers(overrides: Partial<MachineDeps> = {}): GatewayRequestHandlers {
  const deps: MachineDeps = {
    now: overrides.now ?? Date.now,
    sessionLabel: overrides.sessionLabel ?? (() => undefined),
  };

  return {
    "machines.seatLimit.set": async ({ params, respond, client }) => {
      if (!isOperatorCaller(client)) {
        respond(
          false,
          { code: "needs_operator_confirmation", requiresConfirmation: true },
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "Changing a machine's optional seat limit via RPC requires the operator's own connection.",
          ),
        );
        return;
      }
      const name = readMachineName(params.name);
      if (isMachineRefusal(name)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, name.error));
        return;
      }
      const limit = readSeatLimit(params.limit);
      if (isMachineRefusal(limit)) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, limit.error));
        return;
      }
      try {
        const actor = resolveControlPlaneActor(client);
        const by = actor.actor || "operator";
        const updated = await setMachineSeatLimit(name, limit, by, deps);
        if (!updated.ok) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, updated.message));
          return;
        }
        // If the ceiling was raised or cleared, promote any queued waiters on machine:<name> that now fit.
        if (limit === null || (updated.previousLimit !== null && limit > updated.previousLimit)) {
          await settleLockResource(machineSeatResource(name)).catch(() => 0);
        }
        log.info(
          `evt=machine-seat-limit-set machine=${name} limit=${limit === null ? "none" : limit} ${formatControlPlaneActor(actor)}`,
        );
        respond(true, { ok: true, name, seatLimit: updated.seatLimit }, undefined);
      } catch (err) {
        respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
      }
    },
  };
}

export const machineSeatLimitHandlers: GatewayRequestHandlers = createMachineSeatLimitHandlers();
