import { Layers, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AccountPool } from "@/gateway/accountPools";
import { cn } from "@/lib/utils";

/**
 * Pool selector strip for Admin > Accounts & Pools.
 *
 * When only Default Pool exists, this strip renders nothing so a new person
 * sees zero pool tabs and zero pool words. Once a second pool exists, tabs
 * switch the open pool tab (which is itself the pool editor).
 */
export function PoolHeaderStrip({
  pools,
  activePoolId,
  onSelectPool,
  onNewPool,
}: {
  pools: readonly AccountPool[];
  activePoolId: string;
  onSelectPool: (poolId: string) => void;
  onNewPool: () => void;
}) {
  if (pools.length <= 1) return null;

  const activePool = pools.find((pool) => pool.id === activePoolId) ?? pools[0];

  return (
    <div className="flex flex-wrap items-center justify-between gap-2" data-pool-header-strip>
      <div
        role="tablist"
        aria-label="Account pools"
        className="flex flex-wrap items-center gap-1.5"
      >
        {pools.map((pool) => {
          const active = pool.id === activePool?.id;
          return (
            <button
              key={pool.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-pool-tab={pool.id}
              onClick={() => onSelectPool(pool.id)}
              className={cn(
                "inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11",
                active
                  ? "bg-primary text-primary-foreground shadow-surface"
                  : "bg-card text-muted-foreground shadow-surface hover:bg-accent hover:text-foreground",
              )}
            >
              <Layers className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="max-w-[12rem] truncate">{pool.name}</span>
              <span
                className={cn(
                  "tabular-nums text-[10px]",
                  active ? "text-primary-foreground/80" : "text-muted-foreground",
                )}
              >
                {pool.accountCount}
              </span>
            </button>
          );
        })}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onNewPool}
          data-new-pool-tab
          className="h-8 gap-1 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-h-11"
        >
          <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          New pool
        </Button>
      </div>
    </div>
  );
}
