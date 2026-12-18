export type AuthProfileConfig = {
  provider: string;
  /**
   * Credential type expected in auth-profiles.json for this profile id.
   * - api_key: static provider API key
   * - oauth: refreshable OAuth credentials (access+refresh+expires)
   * - token: static bearer-style token (optionally expiring; no refresh)
   */
  mode: "api_key" | "oauth" | "token";
  email?: string;
};

export type AuthConfig = {
  profiles?: Record<string, AuthProfileConfig>;
  order?: Record<string, string[]>;
  /**
   * How a new session's account is chosen among a provider's accounts (the placer,
   * agents/auth-profiles/placer.ts). Default: spread.
   */
  placement?: {
    /** spread: the most room left, weighted by plan. fill: the order first. reserve: spread, keeping one account. */
    strategy?: "spread" | "fill" | "reserve";
    /** Reserve only: the account kept for managers' sessions and the operator's chats while the others have room. */
    reserve?: string;
    /**
     * Percent left (0-50, default 3) at which an account takes no new session, unless its provider stops its plan
     * earlier (a Claude Pro at 75% used). 0 uses an account to its limit. The operator's to set: an agent's config
     * write that changes it is refused (`agents/auth-profiles/placement-stop-guard.ts`).
     */
    stopPercentLeft?: number;
  };
  cooldowns?: {
    /** Default billing backoff (hours). Default: 5. */
    billingBackoffHours?: number;
    /** Optional per-provider billing backoff (hours). */
    billingBackoffHoursByProvider?: Record<string, number>;
    /** Billing backoff cap (hours). Default: 24. */
    billingMaxHours?: number;
    /**
     * Failure window for backoff counters (hours). If no failures occur within
     * this window, counters reset. Default: 24.
     */
    failureWindowHours?: number;
  };
};
