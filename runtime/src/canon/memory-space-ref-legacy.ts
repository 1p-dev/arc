/**
 * The forms that named a memory space, or a file in one, before the space had
 * its one ref (`memory-space-ref.ts`). They stay accepted as input for ever
 * (Frank, 2026-11-20), except the memory ref of a space slugged like one of
 * the prefixes or schemes, which `memory-space-ref.ts` explains. Each is read
 * here by its syntax alone: which space a slug, a source id or a tag names is
 * the registry's to say, since only a lookup can.
 *
 * - `fold:<slug>`: the tag on every row a Fold source returns, which
 *   `context_search`'s `sources` takes back; also the id discovery gives a Fold
 *   project the instance registers (`context-sources/store.ts`), with
 *   `-<8 hex>` added when that id is taken.
 * - `fold-source:<id>`: the id the source store gives a Fold source it is
 *   asked to make without one.
 * - `manual-fold:<id>`: the id of a Fold source added by hand, or connected
 *   from a memory account (`knowledge/fold-sources/service.ts`).
 * - `fold:<slug> <path>[:<start>[-<end>]]`: a Fold-only search row's id, which
 *   the read action is handed back as its source, path and lines.
 * - `<space>:<path>[#L<start>[-<end>]]`: the MCP server's memory ref, a Memory
 *   Space slug and a path relative to its indexed root.
 *
 * These keep today's grammar exactly, paths unjudged: the reader each form
 * reaches (the read handler, the read action) confines the path, as before.
 * So a parsed path is `unjudgedPath`, never `path`, and a caller that hands it
 * on says so by name: `notes:../../etc/passwd` parses.
 */

/** The prefix of a Fold source's tag, and of the ids discovery gives sources. */
export const LEGACY_FOLD_TAG_PREFIX = "fold:";
/** The prefix of the ids the source store mints. */
export const LEGACY_FOLD_SOURCE_ID_PREFIX = "fold-source:";
/** The prefix of the ids of Fold sources added by hand or connected from an account. */
export const LEGACY_MANUAL_FOLD_ID_PREFIX = "manual-fold:";

/** The MCP server's memory ref, as written: a span of one file in one Memory Space. */
export type LegacyMemoryRefParts = { space: string; path: string; lineStart?: number; lineEnd?: number };

/** The MCP server's memory ref, as parsed: its path is not checked here. */
export type LegacyMemoryRef = { space: string; unjudgedPath: string; lineStart?: number; lineEnd?: number };

/** A Fold-only search row's id, as the read action's arguments, its path not checked here. */
export type LegacyFoldRowId = { source: string; unjudgedPath: string; lines?: string };

export type LegacyMemorySpaceRef =
  | { form: "fold-tag"; id: string; slug: string }
  | { form: "fold-source-id"; id: string }
  | { form: "manual-fold-id"; id: string }
  | ({ form: "fold-row" } & LegacyFoldRowId)
  | ({ form: "memory-ref" } & LegacyMemoryRef);

/** The tag a Fold source's rows carry: `fold:<slug>`. */
export function legacyFoldTag(slug: string): string {
  return `${LEGACY_FOLD_TAG_PREFIX}${slug}`;
}

/** `<space>:<path>#L<start>-<end>`, the span optional and `#L<n>` for one line. */
export function formatLegacyMemoryRef(ref: LegacyMemoryRefParts): string {
  const span =
    ref.lineStart == null
      ? ""
      : ref.lineEnd == null || ref.lineEnd === ref.lineStart
        ? `#L${ref.lineStart}`
        : `#L${ref.lineStart}-${ref.lineEnd}`;
  return `${ref.space}:${ref.path}${span}`;
}

// The space is a slug, which carries no colon; the path runs to the span.
const LEGACY_MEMORY_REF = /^([^:\s/]+):([^#]+?)(?:#L(\d+)(?:-(\d+))?)?$/;

/** The memory ref's parts, or null when it is not one. Says nothing about whether it exists. */
export function parseLegacyMemoryRef(value: string): LegacyMemoryRef | null {
  const match = LEGACY_MEMORY_REF.exec(value.trim());
  if (!match) {
    return null;
  }
  const lineStart = match[3] != null ? Number(match[3]) : undefined;
  const lineEnd = match[4] != null ? Number(match[4]) : undefined;
  if (lineStart != null && (lineStart < 1 || (lineEnd != null && lineEnd < lineStart))) {
    return null;
  }
  return {
    space: match[1],
    unjudgedPath: match[2],
    ...(lineStart != null ? { lineStart } : {}),
    ...(lineEnd != null ? { lineEnd } : {}),
  };
}

const LEGACY_FOLD_ROW_ID = new RegExp(`^(${LEGACY_FOLD_TAG_PREFIX}\\S+) (.+?)(?::(\\d+(?:-\\d+)?))?$`);

/**
 * A Fold-only search row's id as the read call's arguments, or null. Read as
 * given, never trimmed: search mints the id, and a path may end in a space,
 * which trimming would turn into another file's name.
 */
export function parseLegacyFoldRowId(id: string): LegacyFoldRowId | null {
  const match = LEGACY_FOLD_ROW_ID.exec(id);
  if (!match) {
    return null;
  }
  return { source: match[1], unjudgedPath: match[2], ...(match[3] ? { lines: match[3] } : {}) };
}

const SOURCE_ID_FORMS = [
  { prefix: LEGACY_FOLD_SOURCE_ID_PREFIX, form: "fold-source-id" },
  { prefix: LEGACY_MANUAL_FOLD_ID_PREFIX, form: "manual-fold-id" },
] as const;

const NON_BLANK = /^\S+$/;

/**
 * The legacy form a value is written in, or null. A value that starts with
 * one of the three source prefixes, once trimmed, is read as that form or not
 * at all, so `fold:notes.md` is the tag of a source with that slug and never
 * the memory ref of a Memory Space called `fold`. Every form but the row id
 * is read trimmed; the row id is read as given, as `parseLegacyFoldRowId`
 * reads it, so the two parsers agree on every row id.
 */
export function parseLegacyMemorySpaceRef(input: string): LegacyMemorySpaceRef | null {
  const value = input.trim();
  if (value.startsWith(LEGACY_FOLD_TAG_PREFIX)) {
    const row = parseLegacyFoldRowId(input);
    if (row) {
      return { form: "fold-row", ...row };
    }
    const slug = value.slice(LEGACY_FOLD_TAG_PREFIX.length);
    return NON_BLANK.test(slug) ? { form: "fold-tag", id: value, slug } : null;
  }
  for (const { prefix, form } of SOURCE_ID_FORMS) {
    if (value.startsWith(prefix)) {
      return NON_BLANK.test(value.slice(prefix.length)) ? { form, id: value } : null;
    }
  }
  const ref = parseLegacyMemoryRef(value);
  return ref ? { form: "memory-ref", ...ref } : null;
}
