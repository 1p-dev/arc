import { useState } from "react";
import { Check, ListFilter, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import {
  ACCOUNT_FILTER_THRESHOLD,
  buildAccountFilterChips,
  type PoolAccountDescriptor,
} from "@/lib/accountPoolDisplay";
import { cn } from "@/lib/utils";

/**
 * Account filter control off the face of the Accounts & Pools page.
 *
 * Replaces the horizontal chip strip with one compact filter icon opening an
 * anchored popover (sheet on a phone), plus a removable pill only while a
 * filter is actively narrowing the list.
 */
export function AccountFilterPopover({
  accounts,
  activeFilter,
  onChange,
}: {
  accounts: readonly PoolAccountDescriptor[];
  activeFilter: string;
  onChange: (filterId: string) => void;
}) {
  const [open, setOpen] = useState(false);

  if (accounts.length < ACCOUNT_FILTER_THRESHOLD) return null;
  const chips = buildAccountFilterChips(accounts);
  if (chips.length <= 2) return null;

  const activeChip = chips.find((chip) => chip.id === activeFilter);
  const isFiltered = activeFilter !== "all" && Boolean(activeChip);

  return (
    <div className="flex items-center gap-1.5" data-account-filter-icon-control>
      {isFiltered && activeChip ? (
        <button
          type="button"
          onClick={() => onChange("all")}
          aria-label={`Clear ${activeChip.label} filter`}
          data-account-filter-active-chip={activeChip.id}
          className="inline-flex h-8 items-center gap-1 rounded-full bg-secondary px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
        >
          <span>{activeChip.label}</span>
          <X className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      ) : null}

      <ResponsivePopover
        open={open}
        onOpenChange={setOpen}
        title="Filter accounts"
        popover={{
          align: "end",
          "data-account-filter-popover": "",
          className:
            "flex w-56 flex-col p-1.5 max-h-[min(18.5rem,var(--radix-popover-content-available-height,calc(100dvh-24px)))]",
        }}
        sheetClassName="px-2 pb-4"
        trigger={
          <Button
            type="button"
            variant={isFiltered ? "secondary" : "ghost"}
            size="sm"
            aria-label={
              isFiltered && activeChip ? `Filter accounts (${activeChip.label})` : "Filter accounts"
            }
            aria-expanded={open}
            title="Filter accounts"
            data-account-filter-trigger
            className="h-8 w-8 shrink-0 rounded-full [corner-shape:round] p-0 text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:size-11"
          >
            <ListFilter className="h-4 w-4" aria-hidden="true" />
          </Button>
        }
      >
        {(surface) => (
          <>
            {surface === "popover" ? (
              <p className="shrink-0 px-2 py-1 text-[11px] font-medium text-muted-foreground">
                Filter by service
              </p>
            ) : null}
            <div
              className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain"
              role="listbox"
              aria-label="Filter accounts"
            >
              {chips.map((chip) => {
                const selected = activeFilter === chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-account-filter-option={chip.id}
                    onClick={() => {
                      onChange(chip.id);
                      setOpen(false);
                    }}
                    className={cn(
                      "flex h-8 w-full items-center justify-between gap-2 rounded-lg px-2 text-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11",
                      selected
                        ? "font-medium text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Check
                        className={cn(
                          "h-3.5 w-3.5 shrink-0",
                          selected ? "opacity-100" : "opacity-0",
                        )}
                        aria-hidden="true"
                      />
                      <span className="truncate">{chip.label}</span>
                    </span>
                    <span className="text-xs tabular-nums text-muted-foreground">{chip.count}</span>
                  </button>
                );
              })}
            </div>
          </>
        )}
      </ResponsivePopover>
    </div>
  );
}
