import type { PlayerOneConfig } from "../../config/config.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { applyProviderCooldownOnFailure } from "./evaluate.js";
import { isCooldownWorthyRateLimit } from "./failure-signal.js";
import { recentRateLimits, recordRateLimit } from "./rate-limit-log.js";
import { resolveAccountUsageProvider } from "./usage-provider.js";

/**
 * The cooldown TRIGGER, called from the runner beside `markAuthProfileFailure`
 * when an account's call fails. Fire-and-forget: it must never throw into, or
 * block, the failover path. Only a GENUINE rate-limit counts (not a transient
 * throttle / overload / timeout / auth) -- the same classification the error
 * system uses (`failure-signal.ts`).
 *
 * Everything is keyed per ACCOUNT (`profileId`), so a maxed `anthropic:work`
 * never sidelines a healthy `anthropic:default`.
 *
 * Concurrency. N sessions sharing one account trip at once. We must not make N
 * usage-API calls, N confirms or N writes:
 *   - per-account single-flight: the first failing session runs the whole
 *     evaluation (pre-check -> live confirm -> write); concurrent sessions on
 *     the same account `await` that one promise and do none of their own work;
 *   - a follow-up failure (single-flight slot free) short-circuits on the cheap
 *     `isProfileInCooldown` pre-check inside `applyProviderCooldownOnFailure`;
 *   - `getUsageNow` keeps its own per-account throttle as defence in depth.
 * Net: one usage call and one write per burst of concurrent failures.
 */
export interface NoteProviderRateLimitInput {
  /** Provider type (anthropic / openai-codex / openrouter / ...). */
  provider: string;
  /** The failing account (auth-profile id), e.g. "anthropic:work". */
  profileId: string;
  /** The auth-profile store (read for the pre-check, written on cool). */
  store: AuthProfileStore;
  error: unknown;
  now: number;
  agentDir?: string;
  cfg?: PlayerOneConfig;
}

export type GenuineProviderRateLimitInput = Omit<NoteProviderRateLimitInput, "error">;

export function noteProviderRateLimit(input: NoteProviderRateLimitInput): void {
  void noteProviderRateLimitAsync(input).catch(() => {
    // fail-open: cooldown bookkeeping must never disrupt a run.
  });
}

const inFlightByProfile = new Map<string, Promise<void>>();

/** Resolve the account's meter and run the decision. `recentRateLimits` is read
 *  HERE (at decision time), not snapshotted earlier, so the burst count reflects
 *  every event recorded up to this point. */
async function runEvaluation(input: GenuineProviderRateLimitInput): Promise<void> {
  const usage = resolveAccountUsageProvider({
    provider: input.provider,
    profileId: input.profileId,
    store: input.store,
    cfg: input.cfg,
    agentDir: input.agentDir,
  });
  await applyProviderCooldownOnFailure(
    {
      provider: input.provider,
      profileId: input.profileId,
      store: input.store,
      now: input.now,
      agentDir: input.agentDir,
      cfg: input.cfg,
      rateLimitEvents: recentRateLimits(input.profileId, input.now),
    },
    usage,
  );
}

/** The awaited core, exported for tests. */
export async function noteProviderRateLimitAsync(input: NoteProviderRateLimitInput): Promise<void> {
  const { error, ...genuineInput } = input;
  if (!isCooldownWorthyRateLimit(error)) {
    return;
  }
  await noteGenuineProviderRateLimitAsync(genuineInput);
}

/**
 * Record and evaluate a rate limit that the caller has already classified as
 * genuine. This is the mutation boundary used by the one-shot attempt
 * reporter, so classification is not repeated before the burst count changes.
 */
export async function noteGenuineProviderRateLimitAsync(input: GenuineProviderRateLimitInput): Promise<void> {
  const { profileId, now } = input;
  if (!profileId) {
    return;
  }
  // Every genuine event counts toward the burst, keyed per account.
  recordRateLimit(profileId, now);

  // Per-account single-flight: the first failing session does the expensive
  // work (live meter confirm + write); concurrent sessions on the same account
  // await it.
  const existing = inFlightByProfile.get(profileId);
  if (existing) {
    // Wait for the leader, then re-evaluate: our event may have landed AFTER
    // the leader read the burst count. The cheap isProfileInCooldown pre-check
    // makes this a no-op once the account is cooled, and getUsageNow's own
    // throttle/cache means no extra usage call -- so concurrent followers add
    // no work once cooled, yet a burst whose threshold is only reached by a
    // late event still trips.
    await existing.catch(() => {});
    await runEvaluation(input);
    return;
  }
  const task = (async () => {
    // Yield once so genuine rate-limits dispatched in the SAME synchronous batch
    // (the "N sessions trip at once" case) are all recorded before we read the
    // burst count -- a concurrent burst then trips exactly like a sequential one.
    await Promise.resolve();
    await runEvaluation(input);
  })().finally(() => {
    inFlightByProfile.delete(profileId);
  });
  inFlightByProfile.set(profileId, task);
  await task;
}

/**
 * Rest an account whose router refused one model at a limit, when the account's own meter says that all of it is used
 * up: its other models are then passed over without a call. A meter that shows room, one that can't be read and an
 * account with none leave the rest to the refused model. Each caller's own copy of the account is marked; chats that
 * ask at once share one read (`provider-usage.orchestrator.ts`).
 */
export async function restAccountIfFullAsync(input: GenuineProviderRateLimitInput): Promise<void> {
  const { provider, profileId, store, cfg, agentDir } = input;
  const usage = resolveAccountUsageProvider({ provider, profileId, store, cfg, agentDir });
  if (usage) {
    await applyProviderCooldownOnFailure({ ...input, meterOnly: true }, usage);
  }
}

/** Test seam: drop the in-flight single-flight map between cases. */
export function resetCooldownCoordinatorForTests(): void {
  inFlightByProfile.clear();
}
