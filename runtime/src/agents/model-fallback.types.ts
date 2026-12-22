import type { GatewayDrainCause } from "../process/command-queue.js";
import type { FailoverReason } from "./pi-embedded-helpers.js";

export type ModelCandidate = {
  provider: string;
  model: string;
  /**
   * Optional hard payer-affinity allowlist from `@profileId` chain entries or migrated
   * router pins. Restricts account selection and in-run sibling rotation strictly to
   * these profiles (never widening onto direct or other-router accounts).
   */
  allowedProfileIds?: string[];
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
  /** The recommended model was refused and its provider's next one took over: the chat keeps following the
   * recommendation, so this attempt never pins the model that answered. */
  recommendationMoved?: true;
  /** Earliest recovery (epoch ms) for a clocked skip: the soonest cooldown
   * expiry among the provider's profiles. */
  until?: number;
  /** Why the runtime refused the work, when the reason is
   * `gateway_restarting`: a restart is coming back, a stop may not, and the
   * card must not promise a return it cannot make (#546). Read at the walk,
   * so the presenter stays a pure function of what it was given. */
  drainCause?: GatewayDrainCause;
  /** Routers that refused Arc's own key for this candidate's accounts, by label: the failure card names them, and
   * does not call the walk rate-limited when a fixed key is what it needs (T-1206). */
  keyRejectedBy?: string[];
  /** When a rate-limit cooldown applies only to this model (e.g. on a router connection) rather than the whole account. */
  limitScope?: "model" | "account";
  /** Operator-facing label of the limited account (omitted on outsider turns). */
  accountLabel?: string;
  /** Recorded usage-cooldown reason from the auth store (e.g. "rate-limit-burst", "5h-limit") when every active candidate profile is in an active usage cooldown. */
  cooldownReason?: string;
};
