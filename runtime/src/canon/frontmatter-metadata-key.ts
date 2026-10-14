/**
 * Canon fact: the key that holds our own settings inside a `metadata:` block.
 *
 * Every shipped skill and hook carries a front-matter block of the shape
 *
 *   metadata: { "player-one": { "emoji": "🔍", "always": true } }
 *
 * and the key under `metadata:` is ours. It is not an internal detail:
 * `skills_load` returns the WHOLE SKILL.md, front matter included
 * (`agents/skills/tools/load.ts`), so the key is read by the model every time
 * it loads a skill.
 *
 * NOT the same fact as `compat/legacy-names.ts`'s `MANIFEST_KEY`, which is the
 * key an extension's `package.json` uses. That one is a different surface; it
 * merely happens to share a spelling.
 */

/** The key our settings sit under in front matter. */
export const FRONTMATTER_METADATA_KEY = "player-one";

/** Our block inside an already-parsed `metadata:` object. */
export function readFrontmatterMetadataBlock(metadata: unknown): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== "object") {
    return undefined;
  }
  const candidate = (metadata as Record<string, unknown>)[FRONTMATTER_METADATA_KEY];
  return candidate && typeof candidate === "object" ? (candidate as Record<string, unknown>) : undefined;
}
