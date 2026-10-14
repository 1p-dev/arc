/**
 * Canon fact: the key that holds our own settings inside a `metadata:` block.
 *
 * Every shipped skill and hook carries a front-matter block of the shape
 *
 *   metadata:
 *     easy:
 *       emoji: "🔍"
 *       always: true
 *
 * and the key under `metadata:` is ours. It was `openclaw:` in every one of
 * them, and it is not an internal detail: `skills_load` returns the WHOLE
 * SKILL.md, front matter included (`agents/skills/tools/load.ts`), so the key
 * is read by the model every time it loads a skill. The operator watched a main
 * agent introduce itself as running "through Player One" on 2026-09-03, and this
 * was one of the places the name came from.
 *
 * The dual-name rule applies exactly as it does to the wire headers: accept
 * both, emit Player One, never rewrite a persisted row. Files we SHIP are ours to
 * rewrite, so they carry the Player One key; a custom or imported skill sitting on an
 * install, or one authored against the upstream project, keeps working through
 * the alias for good.
 *
 * NOT the same fact as `compat/legacy-names.ts`'s `MANIFEST_KEY`, which is the
 * key an extension's `package.json` or `*.plugin.json` uses. That one is read
 * without a fallback by four call sites and is a different surface with a
 * different migration; it merely happens to share a spelling today.
 */

/** The key we write in shipped front matter. */
export const FRONTMATTER_METADATA_KEY = "easy";

/** Keys earlier builds wrote, and third-party skills still write. Accepted for good. */
export const LEGACY_FRONTMATTER_METADATA_KEYS = ["openclaw"] as const;

/** Every key a reader must try, canonical first: the first one present wins. */
export const FRONTMATTER_METADATA_KEYS = [FRONTMATTER_METADATA_KEY, ...LEGACY_FRONTMATTER_METADATA_KEYS] as const;

/** Our block inside an already-parsed `metadata:` object, under whichever key it uses. */
export function readFrontmatterMetadataBlock(metadata: unknown): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== "object") {
    return undefined;
  }
  for (const key of FRONTMATTER_METADATA_KEYS) {
    const candidate = (metadata as Record<string, unknown>)[key];
    if (candidate && typeof candidate === "object") {
      return candidate as Record<string, unknown>;
    }
  }
  return undefined;
}
