import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";

/**
 * Per-account cooldowns -- the runtime cools one ACCOUNT (auth profile) when it
 * is over its usage limit (Claude / ChatGPT meter at 100%) or has been genuinely
 * rate-limited too many times (everyone else). The cooldown is written to the
 * existing auth-profile store (`usageStats[profileId].usageCooldownUntil`), so
 * the existing rotation serves the same model from a sibling account and only
 * falls back to another model when EVERY account is cooled. The provider itself
 * is never "cooled". See private-repo/1p/plans/providers/sections/03-account-cooldowns.md.
 *
 * It composes with the SHORT transient failover backoff already in
 * auth-profiles.json (`cooldownUntil`): that one is per-request and brief; this
 * one is the deliberate usage/burst cooldown, longer and driven by real usage
 * meters / sustained genuine rate limits, and -- unlike the transient backoff --
 * it also cools the aggregator accounts (openrouter/kilocode).
 *
 * Each provider type cools down differently, so the shape every type shares is a
 * single pure interface -- `CooldownStrategy.evaluate(ctx)`. The strategy reads a
 * context bag and returns a decision or null. No I/O, no wall clock of its own
 * (it reads `ctx.now`), so strategies are trivially testable.
 */

/**
 * A GENUINE provider rate-limit hit, already filtered to exclude transient
 * provider throttles (Anthropic's "overloaded" / bare "Rate limited"). The
 * filtering happens at the trigger boundary in `failure-signal.ts`, reusing the
 * same classifier the failover/error system uses -- a strategy only ever sees
 * events that should count. Just a timestamp; the generic strategy counts these
 * within a rolling window.
 */
export interface RateLimitEvent {
  /** epoch ms when the genuine rate-limit was observed. */
  at: number;
}

/** A strategy's verdict that an account should stop being recommended. */
export interface CooldownDecision {
  /** epoch ms when the cooldown ends and the account may be recommended again. */
  until: number;
  /** machine reason, surfaced via usageCooldownReason + the cooldowns RPC:
   *  e.g. "weekly-limit" | "5h-limit" | "day-limit" | "rate-limit-burst". */
  reason: string;
}

/**
 * Everything a strategy may read to decide. One bag so every provider type uses
 * the same signature; a strategy ignores the fields it does not need.
 */
export interface CooldownContext {
  providerId: string;
  /** Provider type (anthropic / openai-codex / openai / google / ...). */
  providerType: string;
  /** Wall clock supplied by the caller (epoch ms) -- never read by the strategy. */
  now: number;
  /**
   * Live usage snapshot from the EXISTING usage fetchers
   * (`provider-usage.fetch.*`). Meter strategies read `usage.windows`; generic
   * ignores it. We never re-fetch usage here -- this is the same normalised
   * `UsageWindow[]` the header chips already consume.
   */
  usage?: ProviderUsageSnapshot | null;
  /** Recent GENUINE rate-limit events for this provider (generic strategy). */
  rateLimitEvents?: readonly RateLimitEvent[];
}

/** The one interface every provider's cooldown logic implements. */
export interface CooldownStrategy {
  /** Strategy id, for diagnostics: "usage-meter" | "generic". */
  readonly id: string;
  /** Pure: given the context, decide whether to cool the provider down. */
  evaluate(ctx: CooldownContext): CooldownDecision | null;
}

/**
 * A provider's own live-usage capability. A provider that exposes a usage meter
 * LINKS one of these (see `usage-provider.ts`); a provider with no meter links
 * nothing. That presence is the whole gate: linked -> meter cooldown (confirm
 * 100% live, cool until the window resets); not linked -> generic cooldown (a
 * genuine rate-limit burst). No registry, no type-to-strategy map.
 *
 * `getUsageNow` is the authoritative, live read -- distinct from the delayed UI
 * usage chips. Implementations cap real provider calls to <=1 per minute per
 * provider (single-flight + a short cache) so a runaway loop cannot hammer the
 * provider's usage endpoint, whoever calls it.
 */
export interface UsageProvider {
  /**
   * Freshest usage for this provider, or null when it cannot be read. `force`
   * asks the orchestrator for a new reading inside its poll cadence, as the
   * panel's refresh does: once per burst, from a confirm that must not trust a
   * reading taken before the limit was hit (`harness-login/failover.ts`).
   */
  getUsageNow(now: number, options?: { force?: boolean }): Promise<ProviderUsageSnapshot | null>;
}
