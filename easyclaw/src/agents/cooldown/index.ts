/**
 * Provider cooldowns: the gateway stops recommending a provider's models while it
 * is over its usage limit (a usage-meter provider confirmed at 100%) or has been
 * genuinely rate-limited too many times (everyone else). The Model Router routes
 * to the next available provider instead. Design: planning/provider-cooldowns.md.
 *
 * There is no registry: a provider that links a UsageProvider (`usageProviderFor`)
 * takes the meter path; one that does not takes the generic path.
 *
 * Public surface for the router (read), the failure path (evaluate + write), and
 * the UI/agent tools (list + clear).
 */
export type {
  ActiveCooldown,
  CooldownContext,
  CooldownDecision,
  CooldownStrategy,
  RateLimitEvent,
  UsageProvider,
} from "./types.js";
export { applyProviderCooldownOnFailure, type ProviderCooldownInput } from "./evaluate.js";
export { noteProviderRateLimit, noteProviderRateLimitAsync } from "./on-failure.js";
export {
  recentRateLimits,
  recordRateLimit,
  resetRateLimitLogForTests,
} from "./rate-limit-log.js";
export { isCooldownWorthyRateLimit } from "./failure-signal.js";
export { genericStrategy } from "./strategies/generic.js";
export { usageMeterStrategy } from "./strategies/usage-meter.js";
export {
  createUsageProvider,
  setUsageLoaderForTests,
  USAGE_MIN_INTERVAL_MS,
  type UsageSummaryLoader,
  usageProviderFor,
} from "./usage-provider.js";
export {
  clearCooldown,
  closeCooldownStore,
  getActiveCooldown,
  pruneExpiredCooldowns,
  readActiveCooldowns,
  resetCooldownStoreFailure,
  setCooldown,
  setCooldownDbPathForTests,
} from "./store.js";
