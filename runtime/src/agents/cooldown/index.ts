/**
 * Per-account cooldowns: the runtime cools the ACCOUNT (auth profile) that is
 * over its usage limit (a usage-meter account confirmed at 100%) or has been
 * genuinely rate-limited too many times (everyone else). State is the existing
 * auth-profile store (`usageStats[profileId].usageCooldownUntil`); exclusion is
 * the existing auth-profile rotation, which serves the same model from a sibling
 * account and only falls back to another model when EVERY account of the
 * provider is cooled. Design: private-repo/1p/plans/providers/sections/03-account-cooldowns.md.
 *
 * There is no registry: an account whose provider links a UsageProvider takes
 * the meter path; one that does not takes the generic burst path.
 *
 * Public surface for the failure path (the coordinator trigger + evaluate) and
 * the UI/agent tools (list + clear, via the cooldowns RPC over usageStats).
 */
export type { CooldownContext, CooldownDecision, CooldownStrategy, RateLimitEvent, UsageProvider } from "./types.js";
export { applyProviderCooldownOnFailure, type ProviderCooldownInput } from "./evaluate.js";
export {
  noteGenuineProviderRateLimitAsync,
  noteProviderRateLimit,
  noteProviderRateLimitAsync,
  type GenuineProviderRateLimitInput,
  type NoteProviderRateLimitInput,
  resetCooldownCoordinatorForTests,
  restAccountIfFullAsync,
} from "./on-failure.js";
export { recentRateLimits, recordRateLimit, resetRateLimitLogForTests } from "./rate-limit-log.js";
export { isCooldownWorthyRateLimit, isCooldownWorthyRateLimitClassification } from "./failure-signal.js";
export {
  DIRECT_CALLER_BENCH_REASONS,
  createDirectProviderAccountFailureReporter,
  createProviderAccountFailureReporter,
  classifyProviderAccountFailure,
  isAbortLikeError,
  toDirectProviderError,
  type DirectProviderAccountFailureReporterParams,
  type ProviderAccountFailureReporter,
  type ProviderAccountFailureReporterParams,
  type ProviderAccountFailureVerdict,
} from "./provider-account-failure.js";
export { type CooldownEvent, emitCooldownEvent, setCooldownEventSink } from "./events.js";
export { genericStrategy } from "./strategies/generic.js";
export { usageMeterStrategy } from "./strategies/usage-meter.js";
export {
  type AccountUsageParams,
  createUsageProvider,
  resolveAccountUsageProvider,
  setAccountUsageProviderForTests,
  setUsageLoaderForTests,
  type UsageSummaryLoader,
  usageProviderFor,
} from "./usage-provider.js";
