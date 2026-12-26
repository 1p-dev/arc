import { RotateCcw } from "lucide-react";
import { CHIP_AGENTIC, CHIP_BASE, CHIP_NEUTRAL } from "@/components/chat/model-picker/pickerStyles";
import { usageReadingState } from "@/components/provider-detail/usage-reading";
import { useProviderUsage } from "@/gateway/jobsApi";
import { readLimitResets, usableResetCount } from "@/gateway/limitResets";
import { cn } from "@/lib/utils";
import { resetCountWords, resetMarkWords } from "./limit-reset-words";

/**
 * The mark on an account's row that says it has a limit reset: green when one can be used now, the neutral chip when
 * none can yet. From an old or failed reading it keeps the count, as the row keeps its last known usage, but doesn't
 * say one is ready. Nothing for an account without one, or where the reading doesn't say.
 */
export function LimitResetMark({ profileId, nowMs }: { profileId: string; nowMs: number }) {
  const { data, refreshing, error } = useProviderUsage();
  const snapshot = data?.providers?.find((entry) => entry.profileId === profileId);
  const limitResets = readLimitResets(snapshot?.limitResets, nowMs);
  if (!snapshot || !limitResets) return null;
  const reading = snapshot.error ? "failed" : usageReadingState(snapshot, { refreshing, error });
  const lastKnown = reading === "old" || reading === "failed";
  const ready = !lastKnown && usableResetCount(limitResets) > 0;
  return (
    <span
      data-limit-reset-mark={lastKnown ? "last-known" : ready ? "ready" : "not-yet"}
      title={
        lastKnown
          ? "This account had a limit reset when its usage was last read."
          : ready
            ? "A limit reset on this account can be used now."
            : limitResets.resets.some((reset) => reset.reason)
              ? "This account has a limit reset, but it can't be used now."
              : "This account has a limit reset."
      }
      className={cn(CHIP_BASE, "gap-1", ready ? CHIP_AGENTIC : CHIP_NEUTRAL)}
    >
      <RotateCcw aria-hidden="true" className="h-3 w-3 shrink-0" />
      {lastKnown ? resetCountWords(limitResets.count) : resetMarkWords(limitResets)}
    </span>
  );
}
