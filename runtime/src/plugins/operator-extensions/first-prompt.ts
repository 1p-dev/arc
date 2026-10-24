/**
 * The host's rules at the head of a session's first prompt, for agents whose
 * system prompt Player One does not write: a CLI backend that takes no system
 * prompt (codex-cli) and the ACP coding harnesses, which run their own agent
 * loop. The agent keeps its first prompt in its own history, so a resumed
 * session already has the rules and is never sent them again.
 *
 * The rules are a fixed frame, the install-neutral guard (`nano-guard`, the
 * same bytes every embedded agent gets in its system prompt) and the operator
 * extensions' prompt text. The guard is read from the bundled skill data, which
 * ships in the image and which the tenant cannot write. Nothing volatile
 * appears: the block is byte-identical for every session on an install and
 * leads the message, so a provider's prompt cache can share it across sessions.
 */

import fs from "node:fs";
import path from "node:path";
import {
  joinPromptFileBlocks,
  PROMPT_FILE_SEPARATOR,
  renderPromptFileBlock,
  stripFrontmatter,
} from "../../agents/prompt/file-blocks.js";
import { resolveBundledSkillsDir } from "../../agents/skills/bundled-dir.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { OperatorExtension } from "./load.js";
import { renderOperatorPromptBlocks } from "./prompt-section.js";

/**
 * Introduces the rules, so the agent reads them as standing instructions and
 * not as the task. A harness cannot load Player One skills or call its tools,
 * so a rule that names one falls back to its stop and a question.
 */
export const HOST_RULES_FRAME =
  "These are the host's rules. They apply to everything you do in this session, and your task follows them. Where a rule says to load a skill or use a tool you do not have, apply the stop it describes and ask the user.";

const GUARD_SKILL = "nano-guard";

let guardBlock: string | undefined;

/** The guard as a file block, read once. Empty, with one warning, when the bundled copy is missing. */
function readGuardBlock(): string {
  if (guardBlock !== undefined) {
    return guardBlock;
  }
  const skillsDir = resolveBundledSkillsDir();
  let body = "";
  if (skillsDir) {
    try {
      body = stripFrontmatter(
        fs.readFileSync(path.join(skillsDir, "..", "skill-data", GUARD_SKILL, "SKILL.md"), "utf8"),
      );
    } catch {
      body = "";
    }
  }
  if (!body) {
    createSubsystemLogger("plugins/operator-extensions").warn(
      `evt=host-rules-guard-missing skill=${GUARD_SKILL}: coding harness sessions get the operator text only`,
    );
  }
  guardBlock = body ? renderPromptFileBlock(`${GUARD_SKILL}/SKILL.md`, body) : "";
  return guardBlock;
}

/** Test seam: read the guard again on the next call. */
export function resetHostRulesForTest(): void {
  guardBlock = undefined;
}

function renderHostRules(packages: readonly OperatorExtension[]): string {
  return joinPromptFileBlocks([readGuardBlock(), renderOperatorPromptBlocks(packages)]);
}

/** True when there are rules to send: the guard, or a package with prompt text. */
export function hasHostRules(packages: readonly OperatorExtension[]): boolean {
  return renderHostRules(packages).length > 0;
}

/**
 * The prompt led by the frame, the guard, the operator text and a divider.
 * With no rules at all it is the prompt itself, unchanged.
 */
export function prependHostRules(prompt: string, packages: readonly OperatorExtension[]): string {
  const rules = renderHostRules(packages);
  if (!rules) {
    return prompt;
  }
  return `${HOST_RULES_FRAME}\n\n${rules}\n\n${PROMPT_FILE_SEPARATOR}\n\n${prompt}`;
}
