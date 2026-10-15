/**
 * The five steps two people take to pair two instances, as one call.
 *
 * Extracted from lane `{01}`'s `pairing-journey.e2e.test.ts`, which performs
 * them inline with an assertion after each. That file is the ACCEPTANCE test for
 * section 01 and stays exactly as it is: its assertions are the point of it.
 * This module is for every OTHER test that needs a paired pair before it can
 * begin -- a conversation round trip, a revocation mid-exchange, an attachment
 * -- and would otherwise copy the sequence and drift from it.
 *
 * NOT A SECOND MECHANISM. Every call here is the operator RPC a person's UI
 * makes, in the order a person makes it, against `{07}`'s unmodified fixture.
 * Nothing is stubbed and no shortcut is taken: there is no way to mint a grant
 * that skips the code a person carries across, and this deliberately does not
 * invent one, because a test that paired by writing rows would prove nothing
 * about pairing. Since pairing wire 4 the code is a secret the requester mints
 * and both installations prove they hold; the five calls and their order are
 * the same, so no caller of this module changed.
 *
 * ## It throws; it does not assert
 *
 * A step that does not produce what the next step needs raises an Error naming
 * the step. A shared helper must not fail as an `expect` belonging to whichever
 * test happens to call it -- the reader then sees an assertion they did not
 * write, in a file that is not theirs, about a setup step. What the caller cares
 * about is asserted by the caller, on the ids this returns.
 *
 * ## Who is who
 *
 * `owner` hosts the agent and approves. `requester` pastes the link, hands the
 * code over and claims. They are not symmetrical and the names say so: a
 * reciprocal import is two runs of this with the roles swapped, which is the
 * shape `docs/conversations.md` requires for separate mappings.
 *
 * ## Close the person's client before the instances go
 *
 * Two steps here connect as a PERSON rather than through the fixture's own
 * client, so a caller acquires a socket it did not open and the fixture's
 * `stop()` does not know about it -- `instance.stop()` drains only the clients
 * `connect()` handed out. A socket still open when the gateway dies takes the
 * RST on a `ws` instance that has dropped its error handler, which is an
 * uncaught `read ECONNRESET` with no async stack that ends the whole test
 * process. `stopPeople` is re-exported here so one import covers both halves;
 * call it in `afterAll` before stopping the pair.
 */

import { randomUUID } from "node:crypto";
import { A2A_PAIRING_WIRE_VERSION } from "../../src/a2a/contract.js";
import { normalizeA2aPairingSecret } from "../../src/a2a/pairing-code.js";
import { signA2aRequest } from "../../src/a2a/request-auth.js";
import { publicKeyRawBase64UrlFromPem } from "../../src/infra/device-identity.js";
import { personRpc, stopPersonClient } from "./person-client.js";
import type { PlayerOneInstance } from "./player-one-instance.js";

/**
 * An agent a full boot really registers.
 *
 * `main` is NOT one: `listAgentIds` answers it through the default-id fallback
 * while `agents.list` is still empty, so a readiness check that waits for it is
 * satisfied before provisioning has happened and the publish that follows is
 * refused as `unknown_agent`.
 */
export const PROVISIONED_AGENT_ID = "general";

export type PublishedAgent = {
  publicationId: string;
  /** The owner's local id for the agent it published. */
  hostAgentId: string;
  /** The link a person pastes into the other instance. */
  shareUrl: string;
  /**
   * The unguessable token on that link.
   *
   * On the wire a peer names a publication by this and never by the owner's
   * own agent id, so a helper that makes a signed call needs it.
   */
  shareToken: string;
};

export type PairedAgents = PublishedAgent & {
  /** The requester's pairing request. */
  requestId: string;
  /** The owner's own row for the same pairing; the one `approve` takes. */
  ownerRequestId: string;
  /** The owner's grant, which is what a revocation ends. */
  grantId: string;
  /** The requester's canonical local id for the imported agent. */
  importedAgentId: string;
  /** What the requester's roster says about reaching it right now. */
  dispatchable: boolean;
  /** Why not, when it cannot be reached. */
  reason?: string;
};

type PublishResult = { publication?: { publicationId?: string; hostAgentId?: string }; shareUrl?: string };
type RequestResult = { request?: { requestId?: string } };
type CodeResult = { code?: string };
type PairList = { requests?: Array<{ requestId?: string; direction?: string; publicationId?: string }> };
type ApproveResult = { grant?: { grantId?: string; state?: string; direction?: string } };
type ClaimResult = {
  state?: string;
  imported?: { localAgentId?: string; grantId?: string; dispatchable?: boolean; reason?: string };
};

function require<T>(value: T | undefined | null, step: string, what: string): T {
  if (value === undefined || value === null || value === "") {
    throw new Error(`a2a pairing step "${step}" produced no ${what}`);
  }
  return value;
}

/**
 * Close the person-shaped clients `pairInstances` opened, on both instances.
 *
 * Safe to call when no pairing happened and safe to call twice. It is the other
 * half of this module's contract: see the header.
 */
export async function stopPeople(...instances: PlayerOneInstance[]): Promise<void> {
  await Promise.allSettled(instances.map(async (instance) => await stopPersonClient(instance)));
}

/** The owner publishes one of its agents and gets the link back. */
export async function publishAgent(params: {
  owner: PlayerOneInstance;
  agentId?: string;
  displayName?: string;
}): Promise<PublishedAgent> {
  const agentId = params.agentId ?? PROVISIONED_AGENT_ID;
  const published = await params.owner.rpc<PublishResult>("a2a.publish", {
    agentId,
    displayName: params.displayName ?? `${params.owner.name} ${agentId}`,
  });
  return {
    publicationId: require(published.publication?.publicationId, "publish", "publicationId"),
    hostAgentId: require(published.publication?.hostAgentId, "publish", "hostAgentId"),
    shareUrl: require(published.shareUrl, "publish", "shareUrl"),
    shareToken: require(require(published.shareUrl, "publish", "shareUrl").split(
      "/__a2a__/share/",
    )[1], "publish", "share token on the link"),
  };
}

/**
 * The requester pastes the link. This is a request, never an approval.
 *
 * AS THE PERSON, and that is not decoration. The outbound guard reaches a
 * LITERAL loopback or private address only for a connection a person is
 * driving, which is what these two instances are -- they pair over
 * `http://127.0.0.1:<port>`, and a paste is something somebody does at the
 * Connections page. Driven from the fixture's `mode: "cli"` client instead, the
 * pairing is correctly refused as `destination_not_allowed`, because a caller
 * that declares itself automation is the caller that opening is not for.
 */
export async function requestPairing(params: {
  requester: PlayerOneInstance;
  shareUrl: string;
  label?: string;
}): Promise<string> {
  const requested = await personRpc<RequestResult>(params.requester, "a2a.pair.request", {
    url: params.shareUrl,
    label: params.label ?? "peer",
  });
  return require(requested.request?.requestId, "request", "requestId");
}

/**
 * The requester's person copies the code, to send to the owner's person.
 *
 * Under pairing wire 4 it is a secret the REQUESTER minted, and it exists on
 * the requester's row alone: the owner holds only the requester's proof of it,
 * which is what makes entering it on the owner's side mean anything. The name
 * and the signature are wire 3's and are kept, because every paired scenario
 * calls this.
 */
export async function readPairingCode(params: { requester: PlayerOneInstance; requestId: string }): Promise<string> {
  // AS THE PERSON. `a2a.pair.code` and `a2a.pair.approve` are refused to a
  // connection that declares an automation client mode, and {07}'s operator
  // client is cli-mode by construction; `person-client.ts` is the one that says
  // it is a browser. Added by {01} with the gate, so this helper keeps working.
  const result = await personRpc<CodeResult>(params.requester, "a2a.pair.code", { requestId: params.requestId });
  const code = require(result.code, "code", "code");
  // The ONE decoder: a code it cannot read is not a code the owner could enter.
  require(normalizeA2aPairingSecret(code), "code", "readable code");
  return code;
}

/**
 * Find the owner's own row for this pairing.
 *
 * The two sides hold DIFFERENT request ids for one pairing, and `approve` takes
 * the owner's. Matched on the publication rather than on being the only pending
 * row, so a suite that pairs twice does not approve the wrong one.
 */
export async function findOwnerPairingRequest(params: {
  owner: PlayerOneInstance;
  publicationId: string;
}): Promise<string> {
  const pending = await params.owner.rpc<PairList>("a2a.pair.list", { direction: "export" });
  const row = (pending.requests ?? []).find(
    (request) => request.direction === "export" && request.publicationId === params.publicationId,
  );
  return require(row?.requestId, "owner request", `pending export request for ${params.publicationId}`);
}

/** The owner's person types the code in. */
export async function approvePairing(params: {
  owner: PlayerOneInstance;
  ownerRequestId: string;
  code: string;
}): Promise<string> {
  const approved = await personRpc<ApproveResult>(params.owner, "a2a.pair.approve", {
    requestId: params.ownerRequestId,
    code: params.code,
  });
  if (approved.grant?.state !== "active") {
    throw new Error(`a2a pairing step "approve" left the grant ${String(approved.grant?.state)}`);
  }
  return require(approved.grant?.grantId, "approve", "grantId");
}

/**
 * The requester's person claims, and gets a roster row.
 *
 * The claim CONSUMES the request, so calling this twice is refused with
 * `unknown_request` and produces no second roster row.
 *
 * AS THE PERSON, because that is who these scenarios stand in for. Who claims
 * no longer matters to safety: under pairing wire 4 the claim imports nothing
 * until the owner has PROVED it holds the requester's secret, so a person, the
 * page on its poll's beat and an agent all finish the same import or none of
 * them does (`src/a2a/pairing/outgoing.ts`). The person client also reaches a
 * loopback peer, which the fixture's cli-mode client is refused.
 */
export async function claimPairing(params: {
  requester: PlayerOneInstance;
  requestId: string;
}): Promise<{ importedAgentId: string; dispatchable: boolean; reason?: string }> {
  const claimed = await personRpc<ClaimResult>(params.requester, "a2a.pair.claim", { requestId: params.requestId });
  if (claimed.state !== "approved") {
    throw new Error(`a2a pairing step "claim" answered ${String(claimed.state)}, not approved`);
  }
  return {
    importedAgentId: require(claimed.imported?.localAgentId, "claim", "localAgentId"),
    dispatchable: Boolean(claimed.imported?.dispatchable),
    ...(claimed.imported?.reason ? { reason: claimed.imported.reason } : {}),
  };
}

/**
 * Publish, request, read the code, approve, claim -- and hand back both sides'
 * ids, because a scenario needs the owner's grant and the requester's local
 * agent id and they live on different machines.
 */
export async function pairInstances(params: {
  owner: PlayerOneInstance;
  requester: PlayerOneInstance;
  agentId?: string;
  displayName?: string;
  label?: string;
}): Promise<PairedAgents> {
  // Reading the code out and typing it in open a person's client on each side.
  // Finish with `stopPeople(owner, requester)` before stopping the instances,
  // for the reason in the header.
  const published = await publishAgent({
    owner: params.owner,
    agentId: params.agentId,
    displayName: params.displayName,
  });
  const requestId = await requestPairing({
    requester: params.requester,
    shareUrl: published.shareUrl,
    label: params.label,
  });
  const code = await readPairingCode({ requester: params.requester, requestId });
  const ownerRequestId = await findOwnerPairingRequest({
    owner: params.owner,
    publicationId: published.publicationId,
  });
  const grantId = await approvePairing({ owner: params.owner, ownerRequestId, code });
  const claimed = await claimPairing({ requester: params.requester, requestId });
  return { ...published, requestId, ownerRequestId, grantId, ...claimed };
}

/**
 * The signed status call a peer makes, built from the requester's OWN identity
 * file rather than through its RPC, so the answer is about the owner's route and
 * not about the requester's client.
 *
 * It is the cheapest thing that proves a grant is or is not live from outside,
 * which is what makes it a revocation's control as well as its assertion.
 */
export async function signedPairingStatus(params: {
  owner: PlayerOneInstance;
  requester: PlayerOneInstance;
  requestId: string;
  /** Which publication the answer is about, as the wire names one. */
  shareToken: string;
}): Promise<{ state: string }> {
  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const identity = JSON.parse(await readFile(join(params.requester.stateDir, "a2a", "identity.json"), "utf8")) as {
    publicKeyPem: string;
    privateKeyPem: string;
    keyId: string;
  };

  const url = `${params.owner.httpUrl}/__a2a__/pair/status`;
  const body = JSON.stringify({
    v: A2A_PAIRING_WIRE_VERSION,
    publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
    requestId: params.requestId,
    shareToken: params.shareToken,
  });
  const headers = await signA2aRequest({
    method: "POST",
    url,
    body,
    keyId: identity.keyId,
    privateKeyPem: identity.privateKeyPem,
    nonce: randomUUID(),
  });
  const response = await fetch(url, { method: "POST", headers, body });
  if (!response.ok) {
    throw new Error(`signed pairing status refused: ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as { state: string };
}
