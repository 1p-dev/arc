import { Link } from "react-router-dom";
import { Layers } from "lucide-react";
import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { TOUCH_REACH } from "@/components/chat/model-picker/pickerStyles";
import { DEFAULT_POOL_ID, DEFAULT_POOL_NAME, useAccountPools } from "@/gateway/accountPools";
import { useHarnessPool } from "@/gateway/harnessPool";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { cn } from "@/lib/utils";
import { harnessPath } from "@/pages/admin/harnesses/model";

/**
 * The composer's account pool chip on a coding harness's chat: read-only icon. A harness chat runs on the pool its
 * harness is bound to (Admin > Harnesses), never on a pool set for the chat, so the icon names that pool in its tooltip
 * and links to where it is set. Hidden when only one pool exists, or when the harness runs on its own sign-in.
 */
export function HarnessPoolChip({ harness }: { harness: string }) {
  const { pools, supported } = useAccountPools();
  const { view } = useHarnessPool(harness);
  if (!supported || pools.length <= 1 || view?.transportMode === "machine-signed-in") return null;
  const poolId = view?.poolId?.trim() || DEFAULT_POOL_ID;
  const pool = pools.find((entry) => entry.id === poolId);
  const name = view ? (pool?.name ?? view.poolName ?? (poolId === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : poolId)) : "Default";
  const harnessName = acpHarnessDisplayName(harness);
  return (
    <>
      <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />
      <ComposerActionTooltip
        icon={<Layers className="h-4 w-4" />}
        title={`Account pool: ${name}`}
        description={`${harnessName} chats run on the pool its harness is bound to: ${name}. Change it on Admin › Harnesses.`}
      >
        <Link
          to={harnessPath(harness)}
          data-composer-pool-trigger
          data-composer-pool-readonly={poolId}
          data-pool-name={name}
          className={cn(
            "relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] text-muted-foreground transition-colors",
            "hover:bg-accent hover:text-foreground dark:hover:bg-sidebar-primary",
          )}
        >
          <span aria-hidden className={cn(TOUCH_REACH, "-inset-2")} />
          <span className="sr-only">Account pool: {name}</span>
          <Layers className="h-4 w-4 shrink-0" aria-hidden />
        </Link>
      </ComposerActionTooltip>
    </>
  );
}
