/**
 * The notice for a pin the pool's account list passes over for one turn.
 *
 * A chat pinned to a model that no account in its pool serves keeps its pin, and the turn runs on the
 * route instead (the pool payer fence in `commands/agent.ts` and `auto-reply/reply/model-selection.ts`).
 * That is not a repin (`reconcile-model-pin.ts`): nothing about the stored pin changes. It is recorded
 * as the session's `temporaryFallback`, marked `poolFence`, which the web UI shows through
 * `chat.activity` and channel and API replies carry once (`repin-notice-delivery.ts`). The mark is
 * cleared when the pin serves again.
 */

import { formatAvailabilityExplanation } from "../canon/availability-verdict.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("model-router");

type ModelRef = { provider: string; model: string };
export type PoolFenceFallback = NonNullable<SessionEntry["temporaryFallback"]> & { poolFence: true };

function refKey(ref: ModelRef): string {
  return `${ref.provider}/${ref.model}`;
}

/** The fallback record for a pin the pool fence passed over, with the canon's sentence as its reason. */
export function buildPoolFenceFallback(params: {
  pinned: ModelRef;
  route: ModelRef;
  poolName: string;
}): PoolFenceFallback {
  const pinnedModel = refKey(params.pinned);
  return {
    active: true,
    pinnedModel,
    fallbackModel: refKey(params.route),
    reason: formatAvailabilityExplanation({
      reason: "not_in_pool",
      kind: "chat",
      provider: params.pinned.provider,
      modelLabel: pinnedModel,
      poolName: params.poolName,
    }),
    poolFence: true,
  };
}

/** Told once to a chat that keeps its model and loses the account picked for it. */
export const PICKED_ACCOUNT_CLEARED =
  "The account picked for this chat can't be used for it any more, so Arc now chooses the account";

/** Why another account answers while a picked one is unlisted. It also tells such a record from a pool's own. */
const UNLISTED_ACCOUNT_REASON =
  "the router doesn't list the account picked for this chat right now, so another account answers while one can. The pick is kept";

/**
 * The record for a pick passed over because its router doesn't list the account right now. Told as a pool's is: the
 * pick stays saved, and the turn runs on another account. A chat with only an account picked has no model of its own:
 * without `pinned` the route's stands on both sides.
 */
export function buildUnlistedAccountFallback(params: { pinned?: ModelRef; route: ModelRef }): PoolFenceFallback {
  return {
    active: true,
    pinnedModel: refKey(params.pinned ?? params.route),
    fallbackModel: refKey(params.route),
    reason: UNLISTED_ACCOUNT_REASON,
    poolFence: true,
  };
}

/** The pool-fence fallback the entry holds, if any. */
export function poolFenceFallbackOf(entry: SessionEntry | undefined): PoolFenceFallback | undefined {
  const fallback = entry?.temporaryFallback;
  return fallback?.active && fallback.poolFence === true ? (fallback as PoolFenceFallback) : undefined;
}

/**
 * Clears the record of an unlisted account once no pick of the chat waits for its router. A pick of an account alone
 * names no model that could serve again, so nothing else would clear it.
 */
export async function clearUnlistedAccountFallback(params: {
  entry: SessionEntry | undefined;
  storePath?: string;
  sessionKey?: string;
}): Promise<void> {
  if (poolFenceFallbackOf(params.entry)?.reason === UNLISTED_ACCOUNT_REASON) {
    await clearPoolFenceFallback(params);
  }
}

function sameFallback(a: SessionEntry["temporaryFallback"], b: PoolFenceFallback): boolean {
  return (
    a?.active === true &&
    a.poolFence === true &&
    a.pinnedModel === b.pinnedModel &&
    a.fallbackModel === b.fallbackModel &&
    a.reason === b.reason
  );
}

async function writeTemporaryFallback(params: {
  storePath?: string;
  sessionKey?: string;
  decide: (current: SessionEntry) => Partial<SessionEntry> | null;
}): Promise<void> {
  if (!params.storePath || !params.sessionKey) {
    return;
  }
  try {
    const { updateSessionStoreEntry } = await import("../config/sessions/store.js");
    await updateSessionStoreEntry({
      storePath: params.storePath,
      sessionKey: params.sessionKey,
      update: async (current) => params.decide(current),
    });
  } catch (err) {
    log.warn(
      `pool fence notice write for chat ${params.sessionKey} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Records that this turn passed over the pin. Writes only when the record changes, so a chat that
 * stays fenced is written once, not every turn. The stored pin is not touched. True when the record is new.
 */
export async function recordPoolFenceFallback(params: {
  entry: SessionEntry | undefined;
  storePath?: string;
  sessionKey?: string;
  fallback: PoolFenceFallback;
}): Promise<boolean> {
  const entry = params.entry;
  if (!entry || sameFallback(entry.temporaryFallback, params.fallback)) {
    return false;
  }
  entry.temporaryFallback = params.fallback;
  log.info(
    `pin passed over for chat ${params.sessionKey ?? "unknown"} from ${params.fallback.pinnedModel} to ${params.fallback.fallbackModel}: ${params.fallback.reason}`,
  );
  await writeTemporaryFallback({
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    decide: (current) =>
      sameFallback(current.temporaryFallback, params.fallback) ? null : { temporaryFallback: params.fallback },
  });
  return true;
}

/** Clears a pool-fence record once the pin serves again. Any other fallback record is left alone. */
export async function clearPoolFenceFallback(params: {
  entry: SessionEntry | undefined;
  storePath?: string;
  sessionKey?: string;
}): Promise<void> {
  const held = poolFenceFallbackOf(params.entry);
  if (!params.entry || !held) {
    return;
  }
  // The episode ends here, so its sent mark goes too: a later fence on the same models is told again.
  delete params.entry.temporaryFallback;
  delete params.entry.poolFenceNoticeSentKey;
  await writeTemporaryFallback({
    storePath: params.storePath,
    sessionKey: params.sessionKey,
    decide: (current) =>
      current.temporaryFallback?.poolFence === true && current.temporaryFallback.pinnedModel === held.pinnedModel
        ? { temporaryFallback: undefined, poolFenceNoticeSentKey: undefined }
        : null,
  });
}
