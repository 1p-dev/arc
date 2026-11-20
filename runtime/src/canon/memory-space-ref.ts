/**
 * The one ref every memory space has, which a remote system can understand
 * (Frank, 2026-11-20; private-repo/1p/plans/memory-space-providers/
 * sections/10-one-registry-of-memory-spaces.md, "Identity"):
 *
 * - a fold space, at Fold: `fold-space:<space id>`;
 * - a project on a Fold Community server, repository spaces included:
 *   `fold-community://<host>[:<port>]/<project id>`;
 * - an Arc instance's own Memory Space: `arc://<host>[:<port>]/<memory id>`,
 *   the space's durable `memory_id`, never its Fold project id, which the
 *   attach heal can replace.
 *
 * Any of them addresses a file inside the space by adding `/<path>` and an
 * optional `#L<start>[-<end>]` (`memory-space-ref-location.ts`). The server
 * part is a host and a port (`memory-space-ref-server.ts`), and the space id
 * is its keeper's (`memory-space-ref-space-id.ts`). Schemes are read in any
 * case and written in lower case, as URI schemes are.
 *
 * The forms that named a space before stay accepted, tagged by kind and with
 * their paths unjudged (`memory-space-ref-legacy.ts`), with one exception: a
 * Memory Space slugged `fold`, `fold-space`, `fold-source` or `manual-fold`.
 * Its old memory ref (`fold-space:x/a.md`, `fold:notes.md`) now reads as a
 * fold space ref or a Fold source's form, never as that space's memory ref.
 * The MCP memory tools still read their refs with the legacy parser alone, so
 * nothing they accept changed; reserving those slugs for new spaces closes
 * the overlap.
 *
 * Syntax only: a parse never looks anything up. Which space a ref, a slug or
 * a source id names is the memory space registry's to answer.
 */

import { FOLD_CLOUD_ID } from "../memory-providers/fold-cloud/declares.js";
import { FOLD_COMMUNITY_ID } from "../memory-providers/fold-community/declares.js";
import { refRefused, type MemorySpaceRefError, type MemorySpaceRefResult } from "./memory-space-ref-error.js";
import { parseLegacyMemorySpaceRef, type LegacyMemorySpaceRef } from "./memory-space-ref-legacy.js";
import {
  checkRefLines,
  encodeRefPath,
  formatRefLines,
  parseRefLines,
  parseRefPath,
  type MemorySpaceRefFile,
} from "./memory-space-ref-location.js";
import { formatRefServer, parseRefServer, type MemorySpaceRefServer } from "./memory-space-ref-server.js";
import { checkRefSpaceId } from "./memory-space-ref-space-id.js";

/** What `arc` names: the Arc instance at the ref's server, and one of its own Memory Spaces there. */
export const INSTANCE_OWN_SPACES = "instance" as const;

/**
 * Each scheme, who keeps the spaces it names, and whether it names a server.
 * The Fold Community scheme is spelled by the provider's id because it is that
 * id by ruling; the round-trip tests pin every scheme as written, so renaming
 * the provider fails them rather than silently changing a stored form.
 */
export const MEMORY_SPACE_REF_SCHEMES = {
  "fold-space": { provider: FOLD_CLOUD_ID, server: false },
  [FOLD_COMMUNITY_ID]: { provider: FOLD_COMMUNITY_ID, server: true },
  arc: { provider: INSTANCE_OWN_SPACES, server: true },
} as const;

export type MemorySpaceRefScheme = keyof typeof MEMORY_SPACE_REF_SCHEMES;
export type MemorySpaceRefProvider = (typeof MEMORY_SPACE_REF_SCHEMES)[MemorySpaceRefScheme]["provider"];

/** The longest input a parse reads, so an oversized one costs nothing. */
export const MEMORY_SPACE_REF_MAX_LENGTH = 2048;

export type MemorySpaceRef =
  | { scheme: "fold-space"; spaceId: string; file?: MemorySpaceRefFile }
  | {
      scheme: Exclude<MemorySpaceRefScheme, "fold-space">;
      server: MemorySpaceRefServer;
      spaceId: string;
      file?: MemorySpaceRefFile;
    };

/**
 * A parse. Only `form: "ref"` has a judged path: a legacy form's path is
 * `unjudgedPath`, which the reader that form reaches must confine itself.
 */
export type MemorySpaceRefParse =
  | { ok: true; form: "ref"; ref: MemorySpaceRef }
  | { ok: true; form: "legacy"; legacy: LegacyMemorySpaceRef }
  | { ok: false; error: MemorySpaceRefError };

const SCHEME_NAME = /^[A-Za-z][A-Za-z0-9+.-]*$/;

function isScheme(name: unknown): name is MemorySpaceRefScheme {
  return typeof name === "string" && Object.hasOwn(MEMORY_SPACE_REF_SCHEMES, name);
}

export function memorySpaceRefProvider(ref: Pick<MemorySpaceRef, "scheme">): MemorySpaceRefProvider {
  return MEMORY_SPACE_REF_SCHEMES[ref.scheme].provider;
}

function checkSpaceId(scheme: MemorySpaceRefScheme, id: unknown): MemorySpaceRefResult<string> {
  return checkRefSpaceId(scheme, MEMORY_SPACE_REF_SCHEMES[scheme].server, id);
}

function formatFile(file: MemorySpaceRefFile | undefined): MemorySpaceRefResult<string> {
  if (file === undefined) {
    return { ok: true, value: "" };
  }
  if (typeof file !== "object" || file === null) {
    return refRefused("bad_path", "a ref's file is a path and optional lines");
  }
  const path = encodeRefPath(file.path);
  if (!path.ok || !file.lines) {
    return path.ok ? { ok: true, value: `/${path.value}` } : path;
  }
  const lines = checkRefLines(file.lines);
  return lines.ok ? { ok: true, value: `/${path.value}${formatRefLines(lines.value)}` } : lines;
}

/**
 * The canonical ref, or why these parts make none. Never throws: the parts
 * may come from a stored row or a JavaScript caller, so a missing, mistyped
 * or unknown part (a scheme spelled `"ARC"`) is an error value, as in a parse.
 */
export function formatMemorySpaceRef(ref: MemorySpaceRef): MemorySpaceRefResult<string> {
  if (typeof ref !== "object" || ref === null || !isScheme(ref.scheme)) {
    return refRefused("not_a_ref", "not a memory space ref's parts: the scheme is fold-space, fold-community or arc");
  }
  const id = checkSpaceId(ref.scheme, ref.spaceId);
  if (!id.ok) {
    return id;
  }
  const file = formatFile(ref.file);
  if (!file.ok) {
    return file;
  }
  if (ref.scheme === "fold-space") {
    return { ok: true, value: `${ref.scheme}:${id.value}${file.value}` };
  }
  const authority = formatRefServer(ref.server);
  return authority.ok ? { ok: true, value: `${ref.scheme}://${authority.value}/${id.value}${file.value}` } : authority;
}

/** The file part after the space id (`/<path>`, then `#L...`), if there is one. */
function parseFile(
  path: string | undefined,
  fragment: string | undefined,
): MemorySpaceRefResult<MemorySpaceRefFile | undefined> {
  if (path === undefined) {
    return fragment === undefined
      ? { ok: true, value: undefined }
      : refRefused("bad_lines", "a line span needs a path");
  }
  const decoded = parseRefPath(path);
  if (!decoded.ok || fragment === undefined) {
    return decoded.ok ? { ok: true, value: { path: decoded.value } } : decoded;
  }
  const lines = parseRefLines(fragment);
  return lines.ok ? { ok: true, value: { path: decoded.value, lines: lines.value } } : lines;
}

function splitOnce(text: string, separator: string): [string, string | undefined] {
  const at = text.indexOf(separator);
  return at < 0 ? [text, undefined] : [text.slice(0, at), text.slice(at + 1)];
}

function parseNewRef(scheme: MemorySpaceRefScheme, body: string): MemorySpaceRefResult<MemorySpaceRef> {
  const [main, fragment] = splitOnce(body, "#");
  if (scheme === "fold-space") {
    const [spaceId, path] = splitOnce(main, "/");
    const id = checkSpaceId(scheme, spaceId);
    const file = id.ok ? parseFile(path, fragment) : id;
    return file.ok ? { ok: true, value: { scheme, spaceId, ...(file.value ? { file: file.value } : {}) } } : file;
  }
  const [authority, rest] = splitOnce(main, "/");
  const server = parseRefServer(authority);
  if (!server.ok) {
    return server;
  }
  if (rest === undefined) {
    return refRefused("bad_space_id", `a ${scheme} ref names its space after the server`);
  }
  const [spaceId, path] = splitOnce(rest, "/");
  const id = checkSpaceId(scheme, spaceId);
  if (!id.ok) {
    return id;
  }
  const file = parseFile(path, fragment);
  return file.ok
    ? {
        ok: true,
        value: { scheme, server: server.value, spaceId: id.value, ...(file.value ? { file: file.value } : {}) },
      }
    : file;
}

/** The scheme a value is written in and what follows it, or null when it is none of the three. */
function schemeOf(value: string): { scheme: MemorySpaceRefScheme; body: string } | null {
  const [name, after] = splitOnce(value, ":");
  if (after === undefined || !SCHEME_NAME.test(name)) {
    return null;
  }
  const scheme = name.toLowerCase();
  if (!isScheme(scheme)) {
    return null;
  }
  if (!MEMORY_SPACE_REF_SCHEMES[scheme].server) {
    return { scheme, body: after };
  }
  // Without `//`, `arc:notes/a.md` stays the memory ref of a space called arc.
  return after.startsWith("//") ? { scheme, body: after.slice(2) } : null;
}

/**
 * A memory space ref, a legacy form tagged by kind, or why the value is
 * neither. A value in one of the three schemes is read by that grammar or
 * refused, never read again as a legacy form.
 */
export function parseMemorySpaceRef(input: string): MemorySpaceRefParse {
  if (typeof input !== "string") {
    return refRefused("not_a_ref", "not a memory space ref: a ref is a string");
  }
  if (input.length > MEMORY_SPACE_REF_MAX_LENGTH) {
    return refRefused("too_long", `a ref is at most ${MEMORY_SPACE_REF_MAX_LENGTH} characters`);
  }
  const value = input.trim();
  const written = schemeOf(value);
  if (written) {
    const parsed = parseNewRef(written.scheme, written.body);
    return parsed.ok ? { ok: true, form: "ref", ref: parsed.value } : parsed;
  }
  // The legacy parser is handed the value as given: a Fold row id is read
  // untrimmed, as `parseLegacyFoldRowId` reads it for the read action.
  const legacy = parseLegacyMemorySpaceRef(input);
  return legacy ? { ok: true, form: "legacy", legacy } : refRefused("not_a_ref", "not a memory space ref");
}
