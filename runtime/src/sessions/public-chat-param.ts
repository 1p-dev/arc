/**
 * The opt-in that brings public sandboxed agents' chats back to a reader,
 * fenced (`public-chat.ts`, audit item A3): one name and one description on
 * every tool that reads chats. Its own module, with no imports, so the tool
 * schema data module can name it without loading the rule.
 */

export const PUBLIC_CHATS_PARAM = "publicChats";

/** Short: it is paid on every turn the tool is visible. */
export const PUBLIC_CHATS_PARAM_DESCRIPTION =
  "true: also public sandboxed agents' chats (strangers), fenced as untrusted. Only when the operator asks about visitors.";
