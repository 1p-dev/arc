import { emitRouteEvent } from "../../agents/routing/events.js";
import { isListedKind } from "../../agents/routing/kind-resolver.js";
import { resetKindLists, writeKindLists } from "../../agents/routing/store.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateRoutingKindResetParams,
  validateRoutingKindSetParams,
} from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * `routing.kind.set` and `routing.kind.reset`: the two lists of a kind that is
 * not chat (routable model lists plan, phase 4), kept in the routing store
 * beside the rest of the routing data. The page writes both lists whole; reset
 * returns the kind to its default order. A change applies from the next call.
 */
export const routingKindListsHandlers: GatewayRequestHandlers = {
  "routing.kind.set": async ({ params, respond }) => {
    if (!validateRoutingKindSetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.kind.set params: ${formatValidationErrors(validateRoutingKindSetParams.errors)}`,
        ),
      );
      return;
    }
    const { kind, routable, notRoutable } = params;
    if (!isListedKind(kind)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `${kind} has no routable lists`));
      return;
    }
    try {
      await writeKindLists(kind, { routable, notRoutable });
      emitRouteEvent({ type: "route.table_updated" });
      respond(true, { ok: true, kind }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  "routing.kind.reset": async ({ params, respond }) => {
    if (!validateRoutingKindResetParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid routing.kind.reset params: ${formatValidationErrors(validateRoutingKindResetParams.errors)}`,
        ),
      );
      return;
    }
    const { kind } = params;
    if (!isListedKind(kind)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `${kind} has no routable lists`));
      return;
    }
    try {
      await resetKindLists(kind);
      emitRouteEvent({ type: "route.table_updated" });
      respond(true, { ok: true, kind }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
