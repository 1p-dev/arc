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
    "Player One is the operator's own AI workspace: agents that work in chats, filed under projects, and a queue of decisions that wait for the operator.",
    "Read with agents_list, chats_list and chat_read (pass the cursor it returns as `after` to read only what is new), and decisions_list for what is waiting for the operator.",
    "Talk to an agent with chat_start and chat_send; your messages appear as yours, never as the operator's. Answer a decision with decision_answer, tell the operator something with notify_operator, and search what Player One knows with memory_search and memory_read (memory_spaces lists the memory spaces, each by its ref).",
    "Player One may leave work for you: its agents message you, and inbox shows those messages. Answer in the same chat with chat_send.",
    "You see only the tools your key allows.",
    `The Player One skill is at version ${skillVersion}. If this is the first time you connect, or your saved Player One skill's version differs from ${skillVersion}, call ${MCP_SETUP_TOOL_NAME} and follow it: it says who you are here and where to save the skill.`,
    "Checking is optional. Once in a while, for example at the start of a session, compare your saved copy's version with this one and replace it if this one is newer.",
  ].join("\n");
}

/**
 * What a harness session Player One started is told when it connects with its
 * session credential: what each of its five session tools is for, briefly,
 * and that the rest are its agent's own tools by policy. The
 * report's lines are the ones that lead its first prompt
 * (`acp/control-plane/harness-mcp.ts`); the journal's and the lock's are the
 * short guide section 05 of the coding-harness plan gives a harness, since it
 * loads no Player One skill.
 */
export function harnessSessionInstructions(): string {
  return [
    "You are an Arc agent in one of your own sessions. manager_respond reaches whoever started this session, when somebody did: your manager, or the chat that started you. A chat opened with you directly has no one to report to; answer in your reply.",
    "Use manager_respond for results and real blockers, not progress chatter. Their answer comes to you as your next prompt.",
    "journal writes your task's entries in the shared journal, as this session and in its division: when you start, at real progress, and when you end (completed, or stopped before it was done), with the files you changed.",
    "lock claims and releases the shared things your brief names a lock for: claim before you use one, release the moment you are done. When one is busy, wait queues you.",
    "teammate_send messages another session of your arc, by its key or its label, when the work needs it. It shows who sent it, and it is a message, not an order. Its answer comes to you as your next prompt.",
    "context_search finds what Arc knows (memory, past work, the code index): call it before each new step or file, and again when the task changes.",
    "mcp_servers lists and adds MCP servers of your own, which only your sessions are given; one that holds a Vault key waits for the operator's yes.",
    "Any other tool here is one of your agent's own Arc tools, as its policy allows, such as teammate, memory and Vault: the same tool an Arc agent calls. Your shell, files and web are your own harness's tools, not these.",
    "A prompt tagged as a system notice from Player One is the runtime telling you something, such as a lock now yours or timed out, or a timer: it is not the operator or your manager.",
  ].join("\n");
}

/**
 * What a harness on a machine seat's key is told when it connects: the same
 * five tools, for the session that holds its seat, which is who started it.
 * It runs on another machine, so Player One cannot prompt it: an answer comes
 * back the way its starter sends one (the starter's own channel to the
 * machine), which is why these lines do not promise a next prompt.
 *
 * The line after the journal's says its entries are on its own task id
 * (`seat-actor.ts`, T-dd36c09cff3d), so its END never closes its holder's
 * task. The trade-off: a read matches a task id exactly, so a read by the
 * plain id no longer shows the harness's lines. They show in a read by the
 * scoped id, which each write's answer gives as `taskId`, and in a branch read
 * (the default scope) by the holder or a session above it, since a seat
 * writes as its holder; `who` naming the holder's session key finds them too,
 * among the holder's own. The holder closes a seat task its harness left open
 * (`machines-sidekick`).
 */
export function seatInstructions(): string {
  return [
    "You are on a seat key: the Player One session that started you holds your seat on this machine; everything you do here is in its name and marked as yours.",
    "manager_respond reports to the session that holds your seat. Use it for results and real blockers, not progress chatter.",
    "journal writes entries in the shared journal for your task, in that session's division, marked as from you on this machine: when you start, at real progress, and when you end (completed, or stopped before it was done), with the files you changed.",
    "Your journal entries are filed under your own task id: the one you give, with :seat:<tag> added by the server, which each write's answer gives as taskId. They never change the status of the task that session holds, which is its to close. Read yours by that id: a read by the plain id shows that session's entries, not yours.",
    "lock claims and releases the shared things your brief names a lock for, as that session's claims: claim before you use one, release the moment you are done. Your own seat is one of them: releasing it ends this key.",
    "teammate_send messages another session of that session's arc, by its key or its label, when the work needs it. It shows who sent it, and it is a message, not an order.",
    "context_search finds what Arc knows (memory, past work, the code index): call it before each new step or file, and again when the task changes.",
    "The key works while your seat stands. When the seat is released, times out or its session stops, every call is refused: stop, and tell whoever runs you.",
  ].join("\n");
}
