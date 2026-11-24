/**
 * The memories connected from an account, as the Memories page, the runtime
 * methods and `save_memory`'s route read them. Each is a connected space in the
 * one registry of memory spaces (`memory-space-registry/registry.ts`), with its
 * links on the projects it is attached to; its writes (connect, change, rekey,
 * disconnect) are `memories.ts`'s.
 */

import { listSources, type ContextSource } from "../../context-sources/service.js";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import {
  memorySystemScopePolicy,
  resolveMemorySystemScopePolicies,
} from "../../knowledge/memory-system-access-store.js";
import type { RouteMemory } from "../../memory-save/types.js";
import {
  listGlobalMemoryAccesses,
  memorySpaceProjects,
  type MemoryLinkPolicy,
} from "../../memory-space-registry/attach.js";
import { memorySpaceCard, type MemorySpaceCard } from "../../memory-space-registry/card.js";
import { connectAgainStep } from "../../memory-space-registry/connect-again.js";
import { displayTitle } from "../../memory-space-registry/describe.js";
import { quotedInput } from "../../memory-space-registry/refusal.js";
import {
  listConnectAgainMemorySpaces,
  listConnectedMemorySpaces,
  resolveMemorySpace,
  type ConnectAgainMemorySpace,
  type ConnectAgainReason,
  type ConnectedMemorySpace,
} from "../../memory-space-registry/registry.js";
import { connectedSpaceSaveSystem } from "../../memory-space-registry/save-system.js";
import { readStoredMemorySpace } from "../../memory-space-registry/store.js";
import { foldSourceRef } from "../../search/sources/refs.js";
import { addableProvider } from "../registry.js";
import type { RepositoryFacts } from "../repository-facts.js";
import { SPACE_LEVEL_LABELS, type SpaceHeld } from "../space-facts.js";
import {
  savesFromAgents,
  type MemoryAccountFacts,
  type MemoryProviderDeclares,
  type MemoryProviderId,
} from "../types.js";
import { MEMORY_CONNECTION_ACCESS, memoryUse, type MemoryUse } from "./connection.js";
import { readStoredMemoryAccount, type MemoryAccountPlace } from "./store.js";
import { stepThatRemoves, twinsOf, type SpaceTwin } from "./twins.js";
import { requireStoredMemoryAccount } from "./views.js";

/** One connected memory, as the Memories page draws its card. */
export type ConnectedMemoryView = MemoryAccountFacts & {
  /** The space's registry id, the id every link names it by. */
  id: string;
  /** A fold space or plain project (`connected`), or a repository space, whose writers file their own notes. */
  kind: ConnectedMemorySpace["kind"];
  /** The repository and branch a repository space indexes. */
  repository?: RepositoryFacts;
  /** Agents can save to it from Player One now (`savesFromAgents`). */
  savesFromAgents: boolean;
  /** Its provider's index record. The memory accounts' calls take this or the registry id. */
  sourceId: string;
  /** What an agent names it by in a search or a read, and what every output
   *  shows it as: its memory space ref (`memory-space-registry/ref.ts`), or,
   *  when it has none here, the name searches show its source by (`foldSourceRef`). */
  ref: string;
  name: string;
  /** `local` when its name is a title set on this instance over its provider's (`space-title.ts`). */
  titleFrom?: "local";
  /** Its provider's own title, while a local one is shown. */
  providerTitle?: string;
  /** What it holds, as every output describes it, and where that came from (`describe.ts`). */
  description: string;
  descriptionFrom: MemorySpaceCard["descriptionFrom"];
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
  /** The projects it is attached to directly. */
  projectIds: string[];
  /** It is used in every project. */
  everyProject: boolean;
  /** `update` where any of its links lets agents save to it, else `use`. */
  access: (typeof MEMORY_CONNECTION_ACCESS)[number];
  /** Why it is searched and offered for saves by itself, or that it waits for a pick
   *  (decision 15): the account's switch, the operator's migration card, or another payer. */
  use: MemoryUse;
};

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function viewOf(
  space: ConnectedMemorySpace,
  registered: readonly ContextSource[],
  everyProjectLinks: ReadonlyMap<string, { linkPolicy: MemoryLinkPolicy }>,
): ConnectedMemoryView | null {
  let account;
  try {
    account = requireStoredMemoryAccount(space.account);
  } catch {
    return null;
  }
  const provider = addableProvider(space.provider);
  if (!provider) {
    return null;
  }
  const facts = provider.added;
  // A repository space takes its writers' notes whatever its account's memories take.
  const takesSaves = facts.takesSaves || space.kind === "repository";
  const accountFacts: MemoryAccountFacts = { runs: facts.runs, bills: facts.bills, takesSaves };
  const source = registered.find((entry) => entry.id === space.indexSource);
  const doubledBy = source ? twinsOf(source, registered).map((twin) => ({ ...twin, step: stepThatRemoves(twin) })) : [];
  const links = memorySpaceProjects(space.id);
  const everyProject = everyProjectLinks.get(space.id);
  const writes = links.some((link) => link.linkPolicy === "manage") || everyProject?.linkPolicy === "manage";
  const card = memorySpaceCard(space);
  return {
    ...accountFacts,
    id: space.id,
    kind: space.kind,
    ...(space.kind === "repository" ? { repository: space.repository } : {}),
    savesFromAgents: savesFromAgents(provider, accountFacts),
    sourceId: space.indexSource,
    ref: card.ref ?? (source ? foldSourceRef(source, registered) : space.indexSource),
    name: card.title,
    ...(card.titleFrom ? { titleFrom: card.titleFrom } : {}),
    ...(card.providerTitle ? { providerTitle: card.providerTitle } : {}),
    description: card.description,
    descriptionFrom: card.descriptionFrom,
    space: space.spaceId,
    account: { id: account.id, name: account.name, place: account.place, stepOpen: !account.confirmed },
    provider: provider.id,
    providerName: provider.name,
    declares: provider.declares,
    selfRun: facts.selfRun,
    ...(space.held
      ? {
          held: {
            ...space.held,
            ...(space.held.level ? { levelLabel: SPACE_LEVEL_LABELS[space.held.level] } : {}),
          },
        }
      : {}),
    host: hostOf(account.url),
    ...(doubledBy.length > 0 ? { doubledBy } : {}),
    projectIds: links.map((link) => link.projectId),
    everyProject: everyProject !== undefined,
    access: writes ? "update" : "use",
    use: memoryUse(space, account.place),
  };
}

/** Every memory connected from an account, for the Memories page. */
export function listConnectedMemories(): ConnectedMemoryView[] {
  const registered = listSources();
  const everyProject = listGlobalMemoryAccesses();
  return listConnectedMemorySpaces().flatMap((space) => viewOf(space, registered, everyProject) ?? []);
}

/** A connected memory by its registry id, or by its Fold source's id as older calls name it. */
export function requireConnectedMemory(input: unknown): ConnectedMemoryView {
  const space = resolveMemorySpace(input);
  const memory =
    space && space.kind !== "instance" ? listConnectedMemories().find((entry) => entry.id === space.id) : undefined;
  if (memory) {
    return memory;
  }
  const waiting = connectAgainOf(input);
  if (waiting) {
    throw new FoldSourcesError(
      "memory_connect_again",
      `The memory ${waiting.title} is kept here but not connected yet. ${connectAgainStep(waiting)}`,
      { memoryId: waiting.id },
    );
  }
  throw new FoldSourcesError(
    "memory_not_found",
    `No connected memory is named ${quotedInput(input)}: it was looked up by its registry id and its source id. List the connected memories with memory_accounts action=list and name one by its id.`,
  );
}

function connectAgainOf(input: unknown): ConnectAgainMemorySpace | undefined {
  const named = typeof input === "string" ? input.trim() : "";
  return named ? listConnectAgainMemorySpaces().find((space) => space.id === named) : undefined;
}

/**
 * A memory kept to be connected again, for a call that removes it: by its
 * registry id. Anything else rethrows what the live lookup refused.
 */
export function requireConnectAgainMemory(
  input: unknown,
  refused: unknown,
): ConnectAgainMemorySpace & { indexSource: string | null } {
  const waiting = connectAgainOf(input);
  if (!waiting) {
    throw refused;
  }
  return { ...waiting, indexSource: readStoredMemorySpace(waiting.id)?.indexSource ?? null };
}

/** A memory kept with its places but not connected here yet, as the Memories page lists it. */
export type ConnectAgainMemoryView = {
  id: string;
  name: string;
  /** The space's id at the provider. */
  space: string;
  provider: MemoryProviderId;
  providerName: string;
  /** The account it is connected again from, when that account is here. */
  account: { id: string; name: string } | null;
  reason: ConnectAgainReason;
  /** What to do, in one sentence a person or an agent reads. */
  step: string;
  projectIds: string[];
  everyProject: boolean;
};

/** The memories that wait to be connected again (restored from a full backup, or kept when their account went). */
export function listConnectAgainMemories(): ConnectAgainMemoryView[] {
  const everyProject = listGlobalMemoryAccesses();
  return listConnectAgainMemorySpaces().flatMap((space): ConnectAgainMemoryView[] => {
    const provider = addableProvider(space.provider);
    if (!provider) {
      return [];
    }
    const account = space.account ? readStoredMemoryAccount(space.account) : null;
    return [
      {
        id: space.id,
        // Never a raw id as a title: an untitled space reads as what it is and where.
        name: displayTitle({
          title: space.title,
          spaceId: space.spaceId,
          providerName: provider.name,
          noun: provider.spaces.noun.one,
          host: account ? hostOf(account.url) : undefined,
        }),
        space: space.spaceId,
        provider: provider.id,
        providerName: provider.name,
        account: account ? { id: account.id, name: account.name } : null,
        reason: space.reason,
        step: connectAgainStep(space),
        projectIds: memorySpaceProjects(space.id).map((link) => link.projectId),
        everyProject: everyProject.has(space.id),
      },
    ];
  });
}

/**
 * The connected memories a save from this agent in this project may go to:
 * attached so agents may update it in the project, a project above or every
 * project (the same links and the same rule search reads), or a repository
 * space attached there at all, since its writers file their notes in the
 * repository and never through the link (Frank, 24 Nov 2026: `save_memory({})`
 * shows the repository spaces, attached `use`), used by itself
 * (`use`: its account's switch, a migrated space's card or another payer; one
 * waiting for a pick is not offered), kept by a provider that declares how it
 * takes saves, and never for a sandboxed agent. `save_memory`'s route orders
 * them with the Memory Spaces and names each one's system once.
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
  const policies = resolveMemorySystemScopePolicies(projectId);
  return listConnectedMemories().flatMap((memory): RouteMemory[] => {
    const save = connectedSpaceSaveSystem(memory);
    const policy = memorySystemScopePolicy(policies, memory.id);
    const writes =
      memory.kind === "repository"
        ? policy.projectLinked || policy.global
        : (policy.projectLinked && policy.projectWrite) || (policy.global && policy.globalWrite);
    if (!save || !memory.takesSaves || !writes || memory.use === "when-picked") {
      return [];
    }
    return [
      {
        space: memory.sourceId,
        ref: memory.ref,
        title: memory.name,
        description: memory.description,
        descriptionFrom: memory.descriptionFrom,
        system: save,
        everyProject: policy.global,
      },
    ];
  });
}
