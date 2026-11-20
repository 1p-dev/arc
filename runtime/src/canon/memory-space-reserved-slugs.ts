/**
 * The slugs a new Memory Space may not take (Frank, 2026-11-20): `fold`,
 * `fold-space`, `fold-source` and `manual-fold`. Each reads as the start of a
 * memory ref: a Fold source's tag and the two source-id prefixes
 * (`memory-space-ref-legacy.ts`), and the one ref scheme that names no server
 * (`memory-space-ref.ts`), whose form is `<scheme>:<id>`. A space slugged like
 * one would have its MCP memory ref (`<slug>:<path>`) read as that form.
 *
 * Derived from the prefixes and the schemes, never typed again, so a new
 * prefix or scheme reserves its slug in the same change. Reserved for new
 * spaces only: a space already registered keeps its slug, and nothing in a
 * migration, a boot scan or a restore refuses one.
 */

import {
  LEGACY_FOLD_SOURCE_ID_PREFIX,
  LEGACY_FOLD_TAG_PREFIX,
  LEGACY_MANUAL_FOLD_ID_PREFIX,
} from "./memory-space-ref-legacy.js";
import { MEMORY_SPACE_REF_SCHEMES, type MemorySpaceRefScheme } from "./memory-space-ref.js";

function prefixSlug(prefix: string): string {
  return prefix.endsWith(":") ? prefix.slice(0, -1) : prefix;
}

const SERVERLESS_SCHEMES = (Object.keys(MEMORY_SPACE_REF_SCHEMES) as MemorySpaceRefScheme[]).filter(
  (scheme) => !MEMORY_SPACE_REF_SCHEMES[scheme].server,
);

export const RESERVED_MEMORY_SPACE_SLUGS: readonly string[] = [
  ...new Set([
    prefixSlug(LEGACY_FOLD_TAG_PREFIX),
    ...SERVERLESS_SCHEMES,
    prefixSlug(LEGACY_FOLD_SOURCE_ID_PREFIX),
    prefixSlug(LEGACY_MANUAL_FOLD_ID_PREFIX),
  ]),
];

/** Whether a new Memory Space may not take this slug. Slugs are lower-case; a slug in another case is compared lower-cased. */
export function isReservedMemorySpaceSlug(slug: string): boolean {
  return RESERVED_MEMORY_SPACE_SLUGS.includes(slug.trim().toLowerCase());
}
