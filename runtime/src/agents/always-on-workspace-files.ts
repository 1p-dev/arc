import { loadConfig } from "../config/config.js";
import {
  INSTRUCTION_FILE_TOO_LARGE,
  instructionFileSaveRefusal,
  instructionPromptWarning,
} from "../instructions/prompt-limit.js";
import { AGENT_INSTRUCTIONS_FILENAME, workspaceRootFileName } from "../instructions/store.js";
import { resolveBootstrapMaxChars } from "./pi-embedded-helpers/bootstrap.js";
import { PlatformRefusalError } from "./tools/tool-refusal.js";
import {
  DEFAULT_BOOTSTRAP_FILENAME,
  DEFAULT_MEMORY_ALT_FILENAME,
  DEFAULT_MEMORY_FILENAME,
  DEFAULT_ROLE_FILENAME,
  DEFAULT_SENTRY_FILENAME,
} from "./workspace.js";

/**
 * The workspace-root files the startup-file path loads into every prompt
 * (`loadWorkspaceBootstrapFiles`), apart from `AGENTS.md`, which the
 * instruction hierarchy owns for most agents.
 */
const STARTUP_FILE_NAMES: ReadonlySet<string> = new Set([
  DEFAULT_ROLE_FILENAME,
  DEFAULT_SENTRY_FILENAME,
  DEFAULT_BOOTSTRAP_FILENAME,
  DEFAULT_MEMORY_FILENAME,
  DEFAULT_MEMORY_ALT_FILENAME,
]);

/**
 * The warning a read of an always-on workspace file carries when the file is
 * longer than a prompt carries, or null (#859, #865). A save over the limit is
 * refused instead (`workspaceFileSaveRefusal`), so this reaches the operator
 * only for a file already over it on disk. `AGENTS.md` is measured against the
 * instruction limit; the startup files (ROLE.md and the rest) against the
 * configured per-file startup limit (`agents.defaults.bootstrapMaxChars`).
 */
export function workspaceFilePromptWarning(relativePath: string, content: () => string): string | null {
  const fileName = workspaceRootFileName(relativePath);
  if (fileName === AGENT_INSTRUCTIONS_FILENAME) {
    return instructionPromptWarning(fileName, content());
  }
  if (!fileName || !STARTUP_FILE_NAMES.has(fileName)) {
    return null;
  }
  return instructionPromptWarning(fileName, content(), resolveBootstrapMaxChars(loadConfig()));
}

/**
 * The always-on file a workspace-relative path names (the workspace's own
 * AGENTS.md, or a startup file at its root), or null.
 */
export function alwaysOnWorkspaceFileName(relativePath: string): string | null {
  const fileName = workspaceRootFileName(relativePath);
  return fileName && (fileName === AGENT_INSTRUCTIONS_FILENAME || STARTUP_FILE_NAMES.has(fileName)) ? fileName : null;
}

/**
 * Why a save of this workspace file is refused, or null (operator decision of
 * 2026-09-25): an always-on file over the instruction limit is not written, so
 * the agent or the operator who saved it reads what to cut and does. Measured
 * against the instruction limit, which is also the default startup-file cap;
 * a file already over it on disk keeps working, cut visibly, until its next
 * save.
 */
export function workspaceFileSaveRefusal(relativePath: string, content: () => string): string | null {
  const fileName = alwaysOnWorkspaceFileName(relativePath);
  return fileName ? instructionFileSaveRefusal(fileName, content()) : null;
}

/** The refusal an agent's own write or edit of an always-on file throws. */
export class InstructionFileTooLargeError extends PlatformRefusalError {
  readonly code = INSTRUCTION_FILE_TOO_LARGE;

  constructor(message: string) {
    super(message);
    this.name = "InstructionFileTooLargeError";
  }
}

/** Throws the refusal when a save of this workspace file would be over the limit. */
export function assertWorkspaceFileSaveFits(relativePath: string, content: () => string): void {
  const refusal = workspaceFileSaveRefusal(relativePath, content);
  if (refusal) {
    throw new InstructionFileTooLargeError(refusal);
  }
}
