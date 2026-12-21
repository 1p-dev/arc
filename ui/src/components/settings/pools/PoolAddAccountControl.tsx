import { useState } from "react";
import { Plus } from "lucide-react";
import { ProviderLogo } from "@/components/ProviderLogo";
import {
  AccountStatusBadge,
  type AccountStatusBadgeInput,
} from "@/components/provider-detail/account-status-badge";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { Button } from "@/components/ui/button";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import type { BillingPhrase } from "@/lib/billingPhrase";
import { formatTimeUntil } from "@/lib/duration";

export type PoolAddableAccount = {
  id: string;
  name: string;
  logoId: string;
  tag: string;
  unpooled?: boolean;
  billing?: BillingPhrase;
  /** Live standing badge shown before billing so operators see why an account cannot serve. */
  status?: Omit<
    AccountStatusBadgeInput,
    "profileId" | "compact" | "alwaysShowText" | "formatRemaining"
  >;
};

function formatRemaining(until: number, now: number): string {
  return formatTimeUntil(until, now) || "soon";
}

/**
 * Plain "Add account" control for the open pool tab.
 *
 * - Single-pool mode: opens the existing AddAccountDialog directly (no pool wording).
 * - Multi-pool mode: opens an anchored popover (sheet on a phone) listing
 *   connected accounts not yet in this pool (router connections included),
 *   followed by "+ Connect a new account…" opening AddAccountDialog with this
 *   pool as its add target.
 */
export function PoolAddAccountControl({
  poolName,
  multiPool,
  availableToAdd,
  disabled = false,
  onAddExisting,
  onConnectNew,
  buttonVariant = "outline",
}: {
  poolName: string;
  multiPool: boolean;
  availableToAdd: readonly PoolAddableAccount[];
  disabled?: boolean;
  onAddExisting: (accountId: string) => Promise<void> | void;
  onConnectNew: () => void;
  buttonVariant?: "default" | "outline";
}) {
  const [open, setOpen] = useState(false);

  if (!multiPool) {
    return (
      <Button
        type="button"
        variant={buttonVariant}
        size="sm"
        disabled={disabled}
        onClick={onConnectNew}
        data-pool-add-account
        className="h-8 gap-1.5 rounded-full px-3 text-xs [@media(pointer:coarse)]:min-h-11"
      >
        <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Add account
      </Button>
    );
  }

  return (
    <ResponsivePopover
      open={open}
      onOpenChange={setOpen}
      title={`Add account to ${poolName}`}
      popover={{
        align: "end",
        "data-pool-add-account-popover": "",
        className:
          "flex w-[min(26rem,calc(100vw-1rem))] flex-col p-1.5 max-h-[min(18.5rem,var(--radix-popover-content-available-height,calc(100dvh-24px)))]",
      }}
      sheetClassName="px-2 pb-4"
      trigger={
        <Button
          type="button"
          variant={buttonVariant}
          size="sm"
          disabled={disabled}
          aria-expanded={open}
          data-pool-add-account
          className="h-8 gap-1.5 rounded-full px-3 text-xs [@media(pointer:coarse)]:min-h-11"
        >
          <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Add account
        </Button>
      }
    >
      {(surface) => (
        <>
          {surface === "popover" ? (
            <div className="shrink-0 px-2 py-1.5">
              <p className="text-[11px] font-medium text-muted-foreground">
                Connected accounts not yet in {poolName}
              </p>
            </div>
          ) : (
            <p className="shrink-0 px-2 pb-1.5 text-xs text-muted-foreground">
              Connected accounts not yet in {poolName}
            </p>
          )}

          {availableToAdd.length > 0 ? (
            <ul
              className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain"
              aria-label={`Accounts to add to ${poolName}`}
              data-pool-add-accounts-list
            >
              {availableToAdd.map((account) => (
                <li key={account.id}>
                  <button
                    type="button"
                    disabled={disabled}
                    data-pool-add-existing={account.id}
                    onClick={() => {
                      setOpen(false);
                      void onAddExisting(account.id);
                    }}
                    className="flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left text-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(pointer:coarse)]:min-h-11"
                  >
                    <ProviderLogo
                      providerId={account.logoId}
                      name={account.name}
                      className="mt-0.5 h-6 w-6 shrink-0 rounded-md"
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <span
                        title={account.name}
                        className="block truncate text-sm font-medium text-foreground"
                      >
                        {account.name}
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          title={account.tag}
                          className="min-w-0 truncate text-xs text-muted-foreground"
                        >
                          {account.tag}
                        </span>
                        {account.unpooled ? (
                          <span
                            data-pool-account-unpooled={account.id}
                            className="inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-md bg-[color-mix(in_srgb,hsl(var(--tone-info))_12%,hsl(var(--card)))] px-1.5 text-[10px] font-medium text-[hsl(var(--tone-info-fg))]"
                          >
                            Not in any pool
                          </span>
                        ) : null}
                        {account.status ? (
                          <AccountStatusBadge
                            profileId={account.id}
                            compact
                            alwaysShowText
                            formatRemaining={formatRemaining}
                            {...account.status}
                          />
                        ) : null}
                        {account.billing ? <BillingChip phrase={account.billing} /> : null}
                      </div>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p
              className="shrink-0 px-2 py-2 text-xs text-muted-foreground"
              data-pool-add-all-included
            >
              All connected accounts are already in {poolName}.
            </p>
          )}

          <div className="mt-1.5 shrink-0 border-t border-border pt-1.5">
            <button
              type="button"
              disabled={disabled}
              data-pool-connect-new-account
              onClick={() => {
                setOpen(false);
                onConnectNew();
              }}
              className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-sm font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(pointer:coarse)]:min-h-11"
            >
              <Plus className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>Connect a new account…</span>
            </button>
          </div>
        </>
      )}
    </ResponsivePopover>
  );
}
