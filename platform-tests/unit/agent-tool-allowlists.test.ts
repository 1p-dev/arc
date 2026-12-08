import { resolveTools } from "player-one/plugin-sdk/tool-policy";
import {
  MAIN_EXTRA_TOOLS,
  COORDINATOR_TOOLS,
  WORKER_TOOLS,
  SUPPORT_TOOLS,
  SANDBOX_BUILTINS,
} from "player-one/plugin-sdk/tool-policy";
import {
  TOOLS_COMMUNICATION,
  TOOLS_ANY_ACTIVE,
  TOOLS_ORCHESTRATION,
  TOOLS_JOB_CREATOR,
  TOOLS_COORDINATOR_ONLY,
  TOOLS_SESSIONS,
  TOOLS_ACP_HARNESS,
  TOOLS_OC_SESSION_INSPECT,
  TOOLS_OC_MEDIA,
  TOOLS_TIER_MANAGEMENT,
  TOOLS_EXEC_RECOVERY,
  TOOLS_WORKER_TASK,
  TOOLS_WORKSPACE_CLOUD,
  TOOLS_MANAGEMENT,
  TOOLS_IMPORT_EXPORT,
  TOOLS_FLOW_RUN_INSPECT,
  TOOLS_DYNAMIC_AUTHORING,
  TOOLS_MODELS_ROUTING,
  TOOLS_TEAMS,
  TOOLS_TEAM_ADMIN,
} from "player-one/plugin-sdk/tool-policy";
/**
 * Per-role tool allowlist invariants.
 *
 * Only the coordinator has coordinator verbs. Main keeps the full operator
 * lifecycle and worker-inspection surface. Trusted workers get the caller-side
 * job creator lifecycle but no raw run control or sibling-worker inspection.
 * Support gets a small exclusive allowlist with none of these tools.
 *
 * These tests assert each role's surface contains the right tools and,
 * critically, does NOT contain ones it shouldn't. If a future change
 * accidentally folds `task_spawn_worker` back into main, or puts
 * `worker_cancel` back on workers via TOOLS_SESSIONS, these tests
 * fail before the change ships.
 *
 * Companion: tool discovery / tools_list / tools_search filtering is
 * checked separately by the runtime-side scoping tests. This file
 * locks in the SOURCE-OF-TRUTH arrays in agent-groups-access.ts +
 * agent-tool-groups.ts.
 */
import { describe, it, expect } from "vitest";
import { planProfiledCreation, profiledToolPolicy } from "../../runtime/src/agents/agent-profiles/creation.js";
import { isWithinJailCeiling } from "../../runtime/src/agents/sandbox/jail-floor.js";
import { getTool } from "../../runtime/src/agents/tools/registry/catalog.js";
import { getToolset } from "../../runtime/src/agents/tools/registry/toolsets.js";
import { ENGRAM_NATIVE_TOOL_NAMES } from "../../runtime/src/engram/runtime-policy.js";

// The four verbs that must live only in TOOLS_COORDINATOR_ONLY and
// flow only into COORDINATOR_TOOLS. Listed here so the test is
// self-contained and a regression that drops one entry from
// TOOLS_COORDINATOR_ONLY surfaces as a failure here too.
const COORD_ONLY_TOOLS = ["task_spawn_worker", "task_approve_plan", "task_reject_plan", "job_request_input"] as const;

// Worker-inspection tools: ledger-read + cancel. Main + coordinator
// have them (operator-driven debug, coord-driven worker management).
// Workers do NOT (they shouldn't poke their siblings).
const WORKER_INSPECTION_TOOLS = ["worker_list", "worker_status", "worker_cancel"] as const;

// Read-only orchestration tools every operator-facing or coord-facing
// role should keep.
const READ_ONLY_ORCHESTRATION = [
  "job_list",
  "job_status",
  "debug_session_list",
  "debug_session_read",
  "debug_job_trace",
] as const;

// Operator-driven lifecycle: create, cancel, close, resume, provide answer,
// delete (destructive removal of completed/cancelled rows for cleanup).
// Main and coordinator have these.
const OPERATOR_LIFECYCLE = [
  "job_create",
  "job_cancel",
  "job_close",
  "job_resume",
  "job_provide_input",
  "job_delete",
] as const;

describe("agent tool allowlists", () => {
  it("leaves Engram's exact tool surface to the native gateway", () => {
    const resolved = resolveTools("engram");
    const allow = resolved.allow ?? [];
    expect(resolved.profile).toBeUndefined();
    expect(allow).toEqual([]);
    expect(resolved.alsoAllow ?? []).toEqual([]);
    expect(ENGRAM_NATIVE_TOOL_NAMES).toHaveLength(13);
    expect(ENGRAM_NATIVE_TOOL_NAMES).not.toContain("summarise_file");
    for (const nativeName of ENGRAM_NATIVE_TOOL_NAMES) {
      expect(allow).not.toContain(nativeName);
    }
  });

  // The job lifecycle the skills describe to agents. `job_delete` is the only
  // irreversible verb left now that cancellation is reversible, so where it
  // lives is a real boundary rather than bookkeeping -- and the pause/resume
  // pair has to be reachable by the roles the skills tell to use it, or the
  // guidance sends an agent at a tool it does not have.
  describe("job lifecycle surface", () => {
    it("keeps the irreversible job delete on orchestration roles only", () => {
      expect(TOOLS_ORCHESTRATION).toContain("job_delete");
      expect(TOOLS_JOB_CREATOR).not.toContain("job_delete");
      expect(MAIN_EXTRA_TOOLS).toContain("job_delete");
      expect(COORDINATOR_TOOLS).toContain("job_delete");
      expect(WORKER_TOOLS).not.toContain("job_delete");
      expect(SUPPORT_TOOLS).not.toContain("job_delete");
      expect(SANDBOX_BUILTINS).not.toContain("job_delete");
    });

    it("gives the reversible pause/resume pair to every job-creating role", () => {
      for (const tool of ["job_cancel", "job_resume"]) {
        expect(TOOLS_JOB_CREATOR).toContain(tool);
        expect(MAIN_EXTRA_TOOLS).toContain(tool);
        expect(COORDINATOR_TOOLS).toContain(tool);
        expect(SANDBOX_BUILTINS).not.toContain(tool);
      }
    });

    // Guards the reachability trap this boundary actually has: a scratch or
    // worker agent calling job_delete gets "Tool not available", which reads
    // like a platform fault rather than a role boundary. Anything the skills
    // tell an ordinary job-running role to call must be in its surface.
    it("keeps every verb the job skills hand to a coordinator reachable by one", () => {
      for (const tool of ["job_create", "job_cancel", "job_resume", "job_close", "job_status"]) {
        expect(COORDINATOR_TOOLS, `${tool} is documented for coordinators`).toContain(tool);
        expect(MAIN_EXTRA_TOOLS, `${tool} is documented for main`).toContain(tool);
      }
    });
  });

  describe("discovery and trusted operator surfaces", () => {
    it("makes current-chat identity loadable by trusted active roles", () => {
      expect(TOOLS_ANY_ACTIVE).toContain("chat_info");
      expect(MAIN_EXTRA_TOOLS).toContain("chat_info");
      expect(COORDINATOR_TOOLS).toContain("chat_info");
      expect(WORKER_TOOLS).toContain("chat_info");
      expect(SUPPORT_TOOLS).not.toContain("chat_info");
      expect(SANDBOX_BUILTINS).not.toContain("chat_info");
    });

    it("lets every active role undo a masked tool result, which is what lets their results be masked", () => {
      expect(TOOLS_ANY_ACTIVE).toContain("tool_result_unmask");
      expect(MAIN_EXTRA_TOOLS).toContain("tool_result_unmask");
      expect(COORDINATOR_TOOLS).toContain("tool_result_unmask");
      expect(WORKER_TOOLS).toContain("tool_result_unmask");
    });

    it("keeps trusted run diagnostics loadable by internal roles only", () => {
      for (const tool of ["oc_active_runs", "oc_subagent_runs"]) {
        expect(TOOLS_OC_SESSION_INSPECT).toContain(tool);
        expect(MAIN_EXTRA_TOOLS).toContain(tool);
        expect(COORDINATOR_TOOLS).toContain(tool);
        expect(WORKER_TOOLS).toContain(tool);
        expect(SUPPORT_TOOLS).not.toContain(tool);
        expect(SANDBOX_BUILTINS).not.toContain(tool);
      }
    });

    it("keeps read-only Flow run listing on main and coordinator only", () => {
      expect(TOOLS_FLOW_RUN_INSPECT).toEqual(["flow_runs_list"]);
      expect(MAIN_EXTRA_TOOLS).toContain("flow_runs_list");
      expect(COORDINATOR_TOOLS).toContain("flow_runs_list");
      expect(WORKER_TOOLS).not.toContain("flow_runs_list");
      expect(SUPPORT_TOOLS).not.toContain("flow_runs_list");
      expect(SANDBOX_BUILTINS).not.toContain("flow_runs_list");
    });

    it("keeps dynamic-tool reachability checks on main only", () => {
      expect(TOOLS_DYNAMIC_AUTHORING).toContain("tool_reachable");
      expect(MAIN_EXTRA_TOOLS).toContain("tool_reachable");
      expect(COORDINATOR_TOOLS).not.toContain("tool_reachable");
      expect(WORKER_TOOLS).not.toContain("tool_reachable");
      expect(SUPPORT_TOOLS).not.toContain("tool_reachable");
      expect(SANDBOX_BUILTINS).not.toContain("tool_reachable");
    });

    it("removes obsolete canvas policy without widening other media tools", () => {
      expect(TOOLS_OC_MEDIA).not.toContain("oc_canvas");
      expect(MAIN_EXTRA_TOOLS).not.toContain("oc_canvas");
      expect(COORDINATOR_TOOLS).not.toContain("oc_canvas");
      expect(WORKER_TOOLS).not.toContain("oc_canvas");
      expect(SUPPORT_TOOLS).not.toContain("oc_canvas");
      expect(SANDBOX_BUILTINS).not.toContain("oc_canvas");
    });

    it("does not advertise direct environment inspection in job debugging", () => {
      const jobDebug = getToolset("job-debug");
      expect(jobDebug?.tools).toContain("chat_info");
      expect(jobDebug?.tools).not.toContain("env_info");
      expect(jobDebug?.description).not.toContain("env_info");
    });

    it("makes read-only Engram diagnostics available to ordinary roles only", () => {
      expect(TOOLS_ANY_ACTIVE).toContain("engram_status");
      expect(MAIN_EXTRA_TOOLS).toContain("engram_status");
      expect(COORDINATOR_TOOLS).toContain("engram_status");
      expect(WORKER_TOOLS).toContain("engram_status");
      expect(ENGRAM_NATIVE_TOOL_NAMES).not.toContain("engram_status");
      expect(SUPPORT_TOOLS).not.toContain("engram_status");
      expect(SANDBOX_BUILTINS).not.toContain("engram_status");
      expect(MAIN_EXTRA_TOOLS).not.toContain("memory_system_sleep_complete");
      expect(COORDINATOR_TOOLS).not.toContain("memory_system_sleep_complete");
      expect(MAIN_EXTRA_TOOLS).not.toContain("memory_system_sleep_candidates");
      expect(COORDINATOR_TOOLS).not.toContain("memory_system_sleep_candidates");
    });

    it("gives exec reservation recovery to every non-sandboxed role", () => {
      expect(TOOLS_TIER_MANAGEMENT).toContain("skills_load");
      expect(TOOLS_EXEC_RECOVERY).toEqual(["oc_resource_status", "process", "skills_load"]);
      for (const tool of TOOLS_EXEC_RECOVERY) {
        expect(MAIN_EXTRA_TOOLS).toContain(tool);
        expect(COORDINATOR_TOOLS).toContain(tool);
        expect(WORKER_TOOLS).toContain(tool);
        expect(SUPPORT_TOOLS).toContain(tool);
        expect(SANDBOX_BUILTINS).not.toContain(tool);
      }
    });

    // Two-way operator contact. Main is the operator's OWN agent: when the
    // operator is not in the chat, this is how it reaches them and waits for an
    // answer. It was granted to the coordinator alone (83dacbb), so main -- told
    // about the tool by operator_notify's description, by the teammate refusal
    // and by the `operator` toolset -- had `tools_load` refuse it
    // `unavailable_for_agent` (live on mai, 2026-09-05).
    //
    // The boundary is main + coordinator, exactly as operator_open_chat above.
    // A worker escalates to its coordinator, which owns the operator channel for
    // a job (that is why job_request_input is in TOOLS_COORDINATOR_ONLY); a
    // support or sandboxed agent keeps the one-way operator_notify only, so a
    // member of the public cannot make it hold a blocking channel open on the
    // operator.
    it("gives two-way operator contact to main and coordinator and to no other role", () => {
      expect(MAIN_EXTRA_TOOLS).toContain("operator_ask");
      expect(COORDINATOR_TOOLS).toContain("operator_ask");
      expect(WORKER_TOOLS).not.toContain("operator_ask");
      expect(SUPPORT_TOOLS).not.toContain("operator_ask");
      expect(SANDBOX_BUILTINS).not.toContain("operator_ask");
    });

    // The questions tool asks and manages a chat's questions to the operator, so
    // it goes wherever operator_ask does and to no other role: a role that cannot
    // ask has no questions of its own to manage.
    it("gives the questions tool to the roles that can ask, and to no other role", () => {
      expect(MAIN_EXTRA_TOOLS).toContain("questions");
      expect(COORDINATOR_TOOLS).toContain("questions");
      expect(WORKER_TOOLS).not.toContain("questions");
      expect(SUPPORT_TOOLS).not.toContain("questions");
      expect(SANDBOX_BUILTINS).not.toContain("questions");
    });

    it("limits open-chat invitations to trusted main and coordinator roles", () => {
      expect(MAIN_EXTRA_TOOLS).toContain("operator_open_chat");
      // Passing on the operator's answer from a channel conversation: main's.
      expect(MAIN_EXTRA_TOOLS).toContain("operator_answer");
      expect(WORKER_TOOLS).not.toContain("operator_answer");
      expect(SUPPORT_TOOLS).not.toContain("operator_answer");
      expect(SANDBOX_BUILTINS).not.toContain("operator_answer");
      expect(COORDINATOR_TOOLS).toContain("operator_open_chat");
      expect(WORKER_TOOLS).not.toContain("operator_open_chat");
      expect(SUPPORT_TOOLS).not.toContain("operator_open_chat");
      expect(SANDBOX_BUILTINS).not.toContain("operator_open_chat");
    });
  });

  describe("models and identity", () => {
    /**
     * The operator's ruling of 2026-09-09: every agent that is not sandboxed
     * and not passthrough chooses its own model and effort. Both tools used to
     * sit in TOOLS_MODELS_ROUTING, which only main receives, so a worker or a
     * coordinator asking for either was answered `unavailable_for_agent` and
     * had no way to read or change what it was running on.
     */
    it("gives the catalogue and self-identity to every active role", () => {
      for (const tool of ["models", "whoami"]) {
        expect(TOOLS_ANY_ACTIVE).toContain(tool);
        expect(MAIN_EXTRA_TOOLS).toContain(tool);
        expect(COORDINATOR_TOOLS).toContain(tool);
        expect(WORKER_TOOLS).toContain(tool);
        // Customer-facing agents keep an operator-managed model, and the jail
        // floor is written out in full rather than derived, so neither list
        // gains a tool by a group widening above it.
        expect(SUPPORT_TOOLS).not.toContain(tool);
        expect(SANDBOX_BUILTINS).not.toContain(tool);
      }
    });

    /**
     * The line the move draws. These three change or reveal something that
     * belongs to the whole instance -- provider accounts and their credential
     * state, the routing chains every agent's turn resolves through, and the
     * process-wide model/provider cache -- so they stay main's.
     */
    it("keeps the instance-wide model surface on main alone", () => {
      expect(TOOLS_MODELS_ROUTING).toEqual(["providers_info", "routing", "harness_pools", "oc_flush_model_caches"]);
      for (const tool of TOOLS_MODELS_ROUTING) {
        expect(MAIN_EXTRA_TOOLS).toContain(tool);
        expect(COORDINATOR_TOOLS).not.toContain(tool);
        expect(WORKER_TOOLS).not.toContain(tool);
        expect(SUPPORT_TOOLS).not.toContain(tool);
        expect(SANDBOX_BUILTINS).not.toContain(tool);
        expect(TOOLS_ANY_ACTIVE).not.toContain(tool);
      }
    });
  });

  describe("the Trash", () => {
    /**
     * The trash tool lists every agent's deleted chats in every project, restores them and asks to empty them, so it
     * sits with the session recovery tools on main and nowhere else, and is owner-only besides.
     */
    it("keeps the trash tool on main alone", () => {
      expect(MAIN_EXTRA_TOOLS).toContain("trash");
      expect(COORDINATOR_TOOLS).not.toContain("trash");
      expect(WORKER_TOOLS).not.toContain("trash");
      expect(SUPPORT_TOOLS).not.toContain("trash");
      expect(SANDBOX_BUILTINS).not.toContain("trash");
      expect(TOOLS_ANY_ACTIVE).not.toContain("trash");
    });
  });

  describe("the shared instruction files", () => {
    /**
     * Frank, 22 Nov 2026: the file tools refuse ALL-AGENTS.md, HARNESS-AGENTS.md and PROJECT-AGENTS.md, and an
     * agent asks to change one with the instructions tool, on a card. Every active agent records standing rules
     * there, so every one may load it; a jailed or customer-facing agent's instructions are its own AGENTS.md alone.
     */
    it("lets every active agent load the instructions tool, and no jailed or support agent", () => {
      expect(TOOLS_ANY_ACTIVE).toContain("instructions");
      expect(MAIN_EXTRA_TOOLS).toContain("instructions");
      expect(COORDINATOR_TOOLS).toContain("instructions");
      expect(WORKER_TOOLS).toContain("instructions");
      expect(SUPPORT_TOOLS).not.toContain("instructions");
      expect(SANDBOX_BUILTINS).not.toContain("instructions");
      const support = resolveTools("support");
      expect([...(support.allow ?? []), ...(support.alsoAllow ?? [])]).not.toContain("instructions");
    });
  });

  describe("the operator's notes", () => {
    /**
     * The ruling of 2026-09-23 that retired USER.md: every non-sandboxed agent
     * reads and keeps the notes about the operator on their card; a
     * customer-facing agent gets the operator's name only, so neither the
     * support surface nor the jail floor carries the tool, and no group
     * widening above them can add it.
     */
    it("are every active role's and never a customer-facing or jailed agent's", () => {
      expect(TOOLS_ANY_ACTIVE).toContain("operator_notes");
      expect(MAIN_EXTRA_TOOLS).toContain("operator_notes");
      expect(COORDINATOR_TOOLS).toContain("operator_notes");
      expect(WORKER_TOOLS).toContain("operator_notes");
      expect(SUPPORT_TOOLS).not.toContain("operator_notes");
      expect(SANDBOX_BUILTINS).not.toContain("operator_notes");
      const support = resolveTools("support");
      expect([...(support.allow ?? []), ...(support.alsoAllow ?? [])]).not.toContain("operator_notes");
      const passthrough = resolveTools("passthrough");
      expect([...(passthrough.allow ?? []), ...(passthrough.alsoAllow ?? [])]).not.toContain("operator_notes");
    });
  });

  describe("notification modes", () => {
    /**
     * Notifications plan N-09 (D2, D3, D8): every non-sandboxed active agent
     * reads and switches notification modes on the operator's contact card
     * (confirm-token gated on non-operator turns and Urgent-goes-nowhere).
     * Support and sandboxed agents never see or load it.
     */
    it("gives notification_modes to active roles and never support or jailed agents", () => {
      expect(TOOLS_ANY_ACTIVE).toContain("notification_modes");
      expect(MAIN_EXTRA_TOOLS).toContain("notification_modes");
      expect(COORDINATOR_TOOLS).toContain("notification_modes");
      expect(WORKER_TOOLS).toContain("notification_modes");
      expect(SUPPORT_TOOLS).not.toContain("notification_modes");
      expect(SANDBOX_BUILTINS).not.toContain("notification_modes");
      expect(isWithinJailCeiling("kiosk", "notification_modes")).toBe(false);
      const support = resolveTools("support");
      expect([...(support.allow ?? []), ...(support.alsoAllow ?? [])]).not.toContain("notification_modes");
      const passthrough = resolveTools("passthrough");
      expect([...(passthrough.allow ?? []), ...(passthrough.alsoAllow ?? [])]).not.toContain("notification_modes");
      expect(getToolset("operator")?.tools).toContain("notification_modes");
    });
  });

  describe("secure vault", () => {
    it("gives the basic vault tool to ordinary active agents only", () => {
      expect(TOOLS_ANY_ACTIVE).toContain("oc_vault");
      expect(MAIN_EXTRA_TOOLS).toContain("oc_vault");
      expect(COORDINATOR_TOOLS).toContain("oc_vault");
      expect(WORKER_TOOLS).toContain("oc_vault");
      expect(SUPPORT_TOOLS).not.toContain("oc_vault");
      expect(SANDBOX_BUILTINS).not.toContain("oc_vault");
    });

    it("keeps vault administration out of every agent role", () => {
      expect(MAIN_EXTRA_TOOLS).not.toContain("oc_vault_manage");
      expect(COORDINATOR_TOOLS).not.toContain("oc_vault_manage");
      expect(WORKER_TOOLS).not.toContain("oc_vault_manage");
      expect(SUPPORT_TOOLS).not.toContain("oc_vault_manage");
      expect(SANDBOX_BUILTINS).not.toContain("oc_vault_manage");
    });
  });

  describe("project toolsets", () => {
    it("gives inspection/navigation to active roles and full administration only to main", () => {
      for (const tool of ["project_list", "project_get", "project_current", "chat_folders"]) {
        expect(TOOLS_ANY_ACTIVE).toContain(tool);
        expect(MAIN_EXTRA_TOOLS).toContain(tool);
        expect(COORDINATOR_TOOLS).toContain(tool);
        expect(WORKER_TOOLS).toContain(tool);
        expect(SUPPORT_TOOLS).not.toContain(tool);
        expect(SANDBOX_BUILTINS).not.toContain(tool);
      }
      expect(MAIN_EXTRA_TOOLS).toContain("project_admin");
      expect(MAIN_EXTRA_TOOLS).toContain("project_membership");
      expect(MAIN_EXTRA_TOOLS).toContain("project_sessions");
      expect(COORDINATOR_TOOLS).not.toContain("project_admin");
      expect(COORDINATOR_TOOLS).not.toContain("project_membership");
      expect(COORDINATOR_TOOLS).not.toContain("project_sessions");
      expect(WORKER_TOOLS).not.toContain("project_admin");
      expect(WORKER_TOOLS).not.toContain("project_membership");
      expect(WORKER_TOOLS).not.toContain("project_sessions");
      expect(SUPPORT_TOOLS).not.toContain("project_membership");
      expect(SUPPORT_TOOLS).not.toContain("project_sessions");
      expect(getToolset("project-set")?.tools).toEqual([
        "project_list",
        "project_get",
        "project_current",
        "project_skills",
        "chat_folders",
      ]);
      expect(getToolset("project-admin-set")?.tools).toEqual(
        expect.arrayContaining([
          "project_list",
          "project_get",
          "project_current",
          "project_admin",
          "project_membership",
          "project_sessions",
        ]),
      );
      expect(getTool("chat_folders")).toMatchObject({
        name: "chat_folders",
        source: "player-one",
      });
    });
  });

  /**
   * Teams (private-repo/1p/plans/teams/PLAN.md, "Tools"): reading for every
   * agent that hands work to another, changing for the main agent and a team's
   * manager. Any active agent can be a manager, so both tools are in every
   * active role's policy and `team_admin` decides who may on each call
   * (`agents/tools/teams/access.ts`). A customer-facing agent is never a member
   * and gets neither.
   */
  describe("team toolsets", () => {
    it("gives team_list and team_admin to every active role, loaded on demand", () => {
      expect(TOOLS_TEAMS).toEqual(["team_list"]);
      expect(TOOLS_TEAM_ADMIN).toEqual(["team_admin"]);
      for (const tool of ["team_list", "team_admin"]) {
        expect(TOOLS_ANY_ACTIVE).toContain(tool);
        for (const group of ["main", "coordinator", "worker"] as const) {
          expect(resolveTools(group).alsoAllow, `${group} ${tool}`).toContain(tool);
        }
      }
    });

    it("keeps both out of the support group, the jail and the system agents", () => {
      for (const tool of ["team_list", "team_admin"]) {
        expect(SUPPORT_TOOLS).not.toContain(tool);
        expect(SANDBOX_BUILTINS).not.toContain(tool);
        expect(isWithinJailCeiling("kiosk", tool), tool).toBe(false);
        const support = resolveTools("support");
        expect([...(support.allow ?? []), ...(support.alsoAllow ?? [])]).not.toContain(tool);
        expect(support.sandbox?.tools?.allow ?? []).not.toContain(tool);
        for (const group of ["engram", "passthrough"] as const) {
          const policy = resolveTools(group);
          expect([...(policy.allow ?? []), ...(policy.alsoAllow ?? [])], `${group} ${tool}`).not.toContain(tool);
        }
      }
    });

    it("leaves both with a coding agent, whose profile takes away only the web-interface tools", () => {
      // The coding profile is the worker group less WEB_INTERFACE_TOOLS. A coder starts no chats
      // (it holds teammate_send in place of teammate) but can be a team's member, so it may read
      // its team and, as a manager, change it. Loaded on demand, so its base prompt is unchanged.
      const coding = profiledToolPolicy(planProfiledCreation({ profile: "coding", deny: [] }));
      expect(coding.alsoAllow).toEqual(expect.arrayContaining(["team_list", "team_admin"]));
      for (const tool of ["team_list", "team_admin"]) {
        expect(coding.deny ?? []).not.toContain(tool);
      }
    });

    it("groups the reader alone in team-set, and the writer with it and project_membership in team-admin-set", () => {
      expect(getToolset("team-set")?.tools).toEqual(["team_list"]);
      expect(getToolset("team-admin-set")?.tools).toEqual(["team_list", "team_admin", "project_membership"]);
    });
  });

  describe("Fold runtime controls", () => {
    it("keeps Fold status and indexing control on the main management surface", () => {
      expect(TOOLS_MANAGEMENT).toEqual(expect.arrayContaining(["fold_status", "fold_indexing"]));
      expect(MAIN_EXTRA_TOOLS).toEqual(expect.arrayContaining(["fold_status", "fold_indexing"]));
      expect(COORDINATOR_TOOLS).not.toContain("fold_status");
      expect(COORDINATOR_TOOLS).not.toContain("fold_indexing");
      expect(WORKER_TOOLS).not.toContain("fold_status");
      expect(WORKER_TOOLS).not.toContain("fold_indexing");
      expect(SUPPORT_TOOLS).not.toContain("fold_status");
      expect(SANDBOX_BUILTINS).not.toContain("fold_indexing");
    });
  });

  /**
   * The 0.3.210 shakedown of tenant-1a2b3c4e (abnormality 8) found
   * `search_index_status` outside the `coder` and `general` agents' policy and
   * asked whether that was deliberate. It is: the tool answers with the
   * indexer's own URL, its version, and document and run totals for the whole
   * instance, none of it scoped to the caller. That is the same infrastructure
   * view `fold_status` gives for the other index, pinned main-only directly
   * above, and it sits in TOOLS_MANAGEMENT beside the project-admin surface.
   * The reasoning is recorded on the tool itself, in
   * `runtime/src/agents/tools/search-index-tools.ts`.
   *
   * `general` and `coder` are both worker-grouped, so WORKER_TOOLS is the
   * list that decides for both.
   */
  describe("search index controls", () => {
    it("keeps the indexer's status and rebuild on the main management surface", () => {
      expect(TOOLS_MANAGEMENT).toEqual(expect.arrayContaining(["search_index_status", "search_reindex"]));
      expect(MAIN_EXTRA_TOOLS).toEqual(expect.arrayContaining(["search_index_status", "search_reindex"]));
      for (const role of [COORDINATOR_TOOLS, WORKER_TOOLS, SUPPORT_TOOLS, SANDBOX_BUILTINS]) {
        expect(role).not.toContain("search_index_status");
        expect(role).not.toContain("search_reindex");
      }
      expect(resolveTools("worker").alsoAllow ?? []).not.toContain("search_index_status");
    });

    it("gives the search itself to every active internal role", () => {
      expect(MAIN_EXTRA_TOOLS).toContain("search_query");
      expect(COORDINATOR_TOOLS).toContain("search_query");
      expect(WORKER_TOOLS).toContain("search_query");
      expect(SUPPORT_TOOLS).not.toContain("search_query");
      expect(resolveTools("worker").alsoAllow ?? []).toContain("search_query");
    });

    it("bundles all three in one toolset, so only main can load it whole", () => {
      expect(getToolset("search-admin")?.tools).toEqual(["search_index_status", "search_reindex", "search_query"]);
    });
  });

  describe("backup_status and import-export (D-1208)", () => {
    it("gives every active agent backup_status through TOOLS_IMPORT_EXPORT while keeping oc_cron main-only", () => {
      expect(TOOLS_IMPORT_EXPORT).toContain("backup_status");
      expect(TOOLS_MANAGEMENT).not.toContain("backup_status");
      expect(getToolset("import-export")?.tools).toEqual(TOOLS_IMPORT_EXPORT);

      expect(MAIN_EXTRA_TOOLS).toContain("backup_status");
      expect(COORDINATOR_TOOLS).toContain("backup_status");
      expect(WORKER_TOOLS).toContain("backup_status");
      expect(resolveTools("worker").alsoAllow ?? []).toContain("backup_status");

      expect(MAIN_EXTRA_TOOLS).toContain("oc_cron");
      expect(WORKER_TOOLS).not.toContain("oc_cron");
      expect(resolveTools("worker").alsoAllow ?? []).not.toContain("oc_cron");

      expect(SUPPORT_TOOLS).not.toContain("backup_status");
      expect(SANDBOX_BUILTINS).not.toContain("backup_status");
      expect(isWithinJailCeiling("kiosk", "backup_status")).toBe(false);
      for (const group of ["support", "engram", "passthrough"] as const) {
        const policy = resolveTools(group);
        expect([...(policy.allow ?? []), ...(policy.alsoAllow ?? [])], group).not.toContain("backup_status");
      }
    });
  });

  describe("browser handoff toolset", () => {
    it("loads the tabs tool with browser access, for the browser handoff", () => {
      expect(getToolset("web")?.tools).toEqual(["web_search", "web_fetch", "oc_browser", "panels"]);
    });
  });

  describe("typed team chat", () => {
    it("is available to every active internal role but not support", () => {
      expect(TOOLS_COMMUNICATION).toContain("teammate");
      expect(MAIN_EXTRA_TOOLS).toContain("teammate");
      expect(COORDINATOR_TOOLS).toContain("teammate");
      expect(WORKER_TOOLS).toContain("teammate");
      expect(SUPPORT_TOOLS).not.toContain("teammate");
      expect(SANDBOX_BUILTINS).not.toContain("teammate");
    });

    it("loads only the canonical messaging tool through current discovery paths", () => {
      expect(getToolset("teammates")?.tools).toContain("teammate");
      expect(getToolset("sessions")?.tools).toContain("teammate");
      expect(getToolset("teammates")?.tools).not.toContain("oc_agent_chat");
      expect(getToolset("sessions")?.tools).not.toContain("oc_agent_chat");
      expect(getToolset("sessions")?.tools).not.toContain("oc_sessions_send");
      expect(getToolset("sessions")?.tools).not.toContain("oc_sessions_yield");
      expect(getToolset("sessions")?.tools).not.toContain("oc_sessions_spawn");
    });
  });

  describe("ACP coding harness", () => {
    // `oc_sessions_spawn` in an agent's tools is the mark of "may start harness agents", read by the harness rules
    // alone (the orchestrator, 21 Nov 2026); the toolset that loaded it went with sessions_spawn's ACP route.
    it("keeps the mark of who may start harness agents separate from Player One-agent messaging", () => {
      expect(TOOLS_ACP_HARNESS).toEqual(["oc_sessions_spawn"]);
      expect(MAIN_EXTRA_TOOLS).toContain("oc_sessions_spawn");
      expect(COORDINATOR_TOOLS).toContain("oc_sessions_spawn");
      expect(WORKER_TOOLS).toContain("oc_sessions_spawn");
      expect(SUPPORT_TOOLS).not.toContain("oc_sessions_spawn");
      expect(SANDBOX_BUILTINS).not.toContain("oc_sessions_spawn");
      expect(getToolset("coding-harness")).toBeUndefined();
    });
  });

  describe("TOOLS_COORDINATOR_ONLY", () => {
    it("contains the four canonical coord-only verbs", () => {
      for (const t of COORD_ONLY_TOOLS) {
        expect(TOOLS_COORDINATOR_ONLY).toContain(t);
      }
    });

    it("does NOT leak into TOOLS_ORCHESTRATION (would defeat the isolation)", () => {
      for (const t of COORD_ONLY_TOOLS) {
        expect(TOOLS_ORCHESTRATION).not.toContain(t);
      }
    });
  });

  describe("TOOLS_SESSIONS", () => {
    it("does NOT contain worker-inspection tools (they belong in TOOLS_ORCHESTRATION only)", () => {
      for (const t of WORKER_INSPECTION_TOOLS) {
        expect(TOOLS_SESSIONS).not.toContain(t);
      }
    });
  });

  describe("session report inspection", () => {
    it("is discoverable and loadable by every trusted internal role", () => {
      expect(TOOLS_OC_SESSION_INSPECT).toContain("session_reports");
      expect(MAIN_EXTRA_TOOLS).toContain("session_reports");
      expect(COORDINATOR_TOOLS).toContain("session_reports");
      expect(WORKER_TOOLS).toContain("session_reports");
      expect(SUPPORT_TOOLS).not.toContain("session_reports");
      expect(SANDBOX_BUILTINS).not.toContain("session_reports");
      expect(getTool("session_reports")).toMatchObject({
        name: "session_reports",
        source: "player-one",
      });
    });
  });

  describe("main (MAIN_EXTRA_TOOLS)", () => {
    it("does NOT have coordinator-only tools", () => {
      for (const t of COORD_ONLY_TOOLS) {
        expect(MAIN_EXTRA_TOOLS).not.toContain(t);
      }
    });

    it("HAS read-only orchestration tools", () => {
      for (const t of READ_ONLY_ORCHESTRATION) {
        expect(MAIN_EXTRA_TOOLS).toContain(t);
      }
    });

    it("HAS operator-driven lifecycle tools", () => {
      for (const t of OPERATOR_LIFECYCLE) {
        expect(MAIN_EXTRA_TOOLS).toContain(t);
      }
    });

    it("HAS worker-inspection tools (heal / job-debugger / flowdown-compile / ui-jobs all use them)", () => {
      for (const t of WORKER_INSPECTION_TOOLS) {
        expect(MAIN_EXTRA_TOOLS).toContain(t);
      }
    });
  });

  describe("coordinator (COORDINATOR_TOOLS)", () => {
    it("can discover agents before selecting a task worker", () => {
      expect(COORDINATOR_TOOLS).toContain("oc_agents_list");
    });

    it("HAS the coordinator-only tools", () => {
      for (const t of COORD_ONLY_TOOLS) {
        expect(COORDINATOR_TOOLS).toContain(t);
      }
    });

    it("HAS worker-inspection tools", () => {
      for (const t of WORKER_INSPECTION_TOOLS) {
        expect(COORDINATOR_TOOLS).toContain(t);
      }
    });

    it("HAS the read + lifecycle surface", () => {
      for (const t of [...READ_ONLY_ORCHESTRATION, ...OPERATOR_LIFECYCLE]) {
        expect(COORDINATOR_TOOLS).toContain(t);
      }
    });

    it("HAS the run lifecycle tools", () => {
      for (const t of ["run_create", "run_start", "run_complete"]) {
        expect(COORDINATOR_TOOLS).toContain(t);
      }
    });
  });

  describe("worker (WORKER_TOOLS)", () => {
    it("does NOT have coordinator-only tools", () => {
      for (const t of COORD_ONLY_TOOLS) {
        expect(WORKER_TOOLS).not.toContain(t);
      }
    });

    it("does NOT have worker-inspection tools (workers don't poke siblings)", () => {
      for (const t of WORKER_INSPECTION_TOOLS) {
        expect(WORKER_TOOLS).not.toContain(t);
      }
    });

    it("HAS the caller-facing job creator lifecycle", () => {
      for (const t of TOOLS_JOB_CREATOR) {
        expect(WORKER_TOOLS).toContain(t);
      }
    });

    it("does NOT have operator-grade job and run controls", () => {
      for (const t of ["job_delete", "job_workspace_repair", "run_create", "run_start", "run_complete"]) {
        expect(WORKER_TOOLS).not.toContain(t);
      }
    });

    it("HAS worker-side task verbs (the worker's own lane)", () => {
      // task_add stays on workers despite being coord-typical: the lane
      // guard in runtime/src/jobs/model/task-authorise.ts refuses cross-lane
      // adds server-side, and within-lane no worker skill calls task_add.
      for (const t of ["task_complete", "task_fail", "task_drop", "task_link_session"]) {
        expect(WORKER_TOOLS).toContain(t);
        // Sanity: those tools live in TOOLS_WORKER_TASK as the upstream group.
        expect(TOOLS_WORKER_TASK).toContain(t);
      }
    });
  });

  describe("support (SUPPORT_TOOLS)", () => {
    // Support is an EXCLUSIVE allowlist -- only what's in the array is
    // reachable. We assert none of the orchestration verbs are reachable.
    it("does NOT have any orchestration verbs", () => {
      const denied = [
        ...COORD_ONLY_TOOLS,
        ...TOOLS_JOB_CREATOR,
        ...WORKER_INSPECTION_TOOLS,
        ...READ_ONLY_ORCHESTRATION,
        ...OPERATOR_LIFECYCLE,
        "task_spawn_worker",
        "task_add",
        "task_complete",
        "task_fail",
      ];
      for (const t of denied) {
        expect(SUPPORT_TOOLS).not.toContain(t);
      }
    });
  });

  describe("workspace cloud sync (TOOLS_WORKSPACE_CLOUD)", () => {
    // Operator-grade surface: connect hands out OAuth consent URLs for the
    // operator's cloud accounts; attach/detach/sync mutate what syncs into
    // workspaces. None of the tools are caller-scoped (any workspace id,
    // global account list), so even the read-only status tool must stay out
    // of every sandbox-reachable list. See the group comment in
    // agent-tool-groups.ts.
    it("is on main and ONLY main", () => {
      for (const t of TOOLS_WORKSPACE_CLOUD) {
        expect(MAIN_EXTRA_TOOLS).toContain(t);
        expect(COORDINATOR_TOOLS).not.toContain(t);
        expect(WORKER_TOOLS).not.toContain(t);
      }
    });

    it("never enters the support allowlist or the sandbox jail floor", () => {
      for (const t of TOOLS_WORKSPACE_CLOUD) {
        expect(SUPPORT_TOOLS).not.toContain(t);
        expect(SANDBOX_BUILTINS).not.toContain(t);
      }
    });
  });

  describe("invariants across groups", () => {
    it("every COORD_ONLY tool appears in coordinator but not main or worker", () => {
      for (const t of COORD_ONLY_TOOLS) {
        expect(COORDINATOR_TOOLS).toContain(t);
        expect(MAIN_EXTRA_TOOLS).not.toContain(t);
        expect(WORKER_TOOLS).not.toContain(t);
      }
    });

    it("every WORKER_INSPECTION tool appears in main and coordinator but not worker", () => {
      for (const t of WORKER_INSPECTION_TOOLS) {
        expect(MAIN_EXTRA_TOOLS).toContain(t);
        expect(COORDINATOR_TOOLS).toContain(t);
        expect(WORKER_TOOLS).not.toContain(t);
      }
    });
  });
});
