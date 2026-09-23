/**
 * What a harness is told when it connects (the MCP server's `instructions`).
 *
 * A few plain lines: what Easy is, what each tool family is for, that Easy may
 * leave work for the harness, and how to answer. How often to look is left to
 * the harness (planning/easy-mcp/README.md, decisions 9 and 11). Only the tools
 * the key allows are listed, so this names families, not a promise of tools.
 */
export const MCP_SERVER_INSTRUCTIONS = [
  "Easy is the operator's own AI workspace: agents that work in chats, filed under projects, and a queue of decisions that wait for the operator.",
  "Read with agents_list, chats_list and chat_read (pass the cursor it returns as `after` to read only what is new), and decisions_list for what is waiting for the operator.",
  "Talk to an agent with chat_start and chat_send; your messages appear as yours, never as the operator's. Answer a decision with decision_answer, tell the operator something with notify_operator, and search what Easy knows with memory_search and memory_read.",
  "Easy may leave work for you: its agents message you, and inbox shows those messages. Answer in the same chat with chat_send.",
  "You see only the tools your key allows.",
].join("\n");
