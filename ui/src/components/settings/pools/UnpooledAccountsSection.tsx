import { useState } from "react";
import { Info } from "lucide-react";
import { MODEL_ROW_DIVIDER, MODEL_ROW_HOVER_FILL } from "@/components/model-row-surface";
import { AccountPoolChooser } from "@/components/pools/AccountPoolChooser";
import { ProviderLogo } from "@/components/ProviderLogo";
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import type { AccountPool } from "@/gateway/accountPools";
import { cn } from "@/lib/utils";

export type UnpooledAccountItem = {
  id: string;
  name: string;
  logoId: string;
  tag: string;
  isRouterCopy: boolean;
};

export interface UnpooledAccountsSectionProps {
  accounts: readonly UnpooledAccountItem[];
  pools: readonly AccountPool[];
  onAddToPool: (accountId: string, poolId: string) => Promise<void>;
  onOpenAccount: (accountId: string) => void;
  onCreatePool?: () => void;
}

function unpooledNoticeText(accounts: readonly UnpooledAccountItem[]): string {
  const count = accounts.length;
  const allRouter = accounts.every((account) => account.isRouterCopy);
  if (allRouter) {
    return count === 1
      ? "1 new router account is not in a pool yet, so no chat uses it."
      : `${count} new router accounts are not in a pool yet, so no chat uses them.`;
  }
  return count === 1
    ? "1 account is not in a pool yet, so no chat uses it."
    : `${count} accounts are not in a pool yet, so no chat uses them.`;
}

/**
 * Shown on multi-pool installs when newly synced router accounts (or held-out accounts)
 * are not in any pool yet. Uses the shared Notice surface, standard account row anatomy,
 * and the shared AccountPoolChooser so the operator can place each account explicitly
 * without anything landing in Default Pool by accident.
 */
export function UnpooledAccountsSection({
  accounts,
  pools,
  onAddToPool,
  onOpenAccount,
  onCreatePool,
}: UnpooledAccountsSectionProps) {
  const [selectedPools, setSelectedPools] = useState<Record<string, string>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});

  if (pools.length <= 1 || accounts.length === 0) return null;

  const validPoolIds = new Set(pools.map((pool) => pool.id));

  const handleAdd = async (account: UnpooledAccountItem) => {
    const poolId = selectedPools[account.id];
    if (!poolId || !validPoolIds.has(poolId)) return;
    setSavingId(account.id);
    setRowErrors((prev) => {
      if (!prev[account.id]) return prev;
      const next = { ...prev };
      delete next[account.id];
      return next;
    });
    try {
      await onAddToPool(account.id, poolId);
      setSelectedPools((prev) => {
        if (!prev[account.id]) return prev;
        const next = { ...prev };
        delete next[account.id];
        return next;
      });
    } catch (err) {
      setRowErrors((prev) => ({
        ...prev,
        [account.id]: err instanceof Error ? err.message : "Could not add this account to the pool.",
      }));
    } finally {
      setSavingId((current) => (current === account.id ? null : current));
    }
  };

  return (
    <section
      aria-label="Accounts not in a pool"
      className="space-y-2"
      data-unpooled-accounts
    >
      <Notice tone="info" accent data-unpooled-accounts-notice>
        <Info aria-hidden />
        <NoticeText>{unpooledNoticeText(accounts)}</NoticeText>
      </Notice>

      <div
        role="list"
        aria-label="Accounts waiting for a pool"
        className="relative rounded-2xl bg-card shadow-surface"
      >
        {accounts.map((account) => {
          const pickedRaw = selectedPools[account.id] ?? null;
          const pickedPoolId = pickedRaw && validPoolIds.has(pickedRaw) ? pickedRaw : null;
          const saving = savingId === account.id;
          const rowError = rowErrors[account.id];

          return (
            <div
              key={account.id}
              role="listitem"
              data-unpooled-row={account.id}
              className={cn(
                "relative transition-colors first:rounded-t-2xl last:rounded-b-2xl",
                MODEL_ROW_DIVIDER,
                MODEL_ROW_HOVER_FILL,
              )}
            >
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
                <div
                  role="button"
                  tabIndex={0}
                  aria-label={`${account.name}: details`}
                  onClick={() => onOpenAccount(account.id)}
                  onKeyDown={(event) => {
                    if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                      event.preventDefault();
                      onOpenAccount(account.id);
                    }
                  }}
                  className="flex min-w-[min(100%,11rem)] flex-1 cursor-pointer items-center gap-2.5 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-brand-icon/50 [@media(pointer:coarse)]:min-h-11"
                >
                  <ProviderLogo
                    providerId={account.logoId}
                    name={account.name}
                    className="size-9 shrink-0 rounded-lg border border-border"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-foreground">{account.name}</p>
                    <p className="truncate text-xs text-muted-foreground">{account.tag}</p>
                  </div>
                </div>

                <div className="flex w-full items-center gap-2 sm:ml-auto sm:w-auto">
                  <AccountPoolChooser
                    variant="dropdown"
                    pools={pools}
                    value={pickedPoolId}
                    includeChatOff
                    disabled={saving}
                    label={`Pool for ${account.name}`}
                    onChange={(nextPoolId) => {
                      setSelectedPools((prev) => {
                        const next = { ...prev };
                        if (nextPoolId) next[account.id] = nextPoolId;
                        else delete next[account.id];
                        return next;
                      });
                    }}
                    onCreatePool={onCreatePool}
                    triggerData={{ "data-unpooled-pool-picker": account.id }}
                    className="h-9 flex-1 text-xs sm:w-48 sm:flex-none"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    disabled={!pickedPoolId || saving}
                    onClick={() => void handleAdd(account)}
                    data-unpooled-add={account.id}
                    className="h-9 shrink-0 rounded-full px-4 text-xs [@media(pointer:coarse)]:min-h-11"
                  >
                    {saving ? "Adding…" : "Add"}
                  </Button>
                </div>
              </div>

              {rowError ? (
                <p
                  role="alert"
                  data-unpooled-error={account.id}
                  className="px-3 pb-2.5 text-xs font-medium text-destructive"
                >
                  {rowError}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
