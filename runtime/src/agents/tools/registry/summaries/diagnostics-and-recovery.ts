/**
 * Judge-facing summaries: reading what happened (sessions, jobs, logs, context
 * use), the operator-facing session recovery and model cache repair tools, the
 * coding-harness setup pair, and the small conversation tools (todo, digest).
 * See `jobs-and-agents.ts` for what a summary is for and how long it may be.
 */

export const DIAGNOSTIC_AND_RECOVERY_SUMMARIES: Readonly<Record<string, string>> = {
  // ── Reading what happened ─────────────────────────────────────────────
  debug_job_trace:
    "Traces a job's run across all agent sessions with token use and how the sessions relate, giving transcript paths for debug_session_read. For diagnosing why a job went wrong or cost so much.",
  debug_session_list:
    "Lists sessions filtered by agent, label or how recent, so you can find one to inspect. The start of a debugging trail that continues with debug_session_read.",
  debug_session_read:
    "Reads messages from a session transcript by session key or transcript path, including deleted sessions. For debugging what an agent actually did; oc_sessions_history is the bounded first look.",
  chat_info:
    "Identifies the current chat: session key and id, title, project, pin and archive state, channel, counts and transcript size. For bug reports or pointing someone to this chat; whoami gives the model and account.",
  tool_result_unmask:
    "Returns a tool result in full after Arc masked a stored secret in it as [masked]. Takes the masked result's toolCallId and a short reason; each unmask is logged and noted in the chat.",
  env_info:
    "Internal alias target returning fixed instance facts: public URL, instance id and plan, build version. Not loadable by agents directly; never returns secrets.",
  logs_query:
    "Queries the runtime and plugin logs shown on the System Logs page, filtered by time, level, component, job, run or task. For finding what the gateway logged around a failure; reads are bounded and page back with until.",
  session_digest:
    "Turns a session transcript into clean markdown without tool calls or system prompts, up to a size cap; self digests the current chat. Built to hand session context to Engram.",
  todo: "Views or replaces the TODO list for the current conversation. Use it for multi-step work and when the user adds tasks mid-turn; the list survives compaction. Items have a status and an optional detail.",
  cli_mirror:
    "Runs a workspace command, tails a file, or both, mirroring the output live into the session and UI console, and returns the output and exit code. For long builds you want watched; exec runs a plain command.",
  oc_context_usage:
    "Shows how full this session's context window is: the current prompt and window plus provider token use since the last reply and compaction. Throttled to once a minute; no parameters.",
  oc_active_runs:
    "Read-only: lists the agent runs the gateway thinks are in flight, with age and gateway instance id. For diagnosing a hung chat, or whether a restart abandoned a run.",
  oc_subagent_runs:
    "Read-only: lists the subagent run registry, flagging runs that never ended and may stall a finalizer, such as a cron job timing out on stale descendants. Part of the heal flow.",

  // ── Session recovery (operator-facing) ────────────────────────────────
  oc_session_index_repair:
    "Reconciles the chat catalogue with the runtime session store for rows with an empty session id; a dry run by default, it writes only with apply true. The first step for catalogue drift.",
  oc_sessions_find_reset_stubs:
    "Read-only: finds chats that open blank because a reset replaced the real transcript with an empty stub, and proposes oc_sessions_restore_from_archive fixes. For a chat that went empty after a model switch.",
  oc_sessions_restore_from_archive:
    "Restores a chat whose transcript was archived to a .reset or .deleted file, renaming it into place and adopting it. Take proposals from oc_sessions_find_reset_stubs; trashed chats use oc_sessions_restore_from_trash.",
  oc_sessions_repoint:
    "Recovery tool: points a chat session at a different transcript file and clears the binding cache. For legacy sessionFile drift, or restoring a chat after renaming an archive into place.",
  oc_sessions_adopt:
    "Recreates the session store entry for a chat whose transcript exists on disk but whose entry was lost or marked deleted: the broken chat URL case. For many at once use oc_sessions_batch.",
  oc_sessions_batch:
    "Runs up to 100 reviewed repoint, adopt or delete operations in one call, continuing past failures. Start catalogue drift work with an oc_session_index_repair dry run.",
  oc_sessions_recover_all:
    "Applies a reviewed legacy recovery action list of up to 5000 actions in chunks (repoint, adopt, delete). Not for current catalogue drift, which starts with an oc_session_index_repair dry run.",
  oc_sessions_delete:
    "Moves a chat and its child chats to Trash (reversible), or permanently deletes them when the operator explicitly asks. Never edit sessions.db by hand. Undo a trashing with oc_sessions_restore_from_trash.",
  oc_sessions_restore_from_trash:
    "Restores a chat and all its linked child chats from the global Trash, verifying each before clearing the Trash record. The undo for oc_sessions_delete in its default mode.",
  trash:
    "Main and owner only: the Trash page for an agent. Lists deleted chats per project or all, restores chats by exact key, and empties a selection, a project or all of it after the operator's yes on a card naming the count.",
  oc_sessions_reload:
    "Clears the in-process cache that maps transcript paths to session keys and returns its new shape. For a chat reading the wrong transcript after a manual store edit; SIGUSR1 does not do this.",
  oc_sessions_cache_status:
    "Read-only view of the session binding cache: size, hits, misses, evictions and hit rate. For spotting a cache that is churning or full while diagnosing wrong-transcript chats.",

  // ── Model cache repair and coding-harness setup ───────────────────────
  oc_flush_model_caches:
    "Drops the gateway's in-process model, provider, auth and pricing caches so they reload from disk without a restart. For a retired model still in the picker or a refreshed token not taking effect.",
  harness_setup:
    "Readies a coding harness on Arc's own ACP client (turns ACP on, prepares its sign-in, installs its CLI where its sessions need it) and answers whether a harness agent on it works now: each check, who fixes what is missing, the ways it can run, and the next step. Needs no restart.",
  oc_acp_test:
    "Runs one bounded turn against a coding harness (Claude Code, Codex, ...) on Arc's own ACP client and reports whether it works, surfacing the real error. Use after harness_setup or when a harness session fails.",
};
