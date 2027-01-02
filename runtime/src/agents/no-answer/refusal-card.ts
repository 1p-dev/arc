/**
 * The card of a turn that was refused before any model was asked, or whose reason only the owner may read. It is held
 * beside the error or the result, never on it: an error's own reason decides whether a queue tries again, and a
 * result's `meta` goes to clients.
 */

import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../../canon/account-pools-unreadable.js";
import {
  nothingToAskCard,
  presentTerminalModelFailure,
  type TerminalModelFailurePresentation,
} from "../model-fallback-failure.js";
import {
  isAccountPoolListUnreadable,
  POOL_NATIVE_HARNESS_ID,
  readAccountPool,
  resolvePoolAllowedHarnessesPolicy,
  UNREADABLE_ACCOUNT_POOL_ID,
} from "../routing/pools-store.js";
import type { NoAnswerCause } from "./types.js";

const cards = new WeakMap<object, TerminalModelFailurePresentation>();

/** The same error, with the card the owner reads for it. */
export function withRefusalCard<E extends Error>(error: E, card: TerminalModelFailurePresentation | undefined): E {
  if (card) {
    cards.set(error, card);
  }
  return error;
}

export function refusalCardOf(error: unknown): TerminalModelFailurePresentation | undefined {
  return typeof error === "object" && error !== null ? cards.get(error) : undefined;
}

/** A refusal's own sentence, with the cause the card draws. */
export function refusalCard(
  title: string,
  message: string,
  cause: NoAnswerCause,
  /** The refused message was the owner's own. */
  ownMessage = false,
): TerminalModelFailurePresentation {
  return {
    ...presentTerminalModelFailure({ attempts: [], reason: "no_usable_account" }),
    title,
    message,
    why: message,
    noAnswer: nothingToAskCard(cause, ownMessage),
  };
}

type RefusedPool = { poolId?: string; poolName?: string; poolExists?: boolean };

function poolCause({ poolId, poolName, poolExists }: RefusedPool, reason: string): NoAnswerCause | undefined {
  if (reason === ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL || poolId === UNREADABLE_ACCOUNT_POOL_ID) {
    return { reason: "pools_unreadable" };
  }
  if (!poolId) {
    return undefined;
  }
  const named = { reason: "pool_no_chat_account" as const, poolId, ...(poolName ? { pool: poolName } : {}) };
  if (poolExists === false) {
    return { ...named, poolState: "gone" };
  }
  try {
    const pool = readAccountPool(poolId);
    if (pool?.disabledKinds?.chat === true) {
      return { ...named, poolState: "chat_off" };
    }
    if (!pool || pool.accountOrder.length > 0) {
      // A pool with accounts was refused for something else, which its own sentence says.
      return undefined;
    }
    const harnesses = resolvePoolAllowedHarnessesPolicy(pool);
    if (
      harnesses.mode === "invalid" ||
      (harnesses.mode === "restricted" && !harnesses.harnesses.includes(POOL_NATIVE_HARNESS_ID))
    ) {
      return undefined;
    }
    // An unreadable list reads back empty; it isn't an empty pool.
    return isAccountPoolListUnreadable(poolId) ? { reason: "pools_unreadable" } : named;
  } catch {
    return undefined;
  }
}

/** Why the chat's pool refused the turn. Undefined where no cause of the card fits: the sentence stands alone. */
export function poolRefusalCard(
  pool: RefusedPool,
  reason: string,
  ownMessage = false,
): TerminalModelFailurePresentation | undefined {
  const cause = poolCause(pool, reason);
  return cause && refusalCard("No account can answer", reason, cause, ownMessage);
}

/** Keeps the owner's card of a finished run beside its result's `meta`. */
export function noteOwnersCard(meta: object, card: TerminalModelFailurePresentation): void {
  cards.set(meta, card);
}

/** The error to record for the owner of a chat somebody outside writes in: with the run's own card, when it left one. */
export function ownersFailureOf(meta: { error?: unknown }, message: string): unknown {
  const card = cards.get(meta);
  return card ? withRefusalCard(new Error(message), card) : meta.error;
}
