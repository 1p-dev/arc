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

/** One space the caller can use, as `GET /v1/spaces` lists it: its title,
 *  the first sentence of its overview, the caller's level and its owner. */
export type FoldSpacesListedSpace = {
  id: string;
  title: string;
  summary: string;
  /** The caller's level on it: `read`, `contribute`, `edit` or `admin`. */
  access: string;
  organization: string;
  /** The organisation's id, which making a space in it names. Empty when Fold did not say. */
  organizationId: string;
  /** How that level was given: `owner` (the caller is an Owner of the space's
   *  organisation, which pays for it), `direct` (a grant to the caller) or
   *  `team`. Empty when Fold did not say. */
  via: string;
};

export type FoldSpacesErrorBody = { error: string; detail: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An answer that is not the shape Fold gives: often a sign the address is not Fold's query part at all. */
export class FoldSpacesShapeError extends Error {
  override readonly name = "FoldSpacesShapeError";
}

function unreadable(what: string): FoldSpacesShapeError {
  return new FoldSpacesShapeError(`Fold Spaces answered ${what} in a shape this build does not read`);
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

/** `GET /v1/spaces`: every space the caller can use. An entry this build
 *  cannot read is left out rather than failing the list. */
export function parseFoldSpacesSpaceList(body: unknown): FoldSpacesListedSpace[] {
  if (!isRecord(body) || !Array.isArray(body.spaces)) {
    throw unreadable("the list of spaces");
  }
  return body.spaces.flatMap((entry): FoldSpacesListedSpace[] => {
    if (!isRecord(entry) || !isFoldSpaceId(entry.id)) {
      return [];
    }
    const organization = isRecord(entry.organization) && typeof entry.organization.name === "string";
    return [
      {
        id: entry.id,
        title: typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : entry.id,
        summary: typeof entry.summary === "string" ? entry.summary : "",
        access: typeof entry.access === "string" ? entry.access : "read",
        organization: organization ? String((entry.organization as Record<string, unknown>).name) : "",
        organizationId:
          isRecord(entry.organization) && typeof entry.organization.id === "string" ? entry.organization.id : "",
        via: typeof entry.via === "string" ? entry.via : "",
      },
    ];
  });
}

export function parseFoldSpacesErrorBody(body: unknown): FoldSpacesErrorBody | null {
  if (!isRecord(body) || typeof body.error !== "string") {
    return null;
  }
  return { error: body.error, detail: typeof body.detail === "string" ? body.detail : "" };
}
