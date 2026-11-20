/**
 * The most a link may grant on a memory space (section 10, "One access
 * vocabulary"): `use`, searched and read, or `manage`, agents may also save to
 * it, capped by what the space's provider allows. The instance's own spaces
 * take either, and so does a repository space: its writers save by pushing
 * to the repository, which its own rules govern, not the account's key
 * (section 10, "Saving to a repository space"). A connected space takes
 * `manage` only where its provider's accounts take saves and the account holds
 * at least Contributor on the space.
 * Where the provider says the level and the level is not known (its listing
 * did not answer, or did not list the space), the cap is `use`: an unknown
 * level never grants saves. A request above the cap is refused with the level
 * named, and the refusal says which layer refused: the provider's access, not
 * Player One's.
 */

import { addableProvider } from "../memory-providers/registry.js";
import { SPACE_LEVEL_LABELS, levelAtLeast, type SpaceHeld } from "../memory-providers/space-facts.js";
import { MemorySpaceRefusal } from "./refusal.js";
import type { MemorySpace } from "./registry.js";

export type MemorySpaceAccess = "use" | "manage";

/** What the cap reads of a space: its kind, its provider and what its account holds on it. */
type Capped = { kind: MemorySpace["kind"]; id: string; provider: MemorySpace["provider"]; held?: SpaceHeld };

/** Why a space reads but is not saved to from here, or null when it takes `manage`. */
export function manageRefusal(space: Capped): MemorySpaceRefusal | null {
  if (space.kind === "instance" || space.kind === "repository") {
    return null;
  }
  const provider = addableProvider(space.provider);
  if (!provider?.added.takesSaves) {
    return new MemorySpaceRefusal(
      "memory_takes_no_saves",
      `${provider?.name ?? "These"} memories added from an account are searched and read, not saved to. Connect it as "use".`,
      { memoryId: space.id },
    );
  }
  const level = space.held?.level;
  if (!level && provider.spaces.reportsHeld) {
    return new MemorySpaceRefusal(
      "memory_level_unknown",
      `${provider.name} did not say which level the account holds on that space, so agents cannot save to it from here. Connect it as "use", or connect it again once the account lists the space.`,
      { memoryId: space.id },
    );
  }
  if (level && !levelAtLeast(level, "contribute")) {
    return new MemorySpaceRefusal(
      "memory_level_too_low",
      `The account holds ${SPACE_LEVEL_LABELS[level]} on that space at ${provider.name}, which reads but does not add notes. Connect it as "use", or ask the space's admin for Contributor.`,
      { memoryId: space.id, level },
    );
  }
  return null;
}

export function memorySpaceAccessCap(space: Capped): MemorySpaceAccess {
  return manageRefusal(space) ? "use" : "manage";
}

export function requireWithinCap(space: Capped, access: MemorySpaceAccess): void {
  const refusal = access === "manage" ? manageRefusal(space) : null;
  if (refusal) {
    throw refusal;
  }
}
