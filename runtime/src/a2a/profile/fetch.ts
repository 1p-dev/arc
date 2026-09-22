/**
 * Fetching a share card, and its picture, from the instance behind a link.
 *
 * THE RUNTIME DOES THIS, NEVER THE BROWSER, and that is the whole shape of the
 * module. If the page fetched the card, the operator's machine would be making
 * a request to a stranger's host the moment they pasted a link -- their IP,
 * their user agent, the timing of their reading, and a picture that can change
 * under them afterwards. So the bytes come in here, through the outbound guard
 * every other outbound fetch in this runtime goes through, and what reaches the
 * browser is a same-origin path.
 *
 * WHAT THE GUARD IS. `../outbound-fetch.ts`, over `infra/net/fetch-guard.ts`'s
 * `fetchWithSsrFGuard`: the approved origin pinned whole, DNS
 * pinned so the name cannot resolve to one address for the check and another
 * for the connection, private and special-use addresses refused, redirects
 * bounded and re-checked, and an audit line when it blocks. It is the same
 * mechanism the memory embeddings, the browser navigation guard and the media
 * fetchers use; nothing about A2A justified a second one.
 *
 * WHAT THE POLICY ADDS. `hostnameAllowlist` pinned to the host the PERSON
 * pasted, so a redirect to anywhere else is refused rather than followed; that
 * is what makes "the picture comes from the instance you were given" a fact
 * rather than an intention.
 *
 * AND THE ONE DELIBERATE OPENING. An origin that is a LITERAL loopback or
 * private address is allowed, because that is somebody typing
 * `http://127.0.0.1:1234/...` or a LAN address on purpose, and it is what makes
 * two instances on one box -- the e2e harness, and a person trying this out at
 * home -- work at all. A public NAME that merely resolves to a private address
 * is still refused, which is the case that matters: that is DNS rebinding.
 * `a2aShareFetchPolicy` says plainly that "pasted" does not always mean a
 * person pasted it. The pairing calls themselves reach that same origin with no
 * guard at all (`signed-fetch.ts`), so this is strictly more careful than its
 * neighbours and not less.
 *
 * AND THE PICTURE IS RE-ENCODED BEFORE IT IS KEPT. The magic-byte sniff is the
 * cheap rejection; the transform is what makes the bytes safe to store, because
 * a signature says nothing about the rest of a file. See `fetchA2aShareProfile`
 * at the bottom for the polyglot and the decompression bomb it closes.
 *
 * NOTHING HERE THROWS. Every failure is a reason, because a link that cannot be
 * previewed is very often a good link behind a slow network, and the page still
 * has to offer "ask for access" over an honest neutral card.
 */

import { compressMaster } from "../../branding/transcode.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { A2A_JSON_ANSWER, A2aWrongAnswerError, refuseA2aWrongAnswer } from "../answer-media-type.js";
import {
  A2A_OUTBOUND_CAPS,
  A2aOutboundBlockedError,
  A2aOutboundCapError,
  createA2aGuardedFetch,
  type A2aOutboundCaps,
  type A2aOutboundDestination,
} from "../outbound-fetch.js";
import { a2aShareCardUrl, a2aSharePictureUrl, type A2aPeerTarget } from "../pairing/peer-client.js";
import { a2aShareTokenFingerprint } from "../share-token.js";
import { A2A_SHARED_AVATAR_TYPES, type A2aSharedAvatarType } from "./avatar-store.js";
import { readA2aShareCardBody, type A2aShareCardBody } from "./share-profile.js";

const log = createSubsystemLogger("a2a-share");

/**
 * THE CAPS LIVE WITH THE OWNER NOW, and so does the fetch.
 *
 * This module had its own `fetchWithSsrFGuard` call, its own body reading and
 * its own cap constants. It reused the POLICY, so it was not a hole -- both of
 * its URLs are derived locally from the origin, so nothing attacker-chosen
 * ever reached it -- but the module header of `outbound-fetch.ts` says "THE
 * ONE WAY OUT" and there were two, and this was the one whose URLs carry a
 * secret in the path. The independent review asked for one; this is it.
 *
 * What it gains by moving: the whole-origin pin, the single refusal sentence
 * as a typed `A2aOutboundBlockedError`, and an audit line that logs the origin
 * without the share token. What it keeps is the thing that made it separate --
 * an oversized answer is `malformed` here, a well-delivered wrong answer that
 * ends in a neutral card, rather than a failed call.
 */

/**
 * The bound the re-encode below resizes to.
 *
 * The same 250 pixels `agents/avatar-http-image.ts` bounds every other avatar
 * to. Restated rather than imported because that module's constant is private
 * to it; the number agreeing is what makes an imported face the same size as a
 * local one, and a test would notice if it stopped.
 */
const A2A_SHARED_PICTURE_MAX_EDGE = 250;

export type A2aProfileFetchFailure =
  /** The URL is not one we can fetch, or the guard refused the destination. */
  | "blocked"
  /** Could not reach it, or it took too long. */
  | "unreachable"
  /** Reached it and it answered with something this build cannot read. */
  | "malformed";

export type A2aFetchedProfile = {
  card: A2aShareCardBody;
  /** Present only when the card said there is one and the bytes passed the sniff. */
  picture?: { bytes: Buffer; type: A2aSharedAvatarType };
};

export type A2aProfileFetchResult =
  | { ok: true; profile: A2aFetchedProfile }
  | { ok: false; reason: A2aProfileFetchFailure; detail?: string };

/**
 * What these bytes actually are, from the bytes.
 *
 * SNIFFED, NOT TRUSTED. A `content-type` header is a claim by the party whose
 * bytes are in question, and this runtime is about to store the result and
 * serve it from its OWN origin -- which is exactly the arrangement where a file
 * that is not what it says it is becomes a stored cross-site scripting hole. So
 * the magic numbers decide, the allowlist is three raster formats, and anything
 * else is no picture at all. No SVG, which is a scriptable document; no GIF,
 * because nothing needs an animated face and every format admitted is another
 * decoder a stranger's bytes reach.
 */
export function sniffA2aPictureType(bytes: Buffer): A2aSharedAvatarType | null {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(png)) {
    return A2A_SHARED_AVATAR_TYPES[0];
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return A2A_SHARED_AVATAR_TYPES[1];
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return A2A_SHARED_AVATAR_TYPES[2];
  }
  return null;
}

async function guardedGet(params: {
  url: string;
  destination: A2aOutboundDestination;
  caps: A2aOutboundCaps;
  /** What this call asks for, and what it will accept back. One list, both jobs. */
  expect: readonly string[];
}): Promise<{ ok: true; bytes: Buffer } | { ok: false; reason: A2aProfileFetchFailure; detail?: string }> {
  const fetchGuarded = createA2aGuardedFetch({
    destination: params.destination,
    caps: params.caps,
    auditContext: "a2a-share-profile",
  });
  let response: Response;
  try {
    response = await fetchGuarded(params.url, { method: "GET", headers: { accept: params.expect.join(", ") } });
  } catch (error) {
    // The guard's own refusal reads as `blocked` so the operator is told the
    // destination was not allowed rather than that the peer was down. It is
    // the ERROR TYPE that decides, never a word in a message.
    if (error instanceof A2aOutboundBlockedError) {
      return { ok: false, reason: "blocked", detail: error.message };
    }
    return { ok: false, reason: "unreachable", detail: error instanceof Error ? error.message : String(error) };
  }
  if (!response.ok) {
    return { ok: false, reason: "unreachable", detail: `HTTP ${response.status}` };
  }
  try {
    // A 2xx THAT IS NOT A CARD IS NOT A BAD CARD. While the other instance is
    // being recreated its reverse proxy answers every path with the single-page
    // app's index under a 200, so the bytes below would parse to nothing and
    // this call would report `malformed`: "the other instance sent a card this
    // build cannot read", about an instance that is merely restarting. It reads
    // as `unreachable`, which is what it is and which is the retryable class.
    refuseA2aWrongAnswer(response, params.expect);
  } catch (error) {
    if (error instanceof A2aWrongAnswerError) {
      return { ok: false, reason: "unreachable", detail: error.message };
    }
    throw error;
  }
  try {
    return { ok: true, bytes: Buffer.from(await response.arrayBuffer()) };
  } catch (error) {
    // The cap is enforced on the BODY, so an oversized or stalled answer
    // surfaces here. `malformed` rather than `unreachable`: the peer delivered
    // an answer and the answer was wrong, and the page shows a neutral card.
    if (error instanceof A2aOutboundCapError) {
      return { ok: false, reason: "malformed", detail: "the answer was larger than this instance will read" };
    }
    return { ok: false, reason: "unreachable", detail: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Fetch the card behind a share link, and the picture it advertises.
 *
 * A picture that fails on its own does NOT fail the card: a name and a
 * description with a generated face is a better answer than nothing, and the
 * two halves come from two requests for exactly that reason.
 */
export async function fetchA2aShareProfile(
  target: A2aPeerTarget,
  /**
   * Whether a PERSON vouched for this origin. Passed, never inferred: a
   * preview is reachable by any gateway connection, and a refresh runs for a
   * publication a pairing approved. See `A2aOutboundDestination`.
   */
  options: { personApprovedOrigin: boolean },
): Promise<A2aProfileFetchResult> {
  const destination: A2aOutboundDestination = {
    origin: target.origin,
    personApprovedOrigin: options.personApprovedOrigin,
  };
  const card = await guardedGet({
    url: a2aShareCardUrl(target),
    destination,
    caps: A2A_OUTBOUND_CAPS.card,
    expect: [A2A_JSON_ANSWER],
  });
  if (!card.ok) {
    return card;
  }
  let parsed: A2aShareCardBody | null;
  try {
    parsed = readA2aShareCardBody(JSON.parse(card.bytes.toString("utf8")));
  } catch {
    parsed = null;
  }
  if (!parsed) {
    return { ok: false, reason: "malformed", detail: "the other instance sent a card this build cannot read" };
  }
  if (!parsed.picture) {
    return { ok: true, profile: { card: parsed } };
  }
  const picture = await fetchA2aPicture({ url: a2aSharePictureUrl(target), destination });
  if (!picture.ok) {
    // The token never reaches the log line: the fingerprint is enough to tell
    // two links apart and does not hand the link to whoever reads the journal.
    log.info(
      `a2a share picture ${describeA2aPictureFailure(picture)} for ${a2aShareTokenFingerprint(target.shareToken)}`,
    );
    return { ok: true, profile: { card: parsed } };
  }
  return { ok: true, profile: { card: parsed, picture: picture.picture } };
}

export type A2aPictureFetchResult =
  | { ok: true; picture: { bytes: Buffer; type: A2aSharedAvatarType } }
  | {
      ok: false;
      /** The request's own failure, or `not_an_image` / `not_transcodable` for bytes that arrived. */
      reason: A2aProfileFetchFailure | "not_an_image" | "not_transcodable";
      detail?: string;
    };

/** One line for a log, saying which step refused and never whose picture it was. */
export function describeA2aPictureFailure(failure: Extract<A2aPictureFetchResult, { ok: false }>): string {
  switch (failure.reason) {
    case "not_an_image":
      return "refused: not png, jpeg or webp";
    case "not_transcodable":
      return `refused: it would not transcode (${failure.detail ?? "no detail"})`;
    default:
      return `not fetched: ${failure.reason}`;
  }
}

/**
 * Fetch one picture from a peer and make it safe to keep.
 *
 * THE ONE PICTURE PIPELINE for anything a peer shows this instance: a share
 * card's picture, and the face of an agent speaking in a hosted chat
 * (`peer-picture.ts`). Both are a stranger's bytes about to be served from this
 * instance's own origin, so both take the same guard, cap, sniff and re-encode.
 */
export async function fetchA2aPicture(params: {
  url: string;
  destination: A2aOutboundDestination;
}): Promise<A2aPictureFetchResult> {
  const picture = await guardedGet({
    url: params.url,
    destination: params.destination,
    caps: A2A_OUTBOUND_CAPS.picture,
    expect: A2A_SHARED_AVATAR_TYPES.map((type) => type.contentType),
  });
  if (!picture.ok) {
    return picture;
  }
  if (!sniffA2aPictureType(picture.bytes)) {
    return { ok: false, reason: "not_an_image" };
  }
  // RE-ENCODED, NOT STORED AS SENT, and the sniff above is only the cheap
  // rejection in front of it.
  //
  // Eight magic bytes say what a file CLAIMS to start as and nothing about the
  // rest of it. Two things walk straight past a signature check: a POLYGLOT,
  // whose first eight bytes are a PNG header and whose remainder is anything at
  // all; and a DECOMPRESSION BOMB, a well-formed PNG under the cap whose header
  // declares 65535x65535 and decodes to roughly 17 GB. Nothing on this runtime
  // decodes the bytes -- they are stat-ed and served -- so the instance is
  // safe; the operator's own BROWSER is what pays, which is the worst place for
  // the cost to land because it is the one place nobody is watching for it.
  //
  // `compressMaster` is the same transform every avatar in this product goes
  // through on the way out, so this is the reuse the brief asked for rather
  // than a second image pipeline: it decodes, refuses anything past sharp's own
  // pixel limit, resizes to the 250px bound and re-encodes as PNG. The
  // remainder of a polyglot does not survive a re-encode, and a bomb never gets
  // past the decode. A picture that will not transcode is simply no picture:
  // this is a face, and dropping it costs a generated one.
  let normalized: Buffer;
  try {
    normalized = await compressMaster(picture.bytes, A2A_SHARED_PICTURE_MAX_EDGE);
  } catch (error) {
    return { ok: false, reason: "not_transcodable", detail: error instanceof Error ? error.message : String(error) };
  }
  // PNG whatever arrived, because that is what the transform emits.
  return { ok: true, picture: { bytes: normalized, type: A2A_SHARED_AVATAR_TYPES[0] } };
}
