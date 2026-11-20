/**
 * The Fold project slugs this instance gives the index it makes for one of its
 * Memory Spaces, in the order it tries them. Fold project slugs share one
 * namespace with workspace projects, and an agent's primary Space's slug is its
 * agent's id and so its workspace's slug, so a taken slug is retried with a
 * `-mem` suffix (`attachFoldToMemorySystem`). The registry's migration reads
 * the same list to tell an index the instance made, from before it recorded
 * that, from one a Space was bound to (`memory-space-registry/level.ts`).
 */
export function memorySpaceFoldSlugCandidates(slug: string): string[] {
  return [slug, `${slug}-mem`, `${slug}-mem-2`, `${slug}-mem-3`];
}
