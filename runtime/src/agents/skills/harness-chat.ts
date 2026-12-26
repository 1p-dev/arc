/**
 * Whether a chat runs on a coding harness, for the skill tools.
 *
 * A harness builds its own prompt and keeps its own window: Arc's system
 * prompt, with the agent's always-on skills and the session's pinned ones, is
 * never sent to it, and it compacts without Arc's compaction count moving. So
 * what Arc knows an Arc chat to hold says nothing of a harness chat, and
 * `skills_load` gives it the text it asks for. Which skills the agent may load
 * is decided elsewhere (`resolution.ts`), the same for both, less the few
 * written for Arc's own prompt (`ARC_PROMPT_ONLY_SKILLS`).
 */
import { isHarnessSessionRow, readAcpSessionEntry } from "../../acp/runtime/session-meta.js";

/**
 * Skills whose text is about a chat on Arc's own prompt: which tools it starts
 * with, how its keys reach a command, its pins and its notices. A harness has
 * its own of each, so its chats are neither offered these nor given them,
 * whatever the agent's always-on list says.
 */
const ARC_PROMPT_ONLY_SKILLS: ReadonlySet<string> = new Set([
  "nano-misc",
  "nano-agent-security",
  "nano-tool-list",
  "nano-pins",
  "nano-context-notices",
]);

const NONE: ReadonlySet<string> = new Set();

/** The skills this chat is not given because of the kind of chat it is. */
export function skillsNotForChat(sessionKey: string | undefined): ReadonlySet<string> {
  return isHarnessChat(sessionKey) ? ARC_PROMPT_ONLY_SKILLS : NONE;
}

/** A row that cannot be read is taken for an Arc chat, whose prompt holds the skills. */
export function isHarnessChat(sessionKey: string | undefined): boolean {
  if (!sessionKey) {
    return false;
  }
  // The key alone settles an ACP chat, whether or not its row can be read.
  if (isHarnessSessionRow(sessionKey, undefined)) {
    return true;
  }
  try {
    return isHarnessSessionRow(sessionKey, readAcpSessionEntry({ sessionKey }));
  } catch {
    return false;
  }
}
