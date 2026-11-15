import { useMemo } from "react";

import { useProject } from "@/contexts/ProjectContext";
import { useFoldSources } from "@/gateway/foldSourcesApi";
import { useMemoryAccounts } from "@/gateway/memoryAccountsApi";
import { useAgentsMonitor } from "@/monitors/hooks";
import {
  foldSourcePrincipal,
  memoryAccountPrincipal,
  type VaultNames,
  type VaultPrincipalDirectory,
} from "./vault-names";

/** The agents and projects the Vault's lists name people by. */
export function useVaultDirectory(): VaultPrincipalDirectory {
  const { projects, loading: projectsLoading } = useProject();
  const { data: agentsData, loading: agentsLoading } = useAgentsMonitor();
  return useMemo(
    () => ({
      agents: agentsData?.agents ?? [],
      projects,
      agentsReady: agentsData !== null && !agentsLoading,
      projectsReady: !projectsLoading,
    }),
    [agentsData, agentsLoading, projects, projectsLoading],
  );
}

type NamedItem = { ref: { id: string }; metadata: { title: string } };
const NO_ITEMS: readonly NamedItem[] = [];

/**
 * The names behind a Vault list's ids: the items it was given, and the Fold
 * sources and memory accounts whose keys the vault holds, read through their
 * own pages' queries (so a page that has them shares the read). A list that
 * fails to read leaves its ids to the short form. `projectId` is the project
 * the Fold sources list is asked under; it lists every source the operator has.
 */
export function useVaultNames({
  projectId,
  items = NO_ITEMS,
}: {
  projectId: string;
  items?: readonly NamedItem[];
}): VaultNames {
  const accounts = useMemoryAccounts();
  const sources = useFoldSources(projectId);
  return useMemo(() => {
    const integrations = new Map<string, string>();
    for (const page of sources.data?.pages ?? []) {
      for (const source of page.items ?? []) {
        integrations.set(foldSourcePrincipal(source.id), `Fold source: ${source.displayName}`);
      }
    }
    for (const account of accounts.data?.accounts ?? []) {
      integrations.set(memoryAccountPrincipal(account.id), `${account.providerName} memory account: ${account.name}`);
    }
    return {
      items: new Map(items.map((item) => [item.ref.id, item.metadata.title])),
      integrations,
    };
  }, [accounts.data, items, sources.data]);
}
