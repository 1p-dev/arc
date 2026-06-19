import { clearCooldown, readActiveCooldowns } from "../../agents/cooldown/store.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * Provider-cooldown control surface. Reads/clears the gateway-owned cooldown
 * store; both are cheap, bounded point operations (a few rows), never a usage
 * call. `cooldowns.list` is READ-scoped; `cooldowns.clear` is an operational
 * lift (WRITE-scoped) -- it deletes a transient row, and the system re-creates
 * it on the next genuine failure if the provider is still over its limit.
 *
 * Drives the header meter's "Clear cooldown" button and the `providers` tool's
 * cooldown actions. Params validated inline (no generated validator needed).
 */
export const cooldownsHandlers: GatewayRequestHandlers = {
  "cooldowns.list": async ({ respond }) => {
    respond(true, { cooldowns: readActiveCooldowns(Date.now()) }, undefined);
  },

  "cooldowns.clear": async ({ params, respond }) => {
    const provider = typeof params.provider === "string" ? params.provider.trim() : "";
    if (!provider) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "cooldowns.clear needs a provider id"),
      );
      return;
    }
    try {
      clearCooldown(provider);
      respond(true, { ok: true, provider }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
