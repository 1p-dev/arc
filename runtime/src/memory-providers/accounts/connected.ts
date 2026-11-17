/**
 * The memories connected from an account, as the Memories page, the runtime
 * methods and `save_memory`'s route read them. Their writes (connect, change,
 * rekey, disconnect) are `memories.ts`'s.
 */

import { listSources, type ContextSource } from "../../context-sources/service.js";
import { listFoldSourceProjectLinks } from "../../context-sources/store.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import type { RouteMemory } from "../../memory-save/types.js";
import { foldSourceRef } from "../../search/sources/refs.js";
import { memoryProvider, providerFor } from "../registry.js";
import { SPACE_LEVEL_LABELS, type SpaceHeld } from "../space-facts.js";
import {
  savesFromAgents,
  type MemoryAccountFacts,
  type MemoryProviderDeclares,
  type MemoryProviderId,
} from "../types.js";
import { memoryConnectionOf, memoryUse, type MemoryConnection, type MemoryUse } from "./connection.js";
import type { MemoryAccountPlace } from "./store.js";
import { stepThatRemoves, twinsOf, type SpaceTwin } from "./twins.js";
import { requireStoredMemoryAccount } from "./views.js";

/** One connected memory, as the Memories page draws its card. */
export type ConnectedMemoryView = MemoryAccountFacts & {
  /** Agents can save to it from Player One now (`savesFromAgents`). */
  savesFromAgents: boolean;
  sourceId: string;
  /** What an agent names it by in a search or a read, and what searches
   *  show it as: `fold:<slug>`, or its source id when another source shares
   *  that tag (`foldSourceRef`). */
  ref: string;
  name: string;
  /** The space's id at the provider. */
  space: string;
  account: { id: string; name: string; place: MemoryAccountPlace; stepOpen: boolean };
  provider: MemoryProviderId;
  providerName: string;
  /** What its provider can do at all (section 06), for what a page or a tool offers. */
  declares: MemoryProviderDeclares;
  /** The server is one the operator runs: "your server at <host>". */
  selfRun: boolean;
  /** What the account held on the space when it was connected: its level, as
   *  people read it too, and who pays. Absent where the provider says neither. */
  held?: SpaceHeld & { levelLabel?: string };
  host: string;
  /** Other sources here that reach the same space, which a space connected
   *  once should not have, each with the one step that removes it. Absent
   *  when there are none. Search still shows each note once. */
  doubledBy?: Array<SpaceTwin & { step: string }>;
  projectIds: string[];
  everyProject: boolean;
  access: MemoryConnection["access"];
  /** Why it is searched and offered for saves by itself, or that it waits for a pick
   *  (decision 15): the account's switch, the operator's migration card, or another payer. */
  use: MemoryUse;
};

function viewOf(
  source: ContextSource,
  connection: MemoryConnection,
  registered: readonly ContextSource[],
): ConnectedMemoryView | null {
  let account;
  try {
    account = requireStoredMemoryAccount(connection.account);
  } catch {
    return null;
  }
  const provider = providerFor(source);
  const facts = provider.added;
  if (!facts) {
    return null;
  }
  const slug =
    typeof (source.config as { slug?: unknown }).slug === "string"
      ? (source.config as { slug: string }).slug
      : source.id;
  const accountFacts: MemoryAccountFacts = { runs: facts.runs, bills: facts.bills, takesSaves: facts.takesSaves };
  const doubledBy = twinsOf(source, registered).map((twin) => ({ ...twin, step: stepThatRemoves(twin) }));
  let host = account.url;
  try {
    host = new URL(account.url).host;
  } catch {
    // Shown as stored.
  }
  return {
    ...accountFacts,
    savesFromAgents: savesFromAgents(provider, accountFacts),
    sourceId: source.id,
    ref: foldSourceRef(source, registered),
    name: source.name,
    space: source.foldProjectId ?? slug,
    account: { id: account.id, name: account.name, place: account.place, stepOpen: !account.confirmed },
    provider: provider.id,
    providerName: provider.name,
    declares: provider.declares,
    selfRun: facts.selfRun,
    ...(connection.held
      ? {
          held: {
            ...connection.held,
            ...(connection.held.level ? { levelLabel: SPACE_LEVEL_LABELS[connection.held.level] } : {}),
          },
        }
      : {}),
    host,
    ...(doubledBy.length > 0 ? { doubledBy } : {}),
    projectIds: listFoldSourceProjectLinks(source.id).map((link) => link.projectId),
    everyProject: connection.everyProject,
    access: connection.access,
    use: memoryUse(connection, account.place),
  };
}

/** Every memory connected from an account, for the Memories page. */
export function listConnectedMemories(): ConnectedMemoryView[] {
  const registered = listSources();
  return registered.flatMap((source) => {
    const connection = memoryConnectionOf(source.config);
    return connection ? (viewOf(source, connection, registered) ?? []) : [];
  });
}

export function requireConnectedMemory(sourceId: unknown): ConnectedMemoryView {
  const id = typeof sourceId === "string" ? sourceId.trim() : "";
  const memory = listConnectedMemories().find((entry) => entry.sourceId === id);
  if (!memory) {
    throw new FoldSourcesError("memory_not_found", "That connected memory was not found.");
  }
  return memory;
}

/**
 * The connected memories a save from this agent in this project may go to:
 * connected as "Use and update" to the project or to every project, used by
 * itself (`use`: its account's switch, a migrated space's card or another
 * payer; one waiting for a pick is not offered), kept by a provider that declares how it takes saves, and never
 * for a sandboxed agent. `save_memory`'s route orders them with the Memory
 * Spaces and names each one's system once.
 */
export async function connectedSaveMemories(
  agentId: string | undefined,
  projectId: string | undefined,
): Promise<RouteMemory[]> {
  if (!agentId || !projectId) {
    return [];
  }
  const { agentHasLocalResourcePrincipal } = await import("../../agents/policy/local-resource-principal.js");
  if (!agentHasLocalResourcePrincipal(agentId)) {
    return [];
  }
  return listConnectedMemories().flatMap((memory): RouteMemory[] => {
    const save = memoryProvider(memory.provider).save;
    const reaches = memory.everyProject || memory.projectIds.includes(projectId);
    if (!save || !memory.takesSaves || memory.access !== "update" || memory.use === "when-picked" || !reaches) {
      return [];
    }
    return [
      {
        space: memory.sourceId,
        description: `${memory.name}, kept at ${memory.providerName}`,
        system: save,
        everyProject: memory.everyProject,
      },
    ];
  });
}
