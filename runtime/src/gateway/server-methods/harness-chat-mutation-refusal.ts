import { isAcpSessionKey } from "../../routing/session-key.js";

/**
 * Fork, rewind and delete message change only Arc's transcript. A coding harness (Claude Code, Codex, Kimi Code,
 * OpenCode, Gemini CLI, Copilot CLI) keeps its own context, so on its chat they would leave what Arc shows and what
 * the harness remembers apart. They are off there for now (operator, 2026-11-23).
 *
 * The key shape is the signal, `agent:<id>:acp:<uuid>`: the one the UI reads (`isAcpHarnessSession`) and `chat.fork`
 * already read. The refusal sits in the service that owns the transcript, so an agent or another client is refused
 * the way the UI is.
 */
export const HARNESS_CHAT_MUTATION_REFUSAL = {
  error: "unsupported_session_kind",
  message:
    "Fork, rewind and delete message are off in coding-harness chats: the harness keeps its own context, so they would change only what Arc shows.",
} as const;

/** The refusal to send for this chat, or null when it is not a harness chat and the mutation may go ahead. */
export function harnessChatMutationRefusal(sessionKey: string): typeof HARNESS_CHAT_MUTATION_REFUSAL | null {
  return isAcpSessionKey(sessionKey) ? HARNESS_CHAT_MUTATION_REFUSAL : null;
}
