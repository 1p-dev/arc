/**
 * Read one pinned file for the model, inside the session's workspace (or its project's).
 *
 * A pinned file is agent-writable (any session in the workspace can edit,
 * link, replace or grow it), so the read takes the same guards every
 * workspace reader takes (code-shape, "A file an agent can write is outside
 * the process too"):
 *
 *  - the pin passes the lexical rules again (`pinned-files.ts`), so a value an
 *    older build or a hand edit stored is held to them too;
 *  - `infra/fs-safe.ts` `openFileWithinRoot` opens it with `O_NOFOLLOW` and
 *    refuses a link at the last segment, a link in a folder that leads out of
 *    the workspace (by real path), a hard link, a FIFO, socket or device, and a
 *    file that changed between the checks and the open;
 *  - the runtime's own stores (config, auth, device and node stores, the
 *    approvals file, the `.env` files) are refused by real path through the
 *    protected-path policy before a byte is read, even when a workspace is
 *    registered somewhere that holds one;
 *  - at most the process bound plus one byte is read (`MAX_PIN_BYTES`),
 *    whatever the size said, so a file another session grows after the check
 *    costs nothing (review finding 6);
 *  - the bytes must be UTF-8 text.
 *
 * Every outcome is a value, never a throw. A refusal never says which guard
 * fired, and "missing" is said only of a path that stays inside the workspace
 * by real path: a pin through a linked folder that leads out is refused
 * whether or not its target exists, so a pin cannot probe the host.
 */
import type { FileHandle } from "node:fs/promises";
import fs from "node:fs/promises";
import path from "node:path";
import { type AgentProtectedPathPolicy, keptAgentProtectedPathPolicy } from "../infra/agent-protected-path.js";
import { openFileWithinRoot, type SafeOpenResult, SafeOpenError } from "../infra/fs-safe.js";
import { isNotFoundPathError } from "../infra/path-guards.js";
import { MAX_PIN_BYTES, pinnedPathRefusal } from "./pinned-files.js";

export type PinnedFileFailure = "missing" | "refused" | "too-large" | "not-text";

export type PinnedFileRead =
  | { pin: string; ok: true; text: string; bytes: number }
  | { pin: string; ok: false; failure: PinnedFileFailure };

export type PinnedFileReadDeps = {
  /** The protected-store policy; the kept default one unless a test builds its own. */
  protectedPathPolicy?: () => AgentProtectedPathPolicy;
  /** The guarded open; fs-safe's own unless a test hands in a file that changes under it. */
  openFileWithinRoot?: typeof openFileWithinRoot;
};

export async function readPinnedFile(
  params: { root: string; pin: string },
  deps: PinnedFileReadDeps = {},
): Promise<PinnedFileRead> {
  const { root, pin } = params;
  if (pinnedPathRefusal(pin)) {
    return { pin, ok: false, failure: "refused" };
  }
  let opened: SafeOpenResult;
  try {
    opened = await (deps.openFileWithinRoot ?? openFileWithinRoot)({
      rootDir: root,
      relativePath: pin,
      rejectHardlinks: true,
    });
  } catch (error) {
    if (error instanceof SafeOpenError && error.code === "not-found") {
      return { pin, ok: false, failure: (await missingInsideRoot(root, pin)) ? "missing" : "refused" };
    }
    // Every other guard, and a permission error or filesystem fault: the file
    // is not for this reader.
    return { pin, ok: false, failure: "refused" };
  }
  let buffer: Buffer;
  try {
    try {
      const policy = (deps.protectedPathPolicy ?? keptAgentProtectedPathPolicy)();
      await policy.assertPath({ path: opened.realPath, operation: "read" });
    } catch {
      // A protected store, or a policy that could not resolve the stores:
      // closed either way, and nothing of it is read.
      return { pin, ok: false, failure: "refused" };
    }
    if (opened.stat.size > MAX_PIN_BYTES) {
      return { pin, ok: false, failure: "too-large" };
    }
    buffer = await readAtMost(opened.handle, MAX_PIN_BYTES + 1);
  } catch {
    return { pin, ok: false, failure: "refused" };
  } finally {
    await opened.handle.close().catch(() => {});
  }
  // The size was checked on the open file; one that grew since is held to the
  // cap by what was actually read.
  if (buffer.byteLength > MAX_PIN_BYTES) {
    return { pin, ok: false, failure: "too-large" };
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return { pin, ok: false, failure: "not-text" };
  }
  if (text.includes("\u0000")) {
    return { pin, ok: false, failure: "not-text" };
  }
  return { pin, ok: true, text, bytes: buffer.byteLength };
}

/** At most `limit` bytes from the start of the file, however large it is or becomes. */
async function readAtMost(handle: FileHandle, limit: number): Promise<Buffer> {
  const buffer = Buffer.alloc(limit);
  let filled = 0;
  while (filled < limit) {
    const { bytesRead } = await handle.read(buffer, filled, limit - filled, filled);
    if (bytesRead === 0) {
      break;
    }
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

/**
 * Read every pin, in the order it was pinned. No total is held to: how much
 * the pins take of a context window is a warning to whoever pins
 * (`session-pins.ts`), never a file left out.
 */
export async function loadPinnedFiles(
  params: { root: string; also?: readonly string[]; pins: readonly string[] },
  deps: PinnedFileReadDeps = {},
): Promise<PinnedFileRead[]> {
  const roots = [params.root, ...(params.also ?? [])];
  return await Promise.all(params.pins.map((pin) => readFromFirstRootWithIt(roots, pin, deps)));
}

/**
 * A pin is read from the first workspace that has it. Only "missing" goes on
 * to the next: a link, a protected file or a file too large is the answer
 * where it is found, so no workspace's refusal is read round by a later one.
 */
async function readFromFirstRootWithIt(
  roots: readonly string[],
  pin: string,
  deps: PinnedFileReadDeps,
): Promise<PinnedFileRead> {
  let missing: PinnedFileRead | undefined;
  for (const root of roots) {
    const read = await readPinnedFile({ root, pin }, deps);
    if (read.ok || read.failure !== "missing") {
      return read;
    }
    missing ??= read;
  }
  return missing ?? { pin, ok: false, failure: "missing" };
}

/**
 * True when the pin is missing from the workspace itself: every segment that
 * exists on the way is a real folder, and one is absent. A link anywhere on
 * the way answers false, dangling or not, so where a link leads is never told
 * apart by whether its target exists.
 */
async function missingInsideRoot(root: string, pin: string): Promise<boolean> {
  let cursor = root;
  for (const segment of pin.split("/")) {
    cursor = path.join(cursor, segment);
    try {
      if ((await fs.lstat(cursor)).isSymbolicLink()) {
        return false;
      }
    } catch (error) {
      return isNotFoundPathError(error);
    }
  }
  // Present after all: it changed under the read, which is not "missing".
  return false;
}
