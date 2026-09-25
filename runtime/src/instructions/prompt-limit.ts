import { createSubsystemLogger } from "../logging/subsystem.js";

/**
 * How much of an always-on instruction file (`ALL-AGENTS.md`,
 * `PROJECT-AGENTS.md`, an agent's `AGENTS.md`) reaches the prompt, and what is
 * left out when a file is longer. The one owner of that limit: the prompt
 * builder cuts by it, every save path refuses by it, reads of a file already
 * over it warn by it, and the UI reads it from
 * `instructions.limits` (#859).
 *
 * The limit is a context-cost ceiling, not a writing target. At roughly four
 * characters a token, 25,000 characters is about 6,250 tokens on every turn of
 * every agent in the file's scope, and the three scopes stack: a site file, a
 * project file and an agent file at the limit put about 18,750 tokens in front
 * of each turn before any other bootstrap file, memory or tool schema. The
 * operator raised it from 20,000 on 2026-09-25 (#859 follow-up), after files of
 * about 20,000 characters were being cut on two installations.
 *
 * Everything that must agree with it derives from it: the per-file startup-file
 * cap (`DEFAULT_BOOTSTRAP_MAX_CHARS`, so a sandboxed agent's AGENTS.md and
 * ROLE.md are cut where the hierarchy's files are) and the service write
 * ceiling (`INSTRUCTION_FILE_MAX_BYTES`; a string never has more UTF-16
 * characters than UTF-8 bytes, so a file the service accepts always fits here).
 * Only files written around the service (an agent's own edits, a shell, the
 * agent page's workspace save) can exceed it.
 */
export const INSTRUCTION_PROMPT_MAX_CHARS = 25_000;

const log = createSubsystemLogger("instructions");

/**
 * The end of a file often holds its most recent rules, so a cut keeps the last
 * fifth of the budget from the end and spends the rest on the start.
 */
const TAIL_SHARE = 0.2;

export type InstructionPromptCut = {
  /** Characters in the file as the prompt reads it (trimmed). */
  chars: number;
  maxChars: number;
  keptHeadChars: number;
  keptTailChars: number;
  /** One-based character positions of the part left out, inclusive. */
  cutFromChar: number;
  cutToChar: number;
  cutChars: number;
};

/** What a prompt would leave out of this content, or null when all of it fits. */
export function measureInstructionPromptCut(
  content: string,
  maxChars = INSTRUCTION_PROMPT_MAX_CHARS,
): InstructionPromptCut | null {
  const chars = content.length;
  if (chars <= maxChars) {
    return null;
  }
  const keptTailChars = Math.floor(maxChars * TAIL_SHARE);
  const keptHeadChars = maxChars - keptTailChars;
  return {
    chars,
    maxChars,
    keptHeadChars,
    keptTailChars,
    cutFromChar: keptHeadChars + 1,
    cutToChar: chars - keptTailChars,
    cutChars: chars - maxChars,
  };
}

const formatCount = (value: number) => value.toLocaleString("en-GB");

/**
 * The sentence the operator and the agent read about a cut file: its size, the
 * limit, and exactly which characters every prompt leaves out.
 */
export function describeInstructionPromptCut(fileName: string, cut: InstructionPromptCut): string {
  return (
    `${fileName} is ${formatCount(cut.chars)} characters, over the ${formatCount(cut.maxChars)}-character limit ` +
    `for always-on instructions, so characters ${formatCount(cut.cutFromChar)} to ${formatCount(cut.cutToChar)} ` +
    `(${formatCount(cut.cutChars)} characters) are left out of every prompt until it is shortened.`
  );
}

/**
 * The line the agent reads above a cut file, so it knows before the text that
 * the file is not whole and where the gap is.
 */
export function describeInstructionPromptCutForAgent(fileName: string, cut: InstructionPromptCut): string {
  return (
    `Shown cut: ${describeInstructionPromptCut(fileName, cut)} The cut is marked in the text below; ` +
    "read the file when you need the part left out."
  );
}

/**
 * The content as the prompt carries it: whole, or its start and end with a
 * marker where the cut is. `maxChars` is the startup-file path's configurable
 * per-file limit (`agents.defaults.bootstrapMaxChars`); the instruction
 * hierarchy always uses the default.
 */
export function fitInstructionToPrompt(
  fileName: string,
  content: string,
  maxChars = INSTRUCTION_PROMPT_MAX_CHARS,
): { content: string; cut: InstructionPromptCut | null } {
  const cut = measureInstructionPromptCut(content, maxChars);
  if (!cut) {
    return { content, cut: null };
  }
  const marker =
    `\n\n…[${formatCount(cut.cutChars)} characters of ${fileName} left out here ` +
    `(characters ${formatCount(cut.cutFromChar)} to ${formatCount(cut.cutToChar)}): the file is over the ` +
    `${formatCount(cut.maxChars)}-character limit]…\n\n`;
  return {
    content: `${content.slice(0, cut.keptHeadChars)}${marker}${cut.keptTailChars > 0 ? content.slice(-cut.keptTailChars) : ""}`,
    cut,
  };
}

/**
 * The code every save of an always-on file over the limit is refused with:
 * the instructions service, the agent page, the workspace upload and an
 * agent's own edits (#859 follow-up, operator decision of 2026-09-25).
 */
export const INSTRUCTION_FILE_TOO_LARGE = "instruction_file_too_large";

/**
 * The refusal an agent or the operator reads: the size, the limit, how much to
 * cut and where the detail can go, so an agent can fix the file itself.
 */
export function describeInstructionFileTooLarge(fileName: string, chars: number, maxChars: number): string {
  return (
    `${fileName} is ${formatCount(chars)} characters; the limit is ${formatCount(maxChars)}. ` +
    `Shorten it by ${formatCount(chars - maxChars)} characters (move detail into a skill or a referenced file) ` +
    "and save again."
  );
}

/**
 * Why this content cannot be saved as an always-on file, measured the way the
 * prompt reads it (trimmed), or null when it fits.
 */
export function instructionFileSaveRefusal(
  fileName: string,
  content: string,
  maxChars = INSTRUCTION_PROMPT_MAX_CHARS,
): string | null {
  const chars = content.trim().length;
  return chars > maxChars ? describeInstructionFileTooLarge(fileName, chars, maxChars) : null;
}

/**
 * The warning a save or a listing gives for an always-on instruction file,
 * measured the way the prompt measures it (trimmed), or null when it fits.
 */
export function instructionPromptWarning(
  fileName: string,
  content: string,
  maxChars = INSTRUCTION_PROMPT_MAX_CHARS,
): string | null {
  const cut = measureInstructionPromptCut(content.trim(), maxChars);
  return cut ? describeInstructionPromptCut(fileName, cut) : null;
}

// One line per file size: the prompt is rebuilt every turn, and the same cut
// file would otherwise log on each of them.
const loggedCuts = new Set<string>();

/** The gateway-log record of a cut file, written once per file and size (#859, #865). */
export function logInstructionPromptCut(filePath: string, fileName: string, cut: InstructionPromptCut): void {
  const key = `${filePath}\u0000${cut.chars}\u0000${cut.maxChars}`;
  if (loggedCuts.has(key)) {
    return;
  }
  loggedCuts.add(key);
  log.warn(
    `evt=instructions.cut file="${filePath}" chars=${cut.chars} limit=${cut.maxChars} ` +
      `cutFrom=${cut.cutFromChar} cutTo=${cut.cutToChar} ${describeInstructionPromptCut(fileName, cut)}`,
  );
}
