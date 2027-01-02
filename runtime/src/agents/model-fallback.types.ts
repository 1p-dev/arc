import type { GatewayDrainCause } from "../process/command-queue.js";
import type { FailoverReason } from "./pi-embedded-helpers.js";
import type { RemovedAccount } from "./routing/removed-accounts.js";

export type ModelCandidate = {
  provider: string;
  model: string;
  /**
   * Optional hard payer-affinity allowlist from `@profileId` chain entries or migrated
   * router pins. Restricts account selection and in-run sibling rotation strictly to
   * these profiles (never widening onto direct or other-router accounts).
   */
  allowedProfileIds?: string[];
  /** They are in the order to ask them (`routing/route-accounts.ts`). */
  allowedInOrder?: true;
  /** The account the route names for this model, its first entry (`RouteNamedAccount`). */
  routeProfileId?: string;
};

/** The account a turn's rule, pool or default names for the model it starts on. */
export type RouteNamedAccount = {
  profileId: string;
  /**
   * The run, or a compaction before it, found it removed in Arc and goes on with the chat's own account alone. If that
   * fails, or the chat has none, the turn stops.
   */
  onRemoved: (record: RemovedAccount, ownAccount: string | undefined) => void;
};

/** `code` of a call refused because its provider is switched off (`provider-off.ts`). */
export const PROVIDER_SWITCHED_OFF_CODE = "provider_switched_off";
/** `FallbackAttempt.code` of a refused command-line model (`model-fallback-cli-pools.ts`). */
export const CLI_BACKEND_WITH_POOLS_CODE = "cli_backend_with_pools";
/** `FallbackAttempt.code` of a router's own model that only the operator's pick may use. */
export const ROUTER_MODEL_NOT_PICKED_CODE = "router_model_not_picked";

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
  /** Beside `drainCause`: whether Arc holds the refused message and answers it by itself once it runs again. Absent when
   * that isn't certain (`isMessageHeldForNextProcess`). */
  messageHeld?: boolean;
  /**
   * Beside `drainCause`: whether the turn had started no model when the gateway refused this one. The queue runs a
   * refused message again only on `true` (`session-input/drain-hold.ts`), so it is never taken from the reason, nor from
   * the other attempts: a model switch in the middle of a turn leaves none.
   */
  nothingRan?: boolean;
  /** Routers that refused Arc's own key for this candidate's accounts, by label: the failure card names them, and
   * does not call the walk rate-limited when a fixed key is what it needs (T-1206). */
  keyRejectedBy?: string[];
  /** When a rate-limit cooldown applies only to this model (e.g. on a router connection) rather than the whole account. */
  limitScope?: "model" | "account";
  /** Operator-facing label of the limited account (omitted on outsider turns). */
  accountLabel?: string;
  /**
   * The account named for the turn, when its own sign-in or key failed or its provider suspended it: the card names it
   * (omitted on outsider turns).
   */
  namedAccount?: string;
  /** That account's own reason. The attempt's `reason` can be worked out over every account asked with it. */
  namedAccountReason?: FailoverReason;
  /** Recorded usage-cooldown reason from the auth store (e.g. "rate-limit-burst", "5h-limit") when every active candidate profile is in an active usage cooldown. */
  cooldownReason?: string;
};
