import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";

/**
 * Provider cooldowns -- the gateway puts a provider "on ice" when it is over its
 * usage limit (Claude / ChatGPT meter at 100%) or has been genuinely rate-limited
 * too many times (everyone else). While a provider is cooling down the Model
 * Router does not recommend any of its models; it routes to the next available
 * provider instead. See planning/provider-cooldowns.md.
 *
 * This is DISTINCT from the per-auth-profile failover cooldown in
 * auth-profiles.json (transient rotation within a provider). That one is
 * per-request and short; this one is provider-level and driven by real usage
 * meters / sustained genuine rate limits.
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

/** A strategy's verdict that a provider should stop being recommended. */
export interface CooldownDecision {
  /** epoch ms when the cooldown ends and the provider may be recommended again. */
  until: number;
  /** machine reason, for logs/tools: e.g. "weekly-limit" | "5h-limit" | "rate-limit-burst". */
  reason: string;
  /** the meter/window that tripped it, for display: e.g. "Week" | "5h" | "rate-limit". */
  scope: string;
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
  /** Freshest usage for this provider, or null when it cannot be read. */
  getUsageNow(now: number): Promise<ProviderUsageSnapshot | null>;
}

/** A persisted, active cooldown row -- the shape surfaced to the UI and tools. */
export interface ActiveCooldown {
  providerId: string;
  /** epoch ms when the cooldown ends. */
  until: number;
  reason: string;
  scope: string;
  /** epoch ms when the cooldown was set. */
  setAt: number;
}
