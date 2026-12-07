/**
 * `context_search({ action: "read", source, path, lines })`: open a file that
 * exists only inside Fold, such as Fold's own clone of a GitHub project
 * (operator decision, 2026-09-25). A ranked row for such a file is
 * `fold:<slug> <path>:<lines>` and maps straight onto this call.
 *
 * Access is the search's own source policy (`resolveReadableFoldSource`),
 * asked about one source: a read never reaches a source the caller could not
 * search. A source the caller cannot search is refused with what to do (a
 * local path opens with the read tool) and what it can search; when the path
 * names a file under one of those sources' own local roots, most often the
 * agent's own Memory Space guessed under another name, that file is read and
 * the answer names the source that holds it (#868). A memory row's absolute
 * path given with no source at all is read the same way. The path must stay inside the Fold project. A long read stops at a
 * line or character ceiling and says, through `truncateForModel`, how to read
 * on.
 *
 * Fold's paths are relative to the folder a source indexes, which for a Memory
 * Space is its `memory` folder (or legacy `engram` / root folder). A search row
 * shows a Space's file at its absolute path on this host, and an agent that
 * knows a Space's layout names the file from the Space's own folder
 * (`memory/inbox/<file>`), so a read takes all of those forms across both
 * spellings of a symlinked config home (`.openclaw` and `.1p`). When a Memory
 * Space's indexed folder exists on this host, reads go directly to disk under
 * that root through the safe descriptor walk (`withSafeExistingFileAsync` +
 * `readOpenedAsync`, O_NOFOLLOW including the root itself, `nlink === 1`,
 * write-only and protected-path checks, `LOCAL_READ_MAX_BYTES`), refusing
 * binary files (NUL bytes), so edited or newly written notes do not fail Fold's
 * indexed-hash check, and a note moved or deleted after indexing says so
 * plainly (v0.3.282 shakedown, T-5a19c7e3d2f8, T-1202). Other mapped local
 * roots still enforce the same local refusals before serving Fold's copy.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { isAgentWriteOnlyWorkspaceFile } from "../canon/agent-write-only-workspace-files.js";
import { formatMemorySpaceRef, parseMemorySpaceRef } from "../canon/memory-space-ref.js";
import { relativeWithin } from "../canon/paths.js";
import type { ContextSource } from "../context-sources/service.js";
import {
  AgentProtectedPathError,
  dropKeptAgentProtectedPathPolicy,
  keptAgentProtectedPathPolicy,
} from "../infra/agent-protected-path.js";
import { truncateForModel } from "../infra/truncate-for-model.js";
import { readOpenedAsync } from "../knowledge/memory-space-bounded-read.js";
import { withSafeExistingFileAsync } from "../knowledge/memory-space-safe-read.js";
import { providerFor } from "../memory-providers/registry.js";
import { hasControlOrInvisibleCharacter, quoteWithoutControlCharacters } from "../shared/text/control-characters.js";
import {
  chatReadableFoldRoots,
  chatSearchableFoldSources,
  operatorReadableFoldSource,
  resolveReadableFoldSource,
} from "./context-search-fanout.js";
import { formatError } from "./context-search-format.js";
import type { FoldRootLocation } from "./context-search-shared.js";
import { SEARCH_FILE_MAX_BYTES } from "./read-limits.js";
import { spaceRefsBySource } from "./sources/space-refs.js";
import type { ContextSearchCallerPolicy } from "./sources/types.js";
import { fileRefOf } from "./space-ref-ids.js";

/** At most this many lines, and this many characters, in one read. */
export const READ_LINE_CEILING = 300;
export const READ_CHAR_CEILING = 12_000;

/**
 * The path relative to the Fold project, normalised, or null when it is not
 * one: absolute, a drive letter, a backslash, a `..` segment, or anything that
 * normalises outside the project.
 */
export function safeFoldPath(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed) || trimmed.includes("\\")) {
    return null;
  }
  // A percent sign, a query or fragment marker or a control character has no
  // place in a file path, and each once changed what the URL named: `%2e%2e`
  // read as `..` and `?` ended the path (found 2026-11-07). The shared set
  // also takes C1 controls, the bidi controls, characters that draw as
  // nothing and U+2028 and U+2029, which draw a name as something it is not;
  // the joiners, soft hyphen and directional marks real names hold pass.
  if (/[%?#]/.test(trimmed) || hasControlOrInvisibleCharacter(trimmed)) {
    return null;
  }
  if (trimmed.split("/").includes("..")) {
    return null;
  }
  const normalised = path.posix.normalize(trimmed);
  if (normalised === "." || normalised === ".." || normalised.startsWith("../") || path.posix.isAbsolute(normalised)) {
    return null;
  }
  return normalised;
}

export type ReadRange = { start: number; end?: number };

/** `"120-160"` (inclusive) or `"120"` (from there on); absent means from the top. */
export function parseReadLines(raw: unknown): ReadRange | null {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    return { start: 1 };
  }
  if (typeof raw !== "string") {
    return null;
  }
  const match = /^\s*(\d+)(?:-(\d+))?\s*$/.exec(raw);
  if (!match) {
    return null;
  }
  const start = Number(match[1]);
  const end = match[2] === undefined ? undefined : Number(match[2]);
  if (start < 1 || (end !== undefined && end < start)) {
    return null;
  }
  return end === undefined ? { start } : { start, end };
}

/** A ranked Fold-only row's identifier as the read call's arguments: a legacy memory space form, whose grammar is the canon's. */
export { parseLegacyFoldRowId as parseFoldRowId } from "../canon/memory-space-ref-legacy.js";

/**
 * The lines asked for, numbered, under a header naming what was read. Past a
 * ceiling the text is cut at a whole line and `truncateForModel` says so and
 * says how to read on.
 */
export function renderFoldRead(params: {
  source: string;
  path: string;
  text: string;
  range: ReadRange;
  /** The memory space's ref, when the source is one: the header is then the file's ref. */
  spaceRef?: string;
}): string {
  const lines = params.text.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") {
    lines.pop();
  }
  const total = lines.length;
  const { start } = params.range;
  if (start > total) {
    const asked = params.range.end === undefined ? `line ${start} is` : `lines ${start}-${params.range.end} are`;
    return formatError(`${params.source} ${params.path} has ${total} lines; ${asked} past the end.`);
  }
  const end = Math.min(params.range.end ?? total, total);
  const width = String(total).length;
  const numbered = lines
    .slice(start - 1, end)
    .map((line, index) => `${String(start + index).padStart(width)}  ${line}`);

  // The ceiling: whole lines, at most READ_LINE_CEILING of them and
  // READ_CHAR_CEILING characters.
  let kept = 0;
  let length = 0;
  while (kept < numbered.length && kept < READ_LINE_CEILING) {
    const next = length + numbered[kept].length + 1;
    if (next > READ_CHAR_CEILING && kept > 0) {
      break;
    }
    length = next;
    kept++;
  }
  const last = start + kept - 1;
  const body = numbered.join("\n");
  const shown =
    kept === numbered.length
      ? body
      : truncateForModel(body, length, {
          what: "file",
          howToGetTheRest: `Call again with lines: "${last + 1}-${last + READ_LINE_CEILING}".`,
        });
  const shownEnd = kept === numbered.length ? end : last;
  const fileRef = params.spaceRef ? fileRefOf(params.spaceRef, params.path, `${start}-${shownEnd}`) : null;
  return `${fileRef ?? `${params.source} ${params.path}:${start}-${shownEnd}`} (${total} lines)\n${shown}`;
}

/** How many searchable sources a refusal names. */
const SEARCHABLE_LISTED = 8;

function searchableHere(ids: readonly string[]): string {
  if (ids.length === 0) {
    return "Nothing is searchable here.";
  }
  const listed = ids.slice(0, SEARCHABLE_LISTED);
  const more = ids.length - listed.length;
  return `Searchable here: ${listed.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`;
}

/** A local copy is read only below the search's file limit; the read shows a
 *  few hundred lines at most anyway. */
const LOCAL_READ_MAX_BYTES = SEARCH_FILE_MAX_BYTES;

type LocalReadOutcome =
  | { kind: "ok"; text: string }
  | { kind: "missing" }
  | { kind: "binary" }
  | { kind: "too-large"; message: string }
  | { kind: "refused" };

const LOCAL_READ_UNSAFE_CODE = "CONTEXT_SEARCH_LOCAL_READ_UNSAFE";
const LOCAL_READ_UNREADABLE_CODE = "CONTEXT_SEARCH_LOCAL_READ_UNREADABLE";

function errorCauseCode(error: unknown): string | undefined {
  const cause = (error as { cause?: NodeJS.ErrnoException } | undefined)?.cause;
  return cause?.code;
}

/**
 * Read one relative path under a local root on this host through the
 * descriptor-walk opener (`withSafeExistingFileAsync`, which closes
 * directory-swap races on Linux and refuses a symlinked root) and bounded
 * reader (`readOpenedAsync`, which bounds bytes during reading as well as on
 * `fstat`). Enforces `nlink === 1` on the opened descriptor, write-only
 * workspace file refusal, the gateway protected path policy, and NUL-byte
 * (binary) refusal. Returns `missing` only when the root or file is physically
 * absent on disk; any refusal, size, or binary outcome fails closed and never
 * falls back to Fold.
 */
async function readLocalFileUnderRoot(rootDir: string, relativePath: string): Promise<LocalReadOutcome> {
  if (relativePath === "~" || relativePath.startsWith("~/")) {
    return { kind: "refused" };
  }
  const candidatePath = path.resolve(rootDir, relativePath);
  try {
    const result = await withSafeExistingFileAsync<LocalReadOutcome>(
      rootDir,
      candidatePath,
      LOCAL_READ_UNSAFE_CODE,
      LOCAL_READ_UNREADABLE_CODE,
      async (opened) => {
        if (opened.stats.nlink > 1) {
          return { kind: "refused" };
        }
        let canonicalPath: string;
        try {
          canonicalPath = path.join(await fs.realpath(rootDir), relativePath);
        } catch {
          return { kind: "refused" };
        }
        if (isAgentWriteOnlyWorkspaceFile(canonicalPath)) {
          return { kind: "refused" };
        }
        try {
          await keptAgentProtectedPathPolicy().assertPath({ path: canonicalPath, operation: "read" });
        } catch (error) {
          if (!(error instanceof AgentProtectedPathError)) {
            dropKeptAgentProtectedPathPolicy();
          }
          return { kind: "refused" };
        }
        const bytes = await readOpenedAsync(opened, LOCAL_READ_UNREADABLE_CODE, LOCAL_READ_MAX_BYTES);
        if (bytes.includes(0)) {
          return { kind: "binary" };
        }
        return { kind: "ok", text: bytes.toString("utf8") };
      },
    );
    return result ?? { kind: "missing" };
  } catch (error) {
    if (error instanceof Error && error.message === LOCAL_READ_UNREADABLE_CODE && errorCauseCode(error) === "EFBIG") {
      return {
        kind: "too-large",
        message: `it is larger than the ${LOCAL_READ_MAX_BYTES}-byte read limit.`,
      };
    }
    return { kind: "refused" };
  }
}

type ReachableCopyOutcome =
  | { kind: "ok"; sourceId: string; path: string; text: string }
  | { kind: "too-large"; sourceId: string; path: string; message: string }
  | { kind: "refused"; sourceId: string; path: string }
  | null;

/**
 * The first of `relativePaths` that names a file under one of this chat's own
 * local roots, through `readLocalFileUnderRoot`. Only sources a search from
 * this chat reaches, only local roots (the host's own paths, never Fold's).
 * Access is never wider than the search's.
 */
async function findReachableCopy(
  roots: ReadonlyMap<string, FoldRootLocation>,
  relativePaths: (root: string) => readonly string[],
): Promise<ReachableCopyOutcome> {
  let refused: { sourceId: string; path: string } | null = null;
  for (const [sourceId, location] of roots) {
    if (location.kind !== "local") {
      continue;
    }
    for (const relativePath of relativePaths(location.path)) {
      const local = await readLocalFileUnderRoot(location.path, relativePath);
      if (local.kind === "ok") {
        return { kind: "ok", sourceId, path: relativePath, text: local.text };
      }
      if (local.kind === "too-large") {
        return { kind: "too-large", sourceId, path: relativePath, message: local.message };
      }
      if ((local.kind === "refused" || local.kind === "binary") && !refused) {
        refused = { sourceId, path: relativePath };
      }
    }
  }
  return refused ? { kind: "refused", ...refused } : null;
}

/**
 * An absolute path on this host as a path relative to `root`, or null when it
 * is not inside it. Lexical first, then through the canon's realpath comparison
 * when both exist on disk so both spellings of a symlinked config home
 * (`.openclaw` and `.1p`) resolve to the same root, while any link escaping
 * the root still returns null. Pass `{ realpath: false }` for pure lexical
 * prefix stripping (`rootRelativeCandidates`).
 */
function relativeToRoot(root: string, absolute: string, options?: { realpath?: boolean }): string | null {
  const relative = relativeWithin(root, absolute, options);
  return relative ? safeFoldPath(relative.split(path.sep).join("/")) : null;
}

/**
 * The paths to try for what was asked, in order, relative to the source's
 * root: Fold's own form first, then the same path read from the folder that
 * holds the root, when it lands inside the root (`memory/inbox/x.md` written
 * from a Space's own folder, against its indexed `<space>/memory`).
 */
function rootRelativeCandidates(filePath: string, localRoot: string | undefined): string[] {
  if (!localRoot) {
    return [filePath];
  }
  const fromParent = relativeToRoot(localRoot, path.join(path.dirname(localRoot), filePath), { realpath: false });
  return fromParent && fromParent !== filePath ? [filePath, fromParent] : [filePath];
}

/** What a source's paths are relative to, for an answer that has to say so. */
function pathBase(ref: string, root: FoldRootLocation | undefined): string {
  if (root?.kind === "local") {
    return `${ref} paths are relative to ${root.path}, the folder it indexes (an absolute path inside that folder works too).`;
  }
  if (root?.kind === "repo") {
    return `${ref} paths are relative to the root of ${root.repo}.`;
  }
  return `${ref} paths are relative to the root of its Fold project.`;
}

/**
 * A read that names no source. A memory row shows its file at its path on
 * this host and names none, so an absolute path is read from whichever of
 * this chat's own local roots holds it, the same roots and checks as a
 * guessed source (live, mai, 2026-11-17: such a read was refused for its
 * missing source, and the agent spent its next call guessing `fold:mai`).
 * Anything else still needs a source.
 */
async function readWithoutSource(
  agentId: string,
  projectId: string | undefined,
  absolutePath: string | undefined,
  lines: unknown,
): Promise<string> {
  if (absolutePath) {
    const range = parseReadLines(lines);
    if (!range) {
      return formatError('`lines` is a line range such as "120-160", or a line to start from.');
    }
    const roots = chatReadableFoldRoots(agentId, projectId);
    const local = await findReachableCopy(roots, (root) => {
      const relative = relativeToRoot(root, absolutePath);
      return relative ? [relative] : [];
    });
    if (local?.kind === "ok") {
      return renderFoldRead({ source: local.sourceId, path: local.path, text: local.text, range });
    }
    if (local?.kind === "too-large") {
      return formatError(`${local.sourceId} ${local.path} could not be read: ${local.message}`);
    }
    if (local?.kind === "refused") {
      return formatError(`${absolutePath} can't be opened from this chat.`);
    }
    // Under one of those roots with nothing readable on this host (gone since
    // the search, or a link out): Fold may still hold it, under that source.
    const holder = [...roots].find(([, root]) => root.kind === "local" && relativeToRoot(root.path, absolutePath));
    if (holder) {
      return formatError(
        `${absolutePath} is in ${holder[0]}, and no readable file is there on this host. To read Fold's copy, call again with source: "${holder[0]}".`,
      );
    }
  }
  return formatError(
    'read needs `source`, the "fold:<slug>" a row names, and `path`. A row that shows a local path and no source opens with the read tool.',
  );
}

/** The read action, from the tool's arguments to its answer. */
export async function handleFoldRead(
  agentId: string,
  projectId: string | undefined,
  params: Record<string, unknown>,
  callerPolicy: ContextSearchCallerPolicy = { kind: "agent" },
): Promise<string> {
  const named = splitFileRef(params);
  const ref = named.source;
  const rawPath = named.path;
  params = { ...params, ...(named.lines !== undefined ? { lines: named.lines } : {}) };
  // An absolute path is a row's local path: it is placed under the source's
  // root once the source is known. Anything else must already be relative.
  const absolute = path.isAbsolute(rawPath) && !rawPath.includes("\\");
  if (!ref) {
    return callerPolicy.kind === "operator"
      ? formatError("read needs `source`: a memory space's ref, or a hit's file ref, as memory_search shows it.")
      : readWithoutSource(agentId, projectId, absolute ? rawPath : undefined, params.lines);
  }
  const filePath = absolute ? null : safeFoldPath(rawPath);
  if (!absolute && !filePath) {
    return formatError(
      `read takes a path inside the Fold project, relative and without \`..\`: ${quoteWithoutControlCharacters(rawPath)}`,
    );
  }
  const range = parseReadLines(params.lines);
  if (!range) {
    return formatError('`lines` is a line range such as "120-160", or a line to start from.');
  }
  if (callerPolicy.kind === "operator") {
    const readable = operatorReadableFoldSource(ref, callerPolicy.kinds);
    if (!readable || absolute) {
      return formatError(
        readable
          ? "read takes a path inside the memory space, relative to it, as a hit's ref gives it."
          : `${quoteWithoutControlCharacters(ref)} names no memory space${callerPolicy.kinds.includes("code") ? " or code index" : ""} this key reads. List them with memory_spaces and pass one's ref.`,
      );
    }
    // No root: this door's reader opens no host path, so a missed read names none.
    return await readFromSource(
      readable.source,
      ref,
      rootRelativeCandidates(filePath!, undefined),
      range,
      undefined,
      readable.spaceRef,
    );
  }
  const readable = resolveReadableFoldSource(agentId, ref, projectId);
  if (!readable) {
    const reach = chatSearchableFoldSources(agentId, projectId);
    // A guessed source: the path may be a file this chat reaches under one of
    // its own local roots, most often the agent's own Memory Space (#868).
    // The guess can also drop a folder named for the guessed source (a row
    // at <root>/engram/concepts/... read as fold:engram concepts/...). An
    // absolute path is tried only under the root that contains it.
    const slug = ref.replace(/^fold:/, "");
    const underSlug = filePath && /^[A-Za-z0-9._-]+$/.test(slug) ? safeFoldPath(`${slug}/${filePath}`) : null;
    const local = await findReachableCopy(reach.roots, (root) => {
      if (absolute) {
        const relative = relativeToRoot(root, rawPath);
        return relative ? [relative] : [];
      }
      return underSlug ? [filePath!, underSlug] : [filePath!];
    });
    if (local?.kind === "ok") {
      return [
        `${ref} isn't searchable from this chat; ${local.path} is read from ${local.sourceId}, which holds it. A row with a local path opens with the read tool.`,
        renderFoldRead({ source: local.sourceId, path: local.path, text: local.text, range }),
      ].join("\n");
    }
    return formatError(
      `${ref} isn't searchable from this chat. A row with a local path opens with the read tool; the read action is only for rows shown as \`fold:<slug> <path>\`. ${searchableHere(reach.ids)}`,
    );
  }
  const { source, root, memorySpace } = readable;
  const localRoot = root?.kind === "local" ? root.path : undefined;
  let candidates: string[];
  if (absolute) {
    const relative = localRoot ? relativeToRoot(localRoot, rawPath) : null;
    if (!relative) {
      return formatError(
        `${quoteWithoutControlCharacters(rawPath)} is not inside ${quoteWithoutControlCharacters(ref)}. ${pathBase(ref, root)}`,
      );
    }
    candidates = [relative];
  } else {
    candidates = rootRelativeCandidates(filePath!, localRoot);
  }
  const spaceRef = spaceRefsBySource([source]).get(source.id);
  const isMemorySpace = memorySpace === true;
  return await readFromSource(source, ref, candidates, range, root, spaceRef, isMemorySpace);
}

function formatMissingFile(
  ref: string,
  missingPath: string,
  root: FoldRootLocation | undefined,
  isMemorySpace: boolean,
): string {
  if (isMemorySpace && root?.kind === "local") {
    return formatError(
      `${missingPath} is not in ${ref}. If a search returned it, the note was moved or deleted after it was indexed: search again for its new place. ${pathBase(ref, root)}`,
    );
  }
  return formatError(`${ref} has no file ${missingPath}. ${pathBase(ref, root)}`);
}

/**
 * Reads the first of `candidates` the source holds, under the header its ref
 * gives. When the source is a local Memory Space (`isMemorySpace` and
 * `root.kind === "local"`), reads from disk first through
 * `readLocalFileUnderRoot` so edits made after Fold indexed the file still open
 * cleanly; falls back to the provider only when the root or file is physically
 * absent on disk, never on a confinement, binary, size, or protected-path
 * refusal. Other mapped local roots enforce the same local refusals before
 * reading Fold's indexed copy.
 */
async function readFromSource(
  source: ContextSource,
  ref: string,
  candidates: readonly string[],
  range: ReadRange,
  root: FoldRootLocation | undefined,
  spaceRef: string | undefined,
  isMemorySpace = false,
): Promise<string> {
  const localRoot = root?.kind === "local" ? root.path : undefined;
  if (isMemorySpace && localRoot) {
    for (const candidate of candidates) {
      const local = await readLocalFileUnderRoot(localRoot, candidate);
      if (local.kind === "ok") {
        return renderFoldRead({
          source: ref,
          path: candidate,
          text: local.text,
          range,
          ...(spaceRef ? { spaceRef } : {}),
        });
      }
      if (local.kind === "binary") {
        return formatError(
          `${ref} ${candidate} is not a text file, so it was not read. Open it with the read tool instead.`,
        );
      }
      if (local.kind === "too-large") {
        return formatError(`${ref} ${candidate} could not be read: ${local.message}`);
      }
      if (local.kind === "refused") {
        return formatError(`${ref} ${candidates[0]} can't be opened from this chat.`);
      }
    }
  }
  let opened: Awaited<ReturnType<ReturnType<typeof providerFor>["open"]>> | undefined;
  for (const candidate of candidates) {
    if (localRoot && !isMemorySpace) {
      const local = await readLocalFileUnderRoot(localRoot, candidate);
      if (local.kind === "binary") {
        return formatError(
          `${ref} ${candidate} is not a text file, so it was not read. Open it with the read tool instead.`,
        );
      }
      if (local.kind === "too-large") {
        return formatError(`${ref} ${candidate} could not be read: ${local.message}`);
      }
      if (local.kind === "refused") {
        return formatError(`${ref} ${candidates[0]} can't be opened from this chat.`);
      }
    }
    opened ??= await providerFor(source).open(source);
    if ("unavailable" in opened) {
      return formatError(`${ref} cannot be read: ${opened.unavailable}.`);
    }
    let text: string | null;
    try {
      text = await opened.backend.readFile(candidate);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return formatError(`${ref} ${candidate} could not be read: ${message}`);
    }
    if (text === null) {
      continue;
    }
    return renderFoldRead({ source: ref, path: candidate, text, range, ...(spaceRef ? { spaceRef } : {}) });
  }
  return formatMissingFile(ref, candidates[0], root, isMemorySpace);
}

/**
 * `source` as a caller gave it, with a file ref split into its space and file:
 * `<ref>/<path>#L<a>-<b>` names the space, the path and the lines, and a
 * `path` or `lines` given beside it wins over the ref's own.
 */
function splitFileRef(params: Record<string, unknown>): { source: string; path: string; lines?: string } {
  const source = typeof params.source === "string" ? params.source.trim() : "";
  const path = typeof params.path === "string" ? params.path.trim() : "";
  const parsed = source ? parseMemorySpaceRef(source) : null;
  if (!parsed?.ok || parsed.form !== "ref" || !parsed.ref.file) {
    return { source, path };
  }
  const { file, ...space } = parsed.ref;
  const bare = formatMemorySpaceRef(space);
  return {
    source: bare.ok ? bare.value : source,
    path: path || file.path,
    ...(params.lines === undefined && file.lines ? { lines: `${file.lines.start}-${file.lines.end}` } : {}),
  };
}
