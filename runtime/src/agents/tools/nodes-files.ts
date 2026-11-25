/**
 * The Sidekick Files verbs as the `nodes` tool sees them: `fs.list`,
 * `fs.stat`, `fs.read` and `fs.write`.
 *
 * The wire shapes belong to the companion and which access mode admits each
 * verb belongs to `infra/sidekick-contract.ts`. This module is the reading of what
 * comes back, the params that go out, and the words a refusal reaches the model
 * in -- the same split `nodes-screen-capture.ts` holds for the seeing verbs and
 * `nodes-control.ts` for the element ones, and it borrows the first one's
 * wording for the codes all three share.
 *
 * The boundary is on the computer, not here. The companion resolves every path
 * to its real location before checking it against the granted roots, so
 * symlinks and reparse points cannot walk out of one, and it refuses what falls
 * outside. This file never decides what may be read: it only makes the refusal
 * something the model can act on, since "outside the granted folders" and
 * "read-only" have different answers and neither of them is a retry.
 *
 * Two rules the results keep. Nothing is dropped silently: a listing says when
 * it was cut and a read says how much of the file it is showing and where the
 * rest is. And a large or binary read never lands in the transcript as content:
 * it goes to the managed temp dir and comes back as `MEDIA:<path>`, the
 * platform's media-marker convention (`media/parse.ts`), exactly as a screen
 * capture does.
 */

import fs from "node:fs/promises";
import * as path from "node:path";
import { resolveCliName } from "../../cli/cli-name.js";
import { asBoolean, asNumber, asRecord, asString, resolveTempPathParts } from "../../cli/nodes-media-utils.js";
import {
  SIDEKICK_FILE_ACCESS,
  SIDEKICK_VERBS_BY_TOOL,
  type SidekickFileAccess,
} from "../../infra/sidekick-contract.js";
import {
  isSidekickLinuxPlatform,
  SIDEKICK_LINUX_FOLDER_READ_WRITE,
  SIDEKICK_LINUX_GRANT_FOLDER,
} from "../../infra/sidekick-linux-wording.js";
import { sidekickModeNeededFor } from "../../infra/sidekick-mode.js";
import { formatCount } from "../bash-tools.exec-node-output.js";
import {
  sidekickCodeInMessage,
  sidekickDetailInMessage,
  sidekickRefusalCode,
  sidekickRefusalDetails,
  sidekickRefusalTool,
  sidekickScreenFailureText,
} from "./nodes-screen-capture.js";

/**
 * The four verbs come from the contract, not from a second spelling of them
 * here. `filesVerb` accepts only a name the contract's Files list carries, so a
 * verb renamed or dropped there is a compile error in this file rather than a
 * `node command not allowed` on somebody's computer.
 */
type FilesVerb = (typeof SIDEKICK_VERBS_BY_TOOL.files)[number];
const filesVerb = <T extends FilesVerb>(verb: T): T => verb;

export const FS_LIST_COMMAND = filesVerb("fs.list");
export const FS_STAT_COMMAND = filesVerb("fs.stat");
export const FS_READ_COMMAND = filesVerb("fs.read");
export const FS_WRITE_COMMAND = filesVerb("fs.write");

/**
 * The lowest access mode that admits each verb, in the connection page's words.
 *
 * Three of them read, so Observe only admits them with the grants applied
 * read-only; `fs.write` needs Change things, because no read-write choice is
 * even offered under Observe only. Derived from the contract, so the two cannot
 * drift apart.
 */
export const SIDEKICK_FILES_MODE_NEEDED: Record<string, string> = sidekickModeNeededFor([
  FS_LIST_COMMAND,
  FS_STAT_COMMAND,
  FS_READ_COMMAND,
  FS_WRITE_COMMAND,
]);

/**
 * What a verb is called when telling somebody their computer does not do it.
 *
 * A companion advertises every verb whatever mode it is in, so a missing one is
 * a Sidekick from before the Files stage, for which the useful sentence
 * names the capability rather than the wire verb.
 */
export const SIDEKICK_FILES_CAPABILITY_LABEL: Record<string, string> = {
  [FS_LIST_COMMAND]: "reading and writing files",
  [FS_STAT_COMMAND]: "reading and writing files",
  [FS_READ_COMMAND]: "reading and writing files",
  [FS_WRITE_COMMAND]: "reading and writing files",
};

/**
 * How much of a file's text reaches the transcript in one read.
 *
 * The same number the shell result shows for the same reason -- a tool result
 * is prompt text the session pays for on every later turn -- but a constant of
 * its own, because a file read is not a shell run: there is no process registry
 * behind it to page, and the remedy is `offset` or the file on disk.
 */
export const FS_READ_INLINE_CHARS = 20_000;

export type SidekickFsKind = "file" | "dir" | "symlink";

export type SidekickFsEntry = {
  name: string;
  kind: SidekickFsKind;
  size?: number;
  modifiedAtMs?: number;
};

/**
 * The granted folder a result came out of: the person's own label for it, and
 * what they granted on it.
 *
 * The companion sends `{label, access}` on every `fs.*` success. It used to
 * send the label as a bare string, and both are read, because the alternative
 * to one branch here is a listing that quietly stops saying which grant it is
 * inside -- the one fact that tells the model whether a write will be refused
 * before it tries.
 */
export type SidekickFsRoot = {
  label: string;
  access?: SidekickFileAccess;
};

export type SidekickFsListing = {
  path: string;
  root?: SidekickFsRoot;
  entries: SidekickFsEntry[];
  truncated?: boolean;
};

export type SidekickFsStat = {
  path: string;
  kind: SidekickFsKind;
  size?: number;
  modifiedAtMs?: number;
  readOnly?: boolean;
};

export type SidekickFsRead = {
  path: string;
  encoding: "utf8" | "base64";
  content: string;
  size?: number;
  truncated?: boolean;
};

export type SidekickFsWrite = {
  path: string;
  bytesWritten: number;
};

const FS_KINDS: readonly SidekickFsKind[] = ["file", "dir", "symlink"];

/**
 * The root a result or a refusal names, in either spelling.
 *
 * An unreadable access is dropped rather than guessed at: a folder called
 * writable when it is not is how the model plans a write the computer will
 * refuse, and the label alone is still worth saying.
 */
export function parseFsRoot(value: unknown): SidekickFsRoot | undefined {
  const bare = asString(value)?.trim();
  if (bare) {
    return { label: bare };
  }
  const obj = asRecord(value);
  const label = asString(obj.label)?.trim();
  if (!label) {
    return undefined;
  }
  const wanted = asString(obj.access)?.trim().toLowerCase();
  const access = SIDEKICK_FILE_ACCESS.find((candidate) => candidate === wanted);
  return { label, ...(access ? { access } : {}) };
}

/** `Documents (rw)` -- the folder as a clause a result line can carry. */
export function describeFsRoot(root: SidekickFsRoot): string {
  return root.access ? `${root.label} (${root.access})` : root.label;
}

/**
 * An unknown kind is dropped rather than called a file: acting on a socket or a
 * device node as if it were a file is how a read hangs on somebody's computer.
 */
function asKind(value: unknown): SidekickFsKind | undefined {
  const kind = asString(value)?.trim().toLowerCase();
  return FS_KINDS.find((candidate) => candidate === kind);
}

export function parseFsListPayload(value: unknown): SidekickFsListing {
  const obj = asRecord(value);
  const listedPath = asString(obj.path)?.trim();
  if (!listedPath || !Array.isArray(obj.entries)) {
    throw new Error("invalid fs.list payload");
  }
  const entries: SidekickFsEntry[] = [];
  for (const row of obj.entries) {
    const entry = asRecord(row);
    const name = asString(entry.name)?.trim();
    const kind = asKind(entry.kind);
    if (!name || !kind) {
      continue;
    }
    const size = asNumber(entry.size);
    const modifiedAtMs = asNumber(entry.modifiedAtMs);
    entries.push({
      name,
      kind,
      ...(size === undefined ? {} : { size }),
      ...(modifiedAtMs === undefined ? {} : { modifiedAtMs }),
    });
  }
  const root = parseFsRoot(obj.root);
  const truncated = asBoolean(obj.truncated);
  return {
    path: listedPath,
    ...(root ? { root } : {}),
    entries,
    ...(truncated === undefined ? {} : { truncated }),
  };
}

export function parseFsStatPayload(value: unknown): SidekickFsStat {
  const obj = asRecord(value);
  const statPath = asString(obj.path)?.trim();
  const kind = asKind(obj.kind);
  if (!statPath || !kind) {
    throw new Error("invalid fs.stat payload");
  }
  const size = asNumber(obj.size);
  const modifiedAtMs = asNumber(obj.modifiedAtMs);
  const readOnly = asBoolean(obj.readOnly);
  return {
    path: statPath,
    kind,
    ...(size === undefined ? {} : { size }),
    ...(modifiedAtMs === undefined ? {} : { modifiedAtMs }),
    ...(readOnly === undefined ? {} : { readOnly }),
  };
}

export function parseFsReadPayload(value: unknown): SidekickFsRead {
  const obj = asRecord(value);
  const readPath = asString(obj.path)?.trim();
  const encoding = asString(obj.encoding)?.trim().toLowerCase();
  const content = asString(obj.content);
  if (!readPath || content === undefined || (encoding !== "utf8" && encoding !== "base64")) {
    throw new Error("invalid fs.read payload");
  }
  const size = asNumber(obj.size);
  const truncated = asBoolean(obj.truncated);
  return {
    path: readPath,
    encoding,
    content,
    ...(size === undefined ? {} : { size }),
    ...(truncated === undefined ? {} : { truncated }),
  };
}

export function parseFsWritePayload(value: unknown): SidekickFsWrite {
  const obj = asRecord(value);
  const writtenPath = asString(obj.path)?.trim();
  const bytesWritten = asNumber(obj.bytesWritten);
  if (!writtenPath || bytesWritten === undefined) {
    throw new Error("invalid fs.write payload");
  }
  return { path: writtenPath, bytesWritten };
}

function renderTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((header, column) =>
    rows.reduce((width, row) => Math.max(width, (row[column] ?? "").length), header.length),
  );
  const line = (cells: readonly string[]) =>
    cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd();
  return [line(headers), ...rows.map(line)].join("\n");
}

/**
 * The listing as the model reads it: the folder, the count, then name, kind and
 * size, with directories first and each group in name order.
 *
 * Ordering is the gateway's rather than the file system's, because the order a
 * directory happens to enumerate in is not stable between two calls and a
 * shuffled table reads as a folder that changed. Modified times are left to
 * `fs_stat`: a column of timestamps on every row is a wall of numbers nobody
 * reads on the way to picking one file.
 *
 * A cut listing says so. The companion stops at its own cap, and a table that
 * simply ended would have the model conclude a file it cannot see is not there.
 */
export function describeFsListing(listing: SidekickFsListing): string {
  const where = listing.root ? `${listing.path} (in ${describeFsRoot(listing.root)})` : listing.path;
  const count = listing.entries.length;
  const head = `${where}: ${formatCount(count)} ${count === 1 ? "entry" : "entries"}${
    listing.truncated ? ", and the computer stopped there; list a subfolder to see the rest" : ""
  }.`;
  if (count === 0) {
    return head;
  }
  const sorted = listing.entries.toSorted((left, right) => {
    if ((left.kind === "dir") !== (right.kind === "dir")) {
      return left.kind === "dir" ? -1 : 1;
    }
    return left.name.localeCompare(right.name);
  });
  const table = renderTable(
    ["name", "kind", "size"],
    sorted.map((entry) => [entry.name, entry.kind, entry.size === undefined ? "" : formatCount(entry.size)]),
  );
  return `${head}\n\n${table}`;
}

/** One line: what it is, how big, when it changed and whether it can be written. */
export function describeFsStat(stat: SidekickFsStat): string {
  const parts = [`${stat.path}: ${stat.kind}`];
  if (stat.size !== undefined) {
    parts.push(`${formatCount(stat.size)} bytes`);
  }
  if (stat.modifiedAtMs !== undefined) {
    parts.push(`modified ${new Date(stat.modifiedAtMs).toISOString()}`);
  }
  if (stat.readOnly !== undefined) {
    parts.push(stat.readOnly ? "read-only" : "writable");
  }
  return `${parts.join(", ")}.`;
}

export function describeFsWrite(write: SidekickFsWrite, append?: boolean): string {
  const verb = append ? "Appended" : "Wrote";
  return `${verb} ${formatCount(write.bytesWritten)} bytes to ${write.path}.`;
}

/**
 * Say what was cut and where the rest is.
 *
 * Two different losses can happen to one read and the remedy differs: the
 * gateway showed a budget's worth of what arrived (the whole of it is on disk),
 * or the computer itself stopped at its own per-call cap (those bytes never
 * crossed the wire, and only another read with an offset will fetch them).
 * Naming one and not the other sends the model to the wrong remedy, which is
 * the same defect `buildStreamTruncationMarker` exists to prevent for exec.
 */
export function buildFsReadTruncationMarker(params: {
  shown: number;
  received: number;
  receivedBytes: number;
  size?: number;
  /** The byte the rest of the file starts at, when the computer stopped before the end. */
  continueAt?: number;
  filePath?: string;
}): string {
  const clauses: string[] = [];
  if (params.filePath) {
    clauses.push(`the whole of what the computer sent is at ${params.filePath}`);
  }
  if (params.continueAt !== undefined) {
    const total = params.size !== undefined ? ` of ${formatCount(params.size)}` : "";
    // The offset goes in bare: it is a value to paste into the next call, and a
    // thousands separator would make it one the tool refuses. It counts from the
    // file's start, so a read that began at an offset continues past it.
    clauses.push(
      `the computer stopped the read at ${formatCount(params.receivedBytes)}${total} bytes, so read on with offset=${params.continueAt}`,
    );
  }
  const head = `file truncated: showing first ${formatCount(params.shown)} of ${formatCount(params.received)} chars`;
  return `[${[head, ...clauses].join("; ")}]`;
}

/** The one line that says what was read, for a read that landed in a file. */
export function describeFsReadFile(read: SidekickFsRead, bytes: number): string {
  const total = read.size !== undefined && read.size > bytes ? ` of ${formatCount(read.size)}` : "";
  const kind = read.encoding === "base64" ? "binary" : "text";
  return `Read ${formatCount(bytes)}${total} bytes of ${kind} from ${read.path}.`;
}

/**
 * Where a read that landed in a file is, and how to show it to the person: it is the agent's to open, and reaches the
 * chat only when the agent sends it.
 */
export function describeFsReadSaved(filePath: string): string {
  return `Saved at ${filePath}. To show it to the person, send it with the message tool or put MEDIA:${filePath} in your reply.`;
}

/** Only an extension the gateway recognises reaches a filename it creates. */
function safeExtension(sourcePath: string, encoding: SidekickFsRead["encoding"]): string {
  const ext = path.posix.extname(sourcePath.replace(/\\/g, "/"));
  return /^\.[A-Za-z0-9]{1,8}$/.test(ext) ? ext.toLowerCase() : encoding === "base64" ? ".bin" : ".txt";
}

export function fsReadTempPath(opts: {
  sourcePath: string;
  encoding: SidekickFsRead["encoding"];
  tmpDir?: string;
  id?: string;
}): string {
  const { tmpDir, id, ext } = resolveTempPathParts({
    ext: safeExtension(opts.sourcePath, opts.encoding),
    ...(opts.tmpDir === undefined ? {} : { tmpDir: opts.tmpDir }),
    ...(opts.id === undefined ? {} : { id: opts.id }),
  });
  return path.join(tmpDir, `${resolveCliName()}-fs-read-${id}${ext}`);
}

/** The bytes a read actually carries, whichever encoding it arrived in. */
export function fsReadBytes(read: SidekickFsRead): Buffer {
  return Buffer.from(read.content, read.encoding === "base64" ? "base64" : "utf8");
}

export async function writeFsReadPayloadToFile(filePath: string, read: SidekickFsRead) {
  const buf = fsReadBytes(read);
  await fs.writeFile(filePath, buf);
  return { path: filePath, bytes: buf.length };
}

/**
 * A refusal the model must be able to act on rather than retry.
 *
 * Every Files code has a different next move and none of them is trying again:
 * a path outside the roots needs the person to add the folder, a read-only root
 * needs them to change that grant, a missing path needs a listing, and an
 * oversized read needs a smaller range. Collapsing them into "the file could
 * not be read" is how an agent ends up asking somebody to raise their access
 * mode over a typo in a path.
 *
 * The codes every part of Sidekick shares fall through to the seeing wording:
 * `SIDEKICK_MODE_REFUSED` when the mode itself is too low, and
 * `SIDEKICK_TOOL_NOT_GRANTED` when the mode is right and the Files box is not
 * ticked. Those two are not interchangeable and the companion sends whichever
 * one is true, which is why neither is read here.
 */
export function sidekickFilesFailureText(params: {
  code?: string;
  message?: string;
  mode?: string;
  needs?: string;
  tool?: string;
  /** The granted folders, from `details.roots` or from the computer's own caps. */
  roots?: string;
  /** The root a read-only refusal names, from `details.root`. */
  root?: string;
  /** The node's declared platform: a Linux node has no connection page to send anybody to. */
  platform?: string;
}): string | null {
  const code = sidekickRefusalCode(params.code);
  if (!code) {
    return null;
  }
  const said = params.message?.trim();
  const detail = said ? ` (${said})` : "";
  // The sentence is the only thing that differs on Linux; the code and the
  // details it reads are the contract's.
  const linux = isSidekickLinuxPlatform(params.platform);
  switch (code) {
    case "SIDEKICK_FS_OUTSIDE_ROOTS":
      return `that path is outside the folders the user granted (${params.roots || said || "none advertised"}); ${
        linux ? SIDEKICK_LINUX_GRANT_FOLDER : "ask the user to add it on the connection page"
      }`;
    case "SIDEKICK_FS_READ_ONLY": {
      const change = linux ? SIDEKICK_LINUX_FOLDER_READ_WRITE : "ask the user to change the grant";
      return params.root ? `${params.root} is read-only; ${change}` : `that folder is read-only${detail}; ${change}`;
    }
    case "SIDEKICK_FS_NOT_FOUND":
      return `there is nothing at that path${detail}; list the folder it should be in and read the name from what comes back`;
    case "SIDEKICK_FS_TOO_LARGE":
      return `that read is more than the computer will send in one call${detail}; read a smaller range with offset/maxBytes`;
    default:
      return sidekickScreenFailureText(params);
  }
}

/**
 * The granted folders a refusal names, from `details.roots`.
 *
 * A list or one string, because either is a reasonable thing for the companion
 * to send and neither is worth a round of contract argument. Anything else is
 * an absence, which the caller then fills from the caps it already holds.
 */
export function readRefusalRoots(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const names = value.map((entry) => asString(entry)?.trim()).filter((entry): entry is string => Boolean(entry));
    return names.length > 0 ? names.join(", ") : undefined;
  }
  return asString(value)?.trim() || undefined;
}

/**
 * A `SIDEKICK_*` refusal reaches the tool two ways: inside the payload, the way
 * `shell.run` reports one, or as a thrown gateway error carrying the code in
 * its message. Both are the same refusal and must read the same.
 */
export function sidekickFilesPayloadFailure(
  payload: unknown,
  mode?: string,
  needs?: string,
  roots?: string,
  platform?: string,
): string | null {
  const obj = asRecord(payload);
  if (obj.ok === true) {
    return null;
  }
  const error = asRecord(obj.error);
  const code = asString(error.code);
  if (!code) {
    return null;
  }
  // `details` is where the contract puts the facts a sentence has to name; the
  // message beside them is prose, and reading it for a root is how a refusal
  // ends up saying `Projects is read-only is read-only`.
  const details = sidekickRefusalDetails(error);
  // `details.root` is a label by the contract, read through the same reader as
  // a result's root so a companion that sends the object form here is
  // understood rather than answered with "that folder is read-only".
  const root = parseFsRoot(details.root)?.label;
  const advertised = readRefusalRoots(details.roots);
  return sidekickFilesFailureText({
    code,
    ...(asString(error.message) === undefined ? {} : { message: asString(error.message) }),
    ...(mode === undefined ? {} : { mode }),
    ...(needs === undefined ? {} : { needs }),
    ...(sidekickRefusalTool(error) === undefined ? {} : { tool: sidekickRefusalTool(error) }),
    ...(advertised || roots ? { roots: advertised || roots } : {}),
    ...(root ? { root } : {}),
    ...(platform === undefined ? {} : { platform }),
  });
}

export function sidekickFilesMessageFailure(
  message: string,
  mode?: string,
  needs?: string,
  roots?: string,
  platform?: string,
): string | null {
  const match = sidekickCodeInMessage(message);
  if (!match) {
    return null;
  }
  // The reason travels with the code, as it does on the payload path above.
  // See `sidekickDetailInMessage`: the gateway flattens a node's refusal into one
  // string, and reading only the code out of it threw away what the computer
  // actually said.
  const said = sidekickDetailInMessage(message, match);
  return sidekickFilesFailureText({
    code: match[0],
    ...(said === undefined ? {} : { message: said }),
    ...(mode === undefined ? {} : { mode }),
    ...(needs === undefined ? {} : { needs }),
    ...(roots === undefined ? {} : { roots }),
    ...(platform === undefined ? {} : { platform }),
  });
}

/**
 * A path the companion can resolve. Absolute or `~`-relative by the contract,
 * and refused here rather than on somebody's computer when it is neither: a
 * relative path has no meaning to a companion, which has no working directory
 * the way a shell session does.
 */
export function fsPath(value: string | undefined, action: string): string {
  const wanted = value?.trim();
  if (!wanted) {
    throw new Error(`${action} needs path, an absolute path on the computer or one starting with ~`);
  }
  const absolute = wanted.startsWith("~") || wanted.startsWith("/") || /^[A-Za-z]:[\\/]/.test(wanted);
  if (!absolute) {
    throw new Error(
      `${action} needs an absolute path (or one starting with ~); "${wanted}" is relative and the computer has no working directory to resolve it against`,
    );
  }
  return wanted;
}

export function fsListParams(params: {
  path: string;
  depth?: number;
  includeHidden?: boolean;
}): Record<string, unknown> {
  return {
    path: params.path,
    ...(params.depth === undefined ? {} : { depth: params.depth }),
    ...(params.includeHidden === undefined ? {} : { includeHidden: params.includeHidden }),
  };
}

export function fsReadParams(params: { path: string; offset?: number; maxBytes?: number }): Record<string, unknown> {
  if (params.offset !== undefined && params.offset < 0) {
    throw new Error("fs_read offset counts bytes from the start of the file and cannot be negative");
  }
  if (params.maxBytes !== undefined && params.maxBytes <= 0) {
    throw new Error("fs_read maxBytes is how many bytes to read and must be greater than zero");
  }
  return {
    path: params.path,
    ...(params.offset === undefined ? {} : { offset: params.offset }),
    ...(params.maxBytes === undefined ? {} : { maxBytes: params.maxBytes }),
  };
}

/**
 * The encoding travels even though it is always `utf8`, because a companion
 * left to guess at an encoding is a companion that can write a file the model
 * did not mean. Text is the only thing a model can hand over anyway.
 */
export function fsWriteParams(params: {
  path: string;
  content?: unknown;
  append?: boolean;
  createDirs?: boolean;
}): Record<string, unknown> {
  if (typeof params.content !== "string") {
    throw new Error("fs_write needs content, the text to write");
  }
  return {
    path: params.path,
    content: params.content,
    encoding: "utf8",
    ...(params.append === undefined ? {} : { append: params.append }),
    ...(params.createDirs === undefined ? {} : { createDirs: params.createDirs }),
  };
}
