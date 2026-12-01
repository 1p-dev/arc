/**
 * One account's state behind CLIProxyAPI, shared by the usage read (B-5a) and the declaration (B-2), so the header and
 * the picker never disagree about an account. Read from CLIProxyAPI v8.0.52's credential fields (`auth_files.go`).
 */

export type CliProxyAccountStatus = "active" | "cooling" | "blocked" | "needs-sign-in" | "disabled" | "error";

/** The credential fields the state is read from (core's stripped view carries exactly these). */
export type CliProxyAccountHealth = {
  status?: string;
  disabled: boolean;
  unavailable: boolean;
  requiresSignIn: boolean;
  quotaBlocked: boolean;
  /** `next_retry_after` (epoch ms). */
  nextRetryAt?: number;
  cooldowns: ReadonlyArray<{ scope: string; retryAt?: number }>;
};

export function cliProxyAccountStatus(
  health: CliProxyAccountHealth,
  now: number,
): { status: CliProxyAccountStatus; retryAt?: number } {
  const credentialCooldown = health.cooldowns
    .filter((cooldown) => cooldown.scope === "credential")
    .map((cooldown) => cooldown.retryAt)
    .filter((at): at is number => at !== undefined && at > now);
  if (health.disabled) {
    return { status: "disabled" };
  }
  if (health.requiresSignIn) {
    return { status: "needs-sign-in" };
  }
  if (health.quotaBlocked) {
    return { status: "blocked", ...(health.nextRetryAt !== undefined ? { retryAt: health.nextRetryAt } : {}) };
  }
  if (
    credentialCooldown.length > 0 ||
    (health.unavailable && health.nextRetryAt !== undefined && health.nextRetryAt > now)
  ) {
    const retryAt = credentialCooldown.length > 0 ? Math.max(...credentialCooldown) : health.nextRetryAt;
    return { status: "cooling", ...(retryAt !== undefined ? { retryAt } : {}) };
  }
  if (health.status === "error" || health.unavailable) {
    return { status: "error" };
  }
  return { status: "active" };
}
