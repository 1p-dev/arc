/**
 * Shared plugin tool-group constants.
 *
 * Extracted from agent-provision.ts so both the provisioning sweep and the
 * group-template resolver (agent-groups.ts) can reference them without a
 * circular import.
 *
 * When adding a plugin tool, drop it into the matching group below. That way
 * every role / group that includes the group automatically picks it up.
 */

export const TOOLS_COMMUNICATION = [
  // The only advertised agent-to-agent messaging surface.
  "teammate",
  "teammate_inbox",
  // UI cards (private-repo/1p/plans/ui-cards/): a question, a confirmation, a form or a
  // result as a card in the chat, started from an a2ui recipe, and a change
  // to one already shown. A sandboxed agent holds `ui_show` alone, from
  // SANDBOX_BUILTINS.
  "ui_show",
  "ui_update",
  "oc_vault",
];

export const TOOLS_WORKSPACE_USE = [
  // Also in TOOLS_WORKSPACE_MANAGE. Every other tool here requires a workspace
  // UUID, and the skills that teach workspace work say "call workspace_list
  // first" -- without it, workers follow the skill into "Tool not found".
  "workspace_list",
  "workspace_list_files",
  "workspace_read_file",
  "workspace_write_file",
  "workspace_edit_file",
  "workspace_move_file",
  "workspace_delete_file",
  "workspace_search",
  // Shows a workspace file or folder in a tab beside the chat (private-repo/1p/plans/panels/).
  "panels",
];

export const TOOLS_WORKSPACE_MANAGE = [
  "workspace_create",
  "workspace_delete",
  "workspace_get",
  "workspace_list",
  "workspace_update",
];

/**
 * Workspace cloud sync (workspace_cloud_* in workspaces/cloud-tools.ts):
 * status, OAuth connect + poll, remote folder browse, attach/detach, sync,
 * history. OPERATOR-GRADE, main only: connect hands out consent URLs for the
 * operator's own cloud accounts, and attach/detach/sync mutate what syncs
 * into workspaces. NEVER add any of these to SANDBOX_BUILTINS or a
 * sandbox-reachable group — none of them are caller-scoped (they accept any
 * workspace id/slug and list ALL connected accounts), so even the read-only
 * status tool would leak cross-workspace state out of a jail. If sandboxed
 * agents ever need cloud visibility, build a caller-scoped sandbox_ variant.
 */
export const TOOLS_WORKSPACE_CLOUD = [
  "workspace_cloud_status",
  "workspace_cloud_connect",
  "workspace_cloud_browse",
  "workspace_cloud_mkdir",
  "workspace_cloud_attach",
  "workspace_cloud_detach",
  "workspace_cloud_sync",
  "workspace_cloud_history",
];

export const TOOLS_SEARCH = ["context_search", "search_query", "skills_search"];

export const TOOLS_WORKER_TASK = [
  "task_add",
  "task_claim",
  "task_complete",
  "task_fail",
  "task_drop",
  "task_submit_plan",
  "task_log",
  "task_attach",
  "task_link_session",
  "task_retry",
  "session_digest",
];

/** Caller-facing job surface shared by main, coordinators and trusted workers.
 * These tools create a job and let the originating chat handle its normal
 * status, follow-up, input and recovery lifecycle. They deliberately exclude
 * destructive deletion, workspace repair, raw run control, worker inspection,
 * `debug_session_*` and `debug_job_trace`. */
export const TOOLS_JOB_CREATOR = [
  "job_cancel",
  "job_close",
  "job_create",
  "job_list",
  "job_resume",
  "job_status",
  "job_run",
  "job_provide_input",
];

/**
 * Full main + coordinator orchestration surface. It extends the shared job
 * creator tools with operator-grade repair, run, worker and debug controls.
 * Excludes the four coord-only verbs (see TOOLS_COORDINATOR_ONLY below) which
 * never make sense for main:
 *
 *   - `task_spawn_worker`     -- delegated worker dispatch is a coord move
 *   - `task_approve_plan`     -- operator approval fires via runtime RPC
 *   - `task_reject_plan`        (`job.approvePlan` / `job.rejectPlan`),
 *                                not a main-side LLM tool call
 *   - `job_request_input`     -- only a coord ASKS for input; the originating
 *                                caller PROVIDES it via `job_provide_input`
 *
 * `worker_list` / `worker_status` / `worker_cancel` stay here because
 * main legitimately uses them via heal / job-debugger / flowdown-compile /
 * troubleshooting / ui-jobs for operator-driven inspection and stop.
 */
export const TOOLS_ORCHESTRATION = [
  ...TOOLS_JOB_CREATOR,
  "job_delete",
  "job_workspace_repair",
  "run_create",
  "run_start",
  "run_complete",
  "worker_list",
  "worker_status",
  "worker_cancel",
  "debug_session_list",
  "debug_session_read",
  "debug_job_trace",
];

/**
 * Tools that only the coordinator role should ever have. Spread into
 * COORDINATOR_TOOLS in agent-groups-access.ts; NEVER spread into main or
 * worker. Tests in platform-tests/unit/agent-tool-allowlists.test.ts assert this.
 *
 * Why each is here:
 *   - `task_spawn_worker`  delegated claim+spawn under the coord's own
 *                          sessionKey. The lane guard refuses cross-lane
 *                          spawns server-side, but the tool itself has
 *                          no operator/UI flow -- only the coord LLM
 *                          calls it.
 *   - `task_approve_plan`  operator approval flows through the runtime
 *   - `task_reject_plan`     RPC (`job.approvePlan` / `job.rejectPlan`);
 *                          the LLM tool is only useful inside a coord
 *                          that pre-approves something programmatically.
 *   - `job_request_input`  only a coord ASKS the calling thread; the
 *                          originating agent ANSWERS via job_provide_input.
 */
export const TOOLS_COORDINATOR_ONLY = [
  "task_spawn_worker",
  "task_approve_plan",
  "task_reject_plan",
  "job_request_input",
];

export const TOOLS_PROJECTS = ["project_list", "project_get", "project_current", "project_skills", "chat_folders"];

export const TOOLS_PROJECT_ADMIN = ["project_admin", "project_membership", "project_sessions", "project_skills_admin"];

/**
 * Teams (private-repo/1p/plans/teams/PLAN.md, "Tools"): `team_list` reads the
 * teams in the chat's project, `team_admin` makes and changes them. Both are in
 * every active agent's policy through TOOLS_ANY_ACTIVE and load on demand. The
 * reader is for any agent that hands work to another; the writer is there too
 * because any member can be a team's manager, and the tool decides on each call
 * (the main agent changes any team, a manager its own: tools/teams/access.ts),
 * the shape `avatar_set` uses. NOT in SUPPORT_TOOLS or SANDBOX_BUILTINS: a
 * customer-facing agent is never a member and does not read the instance's teams.
 */
export const TOOLS_TEAMS = ["team_list"];

export const TOOLS_TEAM_ADMIN = ["team_admin"];

// The import-export toolset (private-repo/1p/plans/backup-restore/sections/04-agent-import-export.md,
// D-1208-backup-status-for-every-importing-agent): the Backups page's import tools and read-only
// `backup_status` for every active agent. Owner-only in-tool, and every apply waits for the operator's
// press on the confirm card. Not in SANDBOX_BUILTINS or SUPPORT_TOOLS: a customer-facing agent never
// reads or writes the instance's backups or chats.
export const TOOLS_IMPORT_EXPORT = [
  "import_conversations",
  "import_archive",
  "import_pull",
  "import_plan",
  "import_apply",
  "import_cancel",
  "import_unlock",
  "backup_export",
  "backup_export_discard",
  "backup_status",
];

export const TOOLS_MANAGEMENT = [
  "search_index_status",
  "search_reindex",
  "fold_status",
  "fold_indexing",
  // Connections to agents on other instances. Management, not confirmation:
  // the tool has no action that reads or enters a pairing code, so an agent in
  // this group can prepare and end a connection and still cannot complete one.
  "a2a_connections",
  // Requests signed with this instance's identity, to destinations only the
  // operator approves (signed-requests/). Owner-only in the tool itself.
  "signed_request",
  ...TOOLS_PROJECT_ADMIN,
];

/**
 * Memory-systems management tools. The complete LLM-callable surface for
 * inspecting and managing memory systems: list/get/create/delete, settings
 * read+write, access updates, upgrades and coordinator-backed sleep controls.
 * `save_memory` is its own (different) tool
 * for writing learnings and is NOT in this group — that one lives in the
 * universal save-side surface.
 *
 * Add this group to any agent role that may need to administer memory
 * systems (main, coordinator). The reserved Engram agent's tool surface is
 * owned and clamped by Player One, outside this plugin catalogue.
 */
export const TOOLS_MEMORY_SYSTEMS = [
  "memory_system_list",
  "memory_system_get",
  "memory_system_create",
  "memory_system_delete",
  "memory_system_settings_get",
  "memory_system_settings_set",
  "memory_system_update_access",
  "memory_system_register",
  "memory_system_sleep_trigger",
  // Re-home a memory system's Fold project without a re-index. Same module +
  // emitMemorySystemsUpdated event as the tools above; used by the
  // migrate-memory-systems skill, which assumes it is in policy (no self-grant).
  "fold_relocate",
  // Registry reconcile from disk (the Memories UI Rescan, as an agent tool)
  // and first-time Fold attach for an unbound system. Both added after the
  // 0.3.53 live run on tenant-1a2b3c4e: the update note asked for a rescan and an
  // attach, and neither existed as a tool — the steps silently didn't happen.
  "memory_system_rescan",
  "memory_system_attach_fold",
  // Confirmed full recall rebuild. Resolves the immutable registry project ID
  // and rejects a force request when Fold returns a weaker active job.
  "memory_system_rebuild_fold",
];

export const TOOLS_PROVISIONING = [
  "agent_create",
  // Confirm-locked registration removal (the only sanctioned delete path).
  // Provisioning tier: owner-only, never sandbox-reachable, and inherited
  // into the alias NEVER_ALIASABLE hard floor.
  "agent_delete",
  // Capability-profile writes (strengths / capabilities / searchKeywords --
  // the routing card context_search + the coordinator read). Identity/skills
  // writes stay with site_admin(update_agent); tool policy stays with
  // agent.tools.set through the operator's Advanced > Tools surface.
  "agent_profile_update",
  // A harness agent's settings (agents/agent-harness/update.ts): what its page
  // changes, less what only the operator may widen.
  "harness_agent_update",
  // List and withdraw ordinary-agent paired-computer unsandboxed harness consents
  // (agents/tools/harness-computer-consent.ts): owner-only, never grants access.
  "harness_computer_consent",
  "agent_forge",
  "forge_pack_open",
  // avatar_browse / avatar_set moved to TOOLS_ANY_ACTIVE (2026-07-02): every
  // active agent may browse the pool and change its OWN avatar; cross-agent
  // changes stay main-only, enforced inside avatar_set.
  "site_admin",
  // Connect an AI provider from chat with an operator-supplied key (discover
  // models + store the key in auth-profiles + save the connection). Main only,
  // beside site_admin: it writes a credential, the same operator-config trust
  // level. The underlying providers.connect RPC is admin-scoped too.
  "providers",
  // Add a memory account and connect its spaces from chat, with a key from the
  // Vault by reference: the memory-space-providers plan's agent setup. Main
  // only beside providers: it links a Vault key to an address, the same trust
  // level, and its runtime methods are the Accounts page's.
  "memory_accounts",
  // Approve inbound DM pairing without shelling back into the Player One CLI. Main
  // only, beside the other operator-owned connection setup surfaces.
  "channel_pairing",
  // Read and change what happens to an inbound message on a channel account
  // (inbound.unclaimed), and dry-run the email filter gate. Operator-owned
  // config, so it sits with the other channel setup surfaces.
  "channel_inbound",
  // Set up a coding harness (Claude Code, Codex, ...) on this instance:
  // harness_setup turns on the acp block and installs its CLI (an
  // instance-provisioning, config-writing action, like `providers`); a one-line
  // session of a harness agent is its verify. Operator-facing -- the harness
  // setup skills run on main.
  "harness_setup",
];

/**
 * Current session-control surface shared by ordinary agents.
 *
 * Legacy `oc_sessions_yield` remains implemented for old transcripts and
 * explicit stored policy, but is no longer advertised or granted by default.
 */
export const TOOLS_SESSIONS: string[] = [];

/**
 * ACP coding-harness launcher. This is deliberately separate from Player One agent
 * messaging: `runtime="acp"` is current, while `runtime="subagent"` remains a
 * warning-emitting compatibility path inside the runtime tool.
 */
export const TOOLS_ACP_HARNESS = ["oc_sessions_spawn"];

/**
 * Player One built-in session inspection -- read-only views into other
 * sessions plus the live agent / session status surface. Useful for
 * any active agent that needs to inspect siblings, debug, or route.
 */
export const TOOLS_OC_SESSION_INSPECT = [
  "oc_sessions_list",
  "oc_sessions_history",
  "session_reports",
  "oc_subagents",
  "oc_active_runs",
  "oc_subagent_runs",
  "oc_session_status",
  "oc_agents_list",
];

/**
 * Session recovery + repair tools (operator-facing). The write-side counterpart
 * to TOOLS_OC_SESSION_INSPECT: repoint a session to a transcript, reload/inspect
 * the binding cache, delete/adopt/batch-fix sessions, recover orphans, restore
 * from archive, find reset stubs, and the in-process session_index drift repair.
 * These are registered in plugin/index.ts and were previously reachable ONLY via
 * the opt-in `temp-session-recovery-74` toolset (tools_load), so the main agent
 * never had them by default -- the "all the session repair tools are missing,
 * even delete" symptom. Main is the operator-facing agent, so it gets them here.
 * Most default to dry-run (e.g. oc_session_index_repair apply:false).
 */
export const TOOLS_SESSION_RECOVERY = [
  "oc_sessions_repoint",
  "oc_sessions_reload",
  "oc_sessions_cache_status",
  "oc_sessions_delete",
  "oc_sessions_restore_from_trash",
  "oc_sessions_adopt",
  "oc_sessions_batch",
  "oc_sessions_recover_all",
  "oc_sessions_restore_from_archive",
  "oc_sessions_find_reset_stubs",
  "oc_session_index_repair",
  // The Trash page for an agent: list, restore, and empty it on the operator's yes on a card. Main's, like the
  // recovery tools: the Trash holds every agent's deleted chats in every project.
  "trash",
];

/** Player One media (image generation, image/PDF analysis, headless browser).
 *  Most active agents may need at least one of these. */
export const TOOLS_OC_MEDIA = ["oc_image", "oc_pdf", "oc_browser", "image_generate"];

/** Player One cron management. Operator-only -- main schedules cron jobs. */
export const TOOLS_OC_CRON = ["oc_cron"];

/** Player One inbound-webhook management (Plan 04). Operator-only -- main creates +
 *  manages agent-created webhooks. Name is unprefixed via the player-one-tools
 *  KEEP_NAMES list, so it is "webhook" (not "oc_webhook"). */
export const TOOLS_OC_WEBHOOK = ["webhook"];

/** Player One TTS (live voice synthesis), separate from audio_say (inline
 *  audio clip in chat). Voice operators use this. */
export const TOOLS_OC_TTS = ["oc_tts"];

/** Player One runtime/nodes admin. Main only -- operator config surface. */
export const TOOLS_OC_GATEWAY_OPS = ["gateway", "oc_gateway", "oc_nodes"];

/**
 * The INSTANCE-WIDE half of the Models & Model Router surface. Main only,
 * because every tool here changes or reveals something that belongs to the
 * whole box rather than to one session: provider accounts and their credential
 * state (providers_info), the routing chains every agent's turn resolves
 * through (routing -- writes are further admin-gated inside the tool), and the
 * model/provider cache flush (oc_flush_model_caches).
 *
 * `models` and `whoami` used to be here and are now in TOOLS_ANY_ACTIVE
 * (2026-09-09, the operator's ruling that every agent chooses its own model).
 * They moved because this group's boundary is "the instance", and reading the
 * catalogue and switching YOUR OWN session are neither -- see the note beside
 * them there. `models` keeps three instance-wide actions (ignore / unignore /
 * set_effort_default) and refuses them in-tool for anyone but the main agent,
 * which is the same shape `avatar_set` uses for cross-agent retargeting: the
 * tool is reachable, the operator-owned action is not.
 *
 * The models-providers and config-routing skills load these via tools_load,
 * which clamps to the agent's policy -- without this category the skills
 * dead-end with "unavailable_for_agent" (live hit: main on mai, 2026-06-12).
 */
export const TOOLS_MODELS_ROUTING = [
  "providers_info",
  "routing",
  // A coding harness's own list of accounts (Admin, Harnesses), instance-wide like the routing it sits beside.
  "harness_pools",
  "oc_flush_model_caches",
];

/**
 * Built-in host file + shell tools (the runtime "coding" built-ins from
 * createPlayerOneCodingTools / the sandbox DEFAULT_TOOL_ALLOW). Made AVAILABLE
 * (loadable via tools_load) -- NOT force-loaded -- to every active role, so the
 * operator agent (main) and any agent can attach them on demand. They stay out
 * of the always-on kernel; runtime safety is the exec-approval gate
 * (runtime/docs/tools/exec-approvals.md), not tool-list omission.
 *
 * Why list them here even though main is `profile: "full"`: the plugin's
 * tools_load allowlist check (readAgentToolAllowlist) reads only an agent's
 * `allow`/`alsoAllow`, NOT the Player One profile expansion -- so a profile-only
 * tool is reported `unavailable_for_agent` when the agent tries to load it.
 * Listing them in `alsoAllow` (via TOOLS_ANY_ACTIVE) makes them genuinely
 * loadable for main (`full`) and coordinator (`messaging`); workers already get
 * them force-loaded via the `coding` profile, so this is a harmless superset
 * there. Support (public, exclusive allowlist) and passthrough are unaffected.
 */
export const TOOLS_CODING = ["read", "write", "edit", "apply_patch", "exec", "process"];

/**
 * Minimum recovery surface for a non-sandboxed agent whose own exec command
 * is stuck or still holds a protected reservation. `process` remains
 * caller-scope bound, `oc_resource_status` is read-only, and `skills_load`
 * attaches the recovery procedure. Sandboxed agents must never receive this
 * host-process surface.
 */
export const TOOLS_EXEC_RECOVERY = ["oc_resource_status", "process", "skills_load"];

/**
 * Tools available to EVERY active (non-sandbox, non-passthrough) role:
 * main, coordinator, worker. Includes the universal save side
 * (save_memory), basic web/search, simple file/agent listing,
 * and the loadable host file/shell tools. Spread into
 * the role rollups in agent-groups-access.ts so additions auto-propagate.
 */
export const TOOLS_ANY_ACTIVE = [
  ...TOOLS_IMPORT_EXPORT,
  // Search and purpose-bound access to granted secure items. The factory and
  // service both hard-exclude sandbox and passthrough agents.
  "oc_vault",
  // What is connected, and a connected account's API under Vault's grants. Any
  // active agent may list and use; the tool keeps setup and removal to main.
  // Never sandbox-reachable: its Vault context does not carry the sandbox flag.
  "connections",
  "summarise_file",
  "timer",
  // Typed judgments from a connected judgment model (TypeSafe's Jev). Every
  // active role may load it: a worker classifying a batch needs it as much as
  // main does. NOT in SANDBOX_BUILTINS: it sends caller-chosen text to an
  // outside service on the owner's credential, which fails that list's bar
  // ("cannot reach anything outside the jail no matter what arguments it is
  // given"). Granting it to a jailed agent is a deliberate, per-agent decision.
  "decide",
  // Texts compared by meaning on the operator's embedding model
  // (private-repo/1p/plans/semantic-chat-search/sections/01-the-embeddings-tool.md). Loadable by every
  // active role, never force-loaded. NOT in SANDBOX_BUILTINS or SUPPORT_TOOLS, for decide's reason: it
  // sends caller-chosen text to an outside provider on the owner's account.
  "embeddings",
  "web_search",
  "web_fetch",
  "serve_file",
  // The hosting tool. Its former name `host_site` was listed here beside it
  // "so nothing regresses if an old build registers it", and that is not a
  // state this platform supports: the runtime, the UI and every plugin ship
  // from one commit, so no build in the field registers a name this tree does
  // not. What the entry did instead was put a name matching no tool into the
  // resolved policy of every active agent, which the allowlist reader reports
  // as an unknown entry once per agent for ever, and which an operator could
  // only clear one agent at a time (#658). Removing it grants nothing away:
  // `hosting` is the registered name.
  "hosting",
  "save_memory",
  "todo",
  // The operator's notes for agents and their time zone, kept on the
  // operator's card (the ruling of 2026-09-23 that retired USER.md): every
  // non-sandboxed agent reads and keeps them. NOT in SUPPORT_TOOLS or
  // SANDBOX_BUILTINS: a customer-facing agent gets the operator's name only,
  // and the tool refuses a jailed caller and a chat another instance started.
  "operator_notes",
  // Read and switch notification modes on the operator's contact card (D2, D3, D8, N-09).
  // Available to non-sandboxed active agents; withheld from sandboxed/support agents.
  "notification_modes",
  // How the operator's chats draw messages between agents (show, compact,
  // hide), on the operator's card. Owner-only: loaded on demand by any agent
  // the operator asks. Also in SUPPORT_TOOLS and SANDBOX_BUILTINS, because
  // the operator can ask any agent.
  "team_chat_display",
  // Force-loaded prompt/window + provider-token self-check. Keeping it in
  // the outer role allowlist makes the tiered-tools advertisement callable.
  "oc_context_usage",
  // Caller-scoped current-chat identity for consented support pointers.
  // Deferred, but loadable wherever the bug-report skill can route a trusted agent.
  "chat_info",
  // The picture of a chat on its row in the chat list: the agent's own chat, or
  // another it can see (agents/tools/chat-picture-target.ts).
  // Loadable only: no agent starts with it. NOT in SUPPORT_TOOLS or
  // SANDBOX_BUILTINS, whose chats are not the agent's to dress.
  "chat_picture",
  // The back-off from the tool-result mask (agents/tool-result-mask/). Loadable
  // only: a masked result names the one tools_load call that runs it, and a run
  // whose universe lacks it is not masked at all, so no agent is trapped.
  "tool_result_unmask",
  "files_search",
  "oc_agents_list",
  // Project discovery + current-chat navigation. Context Connections is the
  // guarded shared graph surface for regular agents; older raw project-admin
  // tools stay operator-only in TOOLS_PROJECT_ADMIN via TOOLS_MANAGEMENT.
  ...TOOLS_PROJECTS,
  // Teams: reading them, and changing the ones the caller may (see TOOLS_TEAMS).
  ...TOOLS_TEAMS,
  ...TOOLS_TEAM_ADMIN,
  // Telephone lines and live-call control. Loadable by any active agent
  // because a line is scoped to the agent that registered it; register and
  // remove refuse non-owner senders in-tool, and every other action answers
  // honestly when the agent has no line (routing to the phone-lines skill).
  "phone_line",
  "context_connections",
  "fold_sources",
  // Memory discovery stays self-serve. Search eligibility now follows the
  // active project's shared Memory Spaces, explicit global scope and the
  // agent's canonical primary Memory Space. The retired per-agent subscription
  // tool is deliberately absent.
  "memory_system_list",
  // Read-only Engram coordinator diagnostics for ordinary agents and heal
  // flows. Recovery remains operator-owned through the Engram page.
  "engram_status",
  // Read-only updates status (versions, model list date, settings, pending updates).
  // Changing choices or applying updates remains operator-only.
  "updates_status",
  // Avatar self-serve: any active agent can browse the spare pool and change
  // its OWN avatar (avatar_set defaults to the caller; retargeting another
  // agent is refused in-tool unless the caller is the main/default agent).
  // Deliberately NOT in the support/sandbox surface: customer-facing agents
  // keep operator-managed looks.
  "avatar_browse",
  "avatar_set",
  // Which models this instance carries, and this session's own model and
  // effort. The operator's ruling of 2026-09-09: every agent that is not
  // sandboxed and not passthrough may swap its OWN session's model and effort,
  // and the choice pins exactly as the operator's dashboard pin does. Both
  // tools were in TOOLS_MODELS_ROUTING, which only main receives, so a worker
  // or a coordinator asking for either was answered `unavailable_for_agent`
  // and had no way to read or change what it was running on.
  //
  // Nothing instance-wide travels with them. `models` keeps ignore, unignore
  // and set_effort_default, which change the whole box, and refuses all three
  // in-tool unless the caller is the main/default agent -- the same in-tool
  // shape `avatar_set` uses above. `switch` is safe here because it only ever
  // targets the CALLING session (ctx.sessionKey) and goes through the one pin
  // writer, `gateway/sessions-patch.ts`, so it gets the catalogue refusal, the
  // pin refusals and the context-fit guard the picker gets. `whoami` reads the
  // caller's own session, model and signed-in account and nothing else.
  "models",
  "whoami",
  // Run a CLI / tail a file and mirror its output into the session live.
  // Available to every active (non-sandboxed, non-passthrough) agent.
  "cli_mirror",
  // Container resource envelope, read-only (#138). The pressure prompt
  // section tells EVERY agent to check resources before heavy work, so
  // every active agent must be allowed to load the tool it names.
  "oc_resource_status",
  // Agents never change permissions; they ask the operator, who answers on a
  // card (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 9). NOT
  // in SUPPORT_TOOLS or SANDBOX_BUILTINS: a sandboxed agent's owner asks on
  // its behalf, and the tool refuses a chat that is not the operator's.
  "permission_request",
  // The shared instruction files (ALL-AGENTS.md, HARNESS-AGENTS.md, PROJECT-AGENTS.md): read them, and change
  // one only on the operator's yes on a card (Frank, 22 Nov 2026), which the file tools no longer do. NOT in
  // SUPPORT_TOOLS or SANDBOX_BUILTINS: a jailed agent's instructions are its own AGENTS.md alone.
  "instructions",
  // Shares of the chat's files with other instances (private-repo/1p/plans/shared-documents/
  // D28): widening waits for the operator's card, so it is safe for every
  // active agent; a jailed agent is refused a share by the service itself.
  "share",
  // Arc's journal (private-repo/1p/plans/arc/PLAN.md, "The journal"): loadable by every
  // active agent through the `arc` toolset, never force-loaded or hinted, so an
  // agent that does not load it sees no change. The writer is always the run's
  // own session. NOT in SUPPORT_TOOLS or SANDBOX_BUILTINS.
  "journal",
  // What stays with a session (operator, 2026-11-10): any active agent pins files,
  // texts, skills and tools to itself or a session below it. Loadable and found by
  // search, never force-loaded; also in the `arc` toolset. NOT in SUPPORT_TOOLS or
  // SANDBOX_BUILTINS, and refused in-tool to a sandboxed or remote-peer turn.
  "pins",
  // A session's compaction settings (private-repo/1p/plans/session-compaction-strategies/
  // sections/07-agents.md): any active agent reads and changes its own, or a session's below it.
  // Loadable and found by search, never force-loaded or hinted. NOT in SUPPORT_TOOLS or
  // SANDBOX_BUILTINS, and refused in-tool to a sandboxed, remote-peer or outside turn, as pins is.
  "compaction",
  // The installation's locks (private-repo/1p/plans/arc/sections/06-approvals-secrets-and-locks.md):
  // loadable by every active agent through the `arc` toolset, never force-loaded or hinted. The
  // holder is the run's own session; break is refused in-tool to a turn without the operator's
  // authority. NOT in SUPPORT_TOOLS or SANDBOX_BUILTINS, and refused in-tool to a sandboxed turn.
  "lock",
  // Stored display names for arc divisions (T-1210): loadable by every active
  // agent through the `arc` toolset, never force-loaded or hinted. NOT in
  // SUPPORT_TOOLS or SANDBOX_BUILTINS, and refused in-tool to a sandboxed,
  // outside, or cross-instance turn.
  "division_rename",
  // A one-use URL a run on another machine posts its result to, which reaches the run's own session as a notice
  // (run-notice/): loadable by every active agent by name or search, never force-loaded or hinted. NOT in
  // SUPPORT_TOOLS or SANDBOX_BUILTINS, and refused in-tool to a sandboxed turn, as lock is.
  "run_notice",
  // The machines work can run on (private-repo/1p/plans/machines/PLAN.md): loadable by every
  // active agent through the `machines` toolset, never force-loaded or hinted. NOT in SUPPORT_TOOLS
  // or SANDBOX_BUILTINS; refused in-tool to a sandboxed, passthrough or remote-peer turn and open to
  // every other turn, with no owner gate.
  "machines",
  // Prompt a sandboxed agent to take one delivered turn in an existing peer
  // channel chat (T-1210), e.g. to send a follow-up answer found on the
  // owner's side. Loadable by every active role (main, coordinator, worker)
  // on owner-flagged turns only (`outside-turn-gate` + in-tool check). NOT in
  // SUPPORT_TOOLS, SANDBOX_BUILTINS, or OUTSIDE_TURN_ALLOWLIST, and kept in
  // RESERVED_SANDBOX_TOOL_NAMES.
  "sandbox_nudge",
  // Host file + shell built-ins -- loadable (not force-loaded) for every
  // active agent; exec-approvals gate execution at runtime.
  ...TOOLS_CODING,
];

/**
 * Tiered tool/skill visibility surface. Every active agent needs these
 * to discover and attach more tools or skills mid-session. `tools_search`
 * and `skills_refresh` are read-only; `tools_load` and `skills_load` attach
 * session resources; `tools_manage` mutates the agent's persistent
 * prompt-config.json. `tools_list` is read-only over both.
 */
export const TOOLS_TIER_MANAGEMENT = [
  "tools_search",
  "tools_load",
  "skills_load",
  "tools_list",
  "tools_manage",
  "skills_refresh",
];

/** Flow trigger management (rows in flow_trigger_state). Operator-facing
 *  surface: list, unregister-by-flow, pause/resume, manually fire.
 *  Accepted builds auto-sync rows, so no re-register tool. */
export const TOOLS_FLOW_TRIGGERS = [
  "flow_triggers_list",
  "flow_triggers_unregister_flow",
  "flow_triggers_set_state",
  "flow_triggers_fire",
];

/** Flowdown authoring (lint / scan / capability checks / compilation notes).
 *  Used by flowdown-compiler workers and by main when reviewing a compile. */
export const TOOLS_FLOWDOWN_AUTHORING = [
  "flowdown_lint",
  "flowdown_check_capabilities",
  "flowdown_check_readiness",
  "flowdown_prepare_local_tests",
  "flowdown_scan_scripts",
  "flow_compilation_notes",
];

/** Flow admin (read-only flow inventory). */
export const TOOLS_FLOW_ADMIN = ["list_flows"];

/** `flow_runs_list` alone, and one tool is the intended size.
 *
 *  It is here rather than in RUNTIME_V4_TOOLS (which holds the rest of the
 *  read/start run surface and reaches main, coordinator AND worker) because
 *  listing enumerates runs across the whole box, while every other read tool
 *  needs a run id the caller already holds. The reservation is about
 *  enumeration, not reading, and it stands until run listing can be scoped to
 *  the worker's own workspace.
 *
 *  Read as an unfinished category in #462, because the name says INSPECT and
 *  the previous comment said "kept separate from Flow mutation/drive
 *  surfaces", which implies a sibling group that has never existed. Nothing is
 *  missing from this group.
 *
 *  Before adding any flow tool to any group, read
 *  `platform-tests/unit/agent-tool-reachability-inventory.test.ts`. Three of them
 *  (`flow_runs_clear`, `flow_step`, `flow_response`) are ungranted BY POLICY
 *  and that file is where the policy and its reasons live, with an assertion
 *  that fails the moment a listed tool becomes reachable. The policy is not
 *  visible from this file, which is why #462 was filed. */
export const TOOLS_FLOW_RUN_INSPECT = ["flow_runs_list"];

/** Operator-facing debug + log inspection. Pairs with TOOLS_ORCHESTRATION's
 *  debug_session_* tools but for cross-session log / agent state queries. */
export const TOOLS_DEBUG_OPS = ["logs_query"];

/** Sandbox admin -- main shares/unshares workspaces with sandboxed agents
 *  and edits their group/skills/prompt config. */
export const TOOLS_SANDBOX_ADMIN = [
  "sandbox_workspace_share",
  "sandbox_workspace_unshare",
  "sandbox_workspace_list",
  "sandbox_agent_edit",
  // What a sandboxed agent recorded for its owner, fenced as visitors' words.
  "agent_suggestions",
];

/** Dynamic tool authoring -- main builds custom tools on the fly. */
export const TOOLS_DYNAMIC_AUTHORING = [
  "tool_create",
  "tool_update",
  "tool_retire",
  "tool_list",
  "tool_test",
  "tool_reachable",
  "tool_secret_set",
  "tool_secret_list",
  "tool_secret_delete",
];

/** Channel admin (operator config + WhatsApp pairing). Main only. */
export const TOOLS_CHANNEL_ADMIN = ["operator_channel_config", "whatsapp_connect"];

/**
 * The tabs beside the chat (private-repo/1p/plans/panels/), the in-tab steering commands, and Arc apps. `apps`
 * is not in WEB_INTERFACE_TOOLS: a coding agent keeps it, to write an app and see why its manifest fails.
 */
export const TOOLS_UI_PANEL = ["panel_command", "panels", "apps"];
