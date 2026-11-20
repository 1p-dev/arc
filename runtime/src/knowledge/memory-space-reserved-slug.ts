/**
 * The refusal a new Memory Space gets for a reserved slug (Frank, 2026-11-20;
 * the slugs and why are `canon/memory-space-reserved-slugs.ts`). Asked where a
 * space is created or registered by a caller: the create and register tools
 * and the `memory_systems.register` method. A space already registered under
 * the slug keeps it, so a refresh of one is never refused, and the boot scans,
 * the restore and the migrations never ask.
 */

import { isReservedMemorySpaceSlug, RESERVED_MEMORY_SPACE_SLUGS } from "../canon/memory-space-reserved-slugs.js";
import { MemorySpaceRefusal, quotedInput } from "../memory-space-registry/refusal.js";
import { getMemorySystem } from "./memory-systems.js";

export function reservedSlugRefusal(slug: string): MemorySpaceRefusal | null {
  if (!isReservedMemorySpaceSlug(slug) || getMemorySystem(slug)) {
    return null;
  }
  const suggested = `${slug.trim().toLowerCase()}-notes`;
  return new MemorySpaceRefusal(
    "memory_space_slug_reserved",
    `The slug ${quotedInput(slug)} is reserved for new Memory Spaces: ${RESERVED_MEMORY_SPACE_SLUGS.join(", ")} each read as the start of a memory ref. Nothing was created: choose another slug, for example ${JSON.stringify(suggested)}.`,
    { slug, suggested },
  );
}
