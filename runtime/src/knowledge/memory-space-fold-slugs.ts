/**
 * The Fold project slugs this instance gives the index it makes for one of its
 * Memory Spaces, in the order it tries them. Fold project slugs share one
 * namespace with workspace projects, and an agent's primary Space's slug is its
 * agent's id and so its workspace's slug, so a taken slug is retried with a
 * `-mem` suffix (`attachFoldToMemorySystem`). A slug is a name, never proof
 * that the instance made a project: which index it made is recorded as it
 * makes one, and for a Space older than that, by the project's root
 * (`memory-space-registry/legacy-index-made.ts`).
 */
export function memorySpaceFoldSlugCandidates(slug: string): string[] {
  return [slug, `${slug}-mem`, `${slug}-mem-2`, `${slug}-mem-3`];
}
