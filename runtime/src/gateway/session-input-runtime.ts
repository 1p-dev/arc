import { a2aHostedCrossing, isA2aHostedSessionKeyShape } from "../a2a/conversation/hosted-turn.js";
import { readAgentJailStatus } from "../agents/policy/local-resource-principal.js";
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
import { isAcpSessionKey, isSubagentSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { isAcpHarnessSessionPeerId, isMcpHarnessPeerId, MCP_HARNESS_CHANNEL } from "../sessions/remote-author.js";
import { deriveSessionChatType } from "../sessions/session-key-utils.js";
import { isShareChatPaused } from "../sharing/chat-paused.js";
import { isSharePeerId } from "../sharing/paths.js";
import { SHARE_INPUT_CHANNEL, SHARE_PEER_ID_PREFIX } from "../sharing/types.js";
import { isDeliverableMessageChannel } from "../utils/message-channel.js";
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
  deliverWithOwnerTurnAuthorization(
    params: DeliverSessionInputParams,
    modelOverrideAuthorized?: true,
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

const REMOTE_PEER_NOT_AUTHORIZED = "remote peer attribution is not authorized for this caller.";

/**
 * Who may come through the attributed-peer door, and what each one's
 * delivery must look like.
 *
 * TWO PRINCIPALS, ONE DOOR. An A2A peer on a connected instance, and a coding
 * harness the operator connected over MCP with an API key
 * (private-repo/1p/plans/easy-mcp/PLAN.md, "Harness messages"). Both are somebody who is
 * not the operator, named by what authenticated them, and everything below
 * the door (the steer, the queue, the `agent` method's attribution gate, the
 * annotator, the chat's card) already treats them alike. What tells them apart
 * is the provenance's `sourceChannel` and the author's peer id, and each
 * principal owns both: a harness's peer id is `mcp:<keyId>` and nothing else
 * is, so the A2A door refuses that namespace and the harness door takes only
 * it. The owner switch keys on exactly that pair
 * (`agents/session-owner-authority.ts`), which is why neither door may carry
 * the other's.
 *
 * The A2A channel is `a2a/conversation/ingress.ts`'s `A2A_INGRESS_SOURCE_CHANNEL`,
 * spelled here because that module imports this one; the door's test pins the
 * two together. An A2A delivery that names no channel is still taken, as it
 * was before the harness door existed; one that names another channel is not.
 */
export type AttributedPeerPrincipal = "a2a" | "mcp" | "share";

const ATTRIBUTED_PEER_PRINCIPALS: Record<
  AttributedPeerPrincipal,
  { sourceChannel: string; channelRequired: boolean; ownsPeerId: (peerId: string) => boolean; refusal: string }
> = {
  a2a: {
    sourceChannel: "a2a",
    channelRequired: false,
    // A share member's peer id is the share door's alone, as a harness's is the MCP door's.
    ownsPeerId: (peerId) => !isMcpHarnessPeerId(peerId) && !peerId.startsWith(SHARE_PEER_ID_PREFIX),
    refusal: "the A2A peer door takes a remote_peer delivery with an attributed peer, and nothing else.",
  },
  // A member of a share (private-repo/1p/plans/shared-documents/ D10): its words and its
  // Always wakes, attributed to `share:<shareId>:<participantId>` on the
  // `share` channel, and an agent, since a share member is always one.
  share: {
    sourceChannel: SHARE_INPUT_CHANNEL,
    channelRequired: true,
    ownsPeerId: isSharePeerId,
    refusal: "the share door takes a remote_peer delivery attributed to a share member, and nothing else.",
  },
  mcp: {
    sourceChannel: MCP_HARNESS_CHANNEL,
    channelRequired: true,
    ownsPeerId: isMcpHarnessPeerId,
    refusal: "the MCP harness door takes a remote_peer delivery attributed to a harness key, and nothing else.",
  },
};

/**
 * The positive check the door's name implies.
 *
 * "Its only caller is A2A's own conversation layer" was a docstring with
 * nothing behind it: this function asserted nothing about what it forwarded,
 * so any future caller in core could have enqueued an ordinary turn through
 * the one door that is allowed to carry a peer's name. That is exactly what
 * F8 was corrected for next door (`gateway/session-input-target.ts`), and the
 * independent re-review of chunk B raised it here (R7).
 *
 * TWO FACTS, because the door exists for both: the provenance kind says an
 * authenticated peer said this, and the `remoteAuthor` names the person or
 * agent on the far side that the model and the chat are then told authored it.
 * A delivery with the kind and no attribution reaches both as the local
 * operator's own words, which is the impersonation `docs/access.md` forbids,
 * so this door refuses it rather than passing it on. `a2a/conversation/ingress.ts`
 * derives the peer id from the grant the signed request arrived on, and an
 * incoming grant always carries its grantee, so the one caller always supplies
 * both; the one chain that can break -- an import grant whose publication row
 * cannot be read, reaching the input arm because that import's registration
 * was also removed -- is refused with a token by the ingress before it gets
 * here, and this is the backstop behind that.
 *
 * AND WHOSE, since there are two principals: the channel and the peer id
 * namespace are the principal's own (`ATTRIBUTED_PEER_PRINCIPALS`), and a
 * harness is always an agent.
 *
 * AND NO ORIGIN BUT A HARNESS SESSION'S. Where a message came from decides
 * what its turn may reach (`sessions/message-origin.ts`), so only a harness
 * session Player One runs may carry one through this door, its peer id naming
 * an ACP session key: the origin of the harness turn its report was sent in
 * (`sendHarnessSessionReport`). A peer on
 * another instance, a share member and an API key's harness state none, and
 * the turn each starts is judged by its door.
 */
/**
 * The fields a peer door's delivery may carry: what its ingress derives from the authenticated principal (kind,
 * channel, tool, the conversation, the author, its exchange's chain). An origin, the scheduled jobs a turn descends
 * from, and whether owner authority was withheld ride only a harness session's report (`HARNESS_REPORT_FIELDS`).
 * Anything else (a driver, an owner's block, a flow, an app, another session) is refused at the door (T-inside-rule,
 * item 13).
 */
const ATTRIBUTED_PEER_FIELDS: ReadonlySet<string> = new Set([
  "kind",
  "sourceChannel",
  "sourceTool",
  "continuationId",
  "remoteAuthor",
  "chain",
]);
const HARNESS_REPORT_FIELDS: ReadonlySet<string> = new Set([
  "origin",
  "scheduledJobs",
  "scheduledJobMakers",
  "ownerAuthorityWithheld",
]);

export function assertAttributedPeerInput(
  input: DeliverSessionInputParams["input"],
  principal: AttributedPeerPrincipal,
): void {
  const spec = ATTRIBUTED_PEER_PRINCIPALS[principal];
  const provenance = input.kind === "user" ? input.inputProvenance : undefined;
  if (provenance) {
    const harnessReport = principal === "mcp" && isAcpHarnessSessionPeerId(provenance.remoteAuthor?.peerId ?? "");
    const record = provenance as Record<string, unknown>;
    const extra = Object.keys(record).filter(
      (key) =>
        record[key] !== undefined &&
        !ATTRIBUTED_PEER_FIELDS.has(key) &&
        !(harnessReport && HARNESS_REPORT_FIELDS.has(key)),
    );
    if (extra.length > 0) {
      throw new Error(spec.refusal);
    }
  }
  const author = provenance?.remoteAuthor;
  const channel = provenance?.sourceChannel;
  const channelMatches = channel === undefined ? !spec.channelRequired : channel === spec.sourceChannel;
  if (
    provenance?.kind !== "remote_peer" ||
    !author?.peerId ||
    !channelMatches ||
    !spec.ownsPeerId(author.peerId) ||
    ((principal === "mcp" || principal === "share") && author.kind !== "agent") ||
    (provenance.origin !== undefined && !(principal === "mcp" && isAcpHarnessSessionPeerId(author.peerId)))
  ) {
    throw new Error(spec.refusal);
  }
}

function assertAttributedPeerDelivery(params: DeliverSessionInputParams, principal: AttributedPeerPrincipal): void {
  assertAttributedPeerInput(params.input, principal);
}

/** The share door's refusal of a turn into a trashed share chat (finding 25); passive rows still land. */
export const SHARE_CHAT_PAUSED = "share_chat_paused";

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
 * accident. `a2a/conversation/ingress.ts` derives the author from the grant
 * the signed request arrived on, and `chat.send` derives a harness's from the
 * API key its request arrived with (`deliverAttributedPeerSessionInput`).
 *
 * Bound by `createGatewayBoundSessionInputRuntime`, which the gateway calls
 * once with the constructed queue, so the two doors can never be wired to
 * different queues. And it carries the positive check its name implies
 * (`assertAttributedPeerDelivery`), because a named door with nothing behind
 * the name is the defect F8 was corrected for one module over.
 */
let attributedPeerTarget: GatewaySessionInputDeliveryTarget | null = null;

/** Does this delivery claim to be the owner writing privately in a hosted chat? */
function claimsHostedOwnerAuthorship(params: DeliverSessionInputParams): boolean {
  return params.input.kind === "user" && params.input.inputProvenance?.localAuthor !== undefined;
}

const HOSTED_OWNER_NOT_AUTHORIZED = "hosted-chat owner attribution is not authorized for this caller.";

const A2A_HOSTED_OWNER_DELIVERY_REQUIRED =
  "the hosted-chat owner door takes a person's own message into a chat another instance opened, and nothing else.";

/**
 * The provenance of the owner's private message in a hosted chat.
 *
 * `external_user`, so it can neither claim nor inherit anything a peer's turn
 * has and mints no sticky owner authority on a session a peer also writes in
 * (`agents/session-owner-authority.ts`), and the block that names the owner.
 * What authority the owner's turn has is the queued row's per-turn stamp
 * (below), never this provenance.
 */
export const A2A_HOSTED_OWNER_PROVENANCE = {
  kind: "external_user",
  sourceChannel: "webchat",
  localAuthor: { kind: "owner" },
} as const;

const A2A_HOSTED_OWNER_CAPTURE_CHAT =
  "the hosted-chat owner door is shut in a chat whose agent's reply crosses to the other side.";

let hostedOwnerDeliver: ((params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>) | null = null;

let hostedOwnerTurnDeliver:
  | ((params: DeliverSessionInputParams, modelOverrideAuthorized?: true) => Promise<DeliverSessionInputResult>)
  | null = null;

/**
 * The owner's own door onto the durable queue, in a chat another instance
 * opened.
 *
 * A THIRD DOOR, FOR THE REASON THERE IS A SECOND. The hosted-chat guard in the
 * `agent` method admits a turn that carries the owner's block, from the queue's
 * own dispatch and from nothing else, so the boundary is whoever gets to WRITE
 * such a row. The plugin-facing `deliver` refuses the block; this door is the
 * one place it may be written, its one caller is `chat.appendMessage`, which a
 * person's own browser reaches with write scope, and it carries the positive
 * check its name implies: a person's message, the owner's provenance exactly,
 * and a key only `a2a/conversation/admission.ts` mints.
 *
 * Everything else about the delivery is the ordinary door's: the same model
 * override rule, the same run authority rule, the same queue.
 *
 * AND THE OWNER'S AUTHORITY, FOR ONE TURN. When the person writes on an
 * owner-bearing connection, the queued message carries the gateway's stamp
 * (`ownerTurnAuthorized`), and the turn it starts is the owner's
 * (`agents/session-owner-authority.ts`, `owner-turn`), so the owner can tell
 * the agent to change something from inside the shared chat. The session is
 * never stamped. A write-scoped caller's message is queued as before, without
 * the stamp.
 */
export async function deliverA2aHostedOwnerSessionInput(
  params: DeliverSessionInputParams,
): Promise<DeliverSessionInputResult> {
  if (!hostedOwnerDeliver) {
    throw new Error("Plugin runtime sessionInput is only available while the gateway is running.");
  }
  const provenance = params.input.kind === "user" ? params.input.inputProvenance : undefined;
  if (
    provenance?.kind !== "external_user" ||
    provenance.localAuthor?.kind !== "owner" ||
    !isA2aHostedSessionKeyShape(params.sessionKey)
  ) {
    throw new Error(A2A_HOSTED_OWNER_DELIVERY_REQUIRED);
  }
  // THE BACKSTOP BEHIND `chat.appendMessage`'s refusal in words. Where a chat
  // still crosses by its agent's reply, the answer to the owner would be read
  // on the other side, so this door does not open there whoever calls it.
  if (a2aHostedCrossing(params.sessionKey) === "capture") {
    throw new Error(A2A_HOSTED_OWNER_CAPTURE_CHAT);
  }
  // An operator connection with `operator.admin`, never `operator.write`: the
  // same test the connection-setup turn's owner authority takes above.
  if (hostedOwnerTurnDeliver && isCurrentRequestAdminOperator()) {
    // The owner-bearing connection may override the model as well, by the
    // ordinary door's own rule.
    return await hostedOwnerTurnDeliver(params, requestsSessionModelOverride(params.input) ? true : undefined);
  }
  return await hostedOwnerDeliver(params);
}

/**
 * The provenance of the owner's nudge into a sandboxed agent's peer channel
 * session (`sandbox_nudge`). Carries `localAuthor: { kind: "owner" }` so the
 * transcript and model see it as an instruction from the owner rather than the
 * peer, with NO `origin` stamp (and never `ownerTurnAuthorized`) so the
 * sandboxed turn stays outside with its jail unchanged.
 */
export const SANDBOX_OWNER_NUDGE_PROVENANCE = {
  kind: "external_user",
  sourceChannel: "webchat",
  localAuthor: { kind: "owner" },
} as const;

const SANDBOX_OWNER_NUDGE_DELIVERY_REQUIRED =
  "the sandbox owner nudge door takes an owner-attributed user message without origin, with explicit channel delivery into a jailed agent's peer session.";

/**
 * The owner-flagged door onto the durable queue for nudging a sandboxed
 * agent's existing peer channel session (`sandbox_nudge`).
 *
 * Unlike `deliverA2aHostedOwnerSessionInput`, this door NEVER calls
 * `deliverWithOwnerTurnAuthorization`: the owner flag gates the caller (any
 * non-sandboxed local agent on an owner-flagged turn via `outside-turn-gate` +
 * the fail-closed in-tool check), while the sandboxed turn stays strictly
 * outside with its fixed `SANDBOX_BUILTINS` tool surface and delivers its
 * single reply on the peer's channel.
 */
export async function deliverSandboxOwnerNudgeSessionInput(
  params: DeliverSessionInputParams,
): Promise<DeliverSessionInputResult> {
  if (!hostedOwnerDeliver) {
    throw new Error("Plugin runtime sessionInput is only available while the gateway is running.");
  }
  const provenance = params.input.kind === "user" ? params.input.inputProvenance : undefined;
  const sessionKey = params.sessionKey.trim().toLowerCase();
  const parsedKey = parseAgentSessionKey(sessionKey);
  const chatType = deriveSessionChatType(sessionKey);
  const delivery = params.delivery;
  if (
    params.input.kind !== "user" ||
    provenance?.kind !== "external_user" ||
    provenance.localAuthor?.kind !== "owner" ||
    provenance.origin !== undefined ||
    !parsedKey ||
    isSubagentSessionKey(sessionKey) ||
    isAcpSessionKey(sessionKey) ||
    isA2aHostedSessionKeyShape(sessionKey) ||
    (chatType !== "direct" && chatType !== "group" && chatType !== "channel") ||
    readAgentJailStatus(parsedKey.agentId, { sessionKey }) !== "jailed" ||
    delivery?.deliver !== true ||
    !delivery.channel ||
    !isDeliverableMessageChannel(delivery.channel) ||
    !delivery.to?.trim()
  ) {
    throw new Error(SANDBOX_OWNER_NUDGE_DELIVERY_REQUIRED);
  }
  return await hostedOwnerDeliver({
    ...params,
    sessionKey,
  });
}

/**
 * The attributed-peer door onto the durable queue, for either principal.
 *
 * `chat.send` calls it for a harness (`principal: "mcp"`), with the author
 * built from the key the request arrived with; the A2A ingress calls it
 * through `deliverA2aPeerSessionInput`. Everything past the positive check is
 * the queue's, exactly as before.
 */
export async function deliverAttributedPeerSessionInput(
  params: DeliverSessionInputParams,
  principal: AttributedPeerPrincipal,
): Promise<DeliverSessionInputResult> {
  if (!attributedPeerTarget) {
    throw new Error("Plugin runtime sessionInput is only available while the gateway is running.");
  }
  assertAttributedPeerDelivery(params, principal);
  if (principal === "share" && isShareChatPaused(params.sessionKey)) {
    throw new Error(SHARE_CHAT_PAUSED);
  }
  return await attributedPeerTarget.deliver(params);
}

export async function deliverA2aPeerSessionInput(
  params: DeliverSessionInputParams,
): Promise<DeliverSessionInputResult> {
  return await deliverAttributedPeerSessionInput(params, "a2a");
}

/**
 * Binds the public plugin runtime to the durable queue. Authority remains
 * outside caller parameters and is admitted only from the authenticated
 * runtime request that is currently enqueueing a connection setup turn.
 */
export function createGatewayBoundSessionInputRuntime(
  target: GatewaySessionInputDeliveryTarget,
): PluginRuntime["sessionInput"] {
  attributedPeerTarget = target;
  /** What every local door does once it has decided the delivery may be made. */
  const deliverBound = async (params: DeliverSessionInputParams): Promise<DeliverSessionInputResult> => {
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
  };
  hostedOwnerDeliver = deliverBound;
  hostedOwnerTurnDeliver = async (params, modelOverrideAuthorized) =>
    await target.deliverWithOwnerTurnAuthorization(params, modelOverrideAuthorized);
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
      // to be told it was not. `deliverAttributedPeerSessionInput` is the door that
      // may, and it is not on the plugin runtime.
      if (claimsRemotePeerAuthorship(params)) {
        throw new Error(REMOTE_PEER_NOT_AUTHORIZED);
      }
      // And the same for the owner's block: `deliverA2aHostedOwnerSessionInput`
      // is the door that may write it, and it is not on the plugin runtime.
      if (claimsHostedOwnerAuthorship(params)) {
        throw new Error(HOSTED_OWNER_NOT_AUTHORIZED);
      }
      return await deliverBound(params);
    },
  };
}
