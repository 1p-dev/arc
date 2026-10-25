/**
 * The host's rules at the head of a session's first prompt, for agents whose
 * system prompt Player One does not write: a CLI backend that takes no system
 * prompt (codex-cli) and the ACP coding harnesses, which run their own agent
 * loop. The agent keeps its first prompt in its own history, so a resumed
 * session already has the rules and is never sent them again.
 *
 * The rules are a fixed frame and the host rules (host-rules.ts): the
 * install-neutral guard (`nano-guard`), then each operator package's added
 * skills, each read from the packages first and then from the bundle, so a
 * package's replacement is what the harness gets and the tenant cannot shadow
 * any of them. They are the same bytes every embedded agent gets in its
 * system prompt. Nothing volatile appears: the block is byte-identical for
 * every session on an install and leads the message, so a provider's prompt
 * cache can share it across sessions.
 */

import { PROMPT_FILE_SEPARATOR } from "../../agents/prompt/file-blocks.js";
import { renderHostRuleBlocks } from "./host-rules.js";
import type { OperatorExtension } from "./load.js";

/**
 * Introduces the rules, so the agent reads them as standing instructions and
 * not as the task. A harness cannot load Player One skills or call its tools,
 * so a rule that names one falls back to its stop and a question.
 */
export const HOST_RULES_FRAME =
  "These are the host's rules. They apply to everything you do in this session, and your task follows them. Where a rule says to load a skill or use a tool you do not have, apply the stop it describes and ask the user.";

/** True when there are rules to send: some host rule could be read. */
export function hasHostRules(packages: readonly OperatorExtension[]): boolean {
  return renderHostRuleBlocks(packages).length > 0;
}

/**
 * The prompt led by the frame, the host rules and a divider. With no rules at
 * all it is the prompt itself, unchanged.
 */
export function prependHostRules(prompt: string, packages: readonly OperatorExtension[]): string {
  const rules = renderHostRuleBlocks(packages);
  if (!rules) {
    return prompt;
  }
  return `${HOST_RULES_FRAME}\n\n${rules}\n\n${PROMPT_FILE_SEPARATOR}\n\n${prompt}`;
}
