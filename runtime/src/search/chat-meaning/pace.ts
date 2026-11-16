/**
 * The back-fill's pace and its last stored vectors, kept in memory for the
 * "Search chats by meaning" page: how fast chats are being embedded, which
 * gives the time left, and when the last one was. Every round leaves its
 * outcome here; nothing is persisted, so a restart starts again and the page
 * works the pace out anew after a few rounds.
 *
 * The pace is measured, never assumed from the job's cadence: each pair of
 * rounds where the first stopped with more still to do gives the units the
 * second embedded over the time between them, and the pace is the lower median
 * of those over the last few minutes. That leaves out the round the switch
 * starts beside the scheduled one (two rounds seconds apart read as a burst),
 * and where the work stopped (switched off, paused, failed) there is no pair:
 * the round that could not work measures nothing, and the round after it does
 * not follow on from one that stopped with more to do.
 */

export type ChatMeaningRound = {
  /** When the round ended, epoch ms. */
  at: number;
  /** The units it stored vectors for. */
  embedded: number;
  /** Whether it worked through to its end: false when it was off, could not serve, had no indexer or failed. */
  worked: boolean;
  /** Whether it stopped with more still to embed, so the next round follows on from it. */
  more: boolean;
};

/** How far back the pace looks. */
export const PACE_WINDOW_MS = 10 * 60_000;
/** Pairs needed before there is a pace: one more than a single burst can spoil. */
const PACE_MIN_PAIRS = 2;
const MAX_ROUNDS = 30;

const slot: { model?: string; rounds: ChatMeaningRound[]; lastEmbeddedAt?: number } = { rounds: [] };

/** A round's outcome on `model` (the vectors' key). Another model starts the record again. */
export function noteChatMeaningRound(model: string, round: ChatMeaningRound): void {
  if (slot.model !== model) {
    slot.model = model;
    slot.rounds = [];
    slot.lastEmbeddedAt = undefined;
  }
  slot.rounds = [...slot.rounds, round].slice(-MAX_ROUNDS);
  if (round.embedded > 0) {
    slot.lastEmbeddedAt = round.at;
  }
}

export type ChatMeaningPace = {
  /** Units embedded a minute while there is a backlog; absent until measured. */
  perMinute?: number;
  /** When the last vectors were stored on the model, epoch ms. */
  lastEmbeddedAt?: number;
};

export function chatMeaningPace(model: string, now: number): ChatMeaningPace {
  if (slot.model !== model) {
    return {};
  }
  const rates: number[] = [];
  for (let i = 1; i < slot.rounds.length; i++) {
    const before = slot.rounds[i - 1];
    const round = slot.rounds[i];
    const span = round.at - before.at;
    if (before.more && round.worked && span > 0 && now - before.at <= PACE_WINDOW_MS) {
      rates.push((round.embedded * 60_000) / span);
    }
  }
  rates.sort((a, b) => a - b);
  const perMinute = rates.length >= PACE_MIN_PAIRS ? rates[Math.floor((rates.length - 1) / 2)] : undefined;
  return {
    ...(perMinute !== undefined && perMinute > 0 ? { perMinute } : {}),
    ...(slot.lastEmbeddedAt !== undefined ? { lastEmbeddedAt: slot.lastEmbeddedAt } : {}),
  };
}

export function resetChatMeaningPaceForTests(): void {
  slot.model = undefined;
  slot.rounds = [];
  slot.lastEmbeddedAt = undefined;
}
