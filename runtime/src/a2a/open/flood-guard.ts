/**
 * The ONE always-on guard the open endpoint has: per client address.
 *
 * Every accepted message on a public link is a model turn the operator pays
 * for, and the caller is anybody. So before the endpoint is lit there is one
 * flood guard, keyed on the address a trusted proxy vouched for
 * (`http/client-address.ts`, the platform's own resolver), with three halves:
 *
 *   sends          ACCEPTED messages a minute from one address. A person
 *                  typing never meets it; past it the address waits a minute.
 *   conversations  conversations OPENED an hour on one link from one address,
 *                  an IPv6 address counted by its /64, the row's
 *                  `newConversationsPerHourPerAddress`. Each one is a chat in
 *                  the operator's own list, and the send guard alone let one
 *                  address put 3,600 of them there an hour (the public
 *                  endpoint review's N8).
 *   streams        replies held open at once from one address, which bounds
 *                  the transcript polls a stranger can keep running.
 *
 * THE SAME RULE AS EVERY LIMITER THIS ROUND. Asking spends nothing; a send and
 * an opened conversation are recorded ONCE, at the acceptance point, after
 * every refusal; and nothing ever resets a bucket, so a refusal neither costs a
 * slot nor clears one.
 *
 * WHAT IT IS NOT. The design's other always-on guards (per conversation and
 * per publication a minute, concurrent conversations, the stream deadline, the
 * round-trip ceiling) are NOT built; their numbers sit in
 * `A2A_OPEN_DEFAULT_CAPS` with no reader.
 *
 * AND IT IS ONLY AS GOOD AS THE PROXY CONFIGURATION. Behind a reverse proxy
 * that `gateway.trustedProxies` does not list, the socket peer IS the proxy
 * and every visitor shares one bucket. The resolver is honest about that; an
 * operator has to list their proxy for this guard to be per visitor.
 *
 * The sends half is the existing limiter (`gateway/auth-rate-limit.ts`), used
 * as a counter of accepted sends rather than of failures: `recordFailure` is
 * its "count one", and a full window locks the address out for one window.
 */

import { isIPv6 } from "node:net";
import { createAuthRateLimiter, type AuthRateLimiter, type RateLimitSubject } from "../../gateway/auth-rate-limit.js";
import { A2A_OPEN_SENDS_PER_MINUTE_PER_ADDRESS } from "./types.js";

const SCOPE = "a2a-open-send";
const WINDOW_MS = 60_000;
/** The conversations half counts an hour, as the row's column says. */
export const A2A_OPEN_CONVERSATION_WINDOW_MS = 60 * 60_000;

// Built on first use, never at module scope: the limiter starts an interval.
let sends: AuthRateLimiter | null = null;
const streams = new Map<string, number>();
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
let sweptAtMs = 0;

/**
 * The bucket an address's conversations are counted in: the address itself,
 * or the /64 for IPv6, which is what one subscriber is handed. Counting a
 * single IPv6 address would give that subscriber 2^64 allowances.
 */
export function a2aOpenConversationBucket(subject: RateLimitSubject): string {
  if (typeof subject === "object") {
    return `id:${subject.identity}`;
  }
  const address = (subject ?? "unknown").split("%")[0] ?? "";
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
function openedWithinWindow(key: string, atMs: number): number[] {
  const times = opened.get(key);
  if (!times) {
    return [];
  }
  const cutoff = atMs - A2A_OPEN_CONVERSATION_WINDOW_MS;
  const firstLive = times.findIndex((time) => time > cutoff);
  if (firstLive === -1) {
    opened.delete(key);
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
    openedWithinWindow(key, atMs);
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
  /** May this address send now? Asks, never spends. */
  maySend: () => boolean;
  /** One ACCEPTED send. Called once, at the acceptance point. */
  recordAcceptedSend: () => void;
  /** Take a stream slot, or null at the cap. The release is idempotent. */
  holdStream: (limit: number) => (() => void) | null;
  /** May this address open another conversation on this link now? Asks, never spends. */
  mayOpenConversation: (params: { publicationId: string; perHour: number; atMs: number }) => boolean;
  /** One OPENED conversation. Called once, at the acceptance point, for a first message only. */
  recordOpenedConversation: (params: { publicationId: string; atMs: number }) => void;
};

export function a2aOpenFloodGuardFor(subject: RateLimitSubject): A2aOpenFloodGuard {
  const streamKey = typeof subject === "object" ? `id:${subject.identity}` : (subject ?? "unknown");
  const bucket = a2aOpenConversationBucket(subject);
  const openedKey = (publicationId: string): string => `${publicationId}\n${bucket}`;
  return {
    maySend: () => sendLimiter().check(subject, SCOPE).allowed,
    recordAcceptedSend: () => sendLimiter().recordFailure(subject, SCOPE),
    mayOpenConversation: ({ publicationId, perHour, atMs }) =>
      openedWithinWindow(openedKey(publicationId), atMs).length < perHour,
    recordOpenedConversation: ({ publicationId, atMs }) => {
      sweepOpened(atMs);
      const key = openedKey(publicationId);
      const times = openedWithinWindow(key, atMs);
      if (times.length === 0) {
        opened.set(key, [atMs]);
      } else {
        times.push(atMs);
      }
    },
    holdStream: (limit) => {
      const held = streams.get(streamKey) ?? 0;
      if (held >= limit) {
        return null;
      }
      streams.set(streamKey, held + 1);
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        const remaining = (streams.get(streamKey) ?? 1) - 1;
        if (remaining > 0) {
          streams.set(streamKey, remaining);
        } else {
          streams.delete(streamKey);
        }
      };
    },
  };
}

export function resetA2aOpenFloodGuardForTests(): void {
  sends?.dispose();
  sends = null;
  streams.clear();
  opened.clear();
  sweptAtMs = 0;
}

/** For a test of the sweep: how many link-and-address keys are held. */
export function a2aOpenConversationKeysForTests(): number {
  return opened.size;
}
