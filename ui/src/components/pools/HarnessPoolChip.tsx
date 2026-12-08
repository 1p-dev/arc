import { Link } from "react-router-dom";
import { ExternalLink, Layers } from "lucide-react";
import { ComposerActionTooltip, EXPANDING_CONTROL_TOOLTIP_DELAY_MS } from "@/components/chat/ComposerActionTooltip";
import { TOUCH_REACH } from "@/components/chat/model-picker/pickerStyles";
import { DEFAULT_POOL_ID, DEFAULT_POOL_NAME, useAccountPools } from "@/gateway/accountPools";
import { useHarnessPool } from "@/gateway/harnessPool";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { cn } from "@/lib/utils";
import { harnessPath } from "@/pages/admin/harnesses/model";

/**
 * The composer's account pool chip on a coding harness's chat: read only. A harness chat runs on the pool its harness is
 * bound to (Admin > Harnesses), never on a pool set for the chat, so the chip names that pool and links to where it is
 * set, and offers no choice that would change nothing. A harness that runs on its own sign-in has no pool and no chip.
 */
export function HarnessPoolChip({ harness }: { harness: string }) {
  const { pools, supported } = useAccountPools();
  const { view } = useHarnessPool(harness);
  if (!supported || view?.transportMode === "machine-signed-in") return null;
  const poolId = view?.poolId?.trim() || DEFAULT_POOL_ID;
  const pool = pools.find((entry) => entry.id === poolId);
  const name = view ? (pool?.name ?? view.poolName ?? (poolId === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : poolId)) : "Default";
  const harnessName = acpHarnessDisplayName(harness);
  return (
    <>
      <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-border" />
      <ComposerActionTooltip
        icon={<Layers className="h-4 w-4" />}
        title="Account pool"
        description={`${harnessName} chats run on the pool its harness is bound to: ${name}. Change it on Admin › Harnesses.`}
        delayMs={EXPANDING_CONTROL_TOOLTIP_DELAY_MS}
      >
        <Link
          to={harnessPath(harness)}
          data-composer-pool-trigger
          data-composer-pool-readonly={poolId}
          className={cn(
            "relative inline-flex h-7 min-w-0 shrink items-center gap-1.5 rounded-[9px] pl-[9px] pr-2 text-xs font-medium tracking-[-0.154px] text-muted-foreground transition-colors",
            "hover:bg-accent hover:text-foreground dark:hover:bg-sidebar-primary",
          )}
        >
          <span aria-hidden className={cn(TOUCH_REACH, "inset-x-0 -inset-y-2")} />
          <span className="sr-only">Account pool: </span>
          <Layers className="h-4 w-4 shrink-0" aria-hidden />
          <span data-composer-pool-label className="min-w-0 truncate">
            {name}
          </span>
          <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />
        </Link>
      </ComposerActionTooltip>
    </>
  );
}
