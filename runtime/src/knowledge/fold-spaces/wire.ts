/**
 * Fold Spaces' wire shapes, as far as this build reads them, and the one
 * place an answer from Fold Spaces is checked. Field names are Fold's:
 * camelCase throughout (fold-enterprise `ui/src/api/types.ts` is the same
 * contract written for Fold's own web app).
 */

/** A space's id: 3 to 63 lower-case letters, digits and hyphens, starting and
 *  ending with a letter or digit (fold-enterprise `SpaceId::parse`). */
const SPACE_ID = /^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/;

export function isFoldSpaceId(value: unknown): value is string {
  return typeof value === "string" && SPACE_ID.test(value);
}

/** The most results one search may ask for. */
export const FOLD_SPACES_MAX_SEARCH_LIMIT = 20;

export type FoldSpacesHit = {
  path: string;
  title: string;
  summary: string;
  lineStart: number;
  lineEnd: number;
  /** Raw similarity. The order of results need not follow it. */
  score: number;
  created?: string;
  /** Other sections of the same file that matched. */
  related: FoldSpacesHit[];
};

export type FoldSpacesSearchResults = {
  results: FoldSpacesHit[];
  /** A newer revision is still being indexed, so the last write may be missing. */
  indexing: boolean;
};

export type FoldSpacesFileText = {
  text: string;
  revision: string;
  lineEnd: number;
  /** Lines were left out to keep the answer small; read on from `lineEnd + 1`. */
  truncated: boolean;
};

/** A space as its status names it, as far as connecting one needs. */
export type FoldSpacesSpace = { id: string; title: string };

export type FoldSpacesErrorBody = { error: string; detail: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unreadable(what: string): Error {
  return new Error(`Fold Spaces answered ${what} in a shape this build does not read`);
}

function parseHit(value: unknown, depth: number): FoldSpacesHit | null {
  if (!isRecord(value) || typeof value.path !== "string" || typeof value.score !== "number") {
    return null;
  }
  const lineStart = typeof value.lineStart === "number" ? value.lineStart : 0;
  // A related section has no related sections of its own.
  const related = depth === 0 && Array.isArray(value.related) ? value.related : [];
  return {
    path: value.path,
    title: typeof value.title === "string" ? value.title : "",
    summary: typeof value.summary === "string" ? value.summary : "",
    lineStart,
    lineEnd: typeof value.lineEnd === "number" ? value.lineEnd : lineStart,
    score: value.score,
    ...(typeof value.created === "string" ? { created: value.created } : {}),
    related: related.flatMap((entry) => parseHit(entry, depth + 1) ?? []),
  };
}

export function parseFoldSpacesSearchResults(body: unknown): FoldSpacesSearchResults {
  if (!isRecord(body) || !Array.isArray(body.results)) {
    throw unreadable("a search");
  }
  const results = body.results.map((entry) => parseHit(entry, 0));
  if (results.some((hit) => hit === null)) {
    throw unreadable("a search result");
  }
  return { results: results as FoldSpacesHit[], indexing: body.indexing === true };
}

export function parseFoldSpacesFileText(body: unknown): FoldSpacesFileText {
  if (
    !isRecord(body) ||
    typeof body.text !== "string" ||
    typeof body.revision !== "string" ||
    typeof body.lineEnd !== "number"
  ) {
    throw unreadable("a file read");
  }
  return { text: body.text, revision: body.revision, lineEnd: body.lineEnd, truncated: body.truncated === true };
}

export function parseFoldSpacesSpace(body: unknown): FoldSpacesSpace {
  if (!isRecord(body) || !isFoldSpaceId(body.id)) {
    throw unreadable("a space's status");
  }
  return { id: body.id, title: typeof body.title === "string" ? body.title : "" };
}

export function parseFoldSpacesErrorBody(body: unknown): FoldSpacesErrorBody | null {
  if (!isRecord(body) || typeof body.error !== "string") {
    return null;
  }
  return { error: body.error, detail: typeof body.detail === "string" ? body.detail : "" };
}
