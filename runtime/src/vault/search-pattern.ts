import { normalizeVaultSearchText } from "./search-ranking.js";
import type { VaultItemMetadata } from "./types.js";

/**
 * A Vault search `pattern`: a glob over an item's names (`*eleven*`,
 * `brave*`, `xai?api*`), matched case-insensitively against the whole of each
 * name. `*` is any run of characters and `?` any one; every other character is
 * literal. It reads metadata only (title, aliases, tags and the provenance's
 * provider), never a stored value.
 *
 * Not a regular expression: a model-written regex can backtrack without end,
 * and this matcher is a plain two-pointer walk, at most the pattern's length
 * times the name's per name.
 */
export const VAULT_SEARCH_PATTERN_MAX_LENGTH = 200;

/** The names a pattern is matched against. */
function patternNames(metadata: VaultItemMetadata): string[] {
  return [metadata.title, ...metadata.aliases, ...metadata.tags, metadata.provenance?.provider ?? ""]
    .map(normalizeVaultSearchText)
    .filter(Boolean);
}

/** Whether `value` matches the glob `pattern` from end to end; both already normalized. */
export function globMatches(pattern: string, value: string): boolean {
  // Code points, so `?` takes a whole character outside the basic plane.
  const glob = Array.from(pattern);
  const text = Array.from(value);
  let g = 0;
  let t = 0;
  let star = -1;
  let starText = 0;
  while (t < text.length) {
    if (g < glob.length && (glob[g] === "?" || (glob[g] !== "*" && glob[g] === text[t]))) {
      g += 1;
      t += 1;
    } else if (g < glob.length && glob[g] === "*") {
      star = g;
      starText = t;
      g += 1;
    } else if (star >= 0) {
      g = star + 1;
      starText += 1;
      t = starText;
    } else {
      return false;
    }
  }
  while (g < glob.length && glob[g] === "*") {
    g += 1;
  }
  return g === glob.length;
}

/** The normalized pattern, or undefined when there is none; throws past the length cap. */
export function normalizeVaultSearchPattern(pattern: string | undefined): string | undefined {
  const normalized = normalizeVaultSearchText(pattern ?? "");
  if (normalized.length > VAULT_SEARCH_PATTERN_MAX_LENGTH) {
    throw new Error("Invalid vault search pattern");
  }
  return normalized || undefined;
}

/** Whether any of the item's names matches the normalized pattern. */
export function matchesVaultSearchPattern(metadata: VaultItemMetadata, pattern: string): boolean {
  return patternNames(metadata).some((name) => globMatches(pattern, name));
}
