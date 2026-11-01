/**
 * `signedRequests.*`: the operator's page for the services this instance signs
 * requests to (`signed-requests/`).
 *
 * `status` is a read: this instance's public key and key id, which a service
 * needs to link the instance to an account, and the destinations with the MCP
 * servers bound to them. Nothing in it is secret.
 *
 * `destination.set` and `destination.remove` are the operator's alone. They
 * are ADMIN-scoped, and on top of that they answer only a person's own page
 * (`personDrivenConnection`): an agent reaches the gateway with operator
 * scopes through its tools, and destinations are never an agent's choice.
 * Each write is audited with the caller, like `config.patch`.
 */

import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  removeSignedRequestDestination,
  setSignedRequestDestination,
  signedRequestsStatus,
} from "../../signed-requests/admin.js";
import { formatControlPlaneActor, resolveControlPlaneActor } from "../control-plane-audit.js";
import { personDrivenConnection } from "../person-driven-connection.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

const log = createSubsystemLogger("signed-requests");

export const SIGNED_REQUESTS_METHODS = {
  status: "signedRequests.status",
  set: "signedRequests.destination.set",
  remove: "signedRequests.destination.remove",
} as const;

const PERSON_ONLY_REFUSAL =
  "Signed-request destinations are changed by the operator on the Admin page, not through an agent or a script.";

function invalid(respond: RespondFn, message: string): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
}

function record(params: unknown): Record<string, unknown> {
  return params !== null && typeof params === "object" && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {};
}

export const signedRequestsHandlers: GatewayRequestHandlers = {
  [SIGNED_REQUESTS_METHODS.status]: ({ respond }) => {
    respond(true, signedRequestsStatus(loadConfig(), loadA2aInstanceIdentity()));
  },
  [SIGNED_REQUESTS_METHODS.set]: async ({ params, respond, client }) => {
    if (!personDrivenConnection(client)) {
      invalid(respond, PERSON_ONLY_REFUSAL);
      return;
    }
    const p = record(params);
    const prefixes = p.pathPrefixes;
    if (
      typeof p.id !== "string" ||
      typeof p.origin !== "string" ||
      typeof p.profile !== "string" ||
      typeof p.label !== "string" ||
      typeof p.enabled !== "boolean" ||
      !Array.isArray(prefixes) ||
      !prefixes.every((prefix) => typeof prefix === "string") ||
      (p.mcpPath !== undefined && p.mcpPath !== null && typeof p.mcpPath !== "string")
    ) {
      invalid(
        respond,
        "invalid signedRequests.destination.set params: id, origin, pathPrefixes, profile, label and enabled are required",
      );
      return;
    }
    const result = await setSignedRequestDestination({
      id: p.id,
      origin: p.origin,
      pathPrefixes: prefixes,
      profile: p.profile,
      label: p.label,
      enabled: p.enabled,
      ...(p.mcpPath !== undefined ? { mcpPath: p.mcpPath } : {}),
    });
    if (!result.ok) {
      invalid(respond, result.error);
      return;
    }
    log.info(
      `${SIGNED_REQUESTS_METHODS.set} write ${formatControlPlaneActor(resolveControlPlaneActor(client))} destination=${p.id} enabled=${p.enabled} changed=${result.changed}`,
    );
    respond(true, signedRequestsStatus(loadConfig(), loadA2aInstanceIdentity()));
  },
  [SIGNED_REQUESTS_METHODS.remove]: async ({ params, respond, client }) => {
    if (!personDrivenConnection(client)) {
      invalid(respond, PERSON_ONLY_REFUSAL);
      return;
    }
    const id = record(params).id;
    if (typeof id !== "string" || id.length === 0) {
      invalid(respond, "invalid signedRequests.destination.remove params: id is required");
      return;
    }
    const result = await removeSignedRequestDestination(id);
    if (!result.ok) {
      invalid(respond, result.error);
      return;
    }
    log.info(
      `${SIGNED_REQUESTS_METHODS.remove} write ${formatControlPlaneActor(resolveControlPlaneActor(client))} destination=${id} changed=${result.changed}`,
    );
    respond(true, signedRequestsStatus(loadConfig(), loadA2aInstanceIdentity()));
  },
};
