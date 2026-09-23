/**
 * The A2A operator RPCs.
 *
 * The keys are literals rather than references into `a2a/contract.ts`, because
 * a computed key defeats the handler map's index signature and every parameter
 * in the file loses its type. `a2a.contract-parity.test.ts` compares the two
 * sets instead, so the contract stays the single source and the drift the
 * literals could cause is what goes red.
 *
 * Every one of these is driven by a PERSON at the connections page. The one
 * that ENTERS a pairing code -- `a2a.pair.approve` -- is refused to anything
 * else, and that refusal is not the scope check: a tool
 * runs on its session's authority and a session an operator drove carries
 * operator scopes, so scope alone cannot tell a person from a model. What tells
 * them apart is the caller kind, and a gateway connection is a person by
 * construction while the management tool passes `{ kind: "agent" }`.
 *
 * The handlers are thin on purpose. Every decision lives in `../../a2a/pairing`
 * so the tool, these RPCs and section 02's route reach one implementation; what
 * is here is parameter validation, the scope the connection holds, and the
 * projection into the wire rows the contract promised.
 */

import {
  A2A_CONNECTIONS_PAGE_LABEL,
  a2aConnectionsTabName,
  isHumanOnlyA2aRpcMethod,
  type A2aImportUnavailableReason,
} from "../../a2a/contract.js";
import { resolveA2aExpectedOrigin } from "../../a2a/http/request-url.js";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import {
  createA2aChatInvite,
  listA2aChatInvitesForCaller,
  revokeA2aChatInviteForCaller,
} from "../../a2a/invites/invites.js";
import { joinA2aChat } from "../../a2a/invites/join.js";
import { isA2aOpenEligible } from "../../a2a/open/eligibility.js";
import { confirmOpenPublication, createOpenPublication } from "../../a2a/open/lifecycle.js";
import {
  closeOpenPublication,
  resumeOpenPublication,
  rotateOpenPublicationToken,
  suspendOpenPublication,
  updateOpenPublicationSettings,
} from "../../a2a/open/manage.js";
import { flushA2aOpenRefusalTally } from "../../a2a/open/refusal-tally.js";
import { listA2aOpenPublications } from "../../a2a/open/store.js";
import { isA2aOpenGranteePeerId, type A2aOpenPublication, type A2aOpenSettingsPatch } from "../../a2a/open/types.js";
import { A2A_PAIRING_CODE_MAX_ATTEMPTS } from "../../a2a/pairing-code.js";
import type { A2aPairingCaller } from "../../a2a/pairing/authz.js";
import { approveIncomingPairingRequest, rejectIncomingPairingRequest } from "../../a2a/pairing/incoming.js";
import {
  claimOutgoingPairingRequest,
  pollOutgoingPairingRequest,
  readOutgoingPairingCode,
  startOutgoingPairingRequest,
} from "../../a2a/pairing/outgoing.js";
import { a2aProtocolUrl, a2aShareUrl, createHttpA2aPeerPairingTransport } from "../../a2a/pairing/peer-client.js";
import { listA2aPublications, publishLocalAgent, unpublishLocalAgent } from "../../a2a/pairing/publish.js";
import { removeImportedAgent } from "../../a2a/pairing/remove-imported.js";
import { renameA2aPeerForCaller } from "../../a2a/pairing/rename-peer.js";
import { revokeA2aGrantForCaller } from "../../a2a/pairing/revoke.js";
import { findA2aSharedAvatarPath } from "../../a2a/profile/avatar-store.js";
import { previewA2aShareLink, refreshImportedA2aProfile } from "../../a2a/profile/service.js";
import { resolveImportedA2aTarget } from "../../a2a/service.js";
import { getA2aGrant, listA2aGrants, listA2aImportedAgents } from "../../a2a/store/grants.js";
import { listA2aPairingRequests } from "../../a2a/store/pairing-requests.js";
import { deriveA2aPeerKeyId, getA2aPeer, getSelfA2aPeer, listA2aPeers } from "../../a2a/store/peers.js";
import { getA2aPublishedAgent } from "../../a2a/store/publications.js";
import type { A2aGrant, A2aPairingRequest, A2aPeer, A2aPublishedAgent } from "../../a2a/store/types.js";
import { GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

/**
 * The connection is a PERSON.
 *
 * Every caller of these handlers is an authenticated gateway connection, which
 * is what the operator UI is. The management tool never arrives here; it calls
 * the same pairing functions directly with `{ kind: "agent" }`, which is what
 * makes entering a code impossible for it.
 */
function callerFor(
  client: { connect?: { role?: string; scopes?: readonly string[] } } | null | undefined,
): A2aPairingCaller {
  return {
    kind: "human",
    role: client?.connect?.role ?? "operator",
    scopes: Array.isArray(client?.connect?.scopes) ? [...client.connect.scopes] : [],
  };
}

function peerRow(peer: A2aPeer) {
  return {
    peerId: peer.peerId,
    keyId: peer.keyId,
    ...(peer.label ? { label: peer.label } : {}),
    isSelf: peer.isSelf,
    createdAtMs: peer.createdAtMs,
  };
}

/**
 * One publication, with the two addresses it has and the profile on its card.
 *
 * THE LINK AND THE ENDPOINT ARE TWO THINGS NOW. `shareUrl` is what an operator
 * sends somebody: a token, unguessable, and the only address on this row that
 * belongs in a message to another person. `cardUrl` is the A2A protocol
 * endpoint that JSON-RPC goes to once there is a grant. They were one field
 * until the share link stopped naming the agent, and keeping them one would
 * have meant either handing out an enumerable address or posting RPC at a card.
 *
 * The share URL is DERIVED rather than stored, from the configured origin and
 * the token on the row, because a stored copy goes stale the day an operator
 * changes the origin -- and it is derived at all because `a2a.publish` returned
 * it ONCE and an operator who reloaded the page had lost it, which the live
 * browser run found. Only for OURS: a peer's link is theirs to give out.
 *
 * `avatarPath` is a path on THIS instance for a picture this instance imported
 * and keeps. Only for a peer's publication, and never an absolute URL.
 */
function publicationRow(publication: A2aPublishedAgent, selfPeerId: string | undefined) {
  const isLocal = publication.hostPeerId === selfPeerId;
  const origin = isLocal ? resolveA2aExpectedOrigin() : null;
  const shareUrl =
    origin && publication.shareToken ? a2aShareUrl({ origin, shareToken: publication.shareToken }) : undefined;
  // For a PEER'S publication the endpoint was recorded when our person pasted
  // the link; for one of OURS nothing stores it, and it is derived from the
  // same resolver -- a protocol endpoint is a function of the configured origin
  // and the agent id, and a stored copy would go stale the day an operator
  // changed the origin.
  const cardUrl =
    publication.cardUrl ?? (origin ? a2aProtocolUrl({ origin, hostAgentId: publication.hostAgentId }) : undefined);
  const avatarPath = isLocal ? undefined : importedAvatarPathFor(publication);
  return {
    publicationId: publication.publicationId,
    hostPeerId: publication.hostPeerId,
    hostAgentId: publication.hostAgentId,
    isLocal,
    ...(publication.displayName ? { displayName: publication.displayName } : {}),
    ...(publication.description ? { description: publication.description } : {}),
    ...(publication.projectId ? { projectId: publication.projectId } : {}),
    ...(cardUrl ? { cardUrl } : {}),
    ...(shareUrl ? { shareUrl } : {}),
    ...(avatarPath ? { avatarPath } : {}),
    createdAtMs: publication.createdAtMs,
  };
}

/**
 * The local picture for a peer's publication, through its imported roster row.
 *
 * Keyed on the LOCAL agent id, which is where the importer stored it, so this
 * walks grant -> registration rather than guessing a key from the publication.
 * Absent until there is an import, which is correct: before a pairing the
 * picture belongs to a preview and the preview's own result carries its path.
 */
function importedAvatarPathFor(publication: A2aPublishedAgent): string | undefined {
  for (const imported of listA2aImportedAgents()) {
    const grant = getA2aGrant(imported.grantId);
    if (grant?.publicationId !== publication.publicationId) {
      continue;
    }
    const path = findA2aSharedAvatarPath(imported.localAgentId);
    if (path) {
      return path;
    }
  }
  return undefined;
}

/**
 * One grant, with WHAT KIND of grantee it names.
 *
 * `granteePeerId` is returned verbatim, and since open publications it can be
 * the reserved literal `@open`, which is not a peer id and resolves to no peer
 * row. A page given only the string renders it in a peer column; `granteeKind`
 * is the one extra fact that lets it render the truth instead, and it is
 * derived here rather than by every reader pattern-matching a literal.
 */
function grantRow(grant: A2aGrant) {
  return {
    grantId: grant.grantId,
    direction: grant.direction,
    granteePeerId: grant.granteePeerId,
    granteeKind: isA2aOpenGranteePeerId(grant.granteePeerId) ? ("open" as const) : ("peer" as const),
    publicationId: grant.publicationId,
    state: grant.state,
    ...(grant.approvedAtMs === undefined ? {} : { approvedAtMs: grant.approvedAtMs }),
    ...(grant.revokedAtMs === undefined ? {} : { revokedAtMs: grant.revokedAtMs }),
    createdAtMs: grant.createdAtMs,
    ...(grant.returnOrigin ? { returnOrigin: grant.returnOrigin } : {}),
  };
}

/** One roster row, whether or not the chain behind it still resolves. */
type ImportedRow = {
  localAgentId: string;
  grantId: string;
  peerId: string;
  publicationId: string;
  dispatchable: boolean;
  reason?: A2aImportUnavailableReason;
  createdAtMs: number;
};

/**
 * A pending request WITHOUT its secret. `holdsCode` says which side we are.
 *
 * A request WE made names no publication and no peer: neither row exists until
 * the owner's proof verifies (`a2a/pairing/outgoing.ts`). What the page can say
 * about it is where the pasted link led and which key answered there, and both
 * are marked as what was ASKED, never as a peer this instance knows. The agent
 * id the other side named stays off the row: a share link deliberately names no
 * agent, and it is their private word until they have approved us. The share
 * token stays off it too; nothing here needs it.
 */
function requestRow(request: A2aPairingRequest) {
  return {
    requestId: request.requestId,
    direction: request.direction,
    granteePeerId: request.granteePeerId,
    publicationId: request.publicationId,
    ...(request.claimed
      ? { askedOrigin: request.claimed.origin, askedKeyId: claimedKeyId(request.claimed.peerPublicKey) }
      : {}),
    attempts: request.attempts,
    maxAttempts: A2A_PAIRING_CODE_MAX_ATTEMPTS,
    createdAtMs: request.createdAtMs,
    expiresAtMs: request.expiresAtMs,
    holdsCode: request.holdsCode,
    // What the approving person is agreeing to beyond the access itself. It
    // came from a signed request body and it is a public URL, so there is
    // nothing here to withhold.
    ...(request.returnOrigin ? { returnOrigin: request.returnOrigin } : {}),
  };
}

/** The id of a key a link's installation claimed, or empty when it will not parse. */
function claimedKeyId(publicKey: string): string {
  try {
    return deriveA2aPeerKeyId(publicKey);
  } catch {
    return "";
  }
}

/**
 * A refusal a page can branch on.
 *
 * The token goes in `details.reason` as well as into the message, because
 * `error.code` is INVALID_REQUEST for all of these and a page cannot branch on
 * a sentence: the Connections lane was reduced to slicing tokens out of
 * `error.message`. The message keeps the same shape for a log and for a CLI
 * caller, and the detail, which may be the other instance's own words, travels
 * separately as well.
 */
function refuse(respond: RespondFn, reason: string, detail?: string): void {
  respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, detail ? `${reason}: ${detail}` : reason, {
      details: { reason, ...(detail ? { detail } : {}) },
    }),
  );
}

/**
 * A parameter the caller got wrong, which is a programming error and not an
 * operator refusal, so it carries no reason token to branch on.
 */
function invalid(respond: RespondFn, message: string): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
}

function stringParam(params: unknown, key: string): string | null {
  const value = (params as Record<string, unknown> | undefined)?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * The signing transport, or null when this instance cannot read its own key.
 *
 * IT TAKES THE CLIENT, because the outbound guard needs to know whether a
 * PERSON is on the other end of this connection: that is what decides whether a
 * literal loopback or private address may be reached at all, and it is the one
 * fact this layer holds and the pairing module does not. `personDrivenConnection`
 * is the same answer the person-only methods are gated on, and an absent client
 * mode is not a person -- a caller that declines to say is exactly the caller
 * this opening is not for.
 */
function peerTransport(client: Parameters<typeof personDrivenConnection>[0]) {
  const identity = loadA2aInstanceIdentity();
  return identity.ok
    ? createHttpA2aPeerPairingTransport({
        identity: identity.identity,
        personApprovedOrigin: personDrivenConnection(client),
      })
    : null;
}

/**
 * One open publication, as the page sees it.
 *
 * NO TOKEN AND NO HASH: `hasLink` is the whole of what a page needs, and the
 * address exists in exactly two responses, the confirm and the rotate.
 *
 * `eligible` is resolved on every read rather than stored, because an operator
 * can take an agent out of the jail at any moment and a column would record a
 * fact that stopped being true with nothing to tell the row.
 */
function openRow(open: A2aOpenPublication) {
  const publication = getA2aPublishedAgent(open.publicationId);
  if (!publication) {
    return null;
  }
  return {
    publicationId: open.publicationId,
    hostAgentId: publication.hostAgentId,
    state: open.state,
    hasLink: !!open.tokenHash,
    ...(open.grantId ? { grantId: open.grantId } : {}),
    caps: open.caps,
    counters: {
      conversations: open.counters.conversations,
      turnsUsed: open.counters.turnsUsed,
      refusals: open.counters.refusals,
      ...(open.counters.lastRefusalReason ? { lastRefusalReason: open.counters.lastRefusalReason } : {}),
      ...(open.counters.lastRefusalAtMs === undefined ? {} : { lastRefusalAtMs: open.counters.lastRefusalAtMs }),
    },
    originAllowlist: open.originAllowlist,
    // Three states, not two: a list that will not read is not an empty one, and
    // admission refuses outright rather than widening to any origin.
    originAllowlistUnreadable: open.originAllowlistUnreadable,
    ...(open.visitorNotice ? { visitorNotice: open.visitorNotice } : {}),
    restoreWithheldTools: open.restoreWithheldTools,
    ...(open.suspensionReason ? { suspensionReason: open.suspensionReason } : {}),
    ...(open.suspendedAtMs === undefined ? {} : { suspendedAtMs: open.suspendedAtMs }),
    ...(open.allowanceWindowStartedAtMs === undefined
      ? {}
      : { allowanceWindowStartedAtMs: open.allowanceWindowStartedAtMs }),
    ...(open.openedAtMs === undefined ? {} : { openedAtMs: open.openedAtMs }),
    eligible: isA2aOpenEligible(publication.hostAgentId),
    createdAtMs: open.createdAtMs,
    updatedAtMs: open.updatedAtMs,
  };
}

/** The settings patch, taken off the wire without trusting any of it. */
function settingsParam(params: unknown): A2aOpenSettingsPatch | undefined {
  const value = (params as { settings?: unknown } | undefined)?.settings;
  return value && typeof value === "object" ? (value as A2aOpenSettingsPatch) : undefined;
}

const a2aHandlersUngated: GatewayRequestHandlers = {
  "a2a.publish": async ({ params, respond, client }) => {
    const agentId = stringParam(params, "agentId");
    if (!agentId) {
      invalid(respond, "invalid a2a.publish params: agentId is required");
      return;
    }
    const projectId = (params as { projectId?: unknown } | undefined)?.projectId;
    // The profile fields are read as PRESENT-OR-ABSENT rather than through
    // `stringParam`, because the empty string is a real instruction here: it is
    // how an operator clears a description they wrote, and `stringParam` would
    // read it as "not supplied" and silently keep it.
    const profile = params as { displayName?: unknown; description?: unknown; newLink?: unknown } | undefined;
    const result = await publishLocalAgent({
      agentId,
      ...(typeof profile?.displayName === "string" ? { displayName: profile.displayName } : {}),
      ...(typeof profile?.description === "string" ? { description: profile.description } : {}),
      ...(profile?.newLink === true ? { newLink: true } : {}),
      // Present-but-null clears it back to the default; absent leaves it.
      ...(projectId === undefined ? {} : { projectId: typeof projectId === "string" ? projectId : null }),
      origin: resolveA2aExpectedOrigin(),
      caller: callerFor(client),
    });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    const self = getSelfA2aPeer();
    respond(
      true,
      { publication: publicationRow(result.publication, self?.peerId), shareUrl: result.shareUrl },
      undefined,
    );
  },

  "a2a.unpublish": async ({ params, respond, client }) => {
    const publicationId = stringParam(params, "publicationId");
    if (!publicationId) {
      invalid(respond, "invalid a2a.unpublish params: publicationId is required");
      return;
    }
    const result = await unpublishLocalAgent({ publicationId, caller: callerFor(client) });
    if (!result.ok) {
      refuse(respond, result.reason);
      return;
    }
    respond(true, { publicationId: result.publicationId, revokedGrants: result.revokedGrants }, undefined);
  },

  /**
   * The card behind a link somebody pasted, fetched by THIS runtime.
   *
   * Never by the browser: a page that fetched it would be the operator's own
   * machine calling a stranger's host the moment they pasted a link. The
   * runtime fetches through the outbound destination guard, sanitises, keeps
   * the picture locally and hands back a same-origin path.
   *
   * It grants nothing and discloses nothing, so it is ordinary management: no
   * person-only gate, and an agent preparing a connection may call it.
   */
  "a2a.share.preview": async ({ params, respond, client }) => {
    const url = stringParam(params, "url");
    if (!url) {
      invalid(respond, "invalid a2a.share.preview params: url is required");
      return;
    }
    const result = await previewA2aShareLink({
      url,
      // A loopback link previews for the person at the page and for nothing
      // else. The same answer the pairing transport is given, from the same
      // function, so the preview and the request that follows it cannot
      // disagree about who is asking.
      personApprovedOrigin: personDrivenConnection(client),
    });
    if (!result.ok) {
      refuse(respond, result.reason);
      return;
    }
    // The link as the runtime PARSED it, so the page asks with the same one it
    // previewed rather than with whatever whitespace or suffix was pasted.
    respond(true, { card: result.card, url: a2aShareUrl(result.target) }, undefined);
  },

  "a2a.publication.list": ({ respond }) => {
    const self = getSelfA2aPeer();
    respond(true, { publications: listA2aPublications().map((row) => publicationRow(row, self?.peerId)) }, undefined);
  },

  "a2a.pair.request": async ({ params, respond, client }) => {
    const url = stringParam(params, "url");
    if (!url) {
      invalid(respond, "invalid a2a.pair.request params: url is required");
      return;
    }
    const transport = peerTransport(client);
    if (!transport) {
      refuse(respond, "identity_unavailable");
      return;
    }
    const result = await startOutgoingPairingRequest({
      url,
      ...(stringParam(params, "label") ? { label: stringParam(params, "label")! } : {}),
      caller: callerFor(client),
      transport,
    });
    if (!result.ok) {
      // SAY WHAT TO DO NEXT, for the one refusal whose cause is this
      // connection rather than the address. The private-network opening
      // follows the same client modes the human-only methods are gated on, so
      // an operator pairing two instances over loopback from the CLI is
      // refused here and would otherwise read a bare token and guess.
      refuse(
        respond,
        result.reason,
        result.reason === "destination_not_allowed"
          ? `that address is on this machine's own network, and only the ${A2A_CONNECTIONS_PAGE_LABEL} page may pair over one: open it there and paste the link`
          : result.detail,
      );
      return;
    }
    // The request and nothing else. There is no peer and no publication to
    // send: nothing the other side said about itself is a row here until its
    // proof verifies. `cardUrl` is where the pasted link led, as an origin.
    respond(true, { request: requestRow(result.request), cardUrl: result.request.claimed?.origin ?? url }, undefined);
  },

  // The code for a request THIS instance made, for the page. The tool reads it
  // through the same owner (`readOutgoingPairingCode`), never through here.
  "a2a.pair.code": ({ params, respond, client }) => {
    const requestId = stringParam(params, "requestId");
    if (!requestId) {
      invalid(respond, "invalid a2a.pair.code params: requestId is required");
      return;
    }
    const result = readOutgoingPairingCode({ requestId, caller: callerFor(client) });
    if (!result.ok) {
      refuse(respond, result.reason);
      return;
    }
    respond(true, { requestId: result.requestId, code: result.code, expiresAtMs: result.expiresAtMs }, undefined);
  },

  /**
   * The peer's answer, reported. NOTHING IS IMPORTED HERE.
   *
   * Management, so the page can run it on a beat while a code is on screen.
   * `approved` means "they entered the code, and their installation PROVED it
   * holds it": an unproved `approved` is refused inside, as `peer_unproven`,
   * and never reaches this answer. The import itself is `a2a.pair.claim`, which
   * the page calls on the same beat.
   */
  "a2a.pair.poll": async ({ params, respond, client }) => {
    const requestId = stringParam(params, "requestId");
    if (!requestId) {
      invalid(respond, "invalid a2a.pair.poll params: requestId is required");
      return;
    }
    const transport = peerTransport(client);
    if (!transport) {
      refuse(respond, "identity_unavailable");
      return;
    }
    const result = await pollOutgoingPairingRequest({ requestId, caller: callerFor(client), transport });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    respond(true, { state: result.state }, undefined);
  },

  // Finishing the import. Management since the ruling of 2026-09-21: the page
  // (on its poll's beat), a person's press and the tool all finish an import
  // through the same owner (`claimOutgoingPairingRequest`), and under pairing
  // wire 4 it no longer matters which: nothing is imported without the owner's
  // verified proof. `a2a/contract.ts` records the history.
  "a2a.pair.claim": async ({ params, respond, client }) => {
    const requestId = stringParam(params, "requestId");
    if (!requestId) {
      invalid(respond, "invalid a2a.pair.claim params: requestId is required");
      return;
    }
    const transport = peerTransport(client);
    if (!transport) {
      refuse(respond, "identity_unavailable");
      return;
    }
    // The project the person is in, so the agent lands where they imported it.
    // Checked by the claim exactly as a publish checks one; absent files it in
    // the default project, as before.
    const projectId = stringParam(params, "projectId");
    const result = await claimOutgoingPairingRequest({
      requestId,
      caller: callerFor(client),
      transport,
      ...(projectId ? { projectId } : {}),
    });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    if (result.state === "pending") {
      respond(true, { state: "pending" }, undefined);
      return;
    }
    const target = resolveImportedA2aTarget(result.imported.localAgentId);
    respond(
      true,
      {
        state: "approved",
        imported: {
          localAgentId: result.imported.localAgentId,
          grantId: result.imported.grantId,
          peerId: result.peer.peerId,
          publicationId: result.publication.publicationId,
          dispatchable: target.ok ? target.target.dispatchable : false,
          ...(target.ok && target.target.reason ? { reason: target.target.reason } : {}),
          createdAtMs: result.imported.createdAtMs,
        },
      },
      undefined,
    );
  },

  "a2a.pair.list": ({ params, respond }) => {
    const direction = stringParam(params, "direction");
    const requests = listA2aPairingRequests(
      direction === "import" || direction === "export" ? { direction } : undefined,
    );
    const self = getSelfA2aPeer();
    respond(
      true,
      {
        requests: requests.map(requestRow),
        peers: listA2aPeers().map(peerRow),
        publications: listA2aPublications().map((row) => publicationRow(row, self?.peerId)),
      },
      undefined,
    );
  },

  "a2a.pair.get": ({ params, respond }) => {
    const requestId = stringParam(params, "requestId");
    const request = requestId ? listA2aPairingRequests().find((row) => row.requestId === requestId) : null;
    if (request?.claimed) {
      // One WE made: no publication and no peer until the owner's proof verifies.
      respond(true, { request: requestRow(request) }, undefined);
      return;
    }
    const publication = request ? getA2aPublishedAgent(request.publicationId) : null;
    const peer = request ? getA2aPeer(request.granteePeerId) : null;
    if (!request || !publication || !peer) {
      refuse(respond, "unknown_request");
      return;
    }
    const self = getSelfA2aPeer();
    respond(
      true,
      { request: requestRow(request), peer: peerRow(peer), publication: publicationRow(publication, self?.peerId) },
      undefined,
    );
  },

  // A PERSON only, and the one place a code is accepted. It is the secret the
  // asking side minted, arriving from this instance's own person and from
  // nowhere else: it is never logged here, and the refusal carries a reason
  // token and no detail.
  "a2a.pair.approve": async ({ params, respond, client }) => {
    const requestId = stringParam(params, "requestId");
    const code = (params as { code?: unknown })?.code;
    if (!requestId || typeof code !== "string") {
      invalid(respond, "invalid a2a.pair.approve params: requestId and code are required");
      return;
    }
    const result = await approveIncomingPairingRequest({ requestId, code, caller: callerFor(client) });
    if (!result.ok) {
      refuse(respond, result.reason);
      return;
    }
    const self = getSelfA2aPeer();
    respond(
      true,
      {
        grant: grantRow(result.grant),
        peer: peerRow(result.peer),
        publication: publicationRow(result.publication, self?.peerId),
      },
      undefined,
    );
  },

  "a2a.pair.reject": async ({ params, respond, client }) => {
    const requestId = stringParam(params, "requestId");
    if (!requestId) {
      invalid(respond, "invalid a2a.pair.reject params: requestId is required");
      return;
    }
    const result = await rejectIncomingPairingRequest({ requestId, caller: callerFor(client) });
    if (!result.ok) {
      refuse(respond, result.reason);
      return;
    }
    respond(true, { requestId }, undefined);
  },

  "a2a.peer.list": ({ respond }) => {
    respond(true, { peers: listA2aPeers().map(peerRow), grants: listA2aGrants().map(grantRow) }, undefined);
  },

  // This instance's own name for a connection. Through the same function the
  // tool's `rename` uses, which carries the management authorisation, the text
  // rule and the refusals of the self row and an unknown peer.
  "a2a.peer.rename": async ({ params, respond, client }) => {
    const peerId = stringParam(params, "peerId");
    const label = (params as { label?: unknown } | undefined)?.label;
    if (!peerId || (label !== null && typeof label !== "string")) {
      invalid(respond, "invalid a2a.peer.rename params: peerId and label (a string, or null to clear) are required");
      return;
    }
    const result = await renameA2aPeerForCaller({ peerId, label, caller: callerFor(client) });
    if (!result.ok) {
      refuse(respond, result.reason);
      return;
    }
    respond(true, { peer: peerRow(result.peer) }, undefined);
  },

  "a2a.grant.revoke": async ({ params, respond, client }) => {
    const grantId = stringParam(params, "grantId");
    if (!grantId) {
      invalid(respond, "invalid a2a.grant.revoke params: grantId is required");
      return;
    }
    // Through the module, like every other mutation in this family: the scope
    // gate above is the gateway's and is skipped for a dispatch with no connect
    // frame, so the authorization that matters is the one inside.
    const result = await revokeA2aGrantForCaller({ grantId, caller: callerFor(client) });
    if (!result.ok) {
      refuse(respond, result.reason);
      return;
    }
    respond(true, { grant: grantRow(result.grant) }, undefined);
  },

  "a2a.imported.list": ({ respond }) => {
    const self = getSelfA2aPeer();
    const imported = listA2aImportedAgents().map((row): ImportedRow => {
      const resolved = resolveImportedA2aTarget(row.localAgentId);
      if (!resolved.ok) {
        // Registered with no usable chain behind it. Shown, never dispatchable:
        // hiding it would lose the row that tells an operator to clean it up,
        // and the reason is what says which part of the chain went.
        return {
          localAgentId: row.localAgentId,
          grantId: row.grantId,
          peerId: "",
          publicationId: "",
          dispatchable: false,
          reason: resolved.reason,
          createdAtMs: row.createdAtMs,
        };
      }
      return {
        localAgentId: row.localAgentId,
        grantId: row.grantId,
        peerId: resolved.target.peer.peerId,
        publicationId: resolved.target.publication.publicationId,
        dispatchable: resolved.target.dispatchable,
        ...(resolved.target.reason ? { reason: resolved.target.reason } : {}),
        createdAtMs: row.createdAtMs,
      };
    });
    respond(
      true,
      {
        imported,
        peers: listA2aPeers().map(peerRow),
        publications: listA2aPublications().map((row) => publicationRow(row, self?.peerId)),
      },
      undefined,
    );
  },

  "a2a.imported.remove": async ({ params, respond, client }) => {
    const localAgentId = stringParam(params, "localAgentId");
    if (!localAgentId) {
      invalid(respond, "invalid a2a.imported.remove params: localAgentId is required");
      return;
    }
    const result = await removeImportedAgent({ localAgentId, caller: callerFor(client) });
    if (!result.ok) {
      refuse(respond, result.reason);
      return;
    }
    respond(true, { localAgentId: result.localAgentId, revokedGrant: result.revokedGrant }, undefined);
  },

  /**
   * Fetch this imported agent's card again, because somebody asked.
   *
   * A thin handler over `refreshImportedA2aProfile`, which owns the guarded
   * fetch, the picture sniff and the local store. Nothing is decided here: the
   * service refuses a local agent, a broken chain and a publication with no
   * share token, and each refusal is passed on in its own words.
   *
   * AN UNREACHABLE PEER IS NOT A REFUSAL. The service answers `ok` with the
   * card it already had and `fetched: false`, and that is what goes back, so a
   * page shows the name the operator approved plus an honest line about right
   * now rather than an error where a card used to be.
   */
  "a2a.imported.refresh": async ({ params, respond }) => {
    const localAgentId = stringParam(params, "localAgentId");
    if (!localAgentId) {
      invalid(respond, "invalid a2a.imported.refresh params: localAgentId is required");
      return;
    }
    const result = await refreshImportedA2aProfile({ localAgentId });
    if (!result.ok) {
      refuse(respond, result.reason);
      return;
    }
    respond(true, { localAgentId, card: result.card }, undefined);
  },

  "a2a.open.create": async ({ params, respond, client }) => {
    const publicationId = stringParam(params, "publicationId");
    if (!publicationId) {
      invalid(respond, "invalid a2a.open.create params: publicationId is required");
      return;
    }
    const raw: Record<string, unknown> = params ?? {};
    // `null` is a real answer for the three business limits and means "no
    // limit", so it is carried through rather than filtered out with the
    // absent case: `typeof x === "number"` alone would silently drop an
    // operator's deliberate "I do not want that one".
    const limit = (key: string): number | null | undefined => {
      const value = raw[key];
      return typeof value === "number" || value === null ? value : undefined;
    };
    const result = await createOpenPublication({
      publicationId,
      proposal: {
        ...(limit("dailyAllowance") !== undefined ? { dailyAllowance: limit("dailyAllowance") } : {}),
        ...(limit("turnsPerConversation") !== undefined ? { turnsPerConversation: limit("turnsPerConversation") } : {}),
        ...(limit("retentionDays") !== undefined ? { retentionDays: limit("retentionDays") } : {}),
        ...(Array.isArray(raw.originAllowlist) ? { originAllowlist: raw.originAllowlist as string[] } : {}),
        ...(typeof raw.visitorNotice === "string" ? { visitorNotice: raw.visitorNotice } : {}),
      },
      origin: resolveA2aExpectedOrigin(),
      caller: callerFor(client),
    });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    // The URL carries the credential and this is one of the two responses that
    // may. It is not stored, not logged, and not recoverable from the row.
    respond(
      true,
      result.opened
        ? { open: openRow(result.open), opened: true, url: result.url }
        : { open: openRow(result.open), opened: false },
      undefined,
    );
  },

  "a2a.open.confirm": async ({ params, respond, client }) => {
    const publicationId = stringParam(params, "publicationId");
    if (!publicationId) {
      invalid(respond, "invalid a2a.open.confirm params: publicationId is required");
      return;
    }
    const expectedUpdatedAtMs = (params as { expectedUpdatedAtMs?: unknown } | undefined)?.expectedUpdatedAtMs;
    if (typeof expectedUpdatedAtMs !== "number") {
      invalid(respond, "invalid a2a.open.confirm params: expectedUpdatedAtMs is required");
      return;
    }
    const result = await confirmOpenPublication({
      publicationId,
      expectedUpdatedAtMs,
      ...(settingsParam(params) ? { settings: settingsParam(params)! } : {}),
      origin: resolveA2aExpectedOrigin(),
      caller: callerFor(client),
    });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    // The URL carries the credential and this is one of the two responses that
    // may. It is not stored, not logged, and not recoverable from the row.
    respond(true, { open: openRow(result.open), url: result.url }, undefined);
  },

  "a2a.open.update": async ({ params, respond, client }) => {
    const publicationId = stringParam(params, "publicationId");
    const settings = settingsParam(params);
    if (!publicationId || !settings) {
      invalid(respond, "invalid a2a.open.update params: publicationId and settings are required");
      return;
    }
    const result = await updateOpenPublicationSettings({ publicationId, settings, caller: callerFor(client) });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    respond(true, { open: openRow(result.open) }, undefined);
  },

  "a2a.open.list": async ({ respond }) => {
    // The refused-caller count is kept in memory so that a refusal never costs a
    // database write (`open/refusal-tally.ts`). It is written HERE, when
    // somebody asks to see it, so the page is true whenever it is looked at and
    // no timer has to run for a number nobody is reading.
    await flushA2aOpenRefusalTally();
    respond(true, { open: listA2aOpenPublications().flatMap((row) => openRow(row) ?? []) }, undefined);
  },

  "a2a.open.suspend": async ({ params, respond, client }) => {
    const publicationId = stringParam(params, "publicationId");
    if (!publicationId) {
      invalid(respond, "invalid a2a.open.suspend params: publicationId is required");
      return;
    }
    const result = await suspendOpenPublication({ publicationId, caller: callerFor(client) });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    respond(true, { open: openRow(result.open) }, undefined);
  },

  "a2a.open.resume": async ({ params, respond, client }) => {
    const publicationId = stringParam(params, "publicationId");
    if (!publicationId) {
      invalid(respond, "invalid a2a.open.resume params: publicationId is required");
      return;
    }
    const result = await resumeOpenPublication({ publicationId, caller: callerFor(client) });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    respond(true, { open: openRow(result.open) }, undefined);
  },

  "a2a.open.rotate": async ({ params, respond, client }) => {
    const publicationId = stringParam(params, "publicationId");
    if (!publicationId) {
      invalid(respond, "invalid a2a.open.rotate params: publicationId is required");
      return;
    }
    const result = await rotateOpenPublicationToken({
      publicationId,
      origin: resolveA2aExpectedOrigin(),
      caller: callerFor(client),
    });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    respond(
      true,
      { open: openRow(result.open), url: result.url, endedConversations: result.endedConversations },
      undefined,
    );
  },

  "a2a.open.close": async ({ params, respond, client }) => {
    const publicationId = stringParam(params, "publicationId");
    if (!publicationId) {
      invalid(respond, "invalid a2a.open.close params: publicationId is required");
      return;
    }
    const result = await closeOpenPublication({ publicationId, caller: callerFor(client) });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    respond(true, { publicationId: result.publicationId, revokedGrant: result.revokedGrant }, undefined);
  },

  // THE TEAM ROOM'S DOOR. The link is in this answer and in no other: the row
  // keeps the token's digest, so it is not stored, not logged and not
  // recoverable. Management, like publishing: whoever uses the link must already
  // hold a live grant for this agent, which a person approved with a code.
  "a2a.chat.invite.create": async ({ params, respond, client }) => {
    const sessionKey = stringParam(params, "sessionKey");
    if (!sessionKey) {
      invalid(respond, "invalid a2a.chat.invite.create params: sessionKey is required");
      return;
    }
    const raw = params as { expiresInDays?: unknown; maxUses?: unknown } | undefined;
    const result = await createA2aChatInvite({
      sessionKey,
      expiresInDays: raw?.expiresInDays,
      maxUses: raw?.maxUses,
      origin: resolveA2aExpectedOrigin(),
      caller: callerFor(client),
    });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    respond(true, { invite: result.invite, url: result.url }, undefined);
  },

  "a2a.chat.invite.list": ({ params, respond, client }) => {
    const sessionKey = stringParam(params, "sessionKey");
    const result = listA2aChatInvitesForCaller({ ...(sessionKey ? { sessionKey } : {}), caller: callerFor(client) });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    respond(true, { invites: result.invites }, undefined);
  },

  "a2a.chat.invite.revoke": async ({ params, respond, client }) => {
    const inviteId = stringParam(params, "inviteId");
    if (!inviteId) {
      invalid(respond, "invalid a2a.chat.invite.revoke params: inviteId is required");
      return;
    }
    const result = await revokeA2aChatInviteForCaller({ inviteId, caller: callerFor(client) });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    respond(true, { invite: result.invite }, undefined);
  },

  // The other end of an invite. A person on the Connections page pastes the
  // link; this opens a NEW direct chat with the imported agent the link names,
  // placed in the host's chat, or says why not and makes nothing. The token
  // travels only over the grant this installation already holds.
  "a2a.chat.join": async ({ params, respond, client }) => {
    const link = stringParam(params, "link");
    if (!link) {
      invalid(respond, "invalid a2a.chat.join params: link is required");
      return;
    }
    const result = await joinA2aChat({
      link,
      caller: callerFor(client),
      from: { kind: "new_direct_chat" },
      provenance: { kind: "external_user", sourceChannel: "webchat" },
    });
    if (!result.ok) {
      refuse(respond, result.reason, result.detail);
      return;
    }
    respond(
      true,
      {
        sessionKey: result.sessionKey,
        importedAgentId: result.importedAgentId,
        ...(result.agentName ? { agentName: result.agentName } : {}),
      },
      undefined,
    );
  },
};

/**
 * The methods only a person may call -- entering a pairing code, and the open
 * confirmation click -- refused to a connection that is not one of the two
 * surfaces a person actually sits in front of.
 *
 * `A2A_HUMAN_ONLY_RPC_METHODS` is stated in the contract "so the tool, the
 * handlers and their tests compare against one list rather than three copies of
 * a judgement", and before this it had ZERO production callers: the tool relied
 * on its action union and the handlers on the pairing functions, so a
 * sixteenth method that touched a code would have been caught by a reviewer and
 * by nothing else. This is the one place that reads the list.
 *
 * AN ALLOW-LIST, AND IT WAS A DENY-LIST, and the deny-list was refusing the
 * wrong party. It named `cli` and `backend` and let everything else through:
 * `node`, `probe`, `test`, `webchat` and -- read as a person on purpose -- an
 * ABSENT mode, so a bespoke WebSocket client with operator scopes and no
 * `client` block reached `a2a.pair.approve`. Worse in the
 * other direction: the control UI declares `mode: "backend"`, so the deny-list
 * turned away the actual Connections page and the two methods were refused to
 * the only caller that should ever have made them. The browser now declares
 * `ui`, which is what it is, and this is the set of modes that ARE a person's
 * page. An absent mode is refused rather than assumed.
 *
 * WHAT IT IS WORTH, EXACTLY, AND IT IS UNCHANGED. `client.mode` is
 * self-declared in the connect frame, so an allow-list raises the bar and is
 * still not a boundary: anything that can already run as the operator can
 * declare `ui`. `easy gateway call` is unvalidated and runs with the CLI's
 * default operator scopes, which include pairing. That is the same statement
 * this house already makes about `device.pair.approve`, and section 01's
 * acceptance line says it: no model-driven surface reaches these, and an agent
 * that can execute shell as the operator IS the operator. The independent
 * reviews traced the paths; this closes the documented ones and the limitation
 * stays written down.
 */
const PERSON_CLIENT_MODES = new Set<string>([GATEWAY_CLIENT_MODES.UI, GATEWAY_CLIENT_MODES.WEBCHAT]);

/**
 * The same set, for the pin that reads the browser's own source.
 *
 * Exported rather than restated, because a parity test that spelled the modes
 * out again would be a third copy of the judgement this file exists to hold.
 */
export const PERSON_CLIENT_MODES_FOR_TESTS: ReadonlySet<string> = PERSON_CLIENT_MODES;

function personDrivenConnection(client: { connect?: { client?: { mode?: string } } } | null | undefined): boolean {
  const mode = client?.connect?.client?.mode;
  // An absent mode is NOT a person. It used to be read as one, for older
  // clients that send none; every client in this repository sends one, and
  // "assume the caller is a human when it declines to say" is the shape of the
  // hole rather than a kindness to it.
  return typeof mode === "string" && PERSON_CLIENT_MODES.has(mode);
}

export const a2aHandlers: GatewayRequestHandlers = Object.fromEntries(
  Object.entries(a2aHandlersUngated).map(([method, handler]) => {
    if (!isHumanOnlyA2aRpcMethod(method)) {
      return [method, handler];
    }
    return [
      method,
      (params: Parameters<typeof handler>[0]) => {
        if (!personDrivenConnection(params.client)) {
          refuse(
            params.respond,
            "human_confirmation_required",
            `entering a pairing code is something the person does under ${a2aConnectionsTabName("requests")}`,
          );
          return undefined;
        }
        return handler(params);
      },
    ];
  }),
) as GatewayRequestHandlers;
