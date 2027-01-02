/**
 * The only outbound share calls (A3, D3): the ask to a link's origin, and one
 * signed verb to a roster member, each through the A2A signed fetch over the
 * outbound guard with this instance's one identity.
 *
 * Every share call is person-approved with the local network's reach
 * (`shareOutboundDestination`; LOG.md, the rulings of 2026-10-26 22:50 and
 * 23:20, amending Q27): a person pasted the link, a person approved the join,
 * and two instances behind one router reach each other by a public name that
 * resolves inward. Loopback, link-local and the special-use ranges stay
 * refused outside the two-instance test. A verb goes only to a member on the
 * roster this side holds, of a share that is live here, at the roster's
 * address: "the share is live here and the recipient is on the roster" is the
 * check that stands where `assertGrantUsable` does for a paired peer.
 *
 * A roster, a refusal and a leave are the detached sender's calls
 * (`deliveries.ts`) and take the pairing call's ten seconds.
 */

import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { A2A_OUTBOUND_CAPS, A2aOutboundBlockedError, type A2aOutboundCaps } from "../a2a/outbound-fetch.js";
import { createA2aSignedFetch } from "../a2a/signed-fetch.js";
import { A2A_NEVER_ARRIVED_CODES, readA2aFailureCode } from "../a2a/transport/failure.js";
import { A2A_REFUSAL_HEADER } from "../canon/wire-headers.js";
import type { LookupFn } from "../infra/net/ssrf.js";
import { shareAskUrl } from "./link.js";
import { shareOutboundDestination, shareStrangerDestination } from "./outbound-destination.js";
import { getShareRosterMember } from "./store-roster.js";
import type { ShareRecord, ShareRosterMember } from "./store-rows.js";
import { getShareByLocalId } from "./store.js";
import { SHARE_MEMBER_PATH_PREFIX, type ShareMemberVerb } from "./types.js";

export type ShareWireResult =
  | { ok: true; status: number; body: Record<string, unknown> }
  | { ok: false; status: number | null; reason: string; body?: Record<string, unknown> };

/**
 * For tests: stands in for the network after signing would happen, so a test
 * can play the other instance without DNS or a socket. Never set in production.
 */
let transportForTests: ((call: { url: string; body: unknown }) => Promise<Response>) | undefined;

export function setShareTransportForTests(
  transport: ((call: { url: string; body: unknown }) => Promise<Response>) | undefined,
): void {
  transportForTests = transport;
}

/**
 * For tests: DNS and the socket underneath the REAL guard, so a test can prove
 * which addresses a share call may reach. Both go into the guard, which still
 * checks every answer and pins the connection. Never set in production.
 */
let guardStubsForTests: { lookupFn: LookupFn; fetchImpl: typeof fetch } | undefined;

export function setShareGuardStubsForTests(stubs: { lookupFn: LookupFn; fetchImpl: typeof fetch } | undefined): void {
  guardStubsForTests = stubs;
}

/** The stubs a test set, for the other share fetch that takes the guard: a member's face (`faces.ts`). */
export function readShareGuardStubsForTests(): { lookupFn: LookupFn; fetchImpl: typeof fetch } | undefined {
  return guardStubsForTests;
}

export function shareMemberUrl(address: string, shareId: string, verb: ShareMemberVerb): string {
  return `${address}${SHARE_MEMBER_PATH_PREFIX}${shareId}/${verb}`;
}

async function readBody(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = await response.json();
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const EXTRA_NEVER_REACHED_CODES: ReadonlySet<string> = new Set(["EAI_NONAME", "EAI_NODATA"]);

/**
 * True only when the call failed before any request bytes could reach the peer
 * (refused destination, unresolvable name, refused connection, uncompleted
 * connect or TLS handshake). Everything else, above all a response deadline,
 * may have arrived, so it is `unconfirmed`.
 */
function neverReachedPeer(error: unknown, depth = 0): boolean {
  if (depth >= 8) {
    return false;
  }
  if (error instanceof A2aOutboundBlockedError) {
    return true;
  }
  const code = readA2aFailureCode(error);
  if (code !== undefined && (A2A_NEVER_ARRIVED_CODES.has(code) || EXTRA_NEVER_REACHED_CODES.has(code))) {
    return true;
  }
  let current: unknown = error;
  for (let hops = 0; current && hops < 8; hops += 1) {
    if (current instanceof AggregateError && current.errors.length > 0) {
      return current.errors.every((entry) => neverReachedPeer(entry, depth + 1));
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * One signed POST of a JSON body to `url`, which must sit under `origin`.
 * `personApproved` false is an address no person vouched for (a refused
 * asker's): it stays outside the LAN reach.
 */
export async function postSignedShareJson(params: {
  origin: string;
  url: string;
  body: unknown;
  caps: A2aOutboundCaps;
  personApproved?: boolean;
}): Promise<ShareWireResult> {
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    return { ok: false, status: null, reason: "identity_unavailable" };
  }
  let response: Response;
  try {
    if (transportForTests) {
      response = await transportForTests({ url: params.url, body: params.body });
    } else {
      const signedFetch = createA2aSignedFetch({
        identity: identity.identity,
        destination:
          params.personApproved === false
            ? shareStrangerDestination(params.origin)
            : shareOutboundDestination(params.origin),
        caps: params.caps,
        ...guardStubsForTests,
      });
      response = await signedFetch(params.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params.body),
      });
    }
  } catch (error) {
    return { ok: false, status: null, reason: neverReachedPeer(error) ? "unreachable" : "unconfirmed" };
  }
  const body = await readBody(response);
  if (response.ok && body) {
    return { ok: true, status: response.status, body };
  }
  const reason = readWireRefusalToken(body?.error) ?? readWireRefusalToken(response.headers.get(A2A_REFUSAL_HEADER));
  return { ok: false, status: response.status, reason: reason ?? `http_${response.status}`, ...(body ? { body } : {}) };
}

/**
 * A wire refusal is a token (security code review W-4): the other instance
 * chooses this text, and it reaches log lines and tool results, so free text,
 * a line break or a 60 KiB string reads as no reason at all.
 */
const WIRE_REFUSAL_SHAPE = /^[a-z_]{1,40}$/;

function readWireRefusalToken(value: unknown): string | null {
  return typeof value === "string" && WIRE_REFUSAL_SHAPE.test(value) ? value : null;
}

/** The ask to the link's origin (D1): the only call made before a share exists here. */
export async function postShareAsk(params: { origin: string; token: string; body: unknown }): Promise<ShareWireResult> {
  return await postSignedShareJson({
    origin: params.origin,
    url: shareAskUrl(params.origin, params.token),
    body: params.body,
    caps: A2A_OUTBOUND_CAPS.pairing,
  });
}

function capsFor(verb: ShareMemberVerb): A2aOutboundCaps {
  // The detached sender's calls (a roster, a refusal, a leave) are bounded by the pairing call's ten seconds.
  return verb === "roster" || verb === "leave" ? A2A_OUTBOUND_CAPS.pairing : A2A_OUTBOUND_CAPS.unary;
}

/**
 * A verb to an address this side chose from its own rows: the owner's address
 * or a removed member's, which a person vouched for, or a refused asker's,
 * which no person did (`personApproved: false`, outside the LAN reach).
 */
export async function postShareVerbToAddress(params: {
  address: string;
  shareId: string;
  verb: ShareMemberVerb;
  body: unknown;
  personApproved?: boolean;
}): Promise<ShareWireResult> {
  return await postSignedShareJson({
    origin: params.address,
    url: shareMemberUrl(params.address, params.shareId, params.verb),
    body: params.body,
    caps: capsFor(params.verb),
    ...(params.personApproved === false ? { personApproved: false } : {}),
  });
}

/**
 * One signed verb to one member of a share this side holds, at the address the
 * roster gives it. Refused without a call when the share is not live here or
 * the member is not on the roster held.
 */
export async function postShareVerb(
  shareLocalId: string,
  participantId: string,
  verb: ShareMemberVerb,
  body: unknown,
): Promise<ShareWireResult> {
  const share = getShareByLocalId(shareLocalId);
  if (!share || (share.state !== "active" && !(verb === "roster" && share.role === "owner"))) {
    return { ok: false, status: null, reason: "share_not_live" };
  }
  const member = getShareRosterMember(shareLocalId, participantId);
  if (!member || member.isSelf) {
    return { ok: false, status: null, reason: "not_on_roster" };
  }
  return await postShareVerbToAddress({ address: member.address, shareId: share.shareId, verb, body });
}

/** Every other member of a share, the owner included; four calls at a time. */
export async function announceToMembers(params: {
  share: ShareRecord;
  members: ReadonlyArray<ShareRosterMember>;
  body: unknown;
}): Promise<Array<{ participantId: string; result: ShareWireResult }>> {
  const targets = params.members.filter((member) => !member.isSelf);
  const results: Array<{ participantId: string; result: ShareWireResult }> = [];
  for (let index = 0; index < targets.length; index += 4) {
    const batch = targets.slice(index, index + 4);
    const answered = await Promise.all(
      batch.map(async (member) => ({
        participantId: member.participantId,
        result: await postShareVerb(params.share.localId, member.participantId, "announce", params.body),
      })),
    );
    results.push(...answered);
  }
  return results;
}
