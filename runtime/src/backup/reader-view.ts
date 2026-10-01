// What a caller without `operator.admin` reads of an export: the store a file
// belongs to and how many, never the file's path, wherever that path would
// say something about a credential. That is a file left out for a credential
// store's name, a customer file carried with text shaped like a credential,
// and a system store's file that failed a backup without secrets for the same
// reason. An administrator reads the paths (`backup.export.notes`,
// `backup.export.status`, `backup.audit.list`); everyone else, the Backups
// page with read scope and the `backup_status` agent tool included, reads
// them through here. The same filter applies to what older exports recorded
// in their audit entries, before notes were kept in rows.

import type { ExportNote, ExportStatusResponse, ExportWarning } from "./full-contracts.js";

/**
 * The store an archive path belongs to, told without the census: the archive's
 * first two folders (`workspaces/<id>`, `memorySystems/<segment>`), or for the
 * instance its root and first folder (`path:state:canvas`), or the table a
 * row dump is (`table:easy.db:engram_runs`). Used where no group was recorded.
 */
export function roughStoreOf(archivePath: string): string {
  const segments = archivePath.split("/");
  if (segments[0] !== "instance") {
    return segments.length > 2 ? `${segments[0]}/${segments[1]}` : (segments[0] ?? "");
  }
  const at = segments[1] === "secrets" ? 2 : 1;
  if (segments[at] === "rows" && segments.length > at + 2) {
    return `table:${segments[at + 1]}:${segments[at + 2].replace(/\.jsonl$/, "")}`;
  }
  return segments.length > at + 3 ? `path:${segments[at + 1]}:${segments[at + 2]}` : "instance";
}

// `TokenShapeError`'s words (token-scan.ts): the path, then the store it is in
// (left out by exports made before the store was named).
const TOKEN_FAILURE = /backup: (\S+?)(?: \(in ([^)\s]+)\))? holds text shaped like a credential/g;

/** Free text (an error, a reason) as a reader sees it: a file named for holding a credential's shape becomes its store. */
export function readerText(text: string): string {
  return text.replace(
    TOKEN_FAILURE,
    (_match, path: string, store: string | undefined) =>
      `backup: a file in ${store ?? roughStoreOf(path)} (an administrator can see which) holds text shaped like a credential`,
  );
}

/** A file left out for its name (`type: "file"`), recorded as a skipped item. */
function leftOutForName(item: { type?: unknown }): boolean {
  return item.type === "file";
}

/** Per store, how many: what a reader is told in place of the paths. */
function countByStore(paths: Array<{ store: string }>): Array<{ store: string; files: number }> {
  const counts = new Map<string, number>();
  for (const { store } of paths) {
    counts.set(store, (counts.get(store) ?? 0) + 1);
  }
  return [...counts].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([store, files]) => ({ store, files }));
}

/** The note a reader reads in place of the files a store left out for their names. */
export function secretFilesNote(store: string, files: number): ExportNote {
  return {
    kind: "skipped",
    type: "secretFiles",
    id: store,
    reason: `${files} ${files === 1 ? "file" : "files"} left out for a credential store's name; an administrator can see which.`,
  };
}

/** The note a reader reads in place of a store's files carried with text shaped like a credential. */
export function flaggedFilesNote(store: string, files: number): ExportNote {
  return {
    kind: "skipped",
    type: "flaggedFiles",
    id: store,
    reason: `${files} ${files === 1 ? "file" : "files"} carried as ${files === 1 ? "it is" : "they are"}, holding text that looked like a password or key; an administrator can see which.`,
  };
}

/** A status's skipped items and warnings as a reader sees them: no left-out-for-name file, no flagged file. */
export function readerStatusNotes(
  status: Pick<ExportStatusResponse, "skipped" | "warnings" | "error">,
): Pick<ExportStatusResponse, "skipped" | "warnings" | "error"> {
  return {
    skipped: status.skipped
      .filter((item) => !leftOutForName(item))
      .map((item) => ({ ...item, reason: readerText(item.reason) })),
    warnings: status.warnings.filter((warning) => warning.kind !== "tokenShape"),
    error: status.error === null ? null : readerText(status.error),
  };
}

/**
 * Notes recorded in an audit entry (exports made before notes were rows), as a
 * reader sees them: a count per store first for the files left out for their
 * names and the flagged files, then the rest.
 */
export function readerLegacyNotes(notes: ExportNote[]): ExportNote[] {
  const named = notes
    .filter((note) => note.kind === "skipped" && leftOutForName(note))
    .map((note) => ({ store: roughStoreOf((note as { id: string }).id) }));
  const flagged = notes
    .filter((note): note is ExportWarning => note.kind === "tokenShape")
    .map((note) => ({ store: note.group || roughStoreOf(note.archivePath) }));
  return [
    ...countByStore(named).map(({ store, files }) => secretFilesNote(store, files)),
    ...countByStore(flagged).map(({ store, files }) => flaggedFilesNote(store, files)),
    ...notes
      .filter((note) => !(note.kind === "skipped" && leftOutForName(note)) && note.kind !== "tokenShape")
      .map((note) => (note.kind === "skipped" ? { ...note, reason: readerText(note.reason) } : note)),
  ];
}

/**
 * An audit entry's details as a reader sees them: no path of a file left out
 * for its name or carried with a credential's shape (counted per store
 * instead), and no such path in an error or a reason.
 */
export function readerAuditDetails(details: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!details) {
    return details;
  }
  const out: Record<string, unknown> = { ...details };
  if (Array.isArray(details.skipped)) {
    const skipped = details.skipped as Array<{ type?: unknown; id?: unknown; reason?: unknown }>;
    const named = skipped.filter(leftOutForName);
    out.skipped = skipped
      .filter((item) => !leftOutForName(item))
      .map((item) => (typeof item.reason === "string" ? { ...item, reason: readerText(item.reason) } : item));
    if (named.length > 0) {
      out.leftOutForNameByStore = countByStore(
        named.map((item) => ({ store: roughStoreOf(typeof item.id === "string" ? item.id : "") })),
      );
    }
  }
  if (Array.isArray(details.warnings)) {
    const warnings = details.warnings as Array<Partial<ExportWarning>>;
    const flagged = warnings.filter((warning) => warning.kind !== "masked");
    out.warnings = warnings.filter((warning) => warning.kind === "masked");
    if (flagged.length > 0) {
      out.flaggedByStore = countByStore(
        flagged.map((warning) => ({ store: warning.group || roughStoreOf(warning.archivePath ?? "") })),
      );
    }
  }
  if (typeof details.error === "string") {
    out.error = readerText(details.error);
  }
  return out;
}
