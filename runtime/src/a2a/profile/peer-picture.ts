/**
 * The face of an agent speaking to this instance from the other side of a
 * pairing, imported once and kept.
 *
 * WHY THE HOST NEEDS THIS AT ALL. The asking side learns the host's picture from
 * the share card before it pairs, but the host never learns the asking agent's:
 * a hosted chat drew every message from the other side with a generated
 * stand-in. The asking side now names the path its own instance serves that
 * agent's picture at (`wire/envelope.ts`, `avatarPath`), and this module turns
 * that into a local copy the chat row can point at.
 *
 * NO NEW MECHANISM. The bytes come in through `fetchA2aPicture`, the share
 * card's own pipeline -- the outbound guard, the picture cap, the magic-byte
 * sniff and the re-encode -- and are kept by `writeA2aSharedAvatar` in the same
 * directory and served by the same route. What reaches the browser is the same
 * kind of same-origin path an imported agent's face already is.
 *
 * WHERE IT IS FETCHED FROM. The origin the pairing stored as the asking side's
 * return address, which the approving person was shown, joined to a path the
 * peer chose. The peer chooses WHICH of its own pictures is meant and never
 * where this instance connects: the path is refused unless it is a plain
 * absolute path, and the joined URL must still be on that origin, whole.
 *
 * KEYED ON WHO SAID IT, NAMESPACED TO THE CONNECTION. The key is a digest of the
 * authenticated peer's id and the picture path. Never the display name, which a
 * peer can change or share between two agents; never a local agent id, because
 * the speaker is not one of ours. The path embeds the speaker's own id on its
 * own instance, so it is the one stable thing the envelope says about them, and
 * the peer id means two instances that both have an agent called `general`
 * never share a face.
 *
 * IMPORTED AND KEPT (operator ruling, 2026-09-22). No periodic refresh: once a
 * copy exists it is what the chat shows. A failure is remembered for an hour so
 * a peer whose picture is missing costs one request an hour rather than one per
 * message, and the ingress never waits longer than a short first-sight window.
 */

import { createHash } from "node:crypto";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isA2aTwoInstanceTestMode } from "../two-instance-test-mode.js";
import { readA2aWireAvatarPath } from "../wire/envelope.js";
import { findA2aSharedAvatarPath, writeA2aSharedAvatar } from "./avatar-store.js";
import { describeA2aPictureFailure, fetchA2aPicture } from "./fetch.js";

const log = createSubsystemLogger("a2a-share");

/**
 * How long the first message from a new face waits for the picture.
 *
 * Long enough for a healthy peer on the other side of the world to answer a
 * 250-pixel image, so the FIRST row usually carries the face, which is the row
 * the person reads first. Short enough that a slow peer costs its own message
 * a moment and nothing more: the import carries on without the turn, and the
 * next row carries the face once it lands.
 */
export const A2A_PEER_PICTURE_FIRST_SIGHT_WAIT_MS = 1_500;

/** How long a failed import is left alone before one more try. */
const FAILURE_MEMORY_MS = 60 * 60 * 1000;

/** A bound on the failure memory, so a peer cycling paths cannot grow it for ever. */
const FAILURE_MEMORY_MAX = 256;

/** The prefix a peer author's key carries. Not `pending-`, so preview pruning never touches it. */
const PEER_AUTHOR_KEY_PREFIX = "peer-";

const failedUntil = new Map<string, number>();
const inFlight = new Map<string, Promise<string | undefined>>();

export type A2aPeerPictureDeps = {
  fetchPicture?: typeof fetchA2aPicture;
  now?: () => number;
  /** How long this call waits for an import it started or joined. */
  waitMs?: number;
};

/** The store key for one speaker on one connection. See the module header. */
export function a2aPeerAuthorAvatarKey(peerId: string, avatarPath: string): string {
  const digest = createHash("sha256").update(`${peerId}\n${avatarPath}`).digest("hex");
  return `${PEER_AUTHOR_KEY_PREFIX}${digest.slice(0, 40)}`;
}

/**
 * The URL to fetch, or null when the path would leave the origin.
 *
 * The URL parser is asked as well as the pattern, and its answer must leave the
 * path exactly as sent: anything it normalised is something the pattern did not
 * foresee, and a normalised path is one the peer did not write.
 */
export function a2aPeerPictureUrl(origin: string, avatarPath: string): string | null {
  const path = readA2aWireAvatarPath(avatarPath);
  if (!path) {
    return null;
  }
  let base: URL;
  let url: URL;
  try {
    base = new URL(origin);
    url = new URL(path, base);
  } catch {
    return null;
  }
  if (url.origin !== base.origin || url.pathname !== path || url.search || url.hash) {
    return null;
  }
  return url.toString();
}

/** Forget every remembered failure. For a test. */
export function resetA2aPeerPictureMemory(): void {
  failedUntil.clear();
  inFlight.clear();
}

function rememberFailure(key: string, at: number): void {
  failedUntil.delete(key);
  failedUntil.set(key, at + FAILURE_MEMORY_MS);
  while (failedUntil.size > FAILURE_MEMORY_MAX) {
    const oldest = failedUntil.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    failedUntil.delete(oldest);
  }
}

async function importPicture(params: {
  key: string;
  url: string;
  origin: string;
  peerId: string;
  fetchPicture: typeof fetchA2aPicture;
  now: () => number;
}): Promise<string | undefined> {
  const fetched = await params.fetchPicture({
    url: params.url,
    // NOT PERSON-APPROVED, for the reason `outbound-fetch.ts` gives about this
    // column: the SAS transcript means the peer could not swap it in flight,
    // which is not the same as a person typing it. Two instances on one box
    // are the one exception, and `two-instance-test-mode.ts` owns it.
    destination: { origin: params.origin, personApprovedOrigin: isA2aTwoInstanceTestMode() },
  });
  if (!fetched.ok) {
    rememberFailure(params.key, params.now());
    // The peer id and never the path: the path names somebody else's agent.
    log.info(`a2a peer author picture ${describeA2aPictureFailure(fetched)} for peer ${params.peerId}`);
    return undefined;
  }
  try {
    await writeA2aSharedAvatar({ key: params.key, bytes: fetched.picture.bytes, type: fetched.picture.type });
  } catch (error) {
    rememberFailure(params.key, params.now());
    log.info(
      `a2a peer author picture not kept for peer ${params.peerId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
  return findA2aSharedAvatarPath(params.key) ?? undefined;
}

/**
 * The local path of a peer agent's picture, importing it on first sight.
 *
 * Answers at once from the store when a copy exists. Otherwise it starts one
 * import per key, or joins the one already running, and waits no longer than
 * `waitMs` for it; a slower import finishes on its own and serves the next row.
 * Undefined when there is no picture yet, the path was refused, or an import
 * failed within the last hour -- and a refused path never reaches the network.
 */
export async function resolveA2aPeerAuthorAvatar(
  params: { peerId: string; returnOrigin: string; avatarPath: string },
  deps: A2aPeerPictureDeps = {},
): Promise<string | undefined> {
  const url = a2aPeerPictureUrl(params.returnOrigin, params.avatarPath);
  if (!url) {
    return undefined;
  }
  const key = a2aPeerAuthorAvatarKey(params.peerId, params.avatarPath);
  const kept = findA2aSharedAvatarPath(key);
  if (kept) {
    return kept;
  }
  const now = deps.now ?? Date.now;
  const until = failedUntil.get(key);
  if (until !== undefined) {
    if (until > now()) {
      return undefined;
    }
    failedUntil.delete(key);
  }
  let pending = inFlight.get(key);
  if (!pending) {
    pending = importPicture({
      key,
      url,
      origin: new URL(url).origin,
      peerId: params.peerId,
      fetchPicture: deps.fetchPicture ?? fetchA2aPicture,
      now,
    })
      // NEVER A REJECTION, because the ingress awaits this and a thrown import
      // would fail a peer's message over its face.
      .catch((error: unknown) => {
        rememberFailure(key, now());
        log.info(
          `a2a peer author picture not fetched for peer ${params.peerId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return undefined;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  const waitMs = deps.waitMs ?? A2A_PEER_PICTURE_FIRST_SIGHT_WAIT_MS;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([pending, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
