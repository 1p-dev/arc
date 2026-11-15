import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { useFoldSources } from "@/gateway/foldSourcesApi";
import { createVaultApi } from "@/gateway/vaultApi";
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
const NO_IDS: readonly string[] = [];
/** The most ids one `items` call takes (its page limit). */
const IDS_PER_CALL = 100;

/**
 * The names of item ids a page shows that the items it listed do not hold: the
 * Items tab loads a page of 50, but Activity names every item it mentions.
 * One `items` call per hundred unknown ids; an id that comes back absent (a
 * deleted item) stays unnamed, and a call that fails leaves its ids to the
 * short form.
 */
function useNamesOfUnlistedItems(projectId: string, itemIds: readonly string[], listed: ReadonlySet<string>) {
  const gateway = useGateway();
  const unknown = useMemo(() => [...new Set(itemIds)].filter((id) => !listed.has(id)).sort(), [itemIds, listed]);
  const lookup = useQuery({
    queryKey: ["vault", "item-names", projectId, unknown],
    queryFn: async () => {
      const api = createVaultApi(gateway, { projectId });
      const names = new Map<string, string>();
      for (let start = 0; start < unknown.length; start += IDS_PER_CALL) {
        const ids = unknown.slice(start, start + IDS_PER_CALL);
        const page = await api.items({ ids, limit: IDS_PER_CALL });
        for (const item of page.items) names.set(item.ref.id, item.metadata.title);
      }
      return names;
    },
    enabled: unknown.length > 0,
    placeholderData: (previous) => previous,
    staleTime: 30_000,
    retry: false,
  });
  return lookup.data;
}

/**
 * The names behind a Vault list's ids: the items it was given (and, by `itemIds`, any others it shows, looked up by id), and the Fold
 * sources and memory accounts whose keys the vault holds, read through their
 * own pages' queries (so a page that has them shares the read). A list that
 * fails to read leaves its ids to the short form. `projectId` is the project
 * the Fold sources list is asked under; it lists every source the operator has.
 */
export function useVaultNames({
  projectId,
  items = NO_ITEMS,
  itemIds = NO_IDS,
}: {
  projectId: string;
  items?: readonly NamedItem[];
  /** Item ids the list shows; those not in `items` are looked up by id. */
  itemIds?: readonly string[];
}): VaultNames {
  const accounts = useMemoryAccounts();
  const sources = useFoldSources(projectId);
  const listed = useMemo(() => new Set(items.map((item) => item.ref.id)), [items]);
  const looked = useNamesOfUnlistedItems(projectId, itemIds, listed);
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
      items: new Map([...(looked ?? []), ...items.map((item): [string, string] => [item.ref.id, item.metadata.title])]),
      integrations,
    };
  }, [accounts.data, items, looked, sources.data]);
}
