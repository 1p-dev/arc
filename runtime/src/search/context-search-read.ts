/**
 * `context_search({ action: "read", source, path, lines })`: open a file that
 * exists only inside Fold, such as Fold's own clone of a GitHub project
 * (operator decision, 2026-09-25). A ranked row for such a file is
 * `fold:<slug> <path>:<lines>` and maps straight onto this call.
 *
 * Access is the search's own source policy (`resolveReadableFoldSource`),
 * asked about one source: a read never reaches a source the caller could not
 * search. The path must stay inside the Fold project. A long read stops at a
 * line or character ceiling and says, through `truncateForModel`, how to read
 * on.
 */

import path from "node:path";
import { getClientForSource } from "../context-sources/service.js";
import { truncateForModel } from "../infra/truncate-for-model.js";
import { resolveReadableFoldSource } from "./context-search-fanout.js";
import { formatError } from "./context-search-format.js";
import { foldSourceProjectRef } from "./context-search-providers.js";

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

/** A ranked Fold-only row's identifier as the read call's arguments. */
export function parseFoldRowId(id: string): { source: string; path: string; lines?: string } | null {
  const match = /^(fold:\S+) (.+?)(?::(\d+(?:-\d+)?))?$/.exec(id);
  if (!match) {
    return null;
  }
  return { source: match[1], path: match[2], ...(match[3] ? { lines: match[3] } : {}) };
}

/**
 * The lines asked for, numbered, under a header naming what was read. Past a
 * ceiling the text is cut at a whole line and `truncateForModel` says so and
 * says how to read on.
 */
export function renderFoldRead(params: { source: string; path: string; text: string; range: ReadRange }): string {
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
  return `${params.source} ${params.path}:${start}-${shownEnd} (${total} lines)\n${shown}`;
}

/** The read action, from the tool's arguments to its answer. */
export async function handleFoldRead(
  agentId: string,
  projectId: string | undefined,
  params: Record<string, unknown>,
): Promise<string> {
  const ref = typeof params.source === "string" ? params.source.trim() : "";
  if (!ref) {
    return formatError('read needs `source`, the "fold:<slug>" a row names, and `path`.');
  }
  const filePath = safeFoldPath(params.path);
  if (!filePath) {
    return formatError(
      `read takes a path inside the Fold project, relative and without \`..\`: ${typeof params.path === "string" ? params.path : ""}`,
    );
  }
  const range = parseReadLines(params.lines);
  if (!range) {
    return formatError('`lines` is a line range such as "120-160", or a line to start from.');
  }
  const source = resolveReadableFoldSource(agentId, ref, projectId);
  if (!source) {
    return formatError(`${ref} is not a source you can search from here.`);
  }
  const client = await getClientForSource(source);
  if (!client) {
    return formatError(`${ref} cannot be read: its Fold endpoint credential is missing or unreadable.`);
  }
  let text: string;
  try {
    text = await client.readFile(foldSourceProjectRef(source), filePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return /\(404\)/.test(message)
      ? formatError(`${ref} has no file ${filePath}.`)
      : formatError(`${ref} ${filePath} could not be read: ${message}`);
  }
  return renderFoldRead({ source: ref, path: filePath, text, range });
}
