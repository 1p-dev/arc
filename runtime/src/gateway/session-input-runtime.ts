import {
  requestsSessionModelOverride,
  type CancelSessionInputParams,
  type CancelSessionInputResult,
  type DeliverSessionInputParams,
  type DeliverSessionInputResult,
  type EnsureSessionInputTargetParams,
  type EnsureSessionInputTargetResult,
  type SessionInputDeliveryStatusParams,
  type SessionInputDeliveryStatusResult,
  type SessionInputRunAuthority,
} from "../agents/session-input/types.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { ADMIN_SCOPE } from "./method-scopes.js";

type GatewaySessionInputDeliveryTarget = {
  ensureTarget(
    params: EnsureSessionInputTargetParams,
  ): EnsureSessionInputTargetResult | Promise<EnsureSessionInputTargetResult>;
  cancel(params: CancelSessionInputParams): CancelSessionInputResult | Promise<CancelSessionInputResult>;
  deliveryStatus(
    params: SessionInputDeliveryStatusParams,
  ): SessionInputDeliveryStatusResult | Promise<SessionInputDeliveryStatusResult>;
  deliver(params: DeliverSessionInputParams): DeliverSessionInputResult | Promise<DeliverSessionInputResult>;
  deliverWithRunAuthority(
    params: DeliverSessionInputParams,
    runAuthority: SessionInputRunAuthority,
  ): DeliverSessionInputResult | Promise<DeliverSessionInputResult>;
  deliverWithModelOverrideAuthorization(
    params: DeliverSessionInputParams,
  ): DeliverSessionInputResult | Promise<DeliverSessionInputResult>;
};

function isCurrentRequestAdminOperator(): boolean {
  const connect = getPluginRuntimeGatewayRequestScope()?.client?.connect;
  const scopes = connect?.scopes;
  return connect?.role === "operator" && Array.isArray(scopes) && scopes.includes(ADMIN_SCOPE);
}

function canCurrentRequestOverrideModel(): boolean {
  const client = getPluginRuntimeGatewayRequestScope()?.client;
  const scopes = Array.isArray(client?.connect?.scopes) ? client.connect.scopes : [];
  return scopes.includes(ADMIN_SCOPE) || client?.internal?.allowModelOverride === true;
}

function resolveGatewayBoundRunAuthority(params: DeliverSessionInputParams): SessionInputRunAuthority | undefined {
  if (params.input.kind !== "system" || params.input.type !== "connection-setup") {
    return undefined;
  }
  return isCurrentRequestAdminOperator() ? "owner" : undefined;
}

/**
 * Does this delivery claim to come from a peer on another instance?
 *
 * Two claims, one answer, because both are the same claim: the fourth
 * provenance kind says "an authenticated A2A peer said this", and a
 * `remoteAuthor` names the person or agent on the far side that the model and
 * the chat are then told authored it (`sessions/remote-author.ts`).
 */
function claimsRemotePeerAuthorship(params: DeliverSessionInputParams): boolean {
  // A system input carries no provenance at all, so the read is narrowed
  // rather than cast: the field exists on the user arm of the union.
  const provenance = params.input.kind === "user" ? params.input.inputProvenance : undefined;
  return provenance?.kind === "remote_peer" || provenance?.remoteAuthor !== undefined;
}

const REMOTE_PEER_NOT_AUTHORIZED =
  "remote peer attribution is not authorized for this caller.";

/**
 * The A2A ingress's own door onto the durable queue.
 *
 * WHY A SECOND DOOR RATHER THAN A CHECK INSIDE THE FIRST. The `agent` method
 * refuses a `remoteAuthor` from any connection without
 * `allowRemoteAuthorAttribution`, and the only grantor of that permission is a
 * validated durable session-input ROW -- so the real boundary was never the
 * method, it was whoever got to write the row, and the plugin-facing
 * `deliver` above wrote whatever provenance it was handed. Anything in the
 * process could therefore enqueue a peer's name onto a turn, and the dispatch
 * would honour it: text rendered to the model as a named person on a connected
 * instance, and to the UI under that person's name, with no authenticated peer
 * behind it. The review found the gap one call site before a caller existed.
 *
 * So the privileged fact leaves the caller's parameters and becomes the door
 * it came through -- the same shape `deliverWithRunAuthority` already uses for
 * a trusted run authority, and for the same reason: ambient request scope
 * grants nothing, and a boolean in a bag is a boolean somebody passes by
 * accident. `a2a/conversation/ingress.ts` is the one caller, and it derives
 * the author from the grant the signed request arrived on.
 *
 * Bound by `createGatewayBoundSessionInputRuntime`, which the gateway calls
 * once with the constructed queue, so the two doors can never be wired to
 * different queues.
 */
let a2aPeerTarget: GatewaySessionInputDeliveryTarget | null = null;

export async function deliverA2aPeerSessionInput(
  params: DeliverSessionInputParams,
): Promise<DeliverSessionInputResult> {
  if (!a2aPeerTarget) {
    throw new Error("Plugin runtime sessionInput is only available while the gateway is running.");
  }
  return await a2aPeerTarget.deliver(params);
}

/**
 * Binds the public plugin runtime to the durable queue. Authority remains
 * outside caller parameters and is admitted only from the authenticated
 * runtime request that is currently enqueueing a connection setup turn.
 */
export function createGatewayBoundSessionInputRuntime(
  target: GatewaySessionInputDeliveryTarget,
): PluginRuntime["sessionInput"] {
  a2aPeerTarget = target;
  return {
    async ensureTarget(params) {
      if (!isCurrentRequestAdminOperator()) {
        throw new Error("session input target creation is not authorized for this caller.");
      }
      return await target.ensureTarget(params);
    },
    async cancel(params) {
      return await target.cancel(params);
    },
    async deliveryStatus(params) {
      return await target.deliveryStatus(params);
    },
    async deliver(params) {
      // The one fact this door may not carry, refused rather than dropped: a
      // caller that believed it was attributing a message to somebody deserves
      // to be told it was not. `deliverA2aPeerSessionInput` is the door that
      // may, and it is not on the plugin runtime.
      if (claimsRemotePeerAuthorship(params)) {
        throw new Error(REMOTE_PEER_NOT_AUTHORIZED);
      }
      const runAuthority = resolveGatewayBoundRunAuthority(params);
      if (runAuthority) {
        return await target.deliverWithRunAuthority(params, runAuthority);
      }
      if (requestsSessionModelOverride(params.input)) {
        if (!canCurrentRequestOverrideModel()) {
          throw new Error("provider/model overrides are not authorized for this caller.");
        }
        return await target.deliverWithModelOverrideAuthorization(params);
      }
      return await target.deliver(params);
    },
  };
}
