/**
 * What a person who holds a share link sees, and what one who does not cannot
 * learn.
 *
 *   GET /__a2a__/share/<token>          the card: a name, a description, a flag
 *   GET /__a2a__/share/<token>/picture  the picture, if the card said there is one
 *
 * Unauthenticated by construction, like every other route under this prefix: a
 * peer has no operator token and never will. So this file owns its whole denial
 * path, and the denial path is short because there is almost nothing here to
 * deny -- the token IS the authorization to see a card, and a card is all there
 * is.
 *
 * AN UNKNOWN TOKEN AND AN EMPTY PROFILE ANSWER IDENTICALLY, and that is the
 * property this route exists to have. Both are `{v, displayName: "A shared
 * agent", picture: false}`, HTTP 200, the same bytes, on every repeat. So a
 * link that was revoked (which rotates the token, making the old one unknown)
 * cannot be told from a link whose operator simply wrote no profile, and a
 * probe learns nothing from either. There is no decoy to remember here, unlike
 * `pairing-decoy.ts`: that one had to remember because a real reply carries
 * freshly minted values and a decoy that minted its own was distinguishable in
 * two probes. This reply has no minted values at all, so it is stable by
 * construction rather than by bookkeeping.
 *
 * AND THE ANSWER IS NOT GIVEN EARLY. Identical bodies are not indistinguishable
 * if one of them arrives sooner, and one did. Measured over loopback on this
 * box, before the floor below: a live token answered at a p50 of 2.205 ms and
 * an unknown one at 0.904 ms, because the live path loads the identity,
 * resolves the peer, reads the config and stats a file while the unknown path
 * returns after one indexed SELECT. With 256-bit tokens nobody can FIND a live
 * one that way, but somebody who held a link before it was rotated could tell
 * "revoked" from "never existed" by the clock, which is most of what the
 * identical bodies were for.
 *
 * So every answer waits for a fixed floor, on a DEADLINE rather than a
 * duration, and both paths do the same reads before it.
 *
 * THE RESIDUAL WAS FOUR READS, NOT JITTER. A first version floored the answer
 * and still measured 0.872 ms of difference at every percentile, which this
 * file recorded as "consistent enough to be systematic and not tracked down".
 * The independent review tracked it down: `selfPublicationForToken` returned at
 * its first `if (!publication)`, so an unknown token skipped the identity load
 * and the self-peer lookup that a live one paid. Hoisting them above that
 * return takes the difference to **0.079 ms at p50, and to -0.385 ms at p90** --
 * the two populations cross over, which is what indistinguishable looks like
 * when it is measured rather than asserted. (300 samples each, loopback, this
 * box, comparing the two answers that are byte-identical: a published agent
 * with no profile against a token nobody published.)
 *
 * IT IS STILL NOT CONSTANT TIME, AND THE GUARANTEE IS CONDITIONAL. The floor is
 * a MINIMUM: it delays an answer that finished early and does nothing for one
 * that finished late, so it holds only while the live path stays under it. On a
 * loaded instance, a cold PVC or a large `openclaw.json` it may not, and what
 * cannot be equalised at all is the config read and the file stat that a live
 * publication needs and a missing one has nothing to do with. Anyone raising
 * the work on the live path should re-measure rather than assume the floor
 * still absorbs it.
 *
 * WHAT IS DELIBERATELY NOT HERE. Nothing about the agent behind the
 * publication: not its id, not its model, not its skills, not the name its own
 * operator uses for it. The card is an authored profile
 * (`../profile/share-profile.ts`) and this route serves that row and nothing
 * else, which is why it can be shown to whoever holds the link. The PROTOCOL
 * card at `/__a2a__/agent/<id>` is a different thing for a different reader and
 * stays exactly as blank as `{02t}` made it.
 *
 * THE PICTURE IS THE PUBLISHED AGENT'S OWN, bounded by the same transform every
 * avatar in this product goes through (`agents/avatar-http-image.ts`: 250px,
 * PNG). That is the ruling's default face for a share, and the publish step
 * shows it before the link exists so nothing is disclosed that the operator has
 * not seen.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { loadAgentAvatarHttpImage } from "../../agents/avatar-http-image.js";
import { resolveAgentAvatarFile } from "../../agents/identity-avatar.js";
import { resolveAvatarCacheHeaders } from "../../agents/avatar-cache.js";
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { loadA2aInstanceIdentity } from "../identity.js";
import { A2A_HTTP_ROUTE_PREFIX, A2A_SHARE_ROUTE_SEGMENT } from "../pairing/peer-client.js";
import { A2A_SHARED_AVATAR_TYPES } from "../profile/avatar-store.js";
import { buildA2aShareCardBody, type A2aShareCardBody } from "../profile/share-profile.js";
import { findA2aPublishedAgentByShareToken } from "../store/publications.js";
import { getA2aPeerByKeyId } from "../store/peers.js";
import type { A2aPublishedAgent } from "../store/types.js";
import {
  A2A_PEER_RATE_LIMIT_SCOPES,
  chargeA2aPeerRateLimit,
  checkA2aPeerRateLimit,
} from "./peer-rate-limit.js";

const log = createSubsystemLogger("a2a-share");

/**
 * The earliest this route answers anything, in milliseconds.
 *
 * Above the p99 of both paths as measured (11.117 ms known, 7.192 ms unknown),
 * so the ordinary case is flat. A card is fetched once when somebody pastes a
 * link; nothing here is on a hot path, and a prober pays it too.
 */
const ANSWER_FLOOR_MS = 15;

/**
 * Wait until the floor has passed since `startedAt`, then let the answer go.
 *
 * A DEADLINE AND NOT A DURATION. `setTimeout(15 - elapsed)` truncates its
 * argument to whole milliseconds, so the path that did more work asks for a
 * shorter sleep, loses less to truncation and lands LATER -- which reintroduces
 * exactly the signal the floor removes. Measured: 0.872 ms of it at p50 before
 * this loop, consistent across percentiles, which is systematic rather than
 * noise. Waiting on a deadline and rounding up takes it to the timer's own
 * granularity.
 */
async function holdUntilFloor(startedAt: bigint): Promise<void> {
  const deadline = startedAt + BigInt(Math.round(ANSWER_FLOOR_MS * 1e6));
  for (;;) {
    const remainingNs = deadline - process.hrtime.bigint();
    if (remainingNs <= 0n) {
      return;
    }
    const remainingMs = Math.max(1, Math.ceil(Number(remainingNs) / 1e6));
    await new Promise<void>((resolve) => setTimeout(resolve, remainingMs));
  }
}

/** The path this route owns, under the prefix the pairing endpoints already hold. */
export const A2A_SHARE_ROUTE_PREFIX = `${A2A_HTTP_ROUTE_PREFIX}/${A2A_SHARE_ROUTE_SEGMENT}`;

/**
 * The card an unknown token answers with, built once.
 *
 * Deliberately the SAME object shape and the same strings a published agent
 * with no authored profile produces; `share-route.test.ts` compares the two
 * bodies byte for byte, because a comment claiming they are identical is the
 * kind of claim that stops being true quietly.
 */
const NEUTRAL_BODY: A2aShareCardBody = buildA2aShareCardBody({
  displayName: undefined,
  description: undefined,
  picture: false,
});

type SharePath =
  | { kind: "card"; token: string }
  | { kind: "picture"; token: string }
  | null;

/** Which of this route's two paths, and the token on it. */
export function parseA2aSharePath(rawUrl: string | undefined): SharePath {
  const path = (rawUrl ?? "").split("?")[0] ?? "";
  // path-comparison-allow: a URL route prefix on a request path, not a filesystem path; nothing here is resolved against a tree
  if (!path.startsWith(`${A2A_SHARE_ROUTE_PREFIX}/`)) {
    return null;
  }
  const rest = path.slice(A2A_SHARE_ROUTE_PREFIX.length + 1).replace(/\/+$/, "");
  if (!rest) {
    return null;
  }
  const segments = rest.split("/");
  let token: string;
  try {
    token = decodeURIComponent(segments[0] ?? "");
  } catch {
    return null;
  }
  if (!token) {
    return null;
  }
  if (segments.length === 1) {
    return { kind: "card", token };
  }
  if (segments.length === 2 && segments[1] === "picture") {
    return { kind: "picture", token };
  }
  // A deeper path is not this route's, and answering it would be inventing a
  // surface.
  return null;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    // A card is a small authored profile and a person may reload the link; a
    // short private life keeps a rotation from being invisible for long while
    // still absorbing a double-click. Private, because a shared cache in front
    // of an instance must not hold one operator's card for another's request.
    "cache-control": "private, max-age=30",
  });
  res.end(body);
}

/** Our OWN publication behind a token, or null. Never a peer's. */
function selfPublicationForToken(token: string): A2aPublishedAgent | null {
  // BOTH PATHS PAY THE SAME READS, and the order is why. This used to return at
  // the first `if (!publication)`, so an unknown token skipped the identity
  // load and the self-peer lookup entirely while a live one paid both and then
  // a config load and a stat on top. That is four extra reads on one path and
  // none on the other -- and it is not noise, it is the 0.8 ms this route
  // measured at every percentile and first recorded as untracked. Work scales
  // with the box in a way jitter does not, so on a loaded instance or a cold
  // PVC it is the thing that pushes the live path over the floor and brings the
  // whole signal back at full amplitude.
  const identity = loadA2aInstanceIdentity();
  const self = identity.ok ? getA2aPeerByKeyId(identity.identity.keyId) : null;
  const publication = findA2aPublishedAgentByShareToken(token);
  // The table also holds rows for publications PEERS host, carrying the token
  // our own person pasted. Serving a card for one of those would make this
  // instance answer for somebody else's agent.
  return publication && self && publication.hostPeerId === self.peerId ? publication : null;
}

/**
 * The file behind a publication's picture, or null when it has none.
 *
 * "None" includes an avatar this route would refuse to serve -- an SVG, say --
 * so the card's `picture` flag and the picture endpoint cannot disagree. The
 * extension is what the local operator configured, which is why it can be
 * checked here before any transcode.
 */
function pictureFileForPublication(publication: A2aPublishedAgent): string | null {
  try {
    const filePath = resolveAgentAvatarFile(loadConfig(), publication.hostAgentId);
    if (!filePath) {
      return null;
    }
    const extension = filePath.slice(filePath.lastIndexOf(".")).toLowerCase();
    return A2A_SHARED_AVATAR_TYPES.some((type) => type.ext === extension) ? filePath : null;
  } catch {
    // A publication whose agent has gone, or a config that will not load. The
    // card then says there is no picture, which is true from outside.
    return null;
  }
}

function buildCardBody(token: string): A2aShareCardBody {
  const publication = selfPublicationForToken(token);
  if (!publication) {
    // Unknown, rotated or somebody else's. One answer for all three, and it is
    // the same answer an empty profile gives.
    return NEUTRAL_BODY;
  }
  return buildA2aShareCardBody({
    displayName: publication.displayName,
    description: publication.description,
    picture: pictureFileForPublication(publication) !== null,
  });
}

async function handlePicture(
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  startedAt: bigint,
): Promise<void> {
  const publication = selfPublicationForToken(token);
  const filePath = publication ? pictureFileForPublication(publication) : null;
  if (!filePath) {
    await holdUntilFloor(startedAt);
    // The card for such a token says `picture: false`, so nothing that read the
    // card asks for this; a caller that asked anyway is told the same thing an
    // unknown token is told.
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("no picture");
    return;
  }
  let image: Awaited<ReturnType<typeof loadAgentAvatarHttpImage>>;
  try {
    image = await loadAgentAvatarHttpImage(filePath);
  } catch {
    await holdUntilFloor(startedAt);
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("no picture");
    return;
  }
  // WHAT THE TRANSCODE HANDS BACK IS NOT ALWAYS AN IMAGE THIS ROUTE MAY SERVE.
  // `loadAgentAvatarHttpImage` transcodes to PNG and, when `compressMaster`
  // throws on a malformed or unsupported source, falls back to the RAW bytes
  // with a content type taken from the file extension -- and `.svg` is an
  // accepted local avatar extension, so that fallback can hand this route
  // `image/svg+xml`. Serving it would put a scriptable document on this
  // instance's own origin, to a stranger holding a link. The importing side
  // already refuses SVG however a peer labels it; the publishing side is the
  // one exposed to strangers and had no such check.
  //
  // Anything outside the three raster types is therefore no picture at all, and
  // `buildCardBody` says `picture: false` for the same publication, so the card
  // and the endpoint agree rather than advertising something this refuses.
  if (!A2A_SHARED_AVATAR_TYPES.some((type) => type.contentType === image.contentType)) {
    await holdUntilFloor(startedAt);
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("no picture");
    return;
  }
  // The same bounded derivative every avatar on this instance is served as, and
  // the same validators, so a refreshing importer can be answered with a 304
  // rather than the whole body. No `?v=` fingerprint is advertised on this
  // path, so the cache headers are the revalidating ones by construction.
  const cacheHeaders = resolveAvatarCacheHeaders({
    requestedVersion: null,
    modifiedMs: image.modifiedMs,
    size: image.sourceSize,
  });
  res.writeHead(200, {
    "Content-Type": image.contentType,
    "Content-Length": image.data.length,
    // The one header that makes "we declared it an image" binding on the
    // browser. This route serves a picture to a STRANGER holding a link, under
    // a type this instance decided; without it a browser may sniff the bytes
    // and reach a different conclusion.
    "X-Content-Type-Options": "nosniff",
    ...cacheHeaders,
  });
  res.end(image.data);
}

/**
 * The route handler. Returns true when it owned the request.
 *
 * Reached from `a2aHttpHandler`, which already owns the `/__a2a__` prefix, so
 * this adds no second registration -- the same reasoning that put `{02t}`'s
 * protocol path beside the pairing endpoints.
 */
export async function a2aShareHttpHandler(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const parsed = parseA2aSharePath(req.url);
  if (!parsed) {
    return false;
  }
  const method = (req.method ?? "").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "method_not_allowed" }));
    return true;
  }
  const verdict = checkA2aPeerRateLimit(req, A2A_PEER_RATE_LIMIT_SCOPES.share);
  if (!verdict.allowed) {
    res.setHeader("retry-after", String(verdict.retryAfterSeconds));
    res.writeHead(429, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "too_many_requests" }));
    return true;
  }
  // EVERY request is charged, the way the pairing route charges every request
  // and unlike the protocol route: there is no authenticated caller on this
  // path to reset the counter for, and the point of the bound is to make
  // hammering the route expensive whether or not the tokens exist.
  chargeA2aPeerRateLimit(req, A2A_PEER_RATE_LIMIT_SCOPES.share);

  // Started before any store read, so the floor covers the whole answer and not
  // just the part after the lookup.
  const startedAt = process.hrtime.bigint();
  try {
    if (parsed.kind === "card") {
      const body = buildCardBody(parsed.token);
      await holdUntilFloor(startedAt);
      sendJson(res, 200, body);
    } else {
      await handlePicture(req, res, parsed.token, startedAt);
    }
  } catch (error) {
    // The token never reaches the log: it is the secret in the URL, and a
    // journal that carried it would hand the link to anything that can read
    // logs.
    log.warn(`a2a share route failed: ${error instanceof Error ? error.message : String(error)}`);
    if (!res.headersSent) {
      sendJson(res, 200, NEUTRAL_BODY);
    } else if (!res.writableEnded) {
      res.end();
    }
  }
  return true;
}
