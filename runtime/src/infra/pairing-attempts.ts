/**
 * What a wrong code costs.
 *
 * One rule, shared by every pairing flow that hands a human a code: a miss
 * costs one attempt, and the last one burns the record outright rather than
 * leaving it to be ground against a list of candidates. The person who owns the
 * code never needs the final try, so anything that does is not that person.
 *
 * Extracted from `device-code.ts`, which had it inline, so the A2A peer pairing
 * in `../a2a/` uses the same rule rather than a second copy of it that drifts.
 * Deliberately a pure decision over two numbers: the two callers keep very
 * different stores (a JSON file under `devices/` and a table in `easy.db`) and
 * only the policy is shared.
 */

export type PairingAttemptOutcome =
  /** The record is spent: delete it, and tell the caller it is out of attempts. */
  | { kind: "burn" }
  /** Still alive: persist this attempt count and report an ordinary miss. */
  | { kind: "count"; attempts: number };

export function recordFailedPairingAttempt(params: {
  /** Attempts already recorded against this record, before this miss. */
  attempts: number;
  maxAttempts: number;
}): PairingAttemptOutcome {
  const attempts = params.attempts + 1;
  return attempts >= params.maxAttempts ? { kind: "burn" } : { kind: "count", attempts };
}
