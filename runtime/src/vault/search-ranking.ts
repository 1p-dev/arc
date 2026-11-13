import { boundedLevenshteinDistance } from "../utils/bounded-levenshtein.js";
import type { VaultItemMetadata } from "./types.js";

export const VAULT_SEARCH_MATCH_FIELDS = [
  "title",
  "alias",
  "provider",
  "account",
  "tag",
  "description",
  "source",
  "consumer",
] as const;

export type VaultSearchMatchField = (typeof VAULT_SEARCH_MATCH_FIELDS)[number];

type VaultSearchField = {
  name: VaultSearchMatchField;
  weight: number;
  value: string;
  words: string[];
  compact: string;
};

export interface VaultMetadataSearchIndex {
  searchableText: string;
  fields: VaultSearchField[];
}

export interface VaultMetadataSearchMatch {
  score: number;
  fields: VaultSearchMatchField[];
}

export function normalizeVaultSearchText(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().trim();
}

function compactSearchText(value: string): string {
  return value.replace(/[^\p{L}\p{N}]+/gu, "");
}

function searchWords(value: string): string[] {
  return value.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function addSearchField(
  fields: VaultSearchField[],
  name: VaultSearchMatchField,
  weight: number,
  value: string | undefined,
): void {
  const normalized = normalizeVaultSearchText(value ?? "");
  if (!normalized) {
    return;
  }
  fields.push({
    name,
    weight,
    value: normalized,
    words: searchWords(normalized),
    compact: compactSearchText(normalized),
  });
}

export function buildVaultMetadataSearchIndex(metadata: VaultItemMetadata): VaultMetadataSearchIndex {
  const fields: VaultSearchField[] = [];
  addSearchField(fields, "title", 80, metadata.title);
  for (const alias of metadata.aliases) {
    addSearchField(fields, "alias", 75, alias);
  }
  addSearchField(fields, "provider", 72, metadata.provenance?.provider);
  addSearchField(fields, "account", 65, metadata.provenance?.accountHint);
  for (const tag of metadata.tags) {
    addSearchField(fields, "tag", 55, tag);
  }
  addSearchField(fields, "description", 40, metadata.description);
  addSearchField(fields, "source", 35, metadata.provenance?.sourceName);
  addSearchField(fields, "source", 35, metadata.provenance?.sourceId);
  addSearchField(fields, "source", 30, metadata.provenance?.sourceType);
  for (const consumer of metadata.provenance?.consumers ?? []) {
    addSearchField(fields, "consumer", 35, consumer);
  }
  return {
    searchableText: fields.map((field) => field.value).join("\n"),
    fields,
  };
}

function typoDistanceLimit(token: string): number {
  if (token.length >= 10) {
    return 3;
  }
  if (token.length >= 5) {
    return 2;
  }
  if (token.length >= 4) {
    return 1;
  }
  return 0;
}

function isSubsequence(query: string, candidate: string): boolean {
  let candidateIndex = 0;
  for (const character of query) {
    candidateIndex = candidate.indexOf(character, candidateIndex);
    if (candidateIndex < 0) {
      return false;
    }
    candidateIndex += 1;
  }
  return true;
}

function scoreToken(token: string, field: VaultSearchField): number | null {
  if (field.value === token) {
    return 100;
  }
  if (field.words.includes(token)) {
    return 96;
  }
  if (field.value.startsWith(token)) {
    return 90;
  }
  if (field.words.some((word) => word.startsWith(token))) {
    return 86;
  }
  if (field.value.includes(token)) {
    return 78;
  }

  const compactToken = compactSearchText(token); // secret-scan-ok: search token, never material
  if (compactToken && field.compact.includes(compactToken)) {
    return 74;
  }

  const maxDistance = typoDistanceLimit(compactToken);
  if (maxDistance > 0) {
    let bestDistance: number | null = null;
    const candidates = new Set([...field.words, field.compact]);
    for (const candidate of candidates) {
      const distance = boundedLevenshteinDistance(compactToken, candidate, maxDistance);
      if (distance !== null && (bestDistance === null || distance < bestDistance)) {
        bestDistance = distance;
      }
    }
    if (bestDistance !== null) {
      return 68 - bestDistance * 12;
    }
  }

  if (
    compactToken.length >= 4 &&
    field.compact.length <= compactToken.length * 4 &&
    isSubsequence(compactToken, field.compact)
  ) {
    return 42;
  }
  return null;
}

/**
 * How a query's words must match one item: `all` (each word matches something
 * on the item) or `any` (at least one does; an item matching more words ranks
 * higher). `any` lets one query name several providers ("brave elevenlabs xai").
 */
export const VAULT_SEARCH_MATCH_MODES = ["any", "all"] as const;

/** The most query words a search scores; the tool caps the query's length too. */
export const VAULT_SEARCH_MAX_QUERY_WORDS = 16;
export const VAULT_SEARCH_QUERY_MAX_LENGTH = 300;
export type VaultSearchMatchMode = (typeof VAULT_SEARCH_MATCH_MODES)[number];

export function rankVaultMetadataSearch(
  index: VaultMetadataSearchIndex,
  query: string,
  mode: VaultSearchMatchMode = "all",
): VaultMetadataSearchMatch | null {
  const normalizedQuery = normalizeVaultSearchText(query);
  // Bounded: each word is typo-scored against every field of every item.
  const tokens = [...new Set(searchWords(normalizedQuery))].slice(0, VAULT_SEARCH_MAX_QUERY_WORDS);
  if (tokens.length === 0) {
    return { score: 0, fields: [] };
  }

  let score = 0;
  let matchedWords = 0;
  const matchedFields = new Set<VaultSearchMatchField>();
  for (const token of tokens) {
    let best: { score: number; field: VaultSearchMatchField } | undefined;
    for (const field of index.fields) {
      const tokenScore = scoreToken(token, field);
      if (tokenScore === null) {
        continue;
      }
      const weightedScore = tokenScore + field.weight;
      if (!best || weightedScore > best.score) {
        best = { score: weightedScore, field: field.name };
      }
    }
    if (!best) {
      if (mode === "all") {
        return null;
      }
      continue;
    }
    matchedWords += 1;
    score += best.score;
    matchedFields.add(best.field);
  }
  if (matchedWords === 0) {
    return null;
  }

  for (const field of index.fields) {
    if (field.value.includes(normalizedQuery)) {
      score += 150 + field.weight;
      matchedFields.add(field.name);
      break;
    }
  }

  return { score, fields: [...matchedFields] };
}
