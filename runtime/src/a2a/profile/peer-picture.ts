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
 * IMPORTED AND KEPT (operator ruling, 2026-09-22), UNTIL IT CHANGES. No
 * periodic refresh: once a copy exists it is what the chat shows. But the
 * sender names which picture it is (`avatarVersion`, `picture-version.ts`),
 * and the copy remembers the version it was, so a message naming a different
 * one fetches the picture once and replaces the copy under the same key; an
 * unchanged version costs nothing. A peer that sends no version is imported
 * once and kept, as before. A failure is remembered for an hour, per version,
 * so a peer whose picture is missing costs one request an hour rather than one
 * per message, and the ingress never waits longer than a short first-sight
 * window: while a new picture is on its way, the old one stays.
 *
 * THE IMPORTED AGENT'S FACE takes the same road (`resolveA2aImportedAgentAvatar`):
 * on a connection this instance imported, the agent's picture came with its
 * share card and is kept on its contact card (`imported-agent-picture.ts`),
 * unless the operator chose one for it; a reply naming a different
 * version fetches the card's picture again, from the origin the pairing
 * approved.
 */

import { createHash } from "node:crypto";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeA2aOrigin } from "../origin.js";
import type { A2aOutboundDestination } from "../outbound-fetch.js";
import { a2aSharePictureUrl } from "../pairing/peer-client.js";
import type { A2aPublishedAgent } from "../store/types.js";
import { isA2aTwoInstanceTestMode } from "../two-instance-test-mode.js";
import { readA2aWireAvatarPath } from "../wire/envelope.js";
import { findA2aSharedAvatarPath, readA2aSharedAvatarVersion, writeA2aSharedAvatar } from "./avatar-store.js";
import { describeA2aPictureFailure, fetchA2aPicture } from "./fetch.js";
import { fileImportedAgentPicture, importedAgentPictureSlot } from "./imported-agent-picture.js";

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

/** Whether a store key is one `a2aPeerAuthorAvatarKey` makes, and so never a contact's or an agent's own picture. */
export function isA2aPeerAuthorAvatarKey(key: string): boolean {
  return key.startsWith(PEER_AUTHOR_KEY_PREFIX);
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

/** One import attempt: a key, and the version it is for (none from an older peer). */
function attemptKey(key: string, version: string | undefined): string {
  return `${key}\n${version ?? ""}`;
}

async function importPicture(params: {
  key: string;
  version?: string;
  url: string;
  destination: A2aOutboundDestination;
  /** Who it was for, in a log line: a peer id or a local agent id, never a path. */
  logLabel: string;
  fetchPicture: typeof fetchA2aPicture;
  now: () => number;
}): Promise<string | undefined> {
  const attempt = attemptKey(params.key, params.version);
  const fetched = await params.fetchPicture({
    url: params.url,
    destination: params.destination,
  });
  if (!fetched.ok) {
    rememberFailure(attempt, params.now());
    // The label and never the path: the path names somebody else's agent.
    log.info(`a2a peer author picture ${describeA2aPictureFailure(fetched)} for ${params.logLabel}`);
    return undefined;
  }
  try {
    await writeA2aSharedAvatar({
      key: params.key,
      bytes: fetched.picture.bytes,
      type: fetched.picture.type,
      ...(params.version ? { version: params.version } : {}),
    });
  } catch (error) {
    rememberFailure(attempt, params.now());
    log.info(
      `a2a peer author picture not kept for ${params.logLabel}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
  return findA2aSharedAvatarPath(params.key) ?? undefined;
}

/**
 * The copy under `key` when it is the picture `version` names, else start (or
 * join) one import of it and wait no longer than `waitMs` for it. While a new
 * picture is on its way or has just failed, the copy already kept answers.
 */
async function keepCurrentPicture(
  params: {
    key: string;
    version?: string;
    url: string;
    destination: A2aOutboundDestination;
    logLabel: string;
  },
  deps: A2aPeerPictureDeps,
): Promise<string | undefined> {
  const kept = findA2aSharedAvatarPath(params.key) ?? undefined;
  // No version (an older peer) keeps what is here; a matching one costs nothing.
  if (kept && (!params.version || readA2aSharedAvatarVersion(params.key) === params.version)) {
    return kept;
  }
  const now = deps.now ?? Date.now;
  const attempt = attemptKey(params.key, params.version);
  const until = failedUntil.get(attempt);
  if (until !== undefined) {
    if (until > now()) {
      return kept;
    }
    failedUntil.delete(attempt);
  }
  let pending = inFlight.get(attempt);
  if (!pending) {
    pending = importPicture({
      key: params.key,
      ...(params.version ? { version: params.version } : {}),
      url: params.url,
      destination: params.destination,
      logLabel: params.logLabel,
      fetchPicture: deps.fetchPicture ?? fetchA2aPicture,
      now,
    })
      // NEVER A REJECTION, because the ingress awaits this and a thrown import
      // would fail a peer's message over its face.
      .catch((error: unknown) => {
        rememberFailure(attempt, now());
        log.info(
          `a2a peer author picture not fetched for ${params.logLabel}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return undefined;
      })
      .finally(() => inFlight.delete(attempt));
    inFlight.set(attempt, pending);
  }
  const waitMs = deps.waitMs ?? A2A_PEER_PICTURE_FIRST_SIGHT_WAIT_MS;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs);
    timer.unref?.();
  });
  try {
    return (await Promise.race([pending, timedOut])) ?? kept;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The local path of a peer agent's picture, importing it on first sight and
 * again when the sender names a different version of it.
 *
 * Answers at once from the store when the copy is the picture `avatarVersion`
 * names, or when the sender names none. Otherwise it starts one import per key
 * and version, or joins the one already running, and waits no longer than
 * `waitMs` for it; a slower import finishes on its own and serves the next row,
 * and meanwhile the copy already kept answers. Undefined when there is no
 * picture yet, the path was refused, or an import failed within the last hour
 * -- and a refused path never reaches the network.
 *
 * `destinationFor` is how far the caller's own vouching reaches at the origin.
 * Pairing passes none and keeps the rule below; a share member's face passes
 * the share destination (`sharing/faces.ts`), because a person approved that
 * member's roster address and the share calls already reach it on the LAN.
 */
export async function resolveA2aPeerAuthorAvatar(
  params: {
    peerId: string;
    returnOrigin: string;
    avatarPath: string;
    avatarVersion?: string;
    destinationFor?: (origin: string) => A2aOutboundDestination;
  },
  deps: A2aPeerPictureDeps = {},
): Promise<string | undefined> {
  const url = a2aPeerPictureUrl(params.returnOrigin, params.avatarPath);
  if (!url) {
    return undefined;
  }
  const origin = new URL(url).origin;
  return await keepCurrentPicture(
    {
      key: a2aPeerAuthorAvatarKey(params.peerId, params.avatarPath),
      ...(params.avatarVersion ? { version: params.avatarVersion } : {}),
      url,
      // NOT PERSON-APPROVED by default, for the reason `outbound-fetch.ts` gives
      // about this column: the SAS transcript means the peer could not swap it
      // in flight, which is not the same as a person typing it. Two instances on
      // one box are the one exception, and `two-instance-test-mode.ts` owns it.
      destination: params.destinationFor?.(origin) ?? {
        origin,
        personApprovedOrigin: isA2aTwoInstanceTestMode(),
      },
      logLabel: `peer ${params.peerId}`,
    },
    deps,
  );
}

/**
 * The picture of an agent this instance imported, kept on its contact card
 * since its share card arrived (`imported-agent-picture.ts`), and fetched
 * again from the share card's picture when a reply names a different version
 * (`avatarVersion`). A picture the operator chose for the agent stands, and
 * nothing is fetched over it.
 *
 * The address is the share card's own (`/__a2a__/share/<token>/picture` on the
 * origin the pairing approved), never a path the reply named, so a peer's
 * message still decides nothing about where this instance connects. Without a
 * version, or with the one the copy was stored with, it is the stored copy and
 * nothing is fetched.
 */
export async function resolveA2aImportedAgentAvatar(
  params: { localAgentId: string; publication: A2aPublishedAgent | null; avatarVersion?: string },
  deps: A2aPeerPictureDeps = {},
): Promise<string | undefined> {
  const slot = importedAgentPictureSlot(params.localAgentId);
  const kept = slot?.avatarRef;
  if (!slot || slot.operatorChosen || !params.avatarVersion) {
    return kept;
  }
  const origin = normalizeA2aOrigin(params.publication?.cardUrl);
  const shareToken = params.publication?.shareToken;
  if (!origin || !shareToken) {
    return kept;
  }
  const url = a2aSharePictureUrl({ origin, shareToken });
  const current = await keepCurrentPicture(
    {
      key: slot.key,
      version: params.avatarVersion,
      url,
      // A PERSON APPROVED THIS ORIGIN: it is the publication's, confirmed by the
      // code two people read to each other, as the card refresh treats it
      // (`service.ts`).
      destination: { origin: new URL(url).origin, personApprovedOrigin: true },
      logLabel: `imported agent ${params.localAgentId}`,
    },
    deps,
  );
  // A copy that arrived (now, or for an earlier reply while this one waited)
  // goes on the card, where every reader finds it.
  return current && current !== kept ? (fileImportedAgentPicture(slot) ?? current) : (current ?? kept);
}
