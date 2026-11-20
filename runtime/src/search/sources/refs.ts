/**
 * What a search calls a Fold source. Every row a Fold source returns is
 * tagged `fold:<slug>`, so that tag is the name an agent reads on a result
 * row, a memory card or a Skipped line, and `sources` takes it as well as the
 * source id. A source whose own id is the tag (a Fold project the instance
 * registers) has one name; a source added by hand (`manual-fold:<uuid>`) is
 * shown by its tag whenever no other source answers to it.
 */

import { legacyFoldTag } from "../../canon/memory-space-ref-legacy.js";
import type { ContextSource } from "../../context-sources/service.js";

type Named = Pick<ContextSource, "id" | "type" | "name" | "config">;

export function foldSourceSlug(source: Pick<ContextSource, "name" | "config">): string {
  const config = source.config as { slug?: string };
  return config.slug?.trim() || source.name.trim();
}

/** The tag this source's rows carry: `fold:<slug>`. */
export function foldSourceTag(source: Pick<ContextSource, "name" | "config">): string {
  return legacyFoldTag(foldSourceSlug(source));
}

/**
 * The name to show for a Fold source, which `sources` takes back: its tag
 * when that names only this source (no other source has it as its id or its
 * tag), else its id.
 */
export function foldSourceRef(source: Named, registered: readonly Named[]): string {
  const tag = foldSourceTag(source);
  if (source.id === tag) {
    return tag;
  }
  const shared = registered.some(
    (other) => other.id !== source.id && (other.id === tag || (other.type === "fold" && foldSourceTag(other) === tag)),
  );
  return shared ? source.id : tag;
}

/** Each registered Fold source's id with the name a search shows it by. */
export function foldSourceRefs(registered: readonly Named[]): Map<string, string> {
  return new Map(
    registered
      .filter((source) => source.type === "fold")
      .map((source) => [source.id, foldSourceRef(source, registered)]),
  );
}

/**
 * The source ids the names in a call's `sources` mean, in order and without
 * repeats. A source id is itself, and wins over a tag that happens to be the
 * same string; a tag means every Fold source whose rows carry it; anything
 * else is passed on as it is, for the policy to refuse as an unknown source.
 */
export function sourceIdsForNames(names: readonly string[], registered: readonly Named[]): string[] {
  const ids: string[] = [];
  for (const name of names) {
    if (registered.some((source) => source.id === name)) {
      ids.push(name);
      continue;
    }
    const tagged = registered.filter((source) => source.type === "fold" && foldSourceTag(source) === name);
    ids.push(...(tagged.length > 0 ? tagged.map((source) => source.id) : [name]));
  }
  return [...new Set(ids)];
}
