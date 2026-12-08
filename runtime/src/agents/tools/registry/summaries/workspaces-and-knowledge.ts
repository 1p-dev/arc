/**
 * Judge-facing summaries: workspaces and their cloud sync, projects, memory and
 * search, skills and tool management, dynamic tools, and models and providers.
 * See `jobs-and-agents.ts` for what a summary is for and how long it may be.
 */

export const WORKSPACE_AND_KNOWLEDGE_SUMMARIES: Readonly<Record<string, string>> = {
  // ── Workspaces ────────────────────────────────────────────────────────
  workspace_list:
    "Lists the Workspaces this agent can access with id, slug, path, kind, access level and Project membership. Call it first to get the workspace id that the other workspace tools need.",
  workspace_get:
    "Gets the details of one Workspace by id, including agent ownership and Project membership. Use after workspace_list when the listing row is not enough.",
  workspace_create:
    "Creates a named workspace directory in the caller's Project and returns its id and path. For a new working area; refused in a chat that is not in a Project.",
  workspace_delete:
    "Deletes a workspace registration by id; its files stay on disk. Needs manage access. To rename use workspace_update; to remove one file use workspace_delete_file.",
  workspace_update:
    "Changes a workspace's name or description by id. Needs manage access and does not touch any files; to change a file's contents use workspace_edit_file.",
  workspace_list_files:
    "Lists files and directories in a workspace, defaulting to the caller's Project workspace. See what is there before reading or writing; to find a file by name or content use workspace_search.",
  workspace_read_file:
    "Reads a file from a workspace: text as text, images as images you can see, other binaries as base64; large files come back as a link plus a preview. For files inside a Workspace; read opens plain host paths.",
  workspace_write_file:
    "Creates a new workspace file or rewrites one completely, returning a workspace:// link the UI shows as a card. Partial changes go through workspace_edit_file; structural files such as AGENTS.md are refused.",
  workspace_edit_file:
    "Edits an existing workspace text file by exact string replacement, sending only the changed part. Prefer it over workspace_write_file for any modification; structural files such as AGENTS.md are refused.",
  workspace_move_file:
    "Moves or renames one regular file inside a guarded Workspace; refuses existing targets, symlinks and structural files at either end.",
  workspace_delete_file:
    "Deletes one file from a guarded Workspace, or a whole directory with recursive plus a confirm that repeats the path. Refuses symlinks, the root and structural files. Use only after keeping what matters.",
  workspace_search:
    "Searches one workspace for files by name or content and returns paths with snippets, up to 50 hits. Not the instance-wide index: for that use context_search.",

  // ── Workspace cloud sync (main only) ──────────────────────────────────
  workspace_cloud_status:
    "Main only: cloud-drive sync overview for a workspace: providers it can connect, connected accounts, daemon health and each attached folder with its last sync result. Call first for any cloud drive request.",
  workspace_cloud_connect:
    "Main only: connects a Google Drive, Dropbox, OneDrive or Box account to this chat's project for folder sync, or returns the accounts to choose from or the setup still needed. Never ask for passwords in chat.",
  workspace_cloud_browse:
    "Main only: lists folders in a connected cloud account, from the drive root downward, to find the folder to attach. Sits between workspace_cloud_connect and workspace_cloud_attach.",
  workspace_cloud_mkdir:
    "Main only: creates a folder in a connected cloud account, parents included. Needed before attaching a two-way or pull mount to a cloud folder that does not exist yet.",
  workspace_cloud_attach:
    "Main only: attaches a cloud folder to a workspace so it syncs, two-way by default, and starts the first sync in the background. Needs manage access; large downloads need confirmation.",
  workspace_cloud_detach:
    "Main only: detaches a synced cloud folder from a workspace. Future syncs stop, local files stay and nothing is deleted in the cloud. Get the mount id from workspace_cloud_status.",
  workspace_cloud_sync:
    "Main only: triggers a sync now for one attached cloud folder or every one in a workspace; fullResync starts a slow re-baseline in the background. Use when a sync looks wrong and follow it with workspace_cloud_status.",
  workspace_cloud_history:
    "Main only: shows recent sync runs for one attached cloud folder: status, time, duration, bytes moved and a readable error. The answer to why a folder isn't syncing.",

  // ── Projects ──────────────────────────────────────────────────────────
  project_list:
    "Lists projects with their parent and counts of agents, workspaces, memories and jobs. Use it before passing a project id to a creation tool when the target is not the current chat's project.",
  project_get:
    "Inspects one project: its members, parent chain and sub-projects, filterable by entity type. Defaults to the current chat's project; project_list is the overview of all projects.",
  project_current:
    "Reads or switches the current chat's project. Switching changes where new entities land and the scope of project-aware search and skills. Job coordinators and workers are pinned and cannot switch.",
  project_admin:
    "Operator-only: creates, renames, re-parents, deletes and repairs projects and sets their default workspace. Moving things between projects is project_membership or project_sessions.",
  project_membership:
    "Operator-level: inspects or changes which projects an existing agent, job, flow, scheduled task, contact list or team belongs to. Shared memory and workspaces are linked through context_connections instead.",
  project_sessions:
    "Operator-only: inspects or assigns up to 500 existing chats to a project by session key, moving each chat's team with it, with a dry run. To switch only the current chat use project_current.",
  project_skills:
    "Lists or inspects the skills a project owns, including those inherited from parent projects. Read-only; load a returned skill with skills_load and manage them with project_skills_admin.",
  project_skills_admin:
    "Operator-only: creates, edits, copies, moves, hides, trashes and deletes a project's skills. Keep a new skill searchable unless the operator wants more. Reading skills is project_skills.",
  context_connections:
    "Inspects and manages which agents, shared Memory Spaces, standalone Workspaces and Fold sources apply to a project, previews an agent's effective context and handles parent-project inheritance.",

  // ── Memory and knowledge ──────────────────────────────────────────────
  instructions:
    "Reads ALL-AGENTS.md, HARNESS-AGENTS.md or a project's PROJECT-AGENTS.md with its revision, and asks the operator on a card to replace one with a whole new text. The file tools refuse these files; your own AGENTS.md is written with them.",
  save_memory:
    "Saves a learning: appends a lesson to a skill's NOTES.md, or says where a memory may be saved and how: the memory systems in use and each Memory Space the agent may save to, most specific first. Use when a save trigger fires.",
  memory_system_create:
    "Creates a new Memory Space with inbox, library and read and write guidance, and makes it searchable through a Fold index. Shared spaces need an explicit project or global scope. An existing folder is memory_system_register.",
  memory_system_list:
    "Lists every Memory Space on this instance with summary, audience, inbox and sleep state and Fold binding. Start here when deciding where a note belongs or whether a space exists.",
  memory_system_get:
    "Gets full detail on one Memory Space: README, read and write rules, access, settings, inbox count and live Fold indexing status. Inspect before changing it, or to answer whether its content really indexed.",
  memory_system_settings_get:
    "Reads a Memory Space's settings: sleep cadence and enabled state from the Engram coordinator, plus its mutation zones and ownership metadata.",
  memory_system_settings_set:
    "Updates a Memory Space's sleep settings (file and minute thresholds, enabled); partial updates keep other fields. Sleep is Engram's consolidation pass over the inbox.",
  memory_system_update_access:
    "Operator-only compatibility maintenance: edits or removes existing legacy rows in a Memory Space's access.json and its audience, owners or fallback. It cannot add a named agent; normal scope comes from project connections.",
  memory_system_register:
    "Registers an existing on-disk memory system folder so search, save_memory, the Memories UI and the sleep scheduler see it. The contract files must already exist; a new space is memory_system_create.",
  memory_system_delete:
    "Removes a Memory Space from the registry, optionally moving its folder to trash; never hard-deletes files. Destructive: only on the operator's explicit request, and it asks whether the Fold index goes too.",
  memory_system_sleep_trigger:
    "Queues a manual sleep pass (Engram's consolidation of inbox notes) for one Memory Space through the coordinator, which applies its own concurrency and pause limits.",
  fold_relocate:
    "Re-points a Memory Space's Fold project at a new on-disk location without re-indexing, keeping every memory and embedding. Call it after physically moving the directory; never detach and recreate to move.",
  memory_system_rescan:
    "Reconciles the memory-system registry from disk: refreshes titles, descriptions and access, and registers and attaches Fold to Spaces found on disk without a row. Cheap and idempotent; use after editing README or SUMMARY.",
  memory_system_attach_fold:
    "Makes a Memory Space searchable by creating its Fold project, or repairs a broken or stale binding. The fix for a memory shown as unattached or search that finds nothing; indexing takes a while afterwards.",
  memory_system_rebuild_fold:
    "Queues a confirmed full Fold rebuild for one Memory Space when note and vector counts disagree after binding repair. It costs tokens, so read memory_system_get and get the operator's approval first.",
  fold_indexing:
    "Owner only: pauses, resumes or queues indexing (or a full re-index, which costs tokens) for one Fold search index or all of them. Get runtime ids from fold_status; bulk actions need an explicit confirm.",
  fold_status:
    "Main only: checks Fold search indexes. Scope all lists every index with its verdict and files needing attention; scope one gives counts, health, queue, token use and the files Fold could not index.",
  fold_sources:
    "Lists and manages custom Fold sources (extra Fold projects) added for a project: create, update, delete. Not for sources derived from Memory Spaces and Workspaces, nor for a memory: that is memory_accounts.",
  memory_accounts:
    "Main and owner only: adds a memory account (Fold, a Fold Community server) by a Vault key's reference, connects its spaces, renames any memory space, shares fold spaces, and asks on a card to use a paying account by itself. Never takes a raw key.",
  engram_status:
    "Reads the Engram coordinator snapshot: pause and circuit state, queue counts, scheduling and per-space sleep faults. Read-only; it cannot clear cooldowns or re-enable Engram.",
  import_conversations:
    "Owner only: packs conversation files you wrote from another assistant's export (ChatGPT, Claude, others) into a staged, previewed import, reporting each file packed or refused. Load the import-export skill first.",
  import_archive:
    "Owner only: stages and previews a backup archive the Backups page exported, from explicit paths or a folder in a workspace (ordered by part.json), unlocking it first when given the code or a Vault item. Load the import-export skill first.",
  import_pull:
    "Owner only: pulls a backup from another Arc by move code or Vault item ref (codeRef) and stages its parts here, unlocking with part 1's header when given unlock. Never echoes codes. Load the import-export skill first.",
  import_plan:
    "Owner only: shows what applying an import would do (added, replaced, kept, skipped, projects created) and its warnings. Changes nothing. An agent's import always merges: this instance's own settings are never applied.",
  import_apply:
    "Owner only: applies a planned import after the operator presses Import on the confirm card it hands out; show that card with ui_show as given.",
  import_unlock:
    "Owner only: unlocks a staged encrypted backup with the unlock code the user gave, best as a Vault item, then previews it. Never echoes the code.",
  import_cancel:
    "Owner only: discards a staged import that will not be applied, deleting its uploaded parts and extracted copy; its record stays as cancelled.",
  backup_export:
    "Owner only: starts a whole-set backup on this Arc for a move or a workspace folder, or mints a fresh move code for a ready export. Secrets and move codes are minted straight into the operator's Vault; only Vault refs are returned.",
  backup_export_discard:
    "Owner only: discards a prepared backup export on this Arc, deletes its parts on disk and revokes its move code.",
  backup_status:
    "Owner only, main only: reads this instance's backups, imports, restores and audit trail with links to the exact pages. Read-only; starting a backup, a move or a restore stays with the operator in the UI.",
  sandbox_memory_search:
    "For sandboxed agents only: semantic search across the memory systems and shared workspaces granted to the agent; no query lists the granted sources. Read hits with sandbox_search_get_file.",
  sandbox_search_get_file:
    "For sandboxed agents only: reads a file from a granted memory system or shared workspace by line range or byte window, or lists a source's files. Follows sandbox_memory_search.",

  // ── Search ────────────────────────────────────────────────────────────
  context_search:
    "The first call at every new task: searches skills, tools, flows, agents, files, chats, jobs and Fold memory for the brief you write and returns what to use, with tools and skills attached. Sandboxed agents use files_search.",
  files_search:
    "Keyword search over files in the agent's own workspace, returning paths with snippets. The sandbox-safe search for customer-facing agents, which cannot reach other workspaces; other agents use context_search.",
  search_query:
    "Legacy full-text search across jobs, tasks, sessions, chat messages, workspace files, agents, skills and configuration, with type and filter options. context_search is the current search tool.",
  search_index_status:
    "Main only: reports the health and statistics of the search indexer (version, document and run totals). For diagnosing a search that finds nothing; fold_status covers the Fold indexes.",
  search_reindex:
    "Main only: triggers a full reindex of all searchable content, or reports the sweep already running. Heavy; use it when search_index_status shows the index stale or incomplete.",

  // ── Skills and tool management ────────────────────────────────────────
  skills_load:
    "Loads skills by exact name, returning each SKILL.md with its NOTES.md; preview scans cheaply and persistent pins a skill for the session. Never read a skill with the file tools; find unknown ones with skills_search.",
  sandbox_skills_load:
    "For sandboxed agents only: loads the agent's own workspace skills by exact name, with preview and persistent options. The jailed counterpart of skills_load.",
  skills_search:
    "Finds skills matching a described capability and returns names to load with skills_load. Use when a skill probably exists but you do not know its name; context_search also surfaces skills.",
  skills_refresh:
    "Rebuilds the skills search index after skills are installed, removed or updated, so skills_search sees the change without a gateway restart.",
  tools_search:
    "Searches the tool catalogue for tools this agent can load, or checks one tool's status by name (attached, loadable, not in policy); also matches toolsets. For a tool you suspect exists but cannot name.",
  tools_load:
    "Attaches tool schemas, or a whole toolset, to this session so they are callable at once. Use for every tool you know you need, and as the recovery when a call says Tool not found. Never available to sandboxed agents.",
  tools_list:
    "Shows this agent's tool visibility config (force-loaded and hinted) and the toolsets it can promote. Read-only; change it with tools_manage, or for the session only with tools_load.",
  tools_manage:
    "Persists a change to this agent's own tool visibility: force a tool every turn, hint it, drop it back to discoverable, or reset. For a session-only change use tools_load.",

  // ── Dynamic tools for sandboxed agents (main only) ────────────────────
  tool_create:
    "Main only: authors a custom dynamic tool for sandboxed agents, either an alias wrapping an allowlisted platform tool or an HTTP call using vault secrets. It starts unverified until tool_test passes.",
  tool_update:
    "Main only: replaces a dynamic tool's definition (the version bumps, the old one is not kept) and resets it to unverified, so run tool_test again.",
  tool_retire:
    "Main only: soft-deletes a dynamic tool so it leaves agents' allow-lists but keeps its definition for audit; the name stays reserved.",
  tool_list:
    "Lists the dynamic custom tools registered for sandboxed agents with their targeting, version and metadata. Not the platform catalogue: tools_search finds platform tools.",
  tool_test:
    "Main only: previews or live-runs a dynamic tool with sample input; a successful live test marks it verified, which jailed agents require. Mandatory after tool_create or tool_update.",
  tool_secret_set:
    "Main only: links an existing Vault item to a named secret slot so dynamic tool definitions can reference it; raw values are refused. Collect the secret in a ui_show form first.",
  tool_secret_list:
    "Main only: lists the secret slot names registered for dynamic tools with created and last-used times; never the values.",
  tool_secret_delete:
    "Main only: removes a dynamic-tool secret slot; any tool that references it fails with missing_secrets until the slot is set again.",
  tool_reachable:
    "Main only: checks whether a sandboxed agent can reach a given dynamic tool right now, using the same boundary the gateway enforces. Run it to verify a new tool landed.",
  tool_sandbox_migrate:
    "Main only: renames a sandboxed agent's un-prefixed dynamic tools to the sandbox_ prefix so they stay reachable, retiring the old names. Dry run by default.",

  // ── Models and providers ──────────────────────────────────────────────
  models:
    "The model catalogue and model switching: list connected providers' models with grades, get the router's pick for a need, switch this session's model or effort. Instance-wide changes are main only. Switch only when asked.",
  providers:
    "Main and owner only: account cooldowns with their reset times, and clearing one; lists, connects, discovers, reorders and disconnects providers by the ref of any API-key item in the Vault, captured or already there. Never takes a raw key.",
  harness_pools:
    "Main and owner only: the accounts each coding harness (Claude Code, Codex) may use, in the order it tries them. Lists them, adds one, takes one out, sets the order; adding an account that can bill asks the operator on a card.",
  routing:
    "The Model Router: reads and simulates which models serve which agents, surfaces and tasks, and sets the default chain, per-agent chains, rules and this chat's route. Writes are instance-wide except set_chat.",
  whoami:
    "Self-check of the model and provider account this session runs on: model, routing skip, effort level, context fullness and the signed-in subscription account. Not the chat sender. providers_info lists every provider.",
  providers_info:
    "Lists every configured model provider and the signed-in account behind each subscription (email, plan, org, rate tier). For what providers exist, or a field that whoami leaves out.",
};
