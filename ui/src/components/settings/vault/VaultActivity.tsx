import { useMemo } from "react";

import { GrantHistoryPanel, useVaultAccessHistory } from "@/components/settings/VaultAccessPanels";
import type { VaultAuditRecord, VaultItem } from "@/gateway/vaultApi";
import { VaultAuditSection } from "./VaultAuditSection";
import { useVaultDirectory, useVaultNames } from "./useVaultNames";

/**
 * The Vault's Activity tab: Sharing changes, then the Audit log. Both name
 * their items, agents and integrations from what the page has read (the
 * items it listed, the Fold sources and memory accounts), so the lists read
 * those only while this tab is open.
 */
export function VaultActivity({
  projectId,
  items,
  audit,
}: {
  /** The project the Fold sources list is asked under. */
  projectId: string;
  items: readonly VaultItem[];
  audit: VaultAuditRecord[];
}) {
  const history = useVaultAccessHistory();
  // The Items tab holds one page of the vault; the rows here name any item.
  const itemIds = useMemo(
    () => [...(history.data ?? []).map((event) => event.itemId), ...audit.flatMap((record) => (record.itemId ? [record.itemId] : []))],
    [history.data, audit],
  );
  const names = useVaultNames({ projectId, items, itemIds });
  const directory = useVaultDirectory();
  return (
    <>
      <GrantHistoryPanel limit={200} names={names} />
      <VaultAuditSection records={audit} directory={directory} names={names} />
    </>
  );
}
