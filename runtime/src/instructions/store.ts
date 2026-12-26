/**
 * Persistent operator instruction files.
 *
 * Three scopes are loaded into every ordinary agent prompt, in this order:
 *
 *   1. `ALL-AGENTS.md`      -- every agent on this Player One site
 *   2. `PROJECT-AGENTS.md`  -- every agent and chat in one Project
 *   3. `AGENTS.md`          -- one agent (its workspace file, owned elsewhere)
 *
 * This module owns the exact locations of the first two, and of the shared
 * `HARNESS-AGENTS.md` every harness session is handed beside the site file,
 * plus the guarded read/write service the runtime RPCs use. The operator's
 * own page writes through it at once; an agent's change is written through it
 * only after the operator's yes on a card (`edit-request.ts`). Nothing else
 * may rebuild these paths (`locations.ts` only recognises them, for the file
 * tools' refusals): the site file follows the resolved state dir (NOT
 * `$HOME`), and the project file follows the immutable project id under the
 * existing project content root, so renaming a Project or repointing its
 * default Workspace changes nothing.
 */

import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { writeTextAtomic } from "../infra/json-files.js";
import { decodeUtf8ForEdit } from "../infra/utf8-text-edit.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import { resolveProjectContentRoot } from "../projects/skills-store.js";
import { isPathInside } from "../security/scan-paths.js";
import { openContainedFileSync, readDescriptorRange } from "../workspaces/pinned-fs.js";
import {
  AGENT_INSTRUCTIONS_FILENAME,
  ALL_AGENTS_FILENAME,
  HARNESS_AGENTS_FILENAME,
  PROJECT_AGENTS_FILENAME,
} from "./locations.js";
import {
  INSTRUCTION_FILE_TOO_LARGE,
  INSTRUCTION_PROMPT_MAX_CHARS,
  instructionFileSaveRefusal,
  instructionPromptWarning,
} from "./prompt-limit.js";
import { describeHiddenCharacter, firstHiddenCharacter, normalizeInstructionText } from "./visible-text.js";

/** The code a write answers when the text holds a character nobody reading it sees (`visible-text.ts`). */
export const INSTRUCTION_FILE_HIDDEN_CHARACTER = "instruction_file_hidden_character";

// The names live in the leaf `locations.ts`, which the path policy reads without this store.
export { AGENT_INSTRUCTIONS_FILENAME, ALL_AGENTS_FILENAME, HARNESS_AGENTS_FILENAME, PROJECT_AGENTS_FILENAME };

/**
 * Shared write ceiling for an always-loaded instruction file.
 *
 * This is a safety ceiling, not a writing target: every character here is
 * spent on every turn of every agent in scope. It is the prompt limit
 * (`INSTRUCTION_PROMPT_MAX_CHARS`), and a save is measured in characters as
 * the prompt measures it, so an editor never accepts less than a prompt takes
 * and a file that passes this guard is never cut in a prompt. The name and the
 * `maxBytes` field it feeds are kept for the wire; the unit is characters.
 */
export const INSTRUCTION_FILE_MAX_BYTES = INSTRUCTION_PROMPT_MAX_CHARS;

/**
 * `site` is `ALL-AGENTS.md`, `project` a project's `PROJECT-AGENTS.md`, and
 * `harness` the practices every harness agent is handed (`HARNESS-AGENTS.md`,
 * `agents/agent-harness/practices.ts`), which sits beside the site file and
 * resolves the same way. A blank harness file is a deliberate state: the
 * hand-over leaves it out, and saving blank removes it.
 */
export const INSTRUCTION_SCOPES = ["site", "project", "harness"] as const;
export type InstructionScope = (typeof INSTRUCTION_SCOPES)[number];

export type InstructionFileTarget = {
  scope: InstructionScope;
  /** Required for the project scope; ignored for the others. */
  projectId?: string;
};

export type InstructionFileContent = {
  scope: InstructionScope;
  projectId: string | null;
  fileName: string;
  filePath: string;
  exists: boolean;
  content: string;
  bytes: number;
  /** Content hash callers pass back as `expectedRevision` on write. */
  revision: string | null;
  maxBytes: number;
  /** How much of the file a prompt carries (`instructions/prompt-limit.ts`). */
  promptMaxChars: number;
  /**
   * Set when the file on disk is longer than a prompt carries: written around
   * this service, by an agent or a shell. Says what every prompt leaves out.
   */
  promptWarning: string | null;
};

export type WriteInstructionFileInput = InstructionFileTarget & {
  content: string;
  /**
   * The `revision` from the read this edit was based on. `null` asserts the
   * file did not exist. Omit only for a deliberate unconditional replace.
   */
  expectedRevision?: string | null;
};

const writeQueue = new KeyedAsyncQueue();

function assertInstructionScope(value: unknown): InstructionScope {
  if (value === "site" || value === "project" || value === "harness") {
    return value;
  }
  throw new Error("invalid_instruction_scope");
}

function lstatSyncOrNull(filePath: string): fsSync.Stats | null {
  try {
    return fsSync.lstatSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Reject anything that is not a plain regular file: a symlink, hardlink,
 * directory or device at the target would let a write escape its scope root
 * or clobber an unrelated file.
 */
function assertPlainInstructionFile(filePath: string): void {
  const stat = lstatSyncOrNull(filePath);
  if (!stat) {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error("instruction_file_path_escape");
  }
  if (stat.nlink > 1) {
    throw new Error("instruction_file_path_escape");
  }
}

function resolveSiteRoot(): string {
  const stateRootPath = path.resolve(resolveStateDir());
  return fsSync.existsSync(stateRootPath) ? fsSync.realpathSync(stateRootPath) : stateRootPath;
}

/** Exact location of a site-level instruction file, refused when it is a link or shares its inode. */
function resolveSiteInstructionFilePath(fileName: string): string {
  const root = resolveSiteRoot();
  const filePath = path.resolve(root, fileName);
  if (!isPathInside(root, filePath)) {
    throw new Error("instruction_file_path_escape");
  }
  assertPlainInstructionFile(filePath);
  return filePath;
}

/** Exact location of the site-wide instruction file. */
export function resolveAllAgentsFilePath(): string {
  return resolveSiteInstructionFilePath(ALL_AGENTS_FILENAME);
}

/** Exact location of the practices every harness agent is handed, beside the site-wide file. */
export function resolveHarnessAgentsFilePath(): string {
  return resolveSiteInstructionFilePath(HARNESS_AGENTS_FILENAME);
}

/** An instruction file as a reader that may not trust its name gets it. */
export type HeldInstructionRead =
  | { kind: "text"; text: string }
  | { kind: "none" }
  | { kind: "too_large"; bytes: number };

/**
 * Read an instruction file through one handle opened without following a link,
 * refusing a file another name shares and one that is not inside `rootReal`,
 * so a link swapped in after the name was checked is never followed. A file
 * over `maxBytes` is not read at all: the caller leaves it out and says so,
 * rather than paste a part of it (security review of lane H, L8).
 */
export async function readInstructionFileHeld(
  rootReal: string,
  filePath: string,
  maxBytes: number,
): Promise<HeldInstructionRead> {
  let held: ReturnType<typeof openContainedFileSync>;
  try {
    held = openContainedFileSync(rootReal, filePath, { noFollow: true, rejectHardlinks: true });
  } catch {
    return { kind: "none" };
  }
  try {
    if (held.stat.size > maxBytes) {
      return { kind: "too_large", bytes: held.stat.size };
    }
    return { kind: "text", text: (await readDescriptorRange(held.fd, 0, held.stat.size)).toString("utf8") };
  } finally {
    fsSync.closeSync(held.fd);
  }
}

/** A site, project or practices file, held: inside its own folder as it really is. */
export async function readInstructionFileHeldByPath(filePath: string, maxBytes: number): Promise<HeldInstructionRead> {
  let folder: string;
  try {
    folder = fsSync.realpathSync(path.dirname(filePath));
  } catch {
    return { kind: "none" };
  }
  return await readInstructionFileHeld(folder, path.join(folder, path.basename(filePath)), maxBytes);
}

/**
 * Exact location of one Project's instruction file. Keyed by the immutable
 * project id: `resolveProjectContentRoot` validates the id, checks the project
 * is registered, and rejects containment or symlink escapes.
 */
export function resolveProjectAgentsFilePath(projectIdValue: string): string {
  const projectRoot = resolveProjectContentRoot(projectIdValue);
  const filePath = path.resolve(projectRoot, PROJECT_AGENTS_FILENAME);
  if (!isPathInside(projectRoot, filePath)) {
    throw new Error("instruction_file_path_escape");
  }
  assertPlainInstructionFile(filePath);
  return filePath;
}

export function resolveInstructionFilePath(target: InstructionFileTarget): string {
  const scope = assertInstructionScope(target?.scope);
  if (scope === "site") {
    return resolveAllAgentsFilePath();
  }
  if (scope === "harness") {
    return resolveHarnessAgentsFilePath();
  }
  const projectId = typeof target?.projectId === "string" ? target.projectId.trim() : "";
  if (!projectId) {
    throw new Error("project_id_required");
  }
  return resolveProjectAgentsFilePath(projectId);
}

export function instructionFileName(scope: InstructionScope): string {
  return scope === "site"
    ? ALL_AGENTS_FILENAME
    : scope === "harness"
      ? HARNESS_AGENTS_FILENAME
      : PROJECT_AGENTS_FILENAME;
}

function revisionOf(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 32);
}

/** Normalise to the repository-wide storage contract: UTF-8, LF endings. */
export function normalizeInstructionContent(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("instruction_content_required");
  }
  return normalizeInstructionText(value);
}

/**
 * Content that only carries HTML comments or a title heading adds nothing to a
 * prompt. Callers treat such a file as absent so an empty template costs
 * nothing per turn.
 */
/**
 * The file name a workspace-relative path names when it points at a file in
 * the workspace root, or null for anything deeper.
 */
export function workspaceRootFileName(relativePath: string): string | null {
  const normalized = path.posix.normalize(relativePath.replaceAll("\\", "/")).replace(/^(?:\.\/|\/)+/, "");
  return normalized && !normalized.includes("/") ? normalized : null;
}

/**
 * Whether a workspace-relative path names the workspace's own `AGENTS.md`, the
 * instruction file its agent loads on every turn.
 */
export function isAgentInstructionsPath(relativePath: string): boolean {
  return workspaceRootFileName(relativePath) === AGENT_INSTRUCTIONS_FILENAME;
}

/**
 * Whether an instruction file has anything in it once HTML comments, whitespace
 * and a bare title naming the file itself (`# AGENTS.md`, `# ROLE`, the line the
 * seeded templates start with) are taken out. A heading that says more, such as
 * `# Role: never approve your own PR`, is content and keeps the file (security
 * review of lane H, L9: the title rule used to take any line starting with the
 * file's name).
 */
export function hasMeaningfulInstructionContent(fileName: string, raw: string): boolean {
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, "");
  const baseName = fileName.replace(/\.md$/i, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const withoutTitle = withoutComments.replace(new RegExp(`^#\\s+${baseName}(?:\\.md)?[ \\t]*$`, "mi"), "");
  return withoutTitle.trim().length > 0;
}

export async function readInstructionFile(target: InstructionFileTarget): Promise<InstructionFileContent> {
  const scope = assertInstructionScope(target?.scope);
  const filePath = resolveInstructionFilePath(target);
  const projectId = scope === "project" ? (target.projectId?.trim() ?? null) : null;
  let content = "";
  let exists = false;
  try {
    content = normalizeInstructionContent(await fs.readFile(filePath, "utf8"));
    exists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  return {
    scope,
    projectId,
    fileName: instructionFileName(scope),
    filePath,
    exists,
    content,
    bytes: Buffer.byteLength(content, "utf8"),
    revision: exists ? revisionOf(content) : null,
    maxBytes: INSTRUCTION_FILE_MAX_BYTES,
    promptMaxChars: INSTRUCTION_PROMPT_MAX_CHARS,
    promptWarning: exists ? instructionPromptWarning(instructionFileName(scope), content) : null,
  };
}

/**
 * Refuses an edit of an instruction file that is not UTF-8. The text an editor
 * was given had its unreadable bytes replaced (`readInstructionFile` still
 * shows it, for the prompt and the page), so saving it back would lose them.
 */
export async function assertInstructionFileEditable(target: InstructionFileTarget): Promise<void> {
  const filePath = resolveInstructionFilePath(target);
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  decodeUtf8ForEdit(bytes, path.basename(filePath));
}

export async function writeInstructionFile(input: WriteInstructionFileInput): Promise<InstructionFileContent> {
  const content = normalizeInstructionContent(input?.content);
  // Measured the way the prompt reads the file, in characters, so the editor
  // never refuses what a prompt would carry whole, nor accepts what it would cut.
  const fileName = instructionFileName(assertInstructionScope(input?.scope));
  const refusal = instructionFileSaveRefusal(fileName, content);
  if (refusal) {
    throw new Error(`${INSTRUCTION_FILE_TOO_LARGE}: ${refusal}`);
  }
  // Every write, the operator's page and an approved card alike, holds only text that can be seen (review M1).
  const hidden = firstHiddenCharacter(content);
  if (hidden) {
    throw new Error(
      `${INSTRUCTION_FILE_HIDDEN_CHARACTER}: ${fileName} was not written: ${describeHiddenCharacter(hidden)}.`,
    );
  }
  const filePath = resolveInstructionFilePath(input);
  return await writeQueue.enqueue(filePath, async () => {
    if (input.expectedRevision !== undefined) {
      const current = await readInstructionFile(input);
      if (current.revision !== input.expectedRevision) {
        throw new Error("instruction_file_revision_conflict");
      }
      await assertInstructionFileEditable(input);
    }
    // Re-check immediately before the write: the target may have been replaced
    // by a link since the path was resolved.
    assertPlainInstructionFile(filePath);
    if (content.trim().length === 0) {
      await fs.rm(filePath, { force: true });
      await fs.rmdir(path.dirname(filePath)).catch(() => undefined);
    } else {
      await writeTextAtomic(filePath, content, { mode: 0o600, appendTrailingNewline: true });
    }
    return await readInstructionFile(input);
  });
}

/**
 * Clear a Project's instruction file ahead of a confirmed Project deletion.
 *
 * Only acts when the instruction file is the sole remaining entry in the
 * Project's content root, so the caller's skill-content guard still refuses a
 * Project that holds skills, and no operator content is discarded for a
 * deletion that then fails. Prunes the emptied directory so no orphan is left.
 */
export function prepareProjectInstructionsForDeleteSync(projectIdValue: string): boolean {
  let filePath: string;
  try {
    filePath = resolveProjectAgentsFilePath(projectIdValue);
  } catch {
    return false;
  }
  const projectRoot = path.dirname(filePath);
  let entries: string[];
  try {
    entries = fsSync.readdirSync(projectRoot);
  } catch {
    return false;
  }
  if (entries.length !== 1 || entries[0] !== PROJECT_AGENTS_FILENAME) {
    return false;
  }
  fsSync.rmSync(filePath, { force: true });
  try {
    fsSync.rmdirSync(projectRoot);
  } catch {
    // Raced with another writer; the skill store prunes its own leftovers.
  }
  return true;
}
