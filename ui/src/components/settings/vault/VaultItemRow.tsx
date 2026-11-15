import { useState } from "react";
import { AlertTriangle, FileKey2, KeyRound, Loader2, Pencil, Power, RotateCw, Trash2, Users } from "lucide-react";
import { toast } from "sonner";

import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { Badge } from "@/components/ui/badge";
import type { VaultApi, VaultItem } from "@/gateway/vaultApi";
import { cn } from "@/lib/utils";
import {
  VAULT_CHIP_CLASS,
  VAULT_KIND_LABELS,
  VAULT_ROW_CLASS,
  VAULT_ROW_HOVER_CLASS,
  VaultBadge,
  formatVaultDate,
  vaultErrorMessage,
} from "./vault-ui";

/**
 * Whether the item lives only in the vault (the golden key) or an older copy
 * an agent can still read sits beside it (the muted file key).
 */
export function VaultItemMark({ item, size = "row" }: { item: VaultItem; size?: "row" | "title" }) {
  const legacy = item.metadata.exposure === "legacy-exposed";
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center rounded-lg bg-sidebar-accent",
        size === "row" ? "h-8 w-8" : "h-[50px] w-[50px]",
      )}
    >
      {legacy ? (
        <FileKey2 className={cn("text-muted-foreground", size === "row" ? "h-4 w-4" : "h-[25px] w-[25px]")} aria-hidden="true" />
      ) : (
        <KeyRound
          className={cn("text-yellow-500 dark:text-yellow-400", size === "row" ? "h-4 w-4" : "h-[25px] w-[25px]")}
          aria-label="Stored natively in the vault"
          role="img"
        />
      )}
    </span>
  );
}

/** An item's state in words: off, an older readable copy, a likely duplicate. */
export function VaultItemBadges({ item }: { item: VaultItem }) {
  return (
    <>
      {item.status !== "active" && <VaultBadge tone="neutral">{item.status === "disabled" ? "Disabled" : item.status}</VaultBadge>}
      {item.metadata.exposure === "legacy-exposed" && (
        <VaultBadge tone="warning"><AlertTriangle aria-hidden="true" /> Legacy (agent-readable)</VaultBadge>
      )}
      {item.metadata.provenance?.conflictGroupId && (
        <VaultBadge tone="warning"><AlertTriangle aria-hidden="true" /> Possible duplicate</VaultBadge>
      )}
    </>
  );
}

/**
 * One secure item: its mark, name and state, then its type, project, version
 * and date, its description and its tags and aliases (each runs a search). A
 * click opens the item; its menu (the button, or a right-click) holds the rest.
 */
export function VaultItemRow({
  item,
  projectName,
  api,
  onChanged,
  onEdit,
  onRotate,
  onDetails,
  onDelete,
  onSearch,
}: {
  item: VaultItem;
  projectName: string;
  api: VaultApi;
  onChanged: () => Promise<void>;
  onEdit: () => void;
  onRotate: () => void;
  onDetails: () => void;
  onDelete: () => void;
  onSearch: (value: string) => void;
}) {
  const [busy, setBusy] = useState(false);

  async function setEnabled(enabled: boolean) {
    setBusy(true);
    try {
      await api.setEnabled(item.ref, enabled);
      await onChanged();
      toast.success(enabled ? "Item enabled" : "Item disabled");
    } catch (error) {
      toast.error(`Couldn't update the item: ${vaultErrorMessage(error)}`);
    } finally {
      setBusy(false);
    }
  }

  const meta = `${VAULT_KIND_LABELS[item.metadata.kind]} · ${projectName} · Version ${item.currentVersion} · Updated ${formatVaultDate(item.updatedAt)}`;
  const provenance = item.metadata.provenance;
  const provenanceText = provenance
    ? ` · From ${provenance.sourceName ?? provenance.sourceType}${provenance.provider ? ` ${provenance.provider}` : ""}${provenance.accountHint ? ` ${provenance.accountHint}` : ""}`
    : "";
  const chips = [
    ...item.metadata.tags.map((value) => ({ key: `tag:${value}`, value, alias: false })),
    ...item.metadata.aliases.map((value) => ({ key: `alias:${value}`, value, alias: true })),
  ];
  const actions: RowAction[] = [
    { key: "edit", label: "Edit details", icon: Pencil, onSelect: onEdit, disabled: busy },
    { key: "rotate", label: "Replace value", icon: RotateCw, onSelect: onRotate, disabled: busy },
    { key: "details", label: "Details & access", icon: Users, onSelect: onDetails, disabled: busy },
    {
      key: "toggle",
      label: item.status === "active" ? "Disable" : "Enable",
      icon: Power,
      onSelect: () => void setEnabled(item.status !== "active"),
      disabled: busy,
      separatorBefore: true,
    },
    { key: "delete", label: "Delete", icon: Trash2, onSelect: onDelete, disabled: busy, destructive: true },
  ];

  return (
    <RowActionsContextMenu items={actions}>
      <div
        role="listitem"
        data-vault-item={item.ref.id}
        className={cn(
          "flex cursor-pointer items-start gap-3 [content-visibility:auto] [contain-intrinsic-size:0_88px]",
          VAULT_ROW_CLASS,
          VAULT_ROW_HOVER_CLASS,
        )}
        onClick={(event) => {
          const target = event.target as HTMLElement;
          if (target.closest("button, a")) return;
          onDetails();
        }}
      >
        <VaultItemMark item={item} />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 truncate text-sm font-medium text-foreground">{item.metadata.title}</span>
            <VaultItemBadges item={item} />
          </div>
          <p className="break-words text-xs text-muted-foreground sm:truncate" title={meta + provenanceText}>
            {meta}{provenanceText}
          </p>
          {item.metadata.description && (
            <p className="line-clamp-2 text-xs text-muted-foreground sm:line-clamp-1" title={item.metadata.description}>
              {item.metadata.description}
            </p>
          )}
          {chips.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              {chips.slice(0, 4).map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  data-vault-chip=""
                  title={`Search for ${chip.value}`}
                  onClick={() => onSearch(chip.value)}
                  className={VAULT_CHIP_CLASS}
                >
                  <Badge variant={chip.alias ? "outline" : "secondary"}>{chip.value}</Badge>
                </button>
              ))}
              {chips.length > 4 && <Badge variant="outline">+{chips.length - 4}</Badge>}
            </div>
          )}
        </div>
        <div className="flex h-8 w-8 shrink-0 items-center justify-center">
          {busy ? (
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label="Updating item" />
          ) : (
            <RowActionsDropdown
              items={actions}
              arrow
              ariaLabel={`Actions for ${item.metadata.title}`}
              triggerClassName="flex h-11 w-11 items-center justify-center sm:h-8 sm:w-8"
            />
          )}
        </div>
      </div>
    </RowActionsContextMenu>
  );
}
