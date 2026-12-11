import { Layers, Plus, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AccountPool } from "@/gateway/accountPools";
import type { RoutingProfile } from "@/gateway/routingProfiles";
import {
  ACCOUNT_FILTER_THRESHOLD,
  buildAccountFilterChips,
  summarizePoolPlacement,
  summarizePoolStrategy,
  type PoolAccountDescriptor,
} from "@/lib/accountPoolDisplay";
import { ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import { cn } from "@/lib/utils";

/**
 * Pool selector strip for Admin > Accounts & Pools.
 *
 * When only Default Pool exists, this strip renders nothing so ordinary users
 * see zero pool clutter (the "+ New pool" action sits quietly in the header).
 * Once a second pool exists, clean tabs switch the active pool and open the
 * Pool Settings modal.
 */
export function PoolHeaderStrip({
  pools,
  activePoolId,
  profiles,
  onSelectPool,
  onNewPool,
  onOpenSettings,
}: {
  pools: readonly AccountPool[];
  activePoolId: string;
  profiles?: readonly Pick<RoutingProfile, "id" | "label">[];
  onSelectPool: (poolId: string) => void;
  onNewPool: () => void;
  onOpenSettings: (pool: AccountPool) => void;
}) {
  if (pools.length <= 1) return null;

  const activePool = pools.find((pool) => pool.id === activePoolId) ?? pools[0];
  const disabledKinds = activePool?.disabledKinds
    ? (Object.keys(activePool.disabledKinds) as RoutingKind[]).filter((kind) => activePool.disabledKinds?.[kind])
    : [];
  const strategyLabel = activePool ? summarizePoolStrategy(activePool.strategy, profiles) : null;
  const hasStrategyOrCaps =
    activePool &&
    (activePool.strategy.kind !== "inherit" || Boolean(activePool.placement) || disabledKinds.length > 0);

  return (
    <div className="space-y-2" data-pool-header-strip>
      <div className="flex flex-wrap items-center justify-between gap-2">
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
                  "inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-10",
                  active
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "border border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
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
            className="h-8 gap-1 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-h-10"
          >
            <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            New pool
          </Button>
        </div>

        {activePool ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenSettings(activePool)}
            data-pool-settings-trigger
            className="h-8 gap-1.5 rounded-full px-3 text-xs [@media(pointer:coarse)]:min-h-10"
          >
            <Settings2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Pool settings
          </Button>
        ) : null}
      </div>

      {hasStrategyOrCaps && activePool ? (
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
          data-pool-summary
        >
          {activePool.strategy.kind !== "inherit" && strategyLabel ? (
            <span>
              Routing strategy: <span className="font-medium text-foreground">{strategyLabel}</span>
            </span>
          ) : null}
          {activePool.placement ? (
            <span>
              Account placement:{" "}
              <span className="font-medium text-foreground">{summarizePoolPlacement(activePool.placement)}</span>
            </span>
          ) : null}
          {disabledKinds.length > 0 ? (
            <span>
              Switched off for this pool:{" "}
              <span className="font-medium text-foreground">
                {disabledKinds.map((kind) => ROUTING_KIND_LABELS[kind]).join(", ")}
              </span>
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Lightweight optional filter bar shown only when the active pool has many accounts.
 * Filters what is visible without altering the underlying flat priority order.
 */
export function AccountFilterBar({
  accounts,
  activeFilter,
  onChange,
}: {
  accounts: readonly PoolAccountDescriptor[];
  activeFilter: string;
  onChange: (filterId: string) => void;
}) {
  if (accounts.length < ACCOUNT_FILTER_THRESHOLD) return null;
  const chips = buildAccountFilterChips(accounts);
  if (chips.length <= 2) return null;

  return (
    <div
      className="flex flex-wrap items-center gap-1.5"
      role="group"
      aria-label="Filter accounts"
      data-account-filter-bar
    >
      {chips.map((chip) => {
        const active = activeFilter === chip.id;
        return (
          <button
            key={chip.id}
            type="button"
            aria-pressed={active}
            data-account-filter={chip.id}
            onClick={() => onChange(chip.id)}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-9",
              active
                ? "bg-secondary text-foreground ring-1 ring-border"
                : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            <span>{chip.label}</span>
            <span className="text-[10px] tabular-nums text-muted-foreground">{chip.count}</span>
          </button>
        );
      })}
      {activeFilter !== "all" ? (
        <span className="ml-1 text-xs text-muted-foreground">
          Filtered view — drag order stays on the full list.
        </span>
      ) : null}
    </div>
  );
}
