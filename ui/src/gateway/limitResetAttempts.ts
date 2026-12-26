import type { GatewayClient } from "./client";
import type { UnconfirmedLimitReset } from "./limitResets";
import { adoptProviderUsageSnapshot, invalidateProviderUsage, type ProviderUsageSnapshot } from "./providerUsage";
import { GatewayRequestError } from "./requestError";
import type { ResponseFrame } from "./types";

/**
 * Using a limit reset (`providers.useLimitReset`). A reset can't be given back, so:
 *
 * - One confirm is one attempt with one id, and one press sends one request.
 * - The attempt is kept here, not in the window, so closing the window mid-request loses nothing.
 * - Anything short of a clear answer is `unconfirmed`, and is only ever repeated with the same id, which the provider
 *   counts once.
 */

type AttemptIds = {
  resetId: string;
  attemptId: string;
  startedAt: number;
  /** When the list the reset was picked from was read (`limitResetsReadAt`). */
  listReadAt?: number;
};

export type RunningAttempt = AttemptIds & {
  phase: "running";
  /** The same attempt sent again, after an answer that left it unconfirmed. */
  repeat?: true;
};
export type UnconfirmedAttempt = AttemptIds & {
  phase: "unconfirmed";
  /** Until when the same attempt may be repeated (epoch ms). */
  retryUntil?: number;
  /** The runtime itself didn't answer, rather than the provider. */
  noAnswer?: true;
  /** The runtime's own sentence, when it turned a repeat down. */
  message?: string;
};
export type UsedAttempt = AttemptIds & {
  phase: "used";
  answeredAt: number;
  /**
   * How the account stands after it: `free` when its pause is lifted and no limit that holds it still reads full,
   * `full` or `paused` when one of those stands, and `unread` when its limits weren't read again.
   */
  account: "free" | "full" | "paused" | "unread";
};
/** The provider's clear answers that no reset was used. */
const PROVIDER_REFUSALS = ["nothing_to_reset", "none_left", "not_usable"] as const;
export type ProviderRefusal = (typeof PROVIDER_REFUSALS)[number];

export type RefusedAttempt = AttemptIds & {
  phase: "refused";
  answeredAt: number;
  why: ProviderRefusal | "not_sent" | "rejected" | "held";
  /** The runtime's own sentence, with `rejected` and `held`. */
  message?: string;
};
export type LimitResetAttempt = RunningAttempt | UnconfirmedAttempt | UsedAttempt | RefusedAttempt;

/** Using a reset, reading the usage again and lifting a router's pause can take about a minute. */
const USE_LIMIT_MS = 90_000;
/** How long the same attempt may be repeated when no answer said until when. */
const UNTOLD_RETRY_MS = 10 * 60_000;
/** How long an outcome stays on the account's window, which may be opened again meanwhile. */
const OUTCOME_SHOWN_MS = 5 * 60_000;

const attempts = new Map<string, LimitResetAttempt>();
const listeners = new Set<() => void>();

function put(profileId: string, attempt: LimitResetAttempt): void {
  attempts.set(profileId, attempt);
  for (const listener of listeners) listener();
}

export function subscribeLimitResetAttempts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getLimitResetAttempt(profileId: string): LimitResetAttempt | undefined {
  return attempts.get(profileId);
}

/** For tests: forget every attempt. */
export function resetLimitResetAttemptsForTests(): void {
  attempts.clear();
}

const retryEnd = (attempt: UnconfirmedAttempt): number => attempt.retryUntil ?? attempt.startedAt + UNTOLD_RETRY_MS;

/**
 * What stands for an account now, from this page's own attempt and the one the runtime reports as unconfirmed (after a
 * reload, or from another tab). This page's attempt wins while it is running or unconfirmed. Once it can't be repeated
 * any more, a reading taken after that (`readAt`) with nothing unconfirmed ends it. A clear outcome of an attempt
 * always stands over a report that the same attempt is unconfirmed, which can only be from before it.
 */
export function standingAttempt(
  local: LimitResetAttempt | undefined,
  reported: UnconfirmedLimitReset | undefined,
  readAt: number | undefined,
  now: number,
): LimitResetAttempt | undefined {
  if (local?.phase === "running") return local;
  if (local?.phase === "unconfirmed") {
    const told = reported?.attemptId === local.attemptId ? reported.retryUntil : undefined;
    const retryUntil = local.retryUntil ?? told ?? retryEnd(local);
    const settled = !reported && readAt !== undefined && readAt > retryUntil && now >= retryUntil;
    return settled ? undefined : { ...local, retryUntil };
  }
  if (reported && reported.attemptId !== local?.attemptId) return { ...reported, phase: "unconfirmed", startedAt: 0 };
  return local && now - local.answeredAt < OUTCOME_SHOWN_MS ? local : undefined;
}

type Answer = Record<string, unknown>;

function readAnswer(response: ResponseFrame): Answer | undefined {
  const payload = response.payload;
  return response.ok && payload && typeof payload === "object" ? (payload as Answer) : undefined;
}

/** The usage read after the use. A failed or old reading says nothing about room, so it doesn't count as one. */
function readBackUsage(answer: Answer | undefined, profileId: string): ProviderUsageSnapshot | undefined {
  const usage = answer?.usage as ProviderUsageSnapshot | undefined;
  if (!usage || typeof usage !== "object" || usage.profileId !== profileId || !Array.isArray(usage.windows)) {
    return undefined;
  }
  return usage.error || usage.refreshIssue || usage.stale ? undefined : usage;
}

function accountAfterUse(answer: Answer, readBack: boolean): UsedAttempt["account"] {
  if (!readBack) return "unread";
  if (answer.stillBlocked !== false) return "full";
  return answer.cooldownCleared === true ? "free" : "paused";
}

/** The runtime's refusals (`details.code`). Each means it sent nothing for this request. */
const HELD_BY_ANOTHER = ["busy", "unconfirmed_attempt"];
const REFUSALS = [...HELD_BY_ANOTHER, "not_available", "too_late", "not_saved"];
/** After these, the same attempt can't be repeated any more. */
const ENDS_REPEATS = ["too_late", "unconfirmed_attempt"];

/** A request the runtime turned down, or undefined when its error doesn't say that nothing was sent. */
function attemptAfterRefusal(
  ids: AttemptIds,
  error: ResponseFrame["error"],
  earlier: UnconfirmedAttempt | undefined,
): LimitResetAttempt | undefined {
  const code = REFUSALS.find((known) => known === error?.details?.code);
  if (!code && error?.code !== "INVALID_REQUEST") return undefined;
  const answeredAt = Date.now();
  const message = error?.message;
  if (!earlier) {
    const why = code && HELD_BY_ANOTHER.includes(code) ? "held" : "rejected";
    return { ...ids, phase: "refused", answeredAt, why, message };
  }
  // A refused repeat says nothing about the first try, which may have used the reset.
  const ended = !code || ENDS_REPEATS.includes(code);
  const retryUntil = ended ? answeredAt : earlier.retryUntil;
  return { ...ids, phase: "unconfirmed", message, ...(retryUntil === undefined ? {} : { retryUntil }) };
}

/** What an answer means. Only an outcome this page knows ends an attempt; everything else leaves it unconfirmed. */
function attemptAfter(
  ids: AttemptIds,
  response: ResponseFrame,
  readBack: boolean,
  earlier: UnconfirmedAttempt | undefined,
): LimitResetAttempt {
  const answer = readAnswer(response);
  const answeredAt = Date.now();
  if (answer?.outcome === "used" || answer?.outcome === "already_used") {
    return { ...ids, phase: "used", answeredAt, account: accountAfterUse(answer, readBack) };
  }
  // Told of a repeat, these don't say what the first try did.
  const refusal = earlier ? undefined : PROVIDER_REFUSALS.find((known) => known === answer?.outcome);
  if (refusal) return { ...ids, phase: "refused", answeredAt, why: refusal };
  const refused = response.ok ? undefined : attemptAfterRefusal(ids, response.error, earlier);
  if (refused) return refused;
  const told = answer?.retryUntil;
  const retryUntil = typeof told === "number" && Number.isFinite(told) ? told : earlier?.retryUntil;
  return { ...ids, phase: "unconfirmed", ...(retryUntil === undefined ? {} : { retryUntil }) };
}

async function send(
  gw: GatewayClient,
  profileId: string,
  ids: AttemptIds,
  earlier?: UnconfirmedAttempt,
): Promise<void> {
  put(profileId, { ...ids, phase: "running", ...(earlier ? { repeat: true as const } : {}) });
  let next: LimitResetAttempt;
  try {
    const response = await gw.request(
      "providers.useLimitReset",
      { profileId, resetId: ids.resetId, attemptId: ids.attemptId },
      { timeoutMs: USE_LIMIT_MS },
    );
    const usage = readBackUsage(readAnswer(response), profileId);
    if (usage) adoptProviderUsageSnapshot(usage);
    next = attemptAfter(ids, response, usage !== undefined, earlier);
  } catch (error) {
    const neverSent = error instanceof GatewayRequestError && error.reason === "not_connected";
    next =
      neverSent && !earlier
        ? { ...ids, phase: "refused", answeredAt: Date.now(), why: "not_sent" }
        : {
            ...ids,
            phase: "unconfirmed",
            noAnswer: true,
            ...(earlier?.retryUntil === undefined ? {} : { retryUntil: earlier.retryUntil }),
          };
  }
  put(profileId, next);
  invalidateProviderUsage();
}

/** A new attempt, from a confirm. Does nothing while another on this account is running or can still be repeated. */
export function startLimitReset(
  gw: GatewayClient,
  profileId: string,
  { resetId, listReadAt }: Pick<AttemptIds, "resetId" | "listReadAt">,
): void {
  const held = attempts.get(profileId);
  if (held?.phase === "running" || (held?.phase === "unconfirmed" && Date.now() < retryEnd(held))) return;
  void send(gw, profileId, { resetId, attemptId: crypto.randomUUID(), startedAt: Date.now(), listReadAt });
}

/** The same attempt again, with the same id. False when it can't be repeated any more; nothing is sent then. */
export function repeatLimitReset(gw: GatewayClient, profileId: string, attempt: UnconfirmedAttempt): boolean {
  if (attempts.get(profileId)?.phase === "running") return true;
  if (Date.now() >= retryEnd(attempt)) return false;
  const { resetId, attemptId, startedAt, listReadAt } = attempt;
  void send(gw, profileId, { resetId, attemptId, startedAt, listReadAt }, attempt);
  return true;
}
