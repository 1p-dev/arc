/**
 * Per-role tool access lists.
 *
 * Each export here is the `alsoAllow` array for one Player One agent group
 * (main / coordinator / worker / support), composed from the granular
 * category constants in `agent-tool-groups.ts`. The group templates in
 * `agent-groups.ts` reference these lists.
 *
 * Kept separate from `agent-groups.ts` so the "what tools each role gets"
 * data is one file and the "how a group template resolves into a Player One
 * tool config" logic is the other. Editing what role X can call should
 * never need to touch the resolver.
 */

import {
  TOOLS_COMMUNICATION,
  TOOLS_WORKSPACE_USE,
  TOOLS_WORKSPACE_MANAGE,
  TOOLS_WORKSPACE_CLOUD,
  TOOLS_SEARCH,
  TOOLS_WORKER_TASK,
  TOOLS_JOB_CREATOR,
  TOOLS_ORCHESTRATION,
  TOOLS_COORDINATOR_ONLY,
  TOOLS_MANAGEMENT,
  TOOLS_MEMORY_SYSTEMS,
  TOOLS_PROVISIONING,
  TOOLS_SESSIONS,
  TOOLS_ACP_HARNESS,
  TOOLS_TIER_MANAGEMENT,
  TOOLS_FLOW_TRIGGERS,
  TOOLS_FLOWDOWN_AUTHORING,
  TOOLS_FLOW_ADMIN,
  TOOLS_FLOW_RUN_INSPECT,
  TOOLS_DEBUG_OPS,
  TOOLS_SANDBOX_ADMIN,
  TOOLS_DYNAMIC_AUTHORING,
  TOOLS_CHANNEL_ADMIN,
  TOOLS_UI_PANEL,
  TOOLS_OC_SESSION_INSPECT,
  TOOLS_OC_MEDIA,
  TOOLS_OC_CRON,
  TOOLS_OC_WEBHOOK,
  TOOLS_OC_TTS,
  TOOLS_OC_GATEWAY_OPS,
  TOOLS_MODELS_ROUTING,
  TOOLS_ANY_ACTIVE,
  TOOLS_EXEC_RECOVERY,
  TOOLS_SESSION_RECOVERY,
} from "./agent-tool-groups.js";
import { TEAMMATE_SEND_TOOL_NAME } from "./teammate-tools.js";

/**
 * Flow Runtime v4 surface for every non-sandbox active agent. The
 * mediator-LLM verbs (complete_ask / fail_ask / touch / extend) are
 * gone — ask completion is owned by the dispatcher matching real
 * inbound channel messages (see private-repo/1p/plans/flowdown-v5/ § 3c).
 * What stays is the contacts surface + the read/start side of flow
 * runs + the flow_build registration.
 */
export const RUNTIME_V4_TOOLS = [
  "contacts_manage",
  "contact_lists_manage",
  "flow_describe",
  "flow_runs_start",
  "flow_runs_get",
  "flow_runs_events",
  "flow_runs_tree",
  "flow_build",
];

/** Tools main agents need beyond the `full` profile baseline. */
export const MAIN_EXTRA_TOOLS = [
  // Universal surface for every active role (web/search/serve_file/
  // save_memory/handoff/files_search/oc_agents_list).
  ...TOOLS_ANY_ACTIVE,
  "browser",
  "oc_message",
  // Two-way contact with the operator. Main is the OPERATOR'S OWN agent: when
  // the operator is not in the chat, this is how it reaches them and waits for
  // an answer. It was granted to the coordinator alone (83dacbb) while
  // operator_notify's description, the teammate operator-target refusal and the
  // `operator` toolset all told main to use it, so `tools_load` refused it
  // `unavailable_for_agent` on a live main chat (mai, 2026-09-05). The boundary
  // is main + coordinator, the same one operator_open_chat below draws: a worker
  // escalates through its coordinator, which owns the operator channel for a job.
  "operator_ask",
  // Passes on an answer the operator gave in a channel conversation to the
  // chat that asked. Refused in state for a question not delivered into the
  // calling chat, and the channel conversations are main's.
  "operator_answer",
  // Asks and manages the operator's questions from this chat (ask, list,
  // update, replace, withdraw, answered_here, remind). It goes wherever
  // operator_ask does, and acts in state only on questions this chat asked.
  "questions",
  // Trusted internal agents may invite the operator into a guided chat.
  "operator_open_chat",
  "voice",
  "voice_setup",
  "audio_say",
  ...TOOLS_COMMUNICATION,
  // The send-only form beside teammate (see WORKER_TOOLS).
  TEAMMATE_SEND_TOOL_NAME,
  ...TOOLS_WORKSPACE_USE,
  ...TOOLS_WORKSPACE_MANAGE,
  ...TOOLS_SEARCH,
  ...TOOLS_ORCHESTRATION,
  ...TOOLS_MANAGEMENT,
  ...TOOLS_MEMORY_SYSTEMS,
  ...TOOLS_PROVISIONING,
  ...TOOLS_SESSIONS,
  ...TOOLS_ACP_HARNESS,
  // Debug tools stay on main even though they are worker-adjacent.
  // (debug_session_list/read/job_trace are in TOOLS_ORCHESTRATION
  // above; kept the comment for findability.)
  // Any-active surfaces (also in coordinator + worker below).
  ...TOOLS_TIER_MANAGEMENT,
  ...TOOLS_DEBUG_OPS,
  ...TOOLS_UI_PANEL,
  ...TOOLS_FLOWDOWN_AUTHORING,
  ...TOOLS_FLOW_RUN_INSPECT,
  ...TOOLS_OC_SESSION_INSPECT,
  // Session recovery + repair (repoint/delete/adopt/batch/recover_all/
  // restore/find-reset-stubs/index-repair). Operator-facing: main is the
  // operator's agent. Were previously only reachable via the opt-in
  // temp-session-recovery-74 toolset -> missing from main by default.
  ...TOOLS_SESSION_RECOVERY,
  ...TOOLS_OC_MEDIA,
  // Operator-only surfaces: main is the operator-facing agent.
  // Workspace cloud sync stays main-only: it manages the operator's own
  // cloud accounts and what syncs into workspaces (see the group's comment
  // in agent-tool-groups.ts for the sandbox rationale).
  ...TOOLS_WORKSPACE_CLOUD,
  ...TOOLS_FLOW_TRIGGERS,
  ...TOOLS_FLOW_ADMIN,
  ...TOOLS_SANDBOX_ADMIN,
  ...TOOLS_DYNAMIC_AUTHORING,
  ...TOOLS_CHANNEL_ADMIN,
  ...TOOLS_OC_CRON,
  ...TOOLS_OC_WEBHOOK,
  ...TOOLS_OC_TTS,
  ...TOOLS_OC_GATEWAY_OPS,
  // Provider accounts, routing chains and the model-cache flush: the
  // instance-wide half of the model surface, and main's alone. Reading the
  // catalogue and switching your own session (`models`, `whoami`) are NOT
  // here any more -- they moved to TOOLS_ANY_ACTIVE on 2026-09-09 so every
  // active agent can choose its own model, and main still gets them from
  // there through the spread at the top of this list.
  ...TOOLS_MODELS_ROUTING,
  // Host file + shell built-ins (read/write/edit/apply_patch/exec/process) now
  // come via TOOLS_CODING inside TOOLS_ANY_ACTIVE -- loadable for every active
  // agent, not just main. (apply_patch used to be listed here standalone.)
  // Flow Runtime v4 mediator + management surface.
  ...RUNTIME_V4_TOOLS,
  // First-run finaliser: main calls this at the end of BOOTSTRAP onboarding to
  // record completion, remove BOOTSTRAP.md, set its display identity, and get
  // back its session id (all atomic). Harmless after onboarding (idempotent).
  "onboarding_complete",
];

/** Coordinator composition (matches pre-groups behaviour).
 *  TOOLS_COORDINATOR_ONLY holds the four verbs that NEVER belong on main
 *  or worker: task_spawn_worker, task_approve_plan, task_reject_plan,
 *  job_request_input. Spread here and ONLY here. */
/**
 * WHERE operator_notify COMES FROM, because grepping this file misleads.
 *
 * It is listed below for coordinator and support, and it is NOT in
 * MAIN_EXTRA_TOOLS or WORKER_TOOLS. That absence is not a policy decision about
 * those roles: every ordinary agent keeps operator_notify through the visibility
 * floor in tools/policy/visibility.ts (requiresOperatorNotifyTool), which no
 * allowlist can remove. Reading only these lists tells you the opposite of what
 * an agent actually gets (#339). A SANDBOXED agent is the exception both ways:
 * it is not on the jail floor and the visibility floor skips it (operator
 * ruling, 2026-10-20), so a jailed agent has no route to the operator's push.
 */
export const COORDINATOR_TOOLS = [
  ...TOOLS_ANY_ACTIVE,
  "operator_notify",
  "operator_ask",
  "questions",
  "operator_open_chat",
  "skills_load",
  ...TOOLS_ORCHESTRATION,
  ...TOOLS_COORDINATOR_ONLY,
  ...TOOLS_COMMUNICATION,
  // The send-only form beside teammate (see WORKER_TOOLS).
  TEAMMATE_SEND_TOOL_NAME,
  ...TOOLS_WORKSPACE_USE,
  ...TOOLS_WORKSPACE_MANAGE,
  ...TOOLS_SEARCH,
  ...TOOLS_WORKER_TASK,
  ...TOOLS_SESSIONS,
  ...TOOLS_ACP_HARNESS,
  // Any-active surfaces (also in main + worker).
  ...TOOLS_TIER_MANAGEMENT,
  ...TOOLS_DEBUG_OPS,
  ...TOOLS_UI_PANEL,
  ...TOOLS_FLOWDOWN_AUTHORING,
  ...TOOLS_FLOW_RUN_INSPECT,
  ...TOOLS_OC_SESSION_INSPECT,
  ...TOOLS_OC_MEDIA,
  ...TOOLS_FLOW_ADMIN,
  // Coordinators also see PENDING_FLOW_ASKS and need the mediator surface.
  ...RUNTIME_V4_TOOLS,
];

/** Worker composition (matches pre-groups WORKER_PLUGIN_TOOLS). */
export const WORKER_TOOLS = [
  ...TOOLS_ANY_ACTIVE,
  "browser",
  "oc_message",
  "voice",
  "voice_setup",
  "audio_say",
  "skills_load",
  // Workers can also be Pattern-A mediators (any non-sandboxed agent).
  ...RUNTIME_V4_TOOLS,
  ...TOOLS_WORKER_TASK,
  // A trusted worker can originate a background job from its own chat and
  // handle the caller-side lifecycle. The coordinator still owns execution.
  ...TOOLS_JOB_CREATOR,
  ...TOOLS_COMMUNICATION,
  // The send-only form, every agent's messaging tool by default: a session
  // that starts no others loads it in place of teammate, which stays for one
  // that does (a manager, a chat no session started) and for the full options
  // (team-chat/reply-tool.ts; Frank, 2026-11-11). Main and the coordinator
  // group hold it too, so the tool list every prompt carries is true for them.
  TEAMMATE_SEND_TOOL_NAME,
  ...TOOLS_WORKSPACE_USE,
  ...TOOLS_SEARCH,
  ...TOOLS_SESSIONS,
  ...TOOLS_ACP_HARNESS,
  // Any-active surfaces (also in main + coordinator). FLOWDOWN_AUTHORING
  // is essential for flowdown-compiler (worker-grouped); the other three
  // (TIER_MANAGEMENT, DEBUG_OPS, UI_PANEL) are broadly useful.
  ...TOOLS_TIER_MANAGEMENT,
  ...TOOLS_DEBUG_OPS,
  ...TOOLS_UI_PANEL,
  ...TOOLS_FLOWDOWN_AUTHORING,
  ...TOOLS_OC_SESSION_INSPECT,
  ...TOOLS_OC_MEDIA,
];

/**
 * Support composition -- public-facing / customer-visible agents.
 *
 * Exclusive allowlist: only the tools listed here are reachable. Because
 * the list contains at least one core tool (`read`), Player One treats it
 * as exclusive and implicitly denies everything else (see
 * player-one/src/agents/tool-policy.ts -- the "strippedAllowlist" guard).
 * No explicit deny list is needed.
 *
 * Deliberately narrow: no shell execution, file mutation, agent/job control,
 * internal session/agent lookups, web access or workspace browsing.
 * Non-sandboxed support agents retain only the caller-scoped exec recovery
 * surface and its skill loader; sandbox policy removes all three below.
 */
export const SUPPORT_TOOLS = [
  "read", // Player One built-in file reader
  "summarise_file", // bounded, workspace-jailed summarisation for large readable files
  "timer", // schedules a bounded callback into the caller's current chat only
  "todo", // caller-scoped session metadata only
  "oc_context_usage", // zero-param, caller-session-scoped read only
  "ui_show", // asks the person with a card: a form, a confirmation, a choice
  "operator_notify", // escalate to the operator without revealing internals
  "onboarding_complete",
  "serve_file",
  "team_chat_display", // the operator's own display setting; owner-only, so no customer turn sees it
  "suggestion_record",
  // save_memory is available to every agent except passthrough. Per-system
  // access checks (memory_systems.access_json) still gate WHICH memory
  // systems a sandboxed agent can write into.
  "save_memory",
  ...TOOLS_EXEC_RECOVERY,
];

/**
 * Jail-safe built-in floor for SANDBOXED (jailed, customer-facing) agents.
 *
 * THIS LIST IS AUTHORITATIVE. Write it out in full; never derive it from
 * SUPPORT_TOOLS or any other group.
 *
 * It used to be `SUPPORT_TOOLS` minus a few names, which made the jail opt-out:
 * anything added to SUPPORT_TOOLS for general convenience landed in every
 * customer-facing agent without anyone deciding it should. That is how
 * `serve_file` got in (it could read any host-readable file, and only a
 * six-agent audit on 2026-07-01 caught it), and `todo`, `oc_context_usage`,
 * `summarise_file` and `timer` all arrived the same way over the following
 * three weeks. None of those four turned out to be unsafe, which is the point:
 * nobody checked at the time, because nothing asked them to.
 *
 * The sandbox is meant to hold against an adversarial user on a public channel
 * because there is NO PATH out, not because the model can be trusted to behave.
 * A tool belongs here only if its handler cannot reach anything outside the
 * jail no matter what arguments it is given. If you cannot say that plainly for
 * a new entry, it does not go in.
 *
 * Each entry states why it is jail-safe:
 */
export const SANDBOX_BUILTINS = [
  // Created against the sandbox fs bridge; every path runs through
  // `assertSandboxPath` (workspace-jailed, `..` and symlink escapes blocked).
  // ALSO anchors the exclusive allowlist -- see the "DO NOT rename" note below.
  "read",
  // Same fs bridge: for a sandboxed caller it resolves under the sandbox root
  // and throws `file_path_outside_workspace` otherwise
  // (runtime summarise-file-tool.ts).
  "summarise_file",
  // Caller-scoped session metadata only.
  "todo",
  // Zero-param, reads the caller's own session usage.
  "oc_context_usage",
  // How a jailed agent asks: a card in its own chat (a form, a confirmation,
  // a choice). The handler writes one card row keyed to the caller's own
  // session and returns its id; it takes no filesystem argument. Everything a
  // card can point outside the chat at is gated by the canon before it is
  // stored (`canon/a2ui-chat-catalogue.mjs`): a link opens https:, mailto: or
  // tel: only, a picture loads from https: (never an SVG) or from the instance's
  // own routes, signed per reader when the record is read and never stored.
  // A secret goes through the card vault path, saved under the operator as
  // the capture route always saved it, and the agent gets only a reference it
  // cannot use from the jail (no oc_vault, no exec). On a channel only the
  // operator and the chat's own peer may press, and a peer's press runs as an
  // external user. Withheld from public links (OPEN_TURN_WITHHELD_TOOLS).
  "ui_show",
  // One-way append to the caller's own workspace SUGGESTIONS.md. The jail's
  // record of what it met: the owner reads it, the agent cannot read it back,
  // so nothing written here can steer a later turn -- or a later customer's.
  // "Cannot" as of 2026-09-20 and not before: this entry said "never reads it
  // back" while `read` and `sandbox_search`, two lines below, were anchored to
  // the same workspace and would return the file to anyone who named it. The
  // name is the canon's (canon/agent-write-only-workspace-files.ts) and the
  // enforcement is one wrapper on the fs bridge
  // (agents/sandbox/write-only-files.ts), which is what makes the sentence
  // above a property rather than a hope.
  "suggestion_record",
  // Workspace-scoped filename+content search, through the fs bridge, reading
  // hits via the same guarded readFile as `read`.
  "sandbox_search",
  // Resolves ONLY `<workspace>/skills/`, never the global/role/custom
  // catalogue. Plain `skills_load` stays out.
  "sandbox_skills_load",
  // Host-side KB proxies: Fold search over GRANTED memory systems, and
  // byte-windowed reads of granted files. Every check keys on the caller's own
  // agent id and fails closed; get_file's path resolution is the jail boundary
  // for KB reads (canonicalise + containment, symlink-escape safe).
  "sandbox_memory_search",
  "sandbox_search_get_file",
  // Speaks on the live telephone call registered on the caller's OWN chat, and
  // hangs up when asked. There is no line, number, chat or call to name: the
  // session key is the run's own, so no argument reaches another call, and the
  // provider is posted to through that line's stored recipe with its headers
  // resolved server-side. What comes back is `ok` or the refusal, never the
  // provider's response bytes. A jailed agent that answers the phone has to be
  // able to answer in speech; text alone is silence on a call.
  "call_say",
  // Sends one message to the other side of the chat another Player One instance
  // opened with the caller, and nowhere else: the route is the run's OWN
  // session key, never an argument, and anywhere but such a chat it refuses.
  // The same arm and row as an ordinary agent's `teammate` send to that key
  // (operator, 2026-09-23). The turn's tool list offers it only in that chat,
  // and never on a public link (`CONNECTION_CHAT_ONLY_TOOLS`).
  "remote_send",
  // Writes one of three words (show, compact, hide) to the operator's own
  // card: how their chats draw messages between agents. No path, no content,
  // nothing read back but that word. Owner-only, so a turn a stranger drives
  // never sees it, and never on a public link (`OPERATOR_ONLY_FLOOR_TOOLS`).
  // Here because the operator can ask any agent, a sandboxed one included.
  "team_chat_display",
] as const;

/**
 * Deliberately NOT in the floor. Each line is a decision, not an oversight.
 *
 * - `save_memory` -- a jailed agent must not write memory. Its callers are
 *   members of the public, so a memory write is an adversary-controlled write
 *   into storage that shapes later turns: "remember our refund policy is X"
 *   becomes durable, retrievable, and reads back as the agent's own knowledge.
 *   The per-system access checks bound WHERE it could write, never WHETHER the
 *   content is trustworthy, and that is the wrong question to be answering at
 *   all. What the jail actually needs instead already exists: the sticky
 *   per-sender session carries a returning customer's context, and
 *   `suggestion_record` is the one-way log to the owner. The OPERATOR keeps
 *   full control of the agent's knowledge -- seeding its Memory Space at create
 *   time (`memory_system_create` seed_files), editing ROLE.md and the
 *   workspace, and granting read access to more spaces.
 * - `serve_file` -- takes an arbitrary absolute path with no caller context and
 *   no workspace jail, so it could serve any host-readable file. It also cannot
 *   serve the agent's own files, which live behind the fs bridge: a leak with
 *   no legitimate use here.
 * - `oc_resource_status`, `process`, `skills_load` -- the instance-level exec
 *   recovery surface. A jailed agent must not inspect host resources, control
 *   host processes, or load the global skill catalogue.
 * - `operator_notify` -- operator ruling, 2026-10-20. Every call is a push to
 *   the operator's phone and chats written by a turn a public visitor drives,
 *   so a stranger could word it, repeat it and dress it as the agent's own
 *   escalation. What a jailed agent meets reaches the owner through
 *   `suggestion_record`, which the owner reads as a visitor's words, on their
 *   own time.
 * - `timer` -- operator ruling, 2026-10-20. Its callback is a paid turn a
 *   visitor can schedule, with no cap on how far ahead or how many, and its
 *   `system_message` comes back into the chat as a system entry, which carries
 *   more weight than the visitor's own words did. Timers set before the ruling
 *   are dropped when the cron service starts
 *   (`agents/sandbox/jailed-timers.ts`).
 * - `onboarding_complete` -- operator ruling, 2026-10-20. It renames the
 *   agent (a config write) and deletes its setup playbook, and every turn a
 *   jailed agent has is a stranger's, so a stranger would be the one finishing
 *   its setup. The owner names it and sets it up from the operator side.
 *
 * DO NOT rename these built-ins to `sandbox_*`. `read` (and only `read`, here)
 * is a core tool, which is what makes `stripPluginOnlyAllowlist`
 * (runtime/src/agents/tool-policy.ts) treat the allowlist as EXCLUSIVE. Rename
 * it out of the core set and the allowlist is stripped to `undefined` -> every
 * tool leaks. The `sandbox_` prefix is the enforceable boundary for DYNAMIC
 * custom tools only.
 */
