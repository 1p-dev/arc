import type { VaultItem } from "@/gateway/vaultApi";

/** One tag or alias to show: a value that is both is a tag, flagged `alsoAlias`. */
export interface VaultChip {
  key: string;
  value: string;
  alias: boolean;
  alsoAlias: boolean;
}

/**
 * The tags and aliases of an item, each value once. The runtime stores them as
 * two lists and its own writers let them overlap (a provider's name is both a
 * tag and an alias), so the page merges them: values are trimmed and compared
 * without regard to case, the first spelling wins, and a value in both lists
 * shows as the tag.
 */
export function vaultChips(metadata: Pick<VaultItem["metadata"], "tags" | "aliases">): VaultChip[] {
  const chips = new Map<string, VaultChip>();
  const aliasKeys = new Set<string>();
  const add = (raw: string, alias: boolean) => {
    const value = raw.trim();
    const id = value.toLowerCase();
    if (!id) return;
    const known = chips.get(id);
    if (!known) {
      chips.set(id, { key: id, value, alias, alsoAlias: false });
    } else if (alias && !known.alias) {
      aliasKeys.add(id);
    }
  };
  for (const tag of metadata.tags) add(tag, false);
  for (const alias of metadata.aliases) add(alias, true);
  return [...chips.values()].map((chip) => ({ ...chip, alsoAlias: aliasKeys.has(chip.key) }));
}
