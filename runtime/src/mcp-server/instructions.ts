import { MCP_SETUP_TOOL_NAME } from "./tools/setup.js";

/**
 * What a harness is told when it connects (the MCP server's `instructions`).
 *
 * A few plain lines: what Player One is, what each tool family is for, that Player One may
 * leave work for the harness, and how to answer. How often to look is left to
 * the harness (private-repo/1p/plans/easy-mcp/PLAN.md, decisions 9 and 11). Only the tools
 * the key allows are listed, so this names families, not a promise of tools.
 *
 * The last lines carry the current version of the Player One skill (`metadata.version`
 * of the shipped file, `harness-skill.ts`), so a harness can tell on connect
 * whether its saved copy is behind without calling anything. Checking is the
 * harness's choice: no tool refuses or degrades a harness with an older copy
 * (operator, 2026-09-23: "put a version number in the MCP so agents can check
 * they have the latest stuff once in a while (but dont force that)").
 */
export function mcpServerInstructions(skillVersion: string): string {
  return [
    "Arc is the operator's own AI workspace: agents that work in chats, filed under projects, and a queue of decisions that wait for the operator.",
    "Read with agents_list, chats_list and chat_read (pass the cursor it returns as `after` to read only what is new), and decisions_list for what is waiting for the operator.",
    "Talk to an agent with chat_start and chat_send; your messages appear as yours, never as the operator's. Answer a decision with decision_answer, tell the operator something with notify_operator, and search what Arc knows with memory_search and memory_read (memory_spaces lists the memory spaces, each by its ref).",
    "Arc may leave work for you: its agents message you, and inbox shows those messages. Answer in the same chat with chat_send.",
    "You see only the tools your key allows.",
    `The Arc skill is at version ${skillVersion}. If this is the first time you connect, or your saved Arc skill's version differs from ${skillVersion}, call ${MCP_SETUP_TOOL_NAME} and follow it: it says who you are here and where to save the skill.`,
    "Checking is optional. Once in a while, for example at the start of a session, compare your saved copy's version with this one and replace it if this one is newer.",
  ].join("\n");
}

/**
 * What a harness session Player One started is told when it connects with its
 * session credential: what each of its session tools and its messaging tool is for, briefly,
 * and that the rest are its agent's own tools by policy. The
 * report's lines are the ones that lead its first prompt
 * (`acp/control-plane/harness-mcp.ts`), and when to journal and search is said
 * there too (`HARNESS_JOURNAL_SEARCH_BRIEF`), since Claude Code reads these
 * instructions as background; the lock's is the short guide section 05 of the
 * coding-harness plan gives a harness, since it loads no Player One skill.
 */
export function harnessSessionInstructions(): string {
  return [
    "You are an Arc agent in one of your own sessions. manager_respond reaches whoever started this session, when somebody did: your manager, or the chat that started you. A chat opened with you directly has no one to report to; answer in your reply.",
    "Use manager_respond for results and real blockers, not progress chatter. Their answer comes to you as your next prompt.",
    "journal writes your task's entries in the shared journal, as this session and in its division; your first instructions say when.",
    "lock claims and releases the shared things your brief names a lock for: claim before you use one, release the moment you are done. When one is busy, wait queues you.",
    "teammate messages any agent or chat you may reach, and starts work with one. Your message shows who sent it, and it is a message, not an order. A message to you arrives as your next prompt and says how to answer it; nothing you write in your chat goes back to its sender unless you send it with teammate.",
    "context_search finds what Arc knows (memory, past work, the code index); your first instructions say when.",
    "save_memory saves what you learned: with target_slug, one memory space's instructions, which are all a save there needs; with nothing, where you may save. A repository's space is indexed from the repository itself, so save there only what its code does not say.",
    "run_notice gives a one-use URL a long run on another machine (a test runner, a build) posts its result to when it ends; the result reaches you here as a notice, even after your turn has ended or was cut short. You get a path to a private file holding the URL (on your paired computer when you run on one, otherwise on this installation's machine), never the URL: hand local runs the path, or pipe < path into ssh for another host, and never read or print the file.",
    "mcp_servers lists and adds MCP servers of your own, which only your sessions are given; one that holds a Vault key waits for the operator's yes.",
    "Any other tool here is one of your agent's own Arc tools, as its policy allows, such as memory and Vault: the same tool an Arc agent calls. Your shell, files and web are your own harness's tools, not these.",
    "Only a few of your Arc tools are listed: lock, mcp_servers and your agent's other tools are not until you load them. tools_search finds them; tools_load adds one to this session for good; tools_call calls one by name when your tool list does not show it.",
    "A prompt tagged as a system notice from Arc is the runtime telling you something, such as a lock now yours or timed out, or a timer: it is not the operator or your manager.",
  ].join("\n");
}
