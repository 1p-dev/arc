/**
 * Always-on flood guards for the open endpoint: per client address and per
 * publication.
 *
 * Every accepted message on a public link is a model turn the operator pays
 * for, and the caller is anybody. So before the endpoint is lit there is a
 * flood guard, keyed on the address a trusted proxy vouched for
 * (`http/client-address.ts`, the platform's own resolver), with IPv6 addresses
 * normalized to their /64 prefix across every address bucket:
 *
 *   sends          ACCEPTED messages a minute from one address (IPv6 by /64),
 *                  plus `turnsPerMinute` across the publication.
 *   conversations  conversations OPENED an hour on one link from one address,
 *                  an IPv6 address counted by its /64, the row's
 *                  `newConversationsPerHourPerAddress`, plus
 *                  `newConversationsPerMinute` across the publication. Each
 *                  one is a chat in the operator's own list.
 *   streams        replies held open at once from one address (IPv6 by /64)
 *                  and across the publication (`concurrentStreams`), which
 *                  bounds the transcript polls strangers can keep running.
 *
 * THE SAME RULE AS EVERY LIMITER THIS ROUND. Asking spends nothing; a send and
 * an opened conversation are recorded ONCE, at the acceptance point, after
 * every refusal; and nothing ever resets a bucket, so a refusal neither costs a
 * slot nor clears one.
 *
 * WHAT IT IS NOT. The design's remaining always-on guards (per conversation a
 * minute, concurrent conversations, the round-trip ceiling) are NOT enforced
 * here yet; their numbers sit in `A2A_OPEN_DEFAULT_CAPS`.
 *
 * AND IT IS ONLY AS GOOD AS THE PROXY CONFIGURATION. Behind a reverse proxy
 * that `gateway.trustedProxies` does not list, the socket peer IS the proxy
 * and every visitor shares one bucket. The resolver is honest about that; an
 * operator has to list their proxy for this guard to be per visitor.
 *
 * The per-address sends half is the existing limiter (`gateway/auth-rate-limit.ts`),
 * used as a counter of accepted sends rather than of failures: `recordFailure`
 * is its "count one", and a full window locks the bucket out for one window.
 */

import { isIPv6 } from "node:net";
import { createAuthRateLimiter, type AuthRateLimiter, type RateLimitSubject } from "../../gateway/auth-rate-limit.js";
import { A2A_OPEN_SENDS_PER_MINUTE_PER_ADDRESS } from "./types.js";

const SCOPE = "a2a-open-send";
const WINDOW_MS = 60_000;
/** The per-publication send guard counts a minute, as `turnsPerMinute` says. */
export const A2A_OPEN_PUBLICATION_SEND_WINDOW_MS = WINDOW_MS;
/** The per-publication new-conversation guard counts a minute, as `newConversationsPerMinute` says. */
export const A2A_OPEN_PUBLICATION_CONVERSATION_WINDOW_MS = WINDOW_MS;
/** The conversations half counts an hour, as the row's column says. */
export const A2A_OPEN_CONVERSATION_WINDOW_MS = 60 * 60_000;

// Built on first use, never at module scope: the limiter starts an interval.
let sends: AuthRateLimiter | null = null;
const streams = new Map<string, number>();
const publicationStreams = new Map<string, number>();
/**
 * When each conversation was opened, oldest first, per link and address.
 *
 * Its own window rather than the send limiter's, because its number is a
 * column on each link's row and that limiter takes one number for the instance.
 * Bounded twice: a key never holds more times than its link allows, because a
 * refused first message records nothing; and a key whose times have all left
 * the window is dropped, on its next use or by the sweep below, whichever comes
 * first.
 */
const opened = new Map<string, number[]>();
const publicationOpened = new Map<string, number[]>();
const publicationSends = new Map<string, number[]>();
let sweptAtMs = 0;
let publicationOpenedSweptAtMs = 0;
let publicationSendsSweptAtMs = 0;

/**
 * The bucket an address is counted in across sends, conversations and streams:
 * the address itself, or the /64 for IPv6, which is what one subscriber is
 * handed. Counting a single IPv6 address would give that subscriber 2^64
 * allowances.
 */
export function a2aOpenConversationBucket(subject: RateLimitSubject): string {
  if (typeof subject === "object") {
    return `id:${subject.identity}`;
  }
  const address = (subject ?? "unknown").trim().split("%")[0] ?? "";
  if (!isIPv6(address)) {
    return address || "unknown";
  }
  const [head = "", tail] = address.split("::");
  const groups = (part: string): string[] => (part ? part.split(":") : []);
  // A dotted IPv4 tail is two groups wide, and it is only ever the last two.
  const width = (parts: string[]): number => parts.reduce((sum, part) => sum + (part.includes(".") ? 2 : 1), 0);
  const expanded =
    tail === undefined
      ? groups(head)
      : [
          ...groups(head),
          ...Array.from({ length: 8 - width(groups(head)) - width(groups(tail)) }, () => "0"),
          ...groups(tail),
        ];
  return `${expanded
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":")}::/64`;
}

/** The times still inside the window for one key, dropping the key when none are. */
function timesWithinWindow(map: Map<string, number[]>, key: string, windowMs: number, atMs: number): number[] {
  const times = map.get(key);
  if (!times) {
    return [];
  }
  const cutoff = atMs - windowMs;
  const firstLive = times.findIndex((time) => time > cutoff);
  if (firstLive === -1) {
    map.delete(key);
    return [];
  }
  if (firstLive > 0) {
    times.splice(0, firstLive);
  }
  return times;
}

/** At most once a minute, drop every key the window has emptied. */
function sweepOpened(atMs: number): void {
  if (atMs - sweptAtMs < WINDOW_MS) {
    return;
  }
  sweptAtMs = atMs;
  // Deleting the entry being visited is safe in a Map's own iteration.
  for (const key of opened.keys()) {
    timesWithinWindow(opened, key, A2A_OPEN_CONVERSATION_WINDOW_MS, atMs);
  }
}

/** At most once a minute, drop every publication whose send window has emptied. */
function sweepPublicationSends(atMs: number): void {
  if (atMs - publicationSendsSweptAtMs < WINDOW_MS) {
    return;
  }
  publicationSendsSweptAtMs = atMs;
  for (const key of publicationSends.keys()) {
    timesWithinWindow(publicationSends, key, WINDOW_MS, atMs);
  }
}

/** At most once a minute, drop every publication whose new-conversation window has emptied. */
function sweepPublicationOpened(atMs: number): void {
  if (atMs - publicationOpenedSweptAtMs < WINDOW_MS) {
    return;
  }
  publicationOpenedSweptAtMs = atMs;
  for (const key of publicationOpened.keys()) {
    timesWithinWindow(publicationOpened, key, WINDOW_MS, atMs);
  }
}

function sendLimiter(): AuthRateLimiter {
  // Loopback is NOT exempt: on this route loopback is the proxy in front of a
  // stranger, never a local operator.
  sends ??= createAuthRateLimiter({
    maxAttempts: A2A_OPEN_SENDS_PER_MINUTE_PER_ADDRESS,
    windowMs: WINDOW_MS,
    lockoutMs: WINDOW_MS,
    exemptLoopback: false,
  });
  return sends;
}

/** One request's view of the guard, bound to its vouched address. */
export type A2aOpenFloodGuard = {
  /** May this address bucket send now? Asks, never spends. */
  maySend: () => boolean;
  /** One ACCEPTED send for this address bucket. Called once, at the acceptance point. */
  recordAcceptedSend: () => void;
  /** May this publication accept another turn this minute? Asks, never spends. */
  maySendPublication: (params: { publicationId: string; perMinute: number; atMs: number }) => boolean;
  /** One ACCEPTED send for this publication. Called once, at the acceptance point. */
  recordAcceptedPublicationSend: (params: { publicationId: string; atMs: number }) => void;
  /** Take a stream slot (address bucket and optional publication cap), or null at a cap. The release is idempotent. */
  holdStream: (limit: number, publication?: { publicationId: string; limit: number }) => (() => void) | null;
  /** May this address open another conversation on this link now? Asks, never spends. */
  mayOpenConversation: (params: { publicationId: string; perHour: number; atMs: number }) => boolean;
  /** One OPENED conversation. Called once, at the acceptance point, for a first message only. */
  recordOpenedConversation: (params: { publicationId: string; atMs: number }) => void;
  /** May this publication open another conversation this minute? Asks, never spends. */
  mayOpenPublicationConversation: (params: { publicationId: string; perMinute: number; atMs: number }) => boolean;
  /** One OPENED conversation for this publication. Called once, at the acceptance point, for a first message only. */
  recordOpenedPublicationConversation: (params: { publicationId: string; atMs: number }) => void;
};

export function a2aOpenFloodGuardFor(subject: RateLimitSubject): A2aOpenFloodGuard {
  const bucket = a2aOpenConversationBucket(subject);
  // Hand the normalized bucket as an identity so `auth-rate-limit.ts` uses the
  // /64 key verbatim rather than rejecting CIDR notation as an invalid IP.
  const sendSubject: RateLimitSubject = typeof subject === "object" ? subject : { identity: `addr:${bucket}` };
  const openedKey = (publicationId: string): string => `${publicationId}\n${bucket}`;
  return {
    maySend: () => sendLimiter().check(sendSubject, SCOPE).allowed,
    recordAcceptedSend: () => sendLimiter().recordFailure(sendSubject, SCOPE),
    maySendPublication: ({ publicationId, perMinute, atMs }) =>
      timesWithinWindow(publicationSends, publicationId, WINDOW_MS, atMs).length < perMinute,
    recordAcceptedPublicationSend: ({ publicationId, atMs }) => {
      sweepPublicationSends(atMs);
      const times = timesWithinWindow(publicationSends, publicationId, WINDOW_MS, atMs);
      if (times.length === 0) {
        publicationSends.set(publicationId, [atMs]);
      } else {
        times.push(atMs);
      }
    },
    mayOpenConversation: ({ publicationId, perHour, atMs }) =>
      timesWithinWindow(opened, openedKey(publicationId), A2A_OPEN_CONVERSATION_WINDOW_MS, atMs).length < perHour,
    recordOpenedConversation: ({ publicationId, atMs }) => {
      sweepOpened(atMs);
      const key = openedKey(publicationId);
      const times = timesWithinWindow(opened, key, A2A_OPEN_CONVERSATION_WINDOW_MS, atMs);
      if (times.length === 0) {
        opened.set(key, [atMs]);
      } else {
        times.push(atMs);
      }
    },
    mayOpenPublicationConversation: ({ publicationId, perMinute, atMs }) =>
      timesWithinWindow(publicationOpened, publicationId, WINDOW_MS, atMs).length < perMinute,
    recordOpenedPublicationConversation: ({ publicationId, atMs }) => {
      sweepPublicationOpened(atMs);
      const times = timesWithinWindow(publicationOpened, publicationId, WINDOW_MS, atMs);
      if (times.length === 0) {
        publicationOpened.set(publicationId, [atMs]);
      } else {
        times.push(atMs);
      }
    },
    holdStream: (limit, publication) => {
      const heldAddress = streams.get(bucket) ?? 0;
      if (heldAddress >= limit) {
        return null;
      }
      const pubId = publication?.publicationId;
      const heldPublication = pubId ? (publicationStreams.get(pubId) ?? 0) : 0;
      if (publication && heldPublication >= publication.limit) {
        return null;
      }
      streams.set(bucket, heldAddress + 1);
      if (pubId) {
        publicationStreams.set(pubId, heldPublication + 1);
      }
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        const remainingAddress = (streams.get(bucket) ?? 1) - 1;
        if (remainingAddress > 0) {
          streams.set(bucket, remainingAddress);
        } else {
          streams.delete(bucket);
        }
        if (pubId) {
          const remainingPublication = (publicationStreams.get(pubId) ?? 1) - 1;
          if (remainingPublication > 0) {
            publicationStreams.set(pubId, remainingPublication);
          } else {
            publicationStreams.delete(pubId);
          }
        }
      };
    },
  };
}

export function resetA2aOpenFloodGuardForTests(): void {
  sends?.dispose();
  sends = null;
  streams.clear();
  publicationStreams.clear();
  opened.clear();
  publicationOpened.clear();
  publicationSends.clear();
  sweptAtMs = 0;
  publicationOpenedSweptAtMs = 0;
  publicationSendsSweptAtMs = 0;
}

/** For a test of the sweep: how many link-and-address keys are held. */
export function a2aOpenConversationKeysForTests(): number {
  return opened.size;
}
