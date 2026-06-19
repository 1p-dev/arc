/**
 * Per-account cooldowns: the gateway cools the ACCOUNT (auth profile) that is
 * over its usage limit (a usage-meter account confirmed at 100%) or has been
 * genuinely rate-limited too many times (everyone else). State is the existing
 * auth-profile store (`usageStats[profileId].usageCooldownUntil`); exclusion is
 * the existing auth-profile rotation, which serves the same model from a sibling
 * account and only falls back to another model when EVERY account of the
 * provider is cooled. Design: planning/provider-cooldowns-per-account.md.
 *
 * There is no registry: an account whose provider links a UsageProvider takes
 * the meter path; one that does not takes the generic burst path.
 *
 * Public surface for the failure path (the coordinator trigger + evaluate) and
 * the UI/agent tools (list + clear, via the cooldowns RPC over usageStats).
 */
export type {
  CooldownContext,
  CooldownDecision,
  CooldownStrategy,
  RateLimitEvent,
  UsageProvider,
} from "./types.js";
export { applyProviderCooldownOnFailure, type ProviderCooldownInput } from "./evaluate.js";
export {
  noteProviderRateLimit,
  noteProviderRateLimitAsync,
  type NoteProviderRateLimitInput,
  resetCooldownCoordinatorForTests,
} from "./on-failure.js";
export {
  recentRateLimits,
  recordRateLimit,
  resetRateLimitLogForTests,
} from "./rate-limit-log.js";
export { isCooldownWorthyRateLimit } from "./failure-signal.js";
export { type CooldownEvent, emitCooldownEvent, setCooldownEventSink } from "./events.js";
export { genericStrategy } from "./strategies/generic.js";
export { usageMeterStrategy } from "./strategies/usage-meter.js";
export {
  type AccountUsageParams,
  createUsageProvider,
  resolveAccountUsageProvider,
  setAccountUsageProviderForTests,
  setUsageLoaderForTests,
  USAGE_MIN_INTERVAL_MS,
  type UsageSummaryLoader,
  usageProviderFor,
} from "./usage-provider.js";
