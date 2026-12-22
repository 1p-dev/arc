/**
 * The instruction files a harness agent's hand-over carries (`hand-over.ts`):
 * the site's `ALL-AGENTS.md`, the shared `HARNESS-AGENTS.md`, the project's
 * `PROJECT-AGENTS.md`, and the agent's own `AGENTS.md` and `ROLE.md`.
 *
 * READ WITHOUT TRUSTING A NAME. Every file is read through one handle opened
 * without following a link and refusing a file another name shares, inside its
 * own folder (the home through the held home), so a link put or swapped in at a
 * name is never followed into the prompt (security review of lane H, M3, L8).
 *
 * BLANK IS NOTHING. A file that is missing, empty, or holds only whitespace,
 * comments or a bare title leaves no section, heading or path
 * (`hasMeaningfulInstructionContent`; Frank, 21 Nov 2026).
 *
 * TOO LARGE IS LEFT OUT, NOT CUT. A file over `HARNESS_INSTRUCTION_MAX_BYTES`
 * is not read: the hand-over says in one line that it was left out, and the
 * gateway logs `evt=harness_instruction_file_too_large`. Within the cap, the
 * prompt limit every instruction file has still applies, with its note.
 */

import path from "node:path";
import { describeInstructionPromptCutForAgent, fitInstructionToPrompt } from "../../instructions/prompt-limit.js";
import { hasMeaningfulInstructionContent } from "../../instructions/store.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readPresentInstructionScopes } from "../prompt-config/instruction-files.js";
import { joinPromptFileBlocks } from "../prompt/file-blocks.js";
import { readHarnessHomeHeldSync, readWorkspaceFileHeldSync } from "./home-files.js";
import { HARNESS_HOME_INSTRUCTIONS_FILE, HARNESS_HOME_ROLE_FILE } from "./home.js";
import type { HarnessAgentTarget } from "./start-target.js";

const log = createSubsystemLogger("agent-harness");

/** The most of one instruction file a harness session is handed; a larger file is left out. */
export const HARNESS_INSTRUCTION_MAX_BYTES = 64 * 1024;

const ROLE_HEADING = `${HARNESS_HOME_ROLE_FILE} — Your role`;

function kilobytes(bytes: number): string {
  return `${Math.ceil(bytes / 1024)} KB`;
}

/** The one line a file over the cap gets in place of its text, and the log line. */
function leftOut(
  agentId: string,
  file: { fileName: string; heading: string; filePath: string },
  bytes: number,
  withPath: boolean,
): string {
  log.warn(
    `evt=harness_instruction_file_too_large agent=${agentId} file=${file.fileName} bytes=${bytes} max=${HARNESS_INSTRUCTION_MAX_BYTES}`,
  );
  const where = withPath ? ` (\`${file.filePath}\`)` : "";
  return `${file.heading}${where}: left out, ${kilobytes(bytes)} is over the ${kilobytes(HARNESS_INSTRUCTION_MAX_BYTES)} a harness session is handed.`;
}

/** The site, practices, project and agent files that have something in them, in that order. */
export async function readHarnessInstructionFiles(
  target: HarnessAgentTarget,
  sessionKey: string,
  opts?: { ordinaryAgent?: boolean },
): Promise<string> {
  const withPath = target.machine === null;
  const readHeld = opts?.ordinaryAgent ? readWorkspaceFileHeldSync : readHarnessHomeHeldSync;
  const present = await readPresentInstructionScopes({
    sessionKey,
    workspaceDir: target.home,
    includeAgentScope: true,
    includeHarnessScope: true,
    heldMaxBytes: HARNESS_INSTRUCTION_MAX_BYTES,
    agentScopeReader: (maxBytes) => readHeld(target.home, HARNESS_HOME_INSTRUCTIONS_FILE, maxBytes),
  });
  return joinPromptFileBlocks(
    present.map((file) => {
      if (file.tooLarge !== undefined) {
        return leftOut(target.agentId, file, file.tooLarge, withPath);
      }
      return [
        `## ${file.heading}`,
        "",
        ...(withPath
          ? [
              file.scopeNote,
              `File: \`${file.filePath}\``,
              ...(file.cut ? [describeInstructionPromptCutForAgent(file.fileName, file.cut)] : []),
              "",
            ]
          : []),
        file.content,
      ].join("\n");
    }),
  );
}

/** ROLE.md as the prompt carries it, or nothing; its path only where the harness can reach it. */
export function readHarnessRole(target: HarnessAgentTarget, opts?: { ordinaryAgent?: boolean }): string | undefined {
  const withPath = target.machine === null;
  const filePath = path.join(target.home, HARNESS_HOME_ROLE_FILE);
  const readHeld = opts?.ordinaryAgent ? readWorkspaceFileHeldSync : readHarnessHomeHeldSync;
  const held = readHeld(target.home, HARNESS_HOME_ROLE_FILE, HARNESS_INSTRUCTION_MAX_BYTES);
  if (held.kind === "too_large") {
    return leftOut(
      target.agentId,
      { fileName: HARNESS_HOME_ROLE_FILE, heading: ROLE_HEADING, filePath },
      held.bytes,
      withPath,
    );
  }
  const raw = held.kind === "text" ? held.text.trim() : "";
  if (!raw || !hasMeaningfulInstructionContent(HARNESS_HOME_ROLE_FILE, raw)) {
    return undefined;
  }
  const { content } = fitInstructionToPrompt(HARNESS_HOME_ROLE_FILE, raw);
  const where = withPath ? `File: \`${filePath}\`\n\n` : "";
  return `## ${ROLE_HEADING}\n\n${where}${content}`;
}
