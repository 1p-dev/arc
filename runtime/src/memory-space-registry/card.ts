/**
 * One memory space as every output shows it: its ref, its title and what it
 * holds (Frank, 2026-11-20). `save_memory`, search, the MCP server and the
 * pages read this one view, so a space is called the same thing and described
 * the same way wherever an agent or a person meets it.
 */

import { readStoredMemoryAccount } from "../memory-providers/accounts/store.js";
import { memoryProvider } from "../memory-providers/registry.js";
import type { SpaceHeld } from "../memory-providers/space-facts.js";
import type { MemoryProviderId } from "../memory-providers/types.js";
import { spaceDescription } from "../memory-save/route.js";
import { builtDescription, describeFrom, displayTitle, type SpaceRepository } from "./describe.js";
import { DEFAULT_REF_DEPS, memorySpaceRef, type RefDeps } from "./ref.js";
import type { MemorySpace } from "./registry.js";
import type { DescriptionSource } from "./store.js";

export type MemorySpaceCard = {
  /** The registry id every link names it by. */
  id: string;
  kind: MemorySpace["kind"];
  provider: MemoryProviderId;
  /** Its provider as people read it: "Fold", "Fold Community". */
  providerName: string;
  title: string;
  /** `local` when the title is one set on this instance over its provider's (`space-title.ts`). */
  titleFrom?: "local";
  /** Its provider's own title, while a local one is shown; absent when no listing has said it yet. */
  providerTitle?: string;
  /** The one ref it is shown by; null when it has none here (an instance with no public origin). */
  ref: string | null;
  /** What a caller names it by: its ref, else its slug (the instance's own), else its registry id. */
  name: string;
  /** One of the instance's own spaces' slug, accepted as input for ever. */
  slug?: string;
  description: string;
  descriptionFrom: DescriptionSource;
  /** When its description was read from its provider, in ms; absent for the instance's own and for a built line. */
  describedAt?: number;
  /** The repository a repository space indexes. */
  repository?: SpaceRepository;
  /** The memory account a connected space came from. */
  account?: string;
  /** The server it is kept on, for a connected space: the account's host. */
  host?: string;
  /** What the account holds on it, where its provider says. */
  held?: SpaceHeld;
};

function hostOf(url: string | undefined): string | undefined {
  if (!url) {
    return undefined;
  }
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

/** The repository a repository space indexes, as a card shows it. */
function repositoryOf(space: MemorySpace): SpaceRepository | undefined {
  if (space.kind !== "repository") {
    return undefined;
  }
  const { owner, repo, branch } = space.repository;
  return { owner, repo, ...(branch ? { branch } : {}) };
}

export function memorySpaceCard(space: MemorySpace, deps: RefDeps = DEFAULT_REF_DEPS): MemorySpaceCard {
  const provider = memoryProvider(space.provider);
  const noun = provider.spaces?.noun.one;
  const ref = memorySpaceRef(space, undefined, deps);
  const repository = repositoryOf(space);
  if (space.kind === "instance") {
    const title = space.system.title?.trim() || space.slug;
    const own = spaceDescription(space.system);
    const described = describeFrom({
      providerDescription: own,
      built: builtDescription({ title, kind: "instance", providerName: provider.name, noun, repository }),
    });
    return {
      id: space.id,
      kind: "instance",
      provider: space.provider,
      providerName: provider.name,
      title,
      ref,
      name: ref ?? space.slug,
      slug: space.slug,
      description: described.description,
      descriptionFrom: described.from,
      ...(repository ? { repository } : {}),
    };
  }
  const host = hostOf(readStoredMemoryAccount(space.account)?.url);
  const title = displayTitle({ title: space.title, spaceId: space.spaceId, providerName: provider.name, noun, host });
  const providerTitle = space.localTitle?.providerTitle
    ? displayTitle({
        title: space.localTitle.providerTitle,
        spaceId: space.spaceId,
        providerName: provider.name,
        noun,
        host,
      })
    : undefined;
  const described = space.described
    ? { description: space.described.description, from: space.described.from }
    : describeFrom({
        built: builtDescription({ title, kind: space.kind, providerName: provider.name, noun, repository }),
      });
  return {
    id: space.id,
    kind: space.kind,
    provider: space.provider,
    providerName: provider.name,
    title,
    ...(space.localTitle ? { titleFrom: "local" as const } : {}),
    ...(providerTitle ? { providerTitle } : {}),
    ref,
    name: ref ?? space.id,
    description: described.description,
    descriptionFrom: described.from,
    ...(space.described && space.described.from !== "built" ? { describedAt: space.described.at } : {}),
    ...(repository ? { repository } : {}),
    account: space.account,
    ...(host ? { host } : {}),
    ...(space.held ? { held: space.held } : {}),
  };
}
