import fs from "node:fs";
import path from "node:path";
import { relativeWithin } from "../canon/paths.js";
import { cutBesideValues, storedValueSafeCut } from "../vault/exact-scrub.js";
import { sanitizeBinaryOutput } from "./shell-utils.js";

/**
 * exec's `outputFile`: a command's whole stdout saved to a file in the
 * workspace instead of shown in the tool result (#883).
 *
 * The result keeps only the last 200,000 characters of output, and a connected
 * `gws` command can be neither piped nor redirected. So an answer bigger than
 * that, such as a Gmail attachment (JSON with base64url `data`), had no way to
 * reach a file. The runtime now writes the stdout it receives from the child
 * to the file, byte for byte. That is the same stream the result would have
 * shown: for a Vault-backed command it is what the `player-one-vault` launcher
 * emits, so it has passed through the launcher exactly as inline output
 * does, and nothing inside the launcher writes the file itself.
 */

/** How much of the start of the file the result shows. */
export const EXEC_OUTPUT_FILE_PREVIEW_CHARS = 200;
const PREVIEW_BYTES = EXEC_OUTPUT_FILE_PREVIEW_CHARS * 4;

export type ExecOutputFileResult = {
  path: string;
  bytes: number;
  /** The first characters, cleaned for display; empty when the data is binary. */
  preview: string;
  binary: boolean;
  error?: string;
};

export type ExecOutputFileSink = {
  path: string;
  write: (chunk: Buffer) => void;
  /** Flush and close the file, then say what it holds. Safe to call twice. */
  close: () => Promise<ExecOutputFileResult>;
  /** Close and delete it: for a command that never started. */
  discard: () => void;
};

function nearestExistingAncestor(dir: string): string {
  let current = dir;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
  return current;
}

function realpathOrResolve(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * Resolve `outputFile` to an absolute path inside a workspace this session
 * works in, or refuse it. A relative path is taken from the command's working
 * directory, as a shell redirect would be. Symbolic links are resolved before
 * the check, so a link cannot carry the file out of the workspace, and an
 * existing link or directory at the path itself is refused.
 */
export function resolveExecOutputFile(params: {
  requested: string;
  workdir: string;
  workspaceRoots: ReadonlyArray<string | undefined>;
}): string {
  const requested = params.requested.trim();
  if (!requested || requested.includes("\0")) {
    throw new Error("outputFile must name a file.");
  }
  const roots = [
    ...new Set(
      params.workspaceRoots
        .map((root) => root?.trim())
        .filter((root): root is string => Boolean(root))
        .map((root) => realpathOrResolve(root)),
    ),
  ];
  if (roots.length === 0) {
    throw new Error("outputFile needs a workspace, and this session has none. Run the command without it.");
  }
  if (requested.endsWith("/")) {
    throw new Error(`outputFile must name a file, not a directory: "${requested}".`);
  }
  const absolute = path.resolve(params.workdir, requested);
  const parent = path.dirname(absolute);
  const ancestor = nearestExistingAncestor(parent);
  const target = path.join(realpathOrResolve(ancestor), path.relative(ancestor, parent), path.basename(absolute));
  const inside = roots.some((root) => {
    const relative = relativeWithin(root, target);
    return relative !== null && relative !== "";
  });
  if (!inside) {
    throw new Error(
      `outputFile must be inside the workspace (${roots.join(" or ")}); "${requested}" resolves to ${target}. ` +
        "Give a path relative to the workspace and leave workdir out, or keep workdir inside the workspace.",
    );
  }
  let existing: fs.Stats | undefined;
  try {
    existing = fs.lstatSync(target);
  } catch {
    existing = undefined;
  }
  if (existing?.isSymbolicLink()) {
    throw new Error(`outputFile must not be a symbolic link: ${target}.`);
  }
  if (existing?.isDirectory()) {
    throw new Error(`outputFile must name a file, not a directory: ${target}.`);
  }
  return target;
}

function previewOf(head: Buffer, values: readonly string[]): { preview: string; binary: boolean } {
  if (head.includes(0)) {
    return { preview: "", binary: true };
  }
  const text = sanitizeBinaryOutput(head.toString("utf8"));
  // Invalid UTF-8 decodes to U+FFFD; more than a stray few means binary data.
  if (text.split("\uFFFD").length - 1 > 8) {
    return { preview: "", binary: true };
  }
  // A stored value the preview's end or the head's would cut is left out whole.
  const end = Math.min(EXEC_OUTPUT_FILE_PREVIEW_CHARS, storedValueSafeCut(text, values));
  // A cut through a surrogate pair would leave half a character.
  return {
    preview: text.slice(0, cutBesideValues(text, end, values, "back")).replace(/\p{Surrogate}$/u, ""),
    binary: false,
  };
}

/**
 * The exec tool's `outputFile` argument, checked against the rest of the call:
 * undefined when it was not given, the absolute path when it can be used, and
 * a refusal naming the conflict otherwise.
 */
export function resolveRequestedOutputFile(params: {
  requested: unknown;
  host: string;
  pty: boolean;
  vaultImport: boolean;
  workdir: string;
  workspaceRoots: ReadonlyArray<string | undefined>;
}): string | undefined {
  if (params.requested === undefined) {
    return undefined;
  }
  if (typeof params.requested !== "string") {
    throw new Error("outputFile must be a path.");
  }
  if (params.host === "node") {
    throw new Error(
      "outputFile saves into this instance's workspace, so it cannot be used with host=node, which runs on the user's computer.",
    );
  }
  if (params.pty) {
    throw new Error("outputFile cannot be used with pty: a terminal mixes stderr into stdout.");
  }
  if (params.vaultImport) {
    throw new Error("outputFile cannot be used with vaultImport, which already takes the command's stdout.");
  }
  return resolveExecOutputFile({
    requested: params.requested,
    workdir: params.workdir,
    workspaceRoots: params.workspaceRoots,
  });
}

/** Open (create or truncate) the file the command's stdout goes to. */
export function openExecOutputFile(filePath: string, storedValues: readonly string[] = []): ExecOutputFileSink {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(
    filePath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0),
    0o644,
  );
  const stream = fs.createWriteStream(filePath, { fd, autoClose: true });
  const headChunks: Buffer[] = [];
  let headBytes = 0;
  let error: Error | undefined;
  let closing: Promise<ExecOutputFileResult> | undefined;
  stream.on("error", (err) => {
    error ??= err;
  });

  const result = (): ExecOutputFileResult => {
    const { preview, binary } = previewOf(Buffer.concat(headChunks), storedValues);
    return {
      path: filePath,
      bytes: stream.bytesWritten,
      preview,
      binary,
      ...(error ? { error: error.message } : {}),
    };
  };

  return {
    path: filePath,
    write: (chunk) => {
      if (error || closing || chunk.length === 0) {
        return;
      }
      if (headBytes < PREVIEW_BYTES) {
        const slice = chunk.subarray(0, PREVIEW_BYTES - headBytes);
        headChunks.push(Buffer.from(slice));
        headBytes += slice.length;
      }
      stream.write(chunk);
    },
    close: () => {
      closing ??= new Promise<ExecOutputFileResult>((resolve) => {
        if (stream.destroyed) {
          resolve(result());
          return;
        }
        stream.once("close", () => resolve(result()));
        stream.end();
      });
      return closing;
    },
    discard: () => {
      closing ??= Promise.resolve(result());
      stream.destroy();
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Already gone.
      }
    },
  };
}

/** The line the tool result shows in place of the saved stdout. */
export function describeExecOutputFile(saved: ExecOutputFileResult): string {
  const bytes = `${saved.bytes.toLocaleString("en-GB")} byte${saved.bytes === 1 ? "" : "s"}`;
  if (saved.error) {
    return `[stdout could not be saved to ${saved.path}: ${saved.error}. ${bytes} were written before it failed.]`;
  }
  if (saved.bytes === 0) {
    return `[stdout saved to ${saved.path}: 0 bytes, the command printed nothing to stdout.]`;
  }
  const lead = `[stdout saved to ${saved.path}: ${bytes}, not shown here.`;
  if (saved.binary) {
    return `${lead} It is binary data.]`;
  }
  const more = saved.bytes > Buffer.byteLength(saved.preview) ? "..." : "";
  return `${lead} It begins: ${saved.preview}${more}]`;
}
