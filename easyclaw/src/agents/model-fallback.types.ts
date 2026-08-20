import type { FailoverReason } from "./pi-embedded-helpers.js";

export type ModelCandidate = {
  provider: string;
  model: string;
};

export type FallbackAttempt = {
  provider: string;
  model: string;
  error: string;
  reason?: FailoverReason;
  status?: number;
  code?: string;
  /** The candidate was actually sent the request and failed; absent = it was
   * passed over before dispatch (cooldown, capability, fit). The explainer's
   * trace reads `failed` vs `skipped` from this, never from the error text. */
  dispatched?: true;
  /** Earliest recovery (epoch ms) for a clocked skip: the soonest cooldown
   * expiry among the provider's profiles. */
  until?: number;
};
