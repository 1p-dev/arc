/**
 * Which approved destination a request goes to, decided fresh for every
 * request from the live config.
 *
 * A request reaches a destination only when all of these hold, and on any
 * other answer nothing is signed:
 *
 *   - the id names a destination the operator configured
 *     (`signedRequests.destinations`);
 *   - that destination is enabled;
 *   - its profile is one this build knows (`profiles.ts`);
 *   - the request's whole origin, scheme and port included, is the
 *     destination's origin;
 *   - the request's path, as the URL parser normalized it, is under one of
 *     the destination's prefixes and spells nothing a server could decode
 *     into a different path (`destination-rules.ts`).
 *
 * Re-read on every request rather than captured once, so an operator who
 * disables a destination stops the next request of a running MCP session, not
 * only the next session.
 */

import type { PlayerOneConfig } from "../config/types.player-one.js";
import type { SignedRequestDestinationConfig } from "../config/types.signed-requests.js";
import type { HttpSignatureProfile } from "../infra/http-message-signatures.js";
import { normalizeDestinationOrigin, requestPathAllowed } from "./destination-rules.js";
import { ownField } from "./mcp-auth.js";
import { signedRequestProfile } from "./profiles.js";

export type SignedRequestRefusalReason =
  | "unknown_destination"
  | "destination_disabled"
  | "unknown_profile"
  | "wrong_origin"
  | "path_not_allowed"
  | "invalid_request"
  | "identity_unavailable"
  | "destination_not_reachable";

/**
 * The sentence an agent is given for each refusal. It names what the operator
 * would have to change, and never the network, the key or the config file.
 */
export const SIGNED_REQUEST_REFUSAL_MESSAGES: Record<SignedRequestRefusalReason, string> = {
  unknown_destination: "No signed-request destination has that id. The operator adds destinations; an agent cannot.",
  destination_disabled: "That signed-request destination is disabled. The operator can enable it.",
  unknown_profile: "That destination names a signature profile this version of Player One does not know.",
  wrong_origin: "The request is not addressed to the destination's origin.",
  path_not_allowed: "The request path is outside the paths this destination may be signed for.",
  invalid_request: "The request is not one this facility will sign.",
  identity_unavailable: "This instance's identity key is unavailable, so nothing can be signed.",
  destination_not_reachable: "The destination could not be reached from this instance.",
};

/** Thrown in place of a request that was refused. Nothing was signed or sent. */
export class SignedRequestRefusedError extends Error {
  readonly reason: SignedRequestRefusalReason;
  constructor(reason: SignedRequestRefusalReason) {
    super(`signed_request_refused: ${reason}: ${SIGNED_REQUEST_REFUSAL_MESSAGES[reason]}`);
    this.name = "SignedRequestRefusedError";
    this.reason = reason;
  }
}

export type SignedRequestTarget = {
  destinationId: string;
  destination: SignedRequestDestinationConfig;
  origin: string;
  profile: HttpSignatureProfile;
  /** The request URL exactly as it is signed and sent. */
  url: URL;
};

export type SignedRequestResolution =
  | { ok: true; target: SignedRequestTarget }
  | { ok: false; reason: SignedRequestRefusalReason };

/** The configured destinations, read through the config's OWN fields only, never an inherited one. */
export function listSignedRequestDestinations(
  config: PlayerOneConfig | undefined,
): Record<string, SignedRequestDestinationConfig> {
  const destinations = ownField(ownField(config, "signedRequests"), "destinations");
  return destinations !== null && typeof destinations === "object" && !Array.isArray(destinations)
    ? (destinations as Record<string, SignedRequestDestinationConfig>)
    : {};
}

export function resolveSignedRequestTarget(params: {
  config: PlayerOneConfig | undefined;
  destinationId: string;
  url: string;
}): SignedRequestResolution {
  const destinations = listSignedRequestDestinations(params.config);
  const destination = Object.hasOwn(destinations, params.destinationId)
    ? destinations[params.destinationId]
    : undefined;
  if (!destination) {
    return { ok: false, reason: "unknown_destination" };
  }
  if (destination.enabled !== true) {
    return { ok: false, reason: "destination_disabled" };
  }
  const profile = signedRequestProfile(destination.profile);
  if (!profile) {
    return { ok: false, reason: "unknown_profile" };
  }
  const origin = normalizeDestinationOrigin(destination.origin);
  let url: URL;
  try {
    url = new URL(params.url);
  } catch {
    return { ok: false, reason: "invalid_request" };
  }
  if (!origin || url.origin !== origin || url.username || url.password) {
    return { ok: false, reason: "wrong_origin" };
  }
  if (url.hash) {
    return { ok: false, reason: "invalid_request" };
  }
  if (!requestPathAllowed(url.pathname, destination.pathPrefixes ?? [])) {
    return { ok: false, reason: "path_not_allowed" };
  }
  return { ok: true, target: { destinationId: params.destinationId, destination, origin, profile, url } };
}
