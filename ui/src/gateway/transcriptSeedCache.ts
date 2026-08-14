import type { RawChatMessage } from "@/lib/message-converter";

/**
 * Seed cache for recently closed transcripts, so switching back to a chat
 * paints its messages in the same frame as the switch (stale-while-revalidate:
 * the atomic `sessions.messages.open` still runs on every open and its
 * authoritative page replaces the seed, so the gateway's subscription,
 * presence and read state are untouched).
 *
 * Deliberately tiny and short-lived -- operator decision 2026-08-14: at most
 * 4 sessions, gone after 120s. Long enough to make flick-back navigation feel
 * instant, short enough that a stale seed is only ever briefly visible before
 * the open response reconciles it.
 *
 * Entries are scoped by client instance (WeakMap) AND connection URL (key
 * prefix): the app's gateway client is a lifetime singleton that can
 * `connect()` to a different gateway later, and session keys like
 * `agent:main:main` exist on every gateway -- a URL-blind hit could paint
 * another tenant's transcript.
 */

export const TRANSCRIPT_SEED_TTL_MS = 120_000;
export const TRANSCRIPT_SEED_MAX_ENTRIES = 4;

type TranscriptSeedGateway = { httpBaseUrl: string };

type SeedEntry = {
  messages: RawChatMessage[];
  storedAt: number;
};

const seedsByClient = new WeakMap<object, Map<string, SeedEntry>>();

function seedsFor(gateway: TranscriptSeedGateway): Map<string, SeedEntry> {
  let seeds = seedsByClient.get(gateway);
  if (!seeds) {
    seeds = new Map();
    seedsByClient.set(gateway, seeds);
  }
  return seeds;
}

function seedKey(gateway: TranscriptSeedGateway, sessionKey: string): string {
  return `${gateway.httpBaseUrl}::${sessionKey}`;
}

/** The cached tail for this session, or null when absent or older than the TTL. */
export function readTranscriptSeed(
  gateway: TranscriptSeedGateway,
  sessionKey: string,
): RawChatMessage[] | null {
  const seeds = seedsByClient.get(gateway);
  if (!seeds) return null;
  const key = seedKey(gateway, sessionKey);
  const entry = seeds.get(key);
  if (!entry) return null;
  if (Date.now() - entry.storedAt > TRANSCRIPT_SEED_TTL_MS) {
    seeds.delete(key);
    return null;
  }
  return entry.messages;
}

/**
 * Store the session's current tail on chat close. An empty tail deletes any
 * previous entry instead -- after a reset it must not resurrect old rows.
 * Insertion order doubles as the eviction order: a re-store re-inserts, and
 * anything beyond the cap drops from the oldest end.
 */
export function storeTranscriptSeed(
  gateway: TranscriptSeedGateway,
  sessionKey: string,
  messages: RawChatMessage[],
): void {
  const seeds = seedsFor(gateway);
  const key = seedKey(gateway, sessionKey);
  seeds.delete(key);
  if (messages.length === 0) return;
  seeds.set(key, { messages, storedAt: Date.now() });
  while (seeds.size > TRANSCRIPT_SEED_MAX_ENTRIES) {
    const oldest = seeds.keys().next().value;
    if (oldest === undefined) break;
    seeds.delete(oldest);
  }
}
