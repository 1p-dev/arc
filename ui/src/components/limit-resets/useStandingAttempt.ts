import { useSyncExternalStore } from "react";
import {
  getLimitResetAttempt,
  standingAttempt,
  subscribeLimitResetAttempts,
  type LimitResetAttempt,
} from "@/gateway/limitResetAttempts";
import { limitResetsReadAt, readUnconfirmedLimitReset } from "@/gateway/limitResets";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";

/** The attempt to use a reset that stands for this account, from this page or from the runtime's reading. */
export function useStandingAttempt(
  profileId: string,
  snapshot: ProviderUsageSnapshot | undefined,
  now: number,
): LimitResetAttempt | undefined {
  const local = useSyncExternalStore(subscribeLimitResetAttempts, () => getLimitResetAttempt(profileId));
  // The resets can be read apart from the figures, so their own time counts; with none, the figures' does.
  const readAt = snapshot?.limitResets ? limitResetsReadAt(snapshot.limitResets) : snapshot?.lastSuccessAt;
  return standingAttempt(local, readUnconfirmedLimitReset(snapshot?.limitResets), readAt, now);
}
