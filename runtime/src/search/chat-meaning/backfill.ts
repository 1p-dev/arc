import { embeddingModelKey } from "../../embeddings/model-key.js";
import { EmbeddingModelTurnedOffError } from "../../embeddings/turned-off-error.js";
import { TimeoutError, withTimeout } from "../../infra/timeout.js";
import { safeFailureMessage } from "../../logging/safe-failure-message.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { ChatMeaningDeps } from "./deps.js";
import { noteChatMeaningRound } from "./pace.js";
import { indexModelOff } from "./paused.js";
import { noteChatMeaningProblem } from "./problem.js";

/**
 * The back-fill: a gateway background job, doing work only while "Search
 * chats by meaning" is on (private-repo/1p/plans/semantic-chat-search/sections/02-the-built-in-chat-provider.md#back-fill).
 *
 * Each round asks the indexer for a small batch of chat units still to embed on
 * the bound model, newest first, embeds them in one call and stores the
 * vectors, up to a cap per round; the pause between batches is the time
 * between rounds. A round runs in the gateway's one maintenance queue, so it
 * stays short: two batches, no waiting inside it, and a deadline below the
 * queue's ceiling. Switching on back-fills every existing chat this way
 * (operator decision, 2026-11-15), and the same loop picks up new titles and
 * compaction reports, so nothing hooks the chat events. When nothing is
 * pending the indexer sweeps the vectors of chats that have gone.
 *
 * A failure of the bound model ends the round and stands on the card until a
 * round works; the model is never changed to another. A bound model turned off
 * for Memory search, or ignored, embeds nothing and is no failure: the page
 * says which it is, and the first round after it is undone carries on. Every
 * round on a bound model leaves its outcome for the page's pace and time left
 * (pace.ts).
 */

const log = createSubsystemLogger("chat-meaning");

export const BACKFILL_BATCH = 32;
export const BACKFILL_BATCHES_PER_ROUND = 2;
/** About 3,800 units an hour while there is a back-fill, and one cheap call to the indexer a minute after it. */
export const BACKFILL_INTERVAL_MS = 60_000;
/** Below the maintenance queue's 30-second ceiling, so a slow provider never holds the other jobs past it. */
export const BACKFILL_ROUND_DEADLINE_MS = 25_000;

export type BackfillOutcome =
  | { ran: false; why: "off" | "no-indexer" | "cannot-serve" }
  | { ran: true; embedded: number; batches: number; done: boolean };

export async function runChatMeaningRound(deps: ChatMeaningDeps): Promise<BackfillOutcome> {
  const state = deps.store.read();
  if (!state.binding) {
    return { ran: false, why: "off" };
  }
  const boundKey = embeddingModelKey(state.binding);
  // A round that worked and stopped with more to do is followed on by the next one; any other ends a run of work.
  const note = (embedded: number, outcome: { worked: boolean; more: boolean }) =>
    noteChatMeaningRound(boundKey, { at: deps.now().getTime(), embedded, ...outcome });
  const stopped = { worked: false, more: false };
  if (!state.on) {
    note(0, stopped);
    return { ran: false, why: "off" };
  }
  const opened = await deps.open(state.binding);
  if (!opened.ok) {
    noteChatMeaningProblem(indexModelOff(opened) ? undefined : opened.reason);
    note(0, stopped);
    log.info(`evt=chat_meaning_backfill_held reason=${opened.unavailable?.reason ?? "unavailable"}`);
    return { ran: false, why: "cannot-serve" };
  }
  const embedder = opened.embedder;
  const model = embedder.modelKey;
  let embedded = 0;
  let batches = 0;
  let done = false;
  try {
    while (batches < BACKFILL_BATCHES_PER_ROUND) {
      // The operator may have switched off or rebuilt meanwhile (opening the model and each batch take time): the
      // round stops, and the next one follows the new state.
      const now = deps.store.read();
      if (!now.on || now.changedAt !== state.changedAt) {
        break;
      }
      const pending = await deps.vectors.pending(model, BACKFILL_BATCH);
      if (!pending) {
        note(embedded, stopped);
        return { ran: false, why: "no-indexer" };
      }
      if (pending.units.length === 0) {
        done = true;
        break;
      }
      const vectors = await deps.embedDocuments(
        embedder,
        pending.units.map((unit) => unit.text),
      );
      await deps.vectors.upsert(
        model,
        pending.units.map((unit, index) => ({
          docId: unit.docId,
          vector: vectors[index] ?? [],
          ...(unit.textKey !== undefined ? { textKey: unit.textKey } : {}),
        })),
      );
      embedded += pending.units.length;
      batches++;
      if (pending.units.length < BACKFILL_BATCH) {
        done = true;
        break;
      }
    }
  } catch (error) {
    if (error instanceof EmbeddingModelTurnedOffError) {
      noteChatMeaningProblem(undefined);
      note(embedded, stopped);
      log.info(`evt=chat_meaning_backfill_held reason=model-off embedded=${embedded} batches=${batches}`);
      return { ran: false, why: "cannot-serve" };
    }
    const message = safeFailureMessage(error instanceof Error ? error.message : String(error), { maxChars: 300 });
    noteChatMeaningProblem(`Embedding failed on ${embedder.binding.model}: ${message}`);
    note(embedded, stopped);
    log.warn(`evt=chat_meaning_backfill_failed model=${model} embedded=${embedded} batches=${batches}`);
    throw new Error(`chat meaning back-fill failed on ${model}: ${message}`, { cause: error });
  }
  noteChatMeaningProblem(undefined);
  note(embedded, { worked: true, more: !done });
  if (embedded > 0) {
    log.info(`evt=chat_meaning_backfill model=${model} embedded=${embedded} batches=${batches} done=${done}`);
  }
  return { ran: true, embedded, batches, done };
}

/** One round at a time, whoever asks: the scheduled job, or the switch and the rebuild starting one at once. */
let inFlight: Promise<BackfillOutcome> | null = null;

export function runChatMeaningRoundOnce(deps: ChatMeaningDeps): Promise<BackfillOutcome> {
  if (!inFlight) {
    inFlight = runChatMeaningRound(deps).finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

/**
 * The scheduled job's run: one round inside the deadline. A round past it goes
 * on by itself and holds no queue; the next run joins it rather than start another.
 */
export async function runScheduledChatMeaningRound(deps: ChatMeaningDeps): Promise<void> {
  try {
    await withTimeout(() => runChatMeaningRoundOnce(deps), {
      timeoutMs: BACKFILL_ROUND_DEADLINE_MS,
      label: "chat meaning back-fill round",
    });
  } catch (error) {
    // A slow round is not a failed one: it goes on outside the queue, and says how it ended when it does.
    if (TimeoutError.is(error)) {
      log.info(`evt=chat_meaning_backfill_slow deadlineMs=${BACKFILL_ROUND_DEADLINE_MS}`);
      return;
    }
    throw error;
  }
}
