/* eslint-disable react-refresh/only-export-components -- the vault pages' shared classes and words beside their badge */
import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import type { VaultItemKind } from "@/gateway/vaultApi";
import { cn } from "@/lib/utils";
import type { VaultChip } from "./vault-chips";

/**
 * The Vault pages' shared look: one button size for every action so a row of
 * them shares a height and a baseline (ui-design), the toolbar's h-8 and
 * text-xs from 640px and a 44px press on a phone; the row padding of every
 * list; and the badges' opaque tints, so a badge's words never sit on a
 * translucent fill (ui-tokens).
 */
export const VAULT_BUTTON_CLASS = "h-11 gap-1.5 px-3 text-xs sm:h-8";
export const VAULT_DANGER_BUTTON_CLASS = `${VAULT_BUTTON_CLASS} text-destructive hover:bg-destructive/10 hover:text-destructive`;
export const VAULT_ROW_CLASS = "px-4 py-3 sm:px-5";
/** A row that opens something: the Hover tone as an opaque step, never a translucent fill under its words. */
export const VAULT_ROW_HOVER_CLASS =
  "transition-colors hover:bg-[color-mix(in_srgb,hsl(var(--muted))_45%,hsl(var(--card)))] first:rounded-t-xl last:rounded-b-xl";
/** A row the page was opened on (`?request=`, `?grant=`): the selection ring, never a tint. */
export const VAULT_ROW_HIGHLIGHT_CLASS =
  "relative z-[1] rounded-xl shadow-[0_0_0_1.5px_hsl(var(--ring)/0.35),var(--shadow-raised)]";
/** A tag or alias that runs a search: a 24px press on a touch screen (WCAG 2.5.8). */
export const VAULT_CHIP_CLASS =
  "inline-flex items-center rounded-full transition-shadow hover:ring-1 hover:ring-brand-icon/50 [@media(pointer:coarse)]:min-h-6";
export const VAULT_LINK_CLASS =
  "text-brand-icon underline-offset-2 hover:underline [@media(pointer:coarse)]:inline-flex [@media(pointer:coarse)]:min-h-6 [@media(pointer:coarse)]:items-center";

export const VAULT_KIND_LABELS: Record<VaultItemKind, string> = {
  "api-key": "API key",
  password: "Password",
  "private-key": "Private key",
  certificate: "Certificate",
  "oauth-bundle": "OAuth bundle",
  "credential-bundle": "Credential bundle",
  "secure-note": "Secure note",
  "secret-text": "Secret text",
};

export function formatVaultDate(value?: number): string {
  if (!value) return "Never";
  return new Date(value).toLocaleString();
}

export function vaultErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** "1 item", "3 items": a count with its noun. */
export function vaultCount(value: number, one: string, many = `${one}s`): string {
  return `${value} ${value === 1 ? one : many}`;
}

export type VaultTone = "success" | "warning" | "danger" | "info" | "neutral";

const TONE_CLASSES: Record<VaultTone, string> = {
  success: "border-transparent bg-[color-mix(in_srgb,hsl(var(--tone-success))_14%,hsl(var(--card)))] text-[hsl(var(--tone-success-fg))]",
  warning: "border-transparent bg-[color-mix(in_srgb,hsl(var(--tone-warning))_16%,hsl(var(--card)))] text-[hsl(var(--tone-warning-fg))]",
  danger: "border-transparent bg-[color-mix(in_srgb,hsl(var(--tone-danger))_14%,hsl(var(--card)))] text-[hsl(var(--tone-danger-fg))]",
  info: "border-transparent bg-[color-mix(in_srgb,hsl(var(--tone-info))_14%,hsl(var(--card)))] text-[hsl(var(--tone-info-fg))]",
  neutral: "border-transparent bg-[color-mix(in_srgb,hsl(var(--muted-foreground))_14%,hsl(var(--card)))] text-muted-foreground",
};

/** A state in words on an opaque tint of its tone. */
export function VaultBadge({ tone, className, children }: { tone: VaultTone; className?: string; children: ReactNode }) {
  return (
    <Badge variant="outline" className={cn("gap-1 whitespace-nowrap [&_svg]:h-3 [&_svg]:w-3", TONE_CLASSES[tone], className)}>
      {children}
    </Badge>
  );
}

/** The shape of a list that is coming, shown only once a load has lasted 300 ms (ui-design). */
export function VaultRowsSkeleton({ rows = 4, label }: { rows?: number; label: string }) {
  return (
    <div className={SECTION_LIST_CLASS} aria-busy="true" aria-label={label} role="status">
      {Array.from({ length: rows }, (_, row) => (
        <div key={row} className={cn("flex items-start gap-3", VAULT_ROW_CLASS)}>
          <Skeleton className="h-8 w-8 shrink-0 rounded-lg" />
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-4 w-48 max-w-full rounded-md" />
            <Skeleton className="h-3 w-80 max-w-full rounded-md" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** A section that is coming: its heading, its line, then its rows. */
export function VaultSectionSkeleton({ rows = 4, label }: { rows?: number; label: string }) {
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Skeleton className="h-6 w-40 rounded-md" />
        <Skeleton className="h-4 w-96 max-w-full rounded-md" />
      </div>
      <VaultRowsSkeleton rows={rows} label={label} />
    </div>
  );
}

/** A tag or alias as a button that runs a search. A value that is both says so to a screen reader and in its tooltip. */
export function VaultChipButton({ chip, onSearch }: { chip: VaultChip; onSearch: (value: string) => void }) {
  return (
    <button
      type="button"
      data-vault-chip=""
      title={`Search for ${chip.value}${chip.alsoAlias ? " (also an alias)" : ""}`}
      onClick={() => onSearch(chip.value)}
      className={VAULT_CHIP_CLASS}
    >
      <Badge variant={chip.alias ? "outline" : "secondary"}>{chip.value}</Badge>
      {chip.alsoAlias && <span className="sr-only">(also an alias)</span>}
    </button>
  );
}
