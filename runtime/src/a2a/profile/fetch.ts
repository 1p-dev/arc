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
 * WHAT THE GUARD IS. `infra/net/fetch-guard.ts`'s `fetchWithSsrFGuard`: DNS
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
 * AND THE ONE DELIBERATE OPENING. A pasted origin that is a LITERAL loopback or
 * private address is allowed, because that is somebody typing
 * `http://127.0.0.1:1234/...` or a LAN address on purpose, and it is what makes
 * two instances on one box -- the e2e harness, and a person trying this out at
 * home -- work at all. A public NAME that merely resolves to a private address
 * is still refused, which is the case that matters: that is DNS rebinding and
 * nobody pasted it. The pairing calls themselves reach that same origin with no
 * guard at all (`signed-fetch.ts`), so this is strictly more careful than its
 * neighbours and not less.
 *
 * NOTHING HERE THROWS. Every failure is a reason, because a link that cannot be
 * previewed is very often a good link behind a slow network, and the page still
 * has to offer "ask for access" over an honest neutral card.
 */

import { fetchWithSsrFGuard } from "../../infra/net/fetch-guard.js";
import { isPrivateIpAddress, type SsrFPolicy } from "../../infra/net/ssrf.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { a2aShareCardUrl, a2aSharePictureUrl, type A2aPeerTarget } from "../pairing/peer-client.js";
import { a2aShareTokenFingerprint } from "../share-token.js";
import { A2A_SHARED_AVATAR_TYPES, type A2aSharedAvatarType } from "./avatar-store.js";
import { readA2aShareCardBody, type A2aShareCardBody } from "./share-profile.js";

const log = createSubsystemLogger("a2a-share");

/**
 * How long a card may take, and how big it may be.
 *
 * A card is a name, a sentence and a boolean; sixteen kilobytes is two orders
 * of magnitude more than one needs and small enough that a hostile peer cannot
 * spend this instance's memory with it. Five seconds because a person is
 * watching a paste step and a slow peer should produce a neutral card quickly
 * rather than a spinner.
 */
const CARD_TIMEOUT_MS = 5_000;
const CARD_MAX_BYTES = 16 * 1024;

/**
 * And for the picture.
 *
 * Half a megabyte is generous for a face the publishing side has already
 * bounded to 250 pixels (`agents/avatar-http-image.ts` transcodes before it
 * serves), and it is the cap that holds when the other side is NOT Easy or is
 * an Easy that has been modified. Ten seconds because an image is bigger than
 * a card and nobody is staring at the network while it lands.
 */
const PICTURE_TIMEOUT_MS = 10_000;
const PICTURE_MAX_BYTES = 512 * 1024;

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
 * A hostname no real name can be: a trailing dot with nothing after it is not a
 * legal label, so an allowlist containing only this matches nothing and the
 * guard refuses the request a moment later on the URL itself.
 */
const UNMATCHABLE_HOSTNAME = "no.such.host.";

/**
 * The outbound policy for one peer origin.
 *
 * Exported because the test that proves a redirect off-host is refused needs to
 * build the same policy the production path builds, rather than a policy that
 * happens to agree today.
 */
export function a2aShareFetchPolicy(origin: string): SsrFPolicy {
  let hostname: string;
  try {
    hostname = new URL(origin).hostname;
  } catch {
    // An origin we cannot parse pins nothing, which the guard turns into a
    // refusal on the URL itself a moment later.
    return { hostnameAllowlist: [UNMATCHABLE_HOSTNAME] };
  }
  const literal = hostname.replace(/^\[|\]$/g, "");
  // Deliberate, and narrow: a LITERAL private or loopback address is one a
  // person typed. A name is not, whatever it resolves to.
  const pastedPrivateLiteral = isPrivateIpAddress(literal) || literal.toLowerCase() === "localhost";
  return {
    hostnameAllowlist: [hostname],
    ...(pastedPrivateLiteral ? { allowedHostnames: [hostname] } : {}),
  };
}

/**
 * Read a response body under a cap, without trusting `content-length`.
 *
 * A declared length is a claim; the cap has to hold against a peer that lies
 * about it or omits it, so the stream is counted as it arrives and abandoned
 * the moment it goes over. Returns null for "too big", which every caller
 * treats as malformed rather than as a transport failure -- an oversized answer
 * is a well-delivered wrong answer.
 */
async function readCapped(response: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    void response.body?.cancel();
    return null;
  }
  if (!response.body) {
    const whole = Buffer.from(await response.arrayBuffer());
    return whole.length > maxBytes ? null : whole;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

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
  origin: string;
  timeoutMs: number;
  maxBytes: number;
  accept: string;
}): Promise<{ ok: true; bytes: Buffer } | { ok: false; reason: A2aProfileFetchFailure; detail?: string }> {
  let fetched: Awaited<ReturnType<typeof fetchWithSsrFGuard>>;
  try {
    fetched = await fetchWithSsrFGuard({
      url: params.url,
      policy: a2aShareFetchPolicy(params.origin),
      timeoutMs: params.timeoutMs,
      // A share card lives at the address it was published at. A redirect here
      // would be an instance asking us to look somewhere else for a profile,
      // which is the one thing a pasted link is supposed to settle.
      maxRedirects: 0,
      init: { method: "GET", headers: { accept: params.accept } },
      auditContext: "a2a-share-profile",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The guard's own refusal reads as `blocked` so the operator is told the
    // destination was not allowed rather than that the peer was down.
    const blocked = /blocked/i.test(message);
    return { ok: false, reason: blocked ? "blocked" : "unreachable", detail: message };
  }
  try {
    if (!fetched.response.ok) {
      return { ok: false, reason: "unreachable", detail: `HTTP ${fetched.response.status}` };
    }
    const bytes = await readCapped(fetched.response, params.maxBytes);
    if (!bytes) {
      return { ok: false, reason: "malformed", detail: "the answer was larger than this instance will read" };
    }
    return { ok: true, bytes };
  } catch (error) {
    return { ok: false, reason: "unreachable", detail: error instanceof Error ? error.message : String(error) };
  } finally {
    await fetched.release();
  }
}

/**
 * Fetch the card behind a share link, and the picture it advertises.
 *
 * A picture that fails on its own does NOT fail the card: a name and a
 * description with a generated face is a better answer than nothing, and the
 * two halves come from two requests for exactly that reason.
 */
export async function fetchA2aShareProfile(target: A2aPeerTarget): Promise<A2aProfileFetchResult> {
  const card = await guardedGet({
    url: a2aShareCardUrl(target),
    origin: target.origin,
    timeoutMs: CARD_TIMEOUT_MS,
    maxBytes: CARD_MAX_BYTES,
    accept: "application/json",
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
  const picture = await guardedGet({
    url: a2aSharePictureUrl(target),
    origin: target.origin,
    timeoutMs: PICTURE_TIMEOUT_MS,
    maxBytes: PICTURE_MAX_BYTES,
    accept: A2A_SHARED_AVATAR_TYPES.map((type) => type.contentType).join(", "),
  });
  if (!picture.ok) {
    // The token never reaches the log line: the fingerprint is enough to tell
    // two links apart and does not hand the link to whoever reads the journal.
    log.info(
      `a2a share picture not fetched for ${a2aShareTokenFingerprint(target.shareToken)}: ${picture.reason}`,
    );
    return { ok: true, profile: { card: parsed } };
  }
  const type = sniffA2aPictureType(picture.bytes);
  if (!type) {
    log.info(`a2a share picture refused for ${a2aShareTokenFingerprint(target.shareToken)}: not png, jpeg or webp`);
    return { ok: true, profile: { card: parsed } };
  }
  return { ok: true, profile: { card: parsed, picture: { bytes: picture.bytes, type } } };
}
