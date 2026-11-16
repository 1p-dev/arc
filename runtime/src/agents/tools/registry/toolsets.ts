/**
 * Toolsets -- named groups of related tools that can be promoted as a unit.
 *
 * Toolsets are addressable by ID. Skills can recommend a toolset in their body
 * ("if you need to manage jobs, call `tools_load` with toolset=jobs"), and
 * the agent can promote the whole group in one call instead of calling
 * `tools_load` per tool name.
 *
 * Toolset definitions reuse the constants in `../policy/agent-tool-groups.ts` where
 * possible so a single source of truth governs which tools belong together;
 * additional toolsets carve those constants into finer-grained surfaces
 * (e.g. job-admin vs job-manage).
 *
 * See private-repo/1p/plans/tiered-tools-visibility/PLAN.md for the wider design.
 */

import {
  TOOLS_COMMUNICATION,
  TOOLS_WORKSPACE_USE,
  TOOLS_WORKSPACE_MANAGE,
  TOOLS_WORKSPACE_CLOUD,
  TOOLS_WORKER_TASK,
  TOOLS_PROVISIONING,
  TOOLS_FLOWDOWN_AUTHORING,
  TOOLS_SESSION_RECOVERY,
  TOOLS_PROJECTS,
  TOOLS_PROJECT_ADMIN,
  TOOLS_TEAMS,
  TOOLS_TEAM_ADMIN,
  TOOLS_ACP_HARNESS,
  TOOLS_IMPORT_EXPORT,
} from "../policy/agent-tool-groups.js";
import { TEAMMATE_SEND_TOOL_NAME } from "../policy/teammate-tools.js";

export interface Toolset {
  /** Stable identifier referenced by skills and `tools_load`. */
  id: string;
  /** Short human-readable label for UI surfaces. */
  label: string;
  /** One-line description; rendered in the system prompt's toolset table. */
  description: string;
  /** Tool names that get promoted when the toolset is requested. */
  tools: string[];
}

const TOOLSET_LIST: readonly Toolset[] = [
  {
    id: "project-set",
    label: "Projects",
    description:
      "List and inspect projects, inspect their members, read or switch the current chat's project, and organise its chats into folders.",
    tools: [...TOOLS_PROJECTS],
  },
  {
    id: "project-admin-set",
    label: "Project administration",
    description:
      "Full project management: inspect/switch projects, create/update/delete them, repair required default membership, manage entity memberships, and batch-assign chats. Operator-only writes are clamped by agent policy.",
    tools: [...TOOLS_PROJECTS, ...TOOLS_PROJECT_ADMIN],
  },
  // Teams (private-repo/1p/plans/teams/PLAN.md, "Tools"). project_membership is in the
  // admin set because the team tools advise it for a member that is not in the project,
  // and it adds a team to another project; tools_load leaves it out for an agent whose
  // policy lacks it (only main holds it), as it does every member outside a policy.
  {
    id: "team-set",
    label: "Teams",
    description: "List the teams in this chat's project with their members and roles, or the teams you are in.",
    tools: [...TOOLS_TEAMS],
  },
  {
    id: "team-admin-set",
    label: "Team administration",
    description:
      "Make, change and remove teams and their members, and add an agent or a team to a project. The main agent changes any team, a team's manager its own.",
    tools: [...TOOLS_TEAMS, ...TOOLS_TEAM_ADMIN, "project_membership"],
  },
  // ── Job orchestration ────────────────────────────────────────────────
  {
    id: "coordinator-control",
    label: "Coordinator control",
    description:
      "Small coordinator control surface: inspect job/run state, dispatch task workers, cancel/resume/close work, inspect/cancel spawned workers, and ask/notify the operator.",
    tools: [
      "job_status",
      "job_cancel",
      "job_resume",
      "job_close",
      "run_complete",
      "task_add",
      "task_spawn_worker",
      "task_retry",
      "task_drop",
      "task_fail",
      "worker_list",
      "worker_status",
      "worker_cancel",
      "job_request_input",
      "job_provide_input",
      "operator_ask",
      "operator_notify",
      "operator_open_chat",
    ],
  },
  {
    id: "job-admin",
    label: "Job admin",
    description:
      "Create, list, close, and inspect jobs. Top-level job lifecycle. Includes teammate because job_create starts its coordinator through the canonical agent-chat transport.",
    tools: [
      "job_create",
      "job_cancel",
      "job_close",
      "job_list",
      "job_resume",
      "job_status",
      "job_run",
      "job_workspace_repair",
      "worker_list",
      "worker_status",
      "worker_cancel",
      "teammate",
      "job_provide_input",
    ],
  },
  {
    id: "job-manage",
    label: "Job task management",
    description:
      "Task lifecycle inside a job: claim, plan, log, complete, fail, and atomic claim-and-spawn for delegated workers.",
    tools: [
      ...TOOLS_WORKER_TASK,
      "task_approve_plan",
      "task_reject_plan",
      "task_spawn_worker",
      "worker_list",
      "worker_status",
      "worker_cancel",
    ],
  },
  {
    id: "job-runs",
    label: "Job runs",
    description: "Run lifecycle within a job: create, start, complete.",
    tools: ["run_create", "run_start", "run_complete"],
  },
  {
    id: "job-debug",
    label: "Job debugging",
    description:
      "Inspect prior sessions and trace job runs for diagnostics, including identifying the current chat with chat_info.",
    tools: [
      "chat_info",
      "debug_session_list",
      "debug_session_read",
      "debug_job_trace",
      "logs_query",
      "worker_list",
      "worker_status",
    ],
  },
  {
    id: "flowdown-coordinator",
    label: "Flowdown coordinator",
    description:
      "Extra schemas a job coordinator needs only for Flowdown compile preflight and acceptance review: contacts/list checks, flow capability/notes helpers, flow-run inspection, and trigger listing.",
    tools: [
      "contacts_manage",
      "contact_lists_manage",
      ...TOOLS_FLOWDOWN_AUTHORING,
      "flow_describe",
      "flow_runs_get",
      "flow_runs_events",
      "flow_runs_tree",
      "flow_runs_start",
      "flow_triggers_list",
      "list_flows",
    ],
  },

  // ── Agents and provisioning ──────────────────────────────────────────
  {
    id: "agent-admin",
    label: "Agent admin",
    description: "Create agents, set avatars, and run site-admin operations.",
    tools: [...TOOLS_PROVISIONING],
  },

  // ── Workspaces ───────────────────────────────────────────────────────
  {
    id: "workspace-use",
    label: "Workspace use",
    description: "Read, list, search, show, and preview files in workspaces.",
    tools: [...TOOLS_WORKSPACE_USE],
  },
  {
    id: "workspace-manage",
    label: "Workspace management",
    description: "Create, delete, list, and update workspaces themselves.",
    tools: [...TOOLS_WORKSPACE_MANAGE],
  },
  {
    id: "workspace-cloud",
    label: "Workspace cloud sync",
    description:
      "Cloud drive sync for workspaces (Google Drive / Dropbox / OneDrive, with SharePoint sites through it / Box): see status, " +
      "connect an account via browser OAuth, browse remote folders, attach/detach synced folders, " +
      "trigger syncs, and read sync history. Operator-grade — tools_load clamps these to the " +
      "agent's policy (main only). Loaded by the cloud-drives skill.",
    tools: [...TOOLS_WORKSPACE_CLOUD],
  },

  // ── Communication ────────────────────────────────────────────────────
  {
    id: "teammates",
    label: "Teammate messaging",
    description: "Start or message an exact teammate session, or read the mailbox audit view.",
    tools: [...TOOLS_COMMUNICATION],
  },
  {
    id: "coding-harness",
    label: "ACP coding harness",
    description:
      'Load sessions_spawn for a Claude Code, Codex, Gemini or other ACP harness session. Use runtime="acp". Player One agent chats use teammate instead.',
    tools: [...TOOLS_ACP_HARNESS],
  },
  {
    id: "operator",
    label: "Operator channel",
    description:
      "Ask the operator for guidance, notify them of an event, or drop a one-click 'open a chat' nudge into their inbox.",
    tools: ["operator_ask", "operator_answer", "operator_notify", "operator_open_chat"],
  },
  {
    id: "import-export",
    label: "Import and export",
    description:
      "Bring chats in from ChatGPT, Claude or another assistant, or a backup the Backups page exported, and apply it once the operator confirms.",
    tools: [...TOOLS_IMPORT_EXPORT, "backup_status"],
  },

  // ── Web ──────────────────────────────────────────────────────────────
  {
    id: "web",
    label: "Web access",
    description:
      "Search the web, fetch pages, drive a browser, and show pages and browser handoffs in a tab beside the chat.",
    tools: ["web_search", "web_fetch", "oc_browser", "panels"],
  },

  // ── Voice and channels ───────────────────────────────────────────────
  {
    id: "voice",
    label: "Voice configuration",
    description:
      "What an agent speaks, listens and calls with and why, the voice lists, a test of each, and an agent's own voice; TTS for channels.",
    tools: ["voice", "voice_setup", "oc_tts"],
  },
  {
    id: "audio",
    label: "Inline audio reply",
    description:
      "Render speech (a reply, a pronunciation, or a narration or voiceover file) and embed it as an inline audio player in the chat reply (different from oc_tts, which attaches audio for messaging channels and is unavailable on live voice calls).",
    tools: ["audio_say"],
  },

  // ── Sessions and subagents ───────────────────────────────────────────
  {
    id: "sessions",
    label: "Session inspection",
    description:
      "Inspect teammate sessions, plus the operator-facing session recovery/repair " +
      "surface: repoint / reload / cache_status / delete / adopt / batch / recover_all / " +
      "restore_from_archive / find_reset_stubs / session_index_repair. The recovery tools " +
      "load only for agents whose policy already allows them (e.g. main); tools_load clamps " +
      "them out for others. Task-worker lifecycle still uses worker_list / worker_status / " +
      "worker_cancel.",
    tools: [
      "teammate",
      "oc_sessions_list",
      "oc_sessions_history",
      "oc_subagents",
      "oc_active_runs",
      "oc_subagent_runs",
      "oc_resource_status",
      "worker_list",
      "worker_status",
      "worker_cancel",
      // Operator-facing session recovery/repair. tools_load clamps these to the
      // agent's allowlist, so only main (et al.) actually receive them; for
      // other roles they surface as unavailableTools and are skipped.
      ...TOOLS_SESSION_RECOVERY,
    ],
  },

  // ── TEMPORARY (#74 session-recovery cleanup) ─────────────────────────
  // These three tools wrap the new sessions.repoint / reload / cache_status
  // runtime RPCs only because the bundled Player One `runtime` tool's action
  // enum doesn't include them. Once the v0.2.15 update has propagated and
  // either the gateway-tool enum is extended (g1 fork) or a plugin RPC
  // namespace replaces them, delete this toolset and the three
  // createSessions* tools (grep TEMPORARY-#74-RECOVERY-TOOLS).
  // The id leads with `temp-` so it sorts visibly in `tools_load`'s toolset
  // table and is trivially greppable.
  {
    id: "temp-session-recovery-74",
    label: "TEMP: Session recovery (#74)",
    description:
      "TEMPORARY tools that wrap the new sessions.repoint / sessions.reload / sessions.cache_status gateway RPCs. Used by the v0.2.15 cleanup flow + heal-chat-history skill. Will be removed once the gateway tool's enum or a plugin RPC namespace replaces them.",
    tools: [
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
    ],
  },

  // ── Models & providers (runtime surface) ─────────────────────────────
  {
    id: "models-providers",
    label: "Models & providers",
    description:
      "See and steer what this instance runs on: the live model catalogue grouped by provider with search and per-session model switching (models), the calling session's model + account identity (whoami), every configured provider with its signed-in subscription account (providers_info), and the Model Router (routing: get/simulate/set the default chain, agent lanes, and per-chat routes -- writes are admin-gated). Loaded by the models-providers and config-routing skills.",
    tools: ["models", "whoami", "providers_info", "routing"],
  },

  // ── Heal: models & providers ─────────────────────────────────────────
  {
    id: "heal-models-providers",
    label: "Heal: models & providers",
    description:
      "Flush stale model/provider caches (oc_flush_model_caches) so the gateway re-reads models, providers, auth, pricing, and the curated catalogue from disk — no restart. Use when a retired/removed model still shows in the picker, a refreshed token isn't taking effect, or a catalogue/config edit isn't visible. Loaded by the heal-models-providers skill.",
    tools: ["oc_flush_model_caches"],
  },

  // ── Media ────────────────────────────────────────────────────────────
  {
    id: "media",
    label: "Image and PDF analysis",
    description: "Generate images and analyse images / PDFs with vision models.",
    tools: ["image_generate", "oc_image", "oc_pdf"],
  },

  // ── Search index management (admin-ish) ──────────────────────────────
  {
    id: "search-admin",
    label: "Search index admin",
    description: "Inspect and rebuild the local FTS search index.",
    tools: ["search_index_status", "search_reindex", "search_query"],
  },

  // ── Flow runs (read + start + drive, for debugging and operator-driven fires) ─
  {
    id: "flow-runs",
    label: "Flow runs",
    description:
      "Read + start + drive flow runs: list recent runs (filter by flow / status), " +
      "get one run's status + output, list its event timeline (the same events the " +
      "UI shows with level filter / paging), walk a run tree (parent + children " +
      "spawned via RUN FLOW / ask_flow), fire a new run, describe a flow's call " +
      "signature before invoking it (flow_describe returns the entry-point schema), " +
      "and drive an llm-stepped flow inline step-by-step (flow_step start/complete/" +
      "fail/branch/stop — the harness keeps the LLM on rails via the StepBriefing " +
      "scope anti-drift). flow_response reports back into a run of ANY shape. Use " +
      "this toolset to debug why a run failed without falling back to raw SQLite, " +
      "to discover-before-call when invoking direct-callable flows, to start " +
      "any llm-stepped flow (flow_runs_start refuses those with use_flow_step), " +
      "and to clear terminal run history (flow_runs_clear; never touches live runs).",
    tools: [
      "flow_runs_list",
      "flow_runs_get",
      "flow_runs_events",
      "flow_runs_tree",
      "flow_runs_start",
      "flow_runs_clear",
      "flow_describe",
      "flow_step",
      "flow_response",
    ],
  },

  // ── Flow trigger management ──────────────────────────────────────────
  {
    id: "flow-triggers",
    label: "Flow trigger management",
    description:
      "Manage flow trigger subscriptions (rows in `flow_trigger_state`): " +
      "list, unregister-by-flow without deleting FLOW.md, pause/resume, manually fire. " +
      "Accepted builds auto-sync trigger rows with the new manifest, so pre-build " +
      "cleanup is NOT needed and not in this toolset. `killAll` is UI-only.",
    tools: ["flow_triggers_list", "flow_triggers_unregister_flow", "flow_triggers_set_state", "flow_triggers_fire"],
  },

  // ── Arc ───────────────────────────────────────────────────────────────
  // Arc's tools (private-repo/1p/plans/arc/PLAN.md): an agent in an arc tree loads
  // them as one; nothing here is force-loaded, so no other agent's tools change.
  // Besides the journal it holds the existing tools an arc session works with,
  // so one load equips it: teammate starts and messages the sessions below
  // (with their pinned files and label), oc_subagents shows the tree, steers
  // or stops a branch and sets the session's own status line, and timer wakes
  // the session to check on its branch. `pins` is every session's, not arc's;
  // arc keeps its directives and notes with it.
  // teammate_send is here for the agent that holds it in place of teammate (a
  // coding agent, tools/policy/teammate-tools.ts), so a coder started with
  // `tools: ["arc"]` can report. A toolset member outside an agent's policy is
  // left out of the load, so each agent gets the one of the two it holds, and
  // nothing is said about the other (tools/policy/tools-load-gate.ts). It is
  // last so that no other member's place in the set moves (catalog.ts,
  // `toolsetPlaces`), and a new member goes at the END of its list for the
  // same reason: `lock`, the installation's locks, came last.
  {
    id: "arc",
    label: "Arc",
    description:
      "Work in an arc tree: start and message the sessions below you (teammate, or its message-only form for a session that starts none), see the tree, set your status line, steer or stop a branch (oc_subagents), schedule a check-in (timer), write and read the journal of your branch, your tree or everything, pin files, notes, skills and tools to yourself (pins), and locks (lock).",
    tools: ["journal", "teammate", "oc_subagents", "timer", "pins", TEAMMATE_SEND_TOOL_NAME, "lock"],
  },
  // The places work can run (private-repo/1p/plans/machines/PLAN.md), and the lock a seat on
  // one is. `machines` is first so the set is found by it; `lock` is also the arc toolset's last
  // member, and a tool's place is its lowest index across the sets that hold it.
  {
    id: "machines",
    label: "Machines",
    description:
      "Find somewhere to run a coding harness or heavy work: the installation's own machine and servers over SSH (machines), with who holds a seat on each, and take or give back a seat (lock).",
    tools: ["machines", "lock"],
  },
];

const TOOLSET_INDEX: ReadonlyMap<string, Toolset> = new Map(TOOLSET_LIST.map((t) => [t.id, t]));

/** All toolsets, sorted by id, for prompt rendering and UI. */
export function listToolsets(): readonly Toolset[] {
  return TOOLSET_LIST.slice().toSorted((a, b) => a.id.localeCompare(b.id));
}

/** Look up a toolset by id. Returns undefined if unknown. */
export function getToolset(id: string): Toolset | undefined {
  return TOOLSET_INDEX.get(id);
}

/** Expand a toolset id into its tool names; empty array if unknown. */
export function expandToolset(id: string): string[] {
  return getToolset(id)?.tools.slice() ?? [];
}

/**
 * Keyword search over the toolsets, mirroring searchTools in catalog.ts.
 *
 * Member tool names are part of the haystack, which is the point: an agent
 * that knows it wants `oc_cron` or `task_claim` but not which group holds it
 * still finds the group. Matching the id or label is worth more than matching
 * one member, so a query naming the group wins over a group that merely
 * contains a tool of that name.
 *
 * The default limit is deliberately 3. A toolset attaches every schema it
 * holds, so a long list of near-misses invites the agent to load hundreds of
 * schemas it will never call; three forces a choice.
 */
export function searchToolsets(query: string, limit = 3): Toolset[] {
  // Terms shorter than three characters are dropped: a natural-language query
  // carries "a", "an", "to", and those substring-match half the catalogue
  // ("an" is inside manage, channel, plan), which turned "send an email" into
  // three confident, useless matches.
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 3);
  if (terms.length === 0) {
    return listToolsets().slice(0, limit);
  }

  const scored: Array<{ set: Toolset; score: number }> = [];
  for (const set of TOOLSET_LIST) {
    // A one-tool group is not a group. Loading it is loading that tool, and
    // offering it as a toolset contradicts the advice attached to every
    // result ("if you need one tool, load that tool"). The tool search finds
    // the member directly.
    if (set.tools.length < 2) {
      continue;
    }
    const identity = `${set.id} ${set.label}`.toLowerCase();
    const prose = set.description.toLowerCase();
    const memberNames = new Set(set.tools.map((t) => t.toLowerCase()));
    const members = set.tools.join(" ").toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (set.id.toLowerCase() === term) {
        score += 8;
      } else if (identity.includes(term)) {
        score += 4;
      }
      if (memberNames.has(term)) {
        score += 6;
      } else if (members.includes(term)) {
        score += 1;
      }
      if (prose.includes(term)) {
        score += 2;
      }
    }
    // One weak substring hit against a member name is not a match, it is a
    // coincidence. Demand either a real signal or two of them.
    if (score >= 2) {
      scored.push({ set, score });
    }
  }

  return scored
    .toSorted((a, b) => b.score - a.score || a.set.id.localeCompare(b.set.id))
    .slice(0, limit)
    .map((s) => s.set);
}
