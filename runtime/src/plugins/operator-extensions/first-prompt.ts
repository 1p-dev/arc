/**
 * The operator extensions' prompt text at the head of a session's first
 * prompt, for agents whose system prompt Player One does not write: a CLI
 * backend that takes no system prompt (codex-cli) and the ACP coding
 * harnesses, which run their own agent loop. The agent keeps its first prompt
 * in its own history, so a resumed session already has the text and is never
 * sent it again.
 *
 * The frame and the blocks carry no path, version or anything else volatile:
 * they are byte-identical for every session on an install and lead the
 * message, so a provider's prompt cache can share them across sessions.
 */

import { PROMPT_FILE_SEPARATOR } from "../../agents/prompt/file-blocks.js";
import type { OperatorExtension } from "./load.js";
import { renderOperatorPromptBlocks } from "./prompt-section.js";

/** Introduces the operator text, so the agent reads it as standing instructions and not as the task. */
export const OPERATOR_FIRST_PROMPT_FRAME =
  "The operator of this installation set the standing instructions below. They apply to everything you do in this session. Your task follows them.";

/** True when at least one package carries prompt text. */
export function hasOperatorPrompt(packages: readonly OperatorExtension[]): boolean {
  return renderOperatorPromptBlocks(packages).length > 0;
}

/**
 * The prompt led by the frame, the operator text and a divider. With no
 * package prompt text it is the prompt itself, unchanged.
 */
export function prependOperatorPrompt(prompt: string, packages: readonly OperatorExtension[]): string {
  const blocks = renderOperatorPromptBlocks(packages);
  if (!blocks) {
    return prompt;
  }
  return `${OPERATOR_FIRST_PROMPT_FRAME}\n\n${blocks}\n\n${PROMPT_FILE_SEPARATOR}\n\n${prompt}`;
}
