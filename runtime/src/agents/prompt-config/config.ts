/**
 * Per-agent prompt configuration.
 *
 * Controls what gets injected into each agent's LLM prompt:
 * - Base system prompt mode (custom / none)
 * - Bootstrap file toggles (AGENTS.md, ROLE.md, etc.)
 * - Custom file injection (e.g. engram/memory.md)
 * - Plugin context toggles (job context, updates, skill preloading)
 * - Custom prepend/append text
 *
 * Config is stored as prompt-config.json in each agent's workspace root.
 *
 * This is the LAST word before the system prompt is assembled, so its output
 * is prompt-visible content: `getEffectiveSkillsConfig` and
 * `getEffectiveToolsConfig` decide the exact lists a turn is built from.
 * Behaviour is pinned by `platform-tests/unit/prompt-config-precedence.test.ts`
 * (relations plus byte-exact lists for the shipped roles) and
 * `platform-tests/unit/prompt-config-store.test.ts` (the file, the boot strips, the
 * cache). Moved out of `plugin/src/prompt-config.ts` by chunk 13; plugin code
 * reaches it through `player-one/plugin-sdk/player-one-prompt-config`.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { normalizeLegacySkillIds } from "../../canon/legacy-names.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import { NANO_BASELINE, SANDBOX_REQUIRED, SECURITY } from "../agent-profiles/layers.js";
import { exactAgentProfile } from "../agent-profiles/row.js";
import {
  AGENT_PROFILES,
  UNKEYED_FORCE_LOADED_SKILLS,
  isAgentProfileId,
  profileForRoleHint,
  type AgentProfileId,
  type PromptConfigShape,
} from "../agent-profiles/table.js";
import {
  WORKER_KIND_IDS,
  workerKindForceLoadedSkills,
  workerKindHintedSkills,
} from "../agent-profiles/worker-kinds.js";
import { jailCeiling } from "../sandbox/jail-floor.js";
import { listToolsForAgent } from "../tools/dynamic/catalogue.js";
import { installForceLoadAdds, isStaleForceLoadedSkill, withOperatorForceLoads } from "./operator-force-load.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SkillsConfig {
  /** Skills with full SKILL.md content injected into the system prompt. */
  forceLoaded: string[];
  /** Skills shown as name + description hints in the prompt. Empty = role defaults. */
  hinted: string[];
}

export interface ToolsConfig {
  /** Tool names whose full schema is sent on the API tools field every turn. */
  forceLoaded: string[];
  /** Tool names rendered as a one-line hint in the system prompt. Empty = role defaults. */
  hinted: string[];
}

export interface PromptConfig {
  version: 1 | 2;
  basePrompt: {
    /** "custom" = the prompt builder writes the whole system prompt, or `customText` when there is one;
     *  "none" = suppress the native prompt (passthrough, and Engram, whose prompt Player One supplies). */
    mode: "none" | "custom";
    customText?: string;
  };
  bootstrap: {
    /** Toggle standard bootstrap files on/off. Key = filename, value = enabled.
     *  Files not listed default to true (enabled). */
    standard: Record<string, boolean>;
    /** Additional files to inject from the workspace. */
    custom: Array<{ path: string; enabled: boolean }>;
  };
  plugin: {
    /** Inject job/task context for orchestration agents. */
    jobContext: boolean;
    /** Inject skill preload directives on first turn. */
    skillPreload: boolean;
    /** Inject plugin update notices. */
    updates?: boolean;
    /** Optional text prepended to the system prompt. */
    prependText?: string;
    /** Optional text appended to the system prompt. */
    appendText?: string;
  };
  /** Tiered skill visibility config. Added in version 2. */
  skills?: SkillsConfig;
  /** Tiered tool visibility config. Optional; defaults via getEffectiveToolsConfig. */
  tools?: ToolsConfig;
}

export type SkillsRoleHint =
  | "main"
  | "coordinator"
  | "general"
  | "coder"
  | "writer"
  | "designer"
  | "researcher"
  | "sysadmin"
  | "debugger"
  | "engram"
  | "passthrough"
  | "sandbox";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Bootstrap files that Player One auto-injects from the workspace root.
 *
 * Split into two categories:
 * - ALWAYS_LOADED: Player One loads these unconditionally (if they exist). Not user-toggleable.
 * - USER_TOGGLEABLE: Files the user can enable/disable via the prompt config UI.
 *
 * MEMORY.md / memory.md are Player One's native memory slots (loaded only if present on disk).
 * ENGRAM.md is NOT a standard Player One file -- if needed, add it as a custom file.
 * USER.md is not one either: what an agent knows about the operator comes from
 * the operator's contact card (`agents/prompt/operator-section.ts`), and a
 * USER.md left in a workspace is never loaded (operator ruling, 2026-09-23).
 */
const ALWAYS_LOADED_FILES = ["BOOTSTRAP.md", "ONBOARDING.md"] as const;

/**
 * The always-loaded files are the self-onboarding playbooks: an agent follows
 * one until `onboarding_complete` clears it. A sandboxed agent has no
 * `onboarding_complete` (operator ruling, 2026-10-20) and its owner sets it
 * up, so the bootstrap hook leaves these out of a jailed agent's prompt.
 */
export function isSelfOnboardingPlaybook(filename: string): boolean {
  return (ALWAYS_LOADED_FILES as readonly string[]).includes(filename);
}

const USER_TOGGLEABLE_FILES = [
  "AGENTS.md",
  "ROLE.md",
  "SENTRY.md",
  "SOUL.md",
  "IDENTITY.md",
  "TOOLS.md",
  "MEMORY.md",
  "memory.md",
] as const;

/** Files that are OFF by default (Player One core injects these but we strip them). */
const DEFAULT_OFF_FILES: ReadonlySet<string> = new Set(["SENTRY.md", "SOUL.md", "IDENTITY.md", "TOOLS.md"]);

/**
 * Files that are ALWAYS stripped from bootstrap, regardless of config.
 * These are permanently disabled -- the bootstrap hook force-removes them
 * even if the user's prompt-config.json explicitly enables them.
 */
export const FORCE_DISABLED_FILES: readonly string[] = ["SOUL.md", "IDENTITY.md", "TOOLS.md"];

/**
 * Skills that are ALWAYS stripped from any agent's force-loaded list,
 * regardless of role defaults or per-agent overrides. Use this to retire
 * skills that have been demoted to hint-only -- without this guard, an
 * operator who had previously clicked Save in PromptTab while the skill
 * was in the defaults now has it pinned in their prompt-config.json
 * forever, and changing the defaults won't help them.
 *
 * Layers of enforcement:
 *   1. `getDefaultForceLoadedSkills` filters its return so role defaults
 *      can never include a deprecated entry, even by accident.
 *   2. `getEffectiveSkillsConfig` filters the resolved list so a stale
 *      persisted config never renders into the system prompt.
 *   3. The boot's prompt-config pass (`reconcilePromptConfigsAtBoot`, run
 *      by core agent provisioning) rewrites any prompt-config.json that
 *      still has these entries on disk, so the file matches the runtime.
 *
 * To retire another force-loaded skill: add its name here. For a RENAME,
 * add the OLD name (the new one arrives via the role defaults / baseline
 * merge). No new migration code needed; the existing path catches it on
 * next boot. A nano-* skill needs no entry: once neither the bundle nor an
 * operator package ships it, the same layers drop it as stale
 * (operator-force-load.ts), and a package that still adds it keeps it.
 */
export const DEPRECATED_FORCE_LOADED_SKILLS: readonly string[] = [
  "agent-core", // -> split into the nano-* skills (2026-04-16)
  "work-router", // -> found by context_search (searchable since 2026-11-08); never force-loaded
  "nano-handoff", // -> nano-delegate (handoff removal, 2026-06-29)
  "agent-security", // -> nano-agent-security (nano-* rename, 2026-07-01)
  "context-search", // -> search-router; the replacement is search-only
  "nano-good-citizen", // -> covered by nano-guard (hammering) and nano-silent-reply (group chats), 2026-09-16
  "team-management", // -> retired with team pages (Teams, 2026-11-11); team-manage is found by context_search
];

/**
 * Tool force-load entries that must never survive into the prompt, even from
 * stale per-agent prompt-config.json files. `*` used to mean "attach every
 * registered tool" for coordinators; it solved missing-schema stalls but made
 * the coordinator surface noisy enough to pick adjacent wrong tools. The
 * coordinator now has an explicit lifecycle kernel plus specialist toolsets.
 * `tools_search` left the kernel on 2026-11-07: the hydrated context_search
 * judges and attaches tools itself, so a persisted pin of it is stripped too.
 */
export const DEPRECATED_FORCE_LOADED_TOOLS: readonly string[] = ["*", "oc_vault_manage", "tools_search"];

/** All standard bootstrap file names (for hook filtering). */
export const STANDARD_BOOTSTRAP_FILES = [...ALWAYS_LOADED_FILES, ...USER_TOGGLEABLE_FILES] as const;

/** Files shown in the UI toggle list (excludes always-loaded files). */
export const TOGGLEABLE_BOOTSTRAP_FILES = USER_TOGGLEABLE_FILES;

/** The per-agent prompt configuration file, in the agent's workspace. */
export const PROMPT_CONFIG_FILENAME = "prompt-config.json";

// ---------------------------------------------------------------------------
// Tiered skills defaults (role-based, max 10 hinted per agent)
// ---------------------------------------------------------------------------

/** Max hinted skills per agent. Applies to main / coordinator / flowdown-compiler,
 * which still carry COMMON_HINTS + role-specific hints; worker roles keep only
 * genuinely additive domain hints and stay well under the cap. */
const HINT_CAP = 13;

/**
 * Default hinted skills per agent role/id, read from the agent-profile table
 * and the worker kinds (agents/agent-profiles/), which hold the lists and the
 * reason for each. Capped at HINT_CAP (via slice in getDefaultHintedSkills).
 * Every role keeps only hints that nothing in its force-loaded set already
 * names (see COMMON_HINTS in agent-profiles/layers.ts for the rule); the `skills-hint-redundancy` unit test
 * pins it.
 */
export const ROLE_HINT_DEFAULTS: Record<string, string[]> = {
  main: [...AGENT_PROFILES.main.hintedSkills],
  coordinator: [...AGENT_PROFILES.coordinator.hintedSkills],
  general: workerKindHintedSkills("general"),
  "flowdown-compiler": workerKindHintedSkills("flowdown-compiler"),
  coder: workerKindHintedSkills("coder"),
  writer: workerKindHintedSkills("writer"),
  designer: workerKindHintedSkills("designer"),
  researcher: workerKindHintedSkills("researcher"),
  sysadmin: workerKindHintedSkills("sysadmin"),
  debugger: workerKindHintedSkills("debugger"),
  engram: [...AGENT_PROFILES.engram.hintedSkills],
  passthrough: [...AGENT_PROFILES.passthrough.hintedSkills],
};

// Fallback for any worker id not matched above (e.g. a forged worker whose role
// could not be inferred). Lean, like every other worker role.
const DEFAULT_HINTS: readonly string[] = AGENT_PROFILES.worker.hintedSkills;

/**
 * Hinted skills ALWAYS stripped from a WORKER agent's persisted `skills.hinted`
 * on boot (agent-provision.ts), regardless of what the forge baked in at create
 * time. These are the legacy platform/meta hints whose capability a worker now
 * reaches through an always-on tool (context_search, whose judge reads every
 * searchable skill's description) -- so hinting them is pure duplicative token
 * cost. The strip
 * removes ONLY these names, so an agent's genuine per-pack hints (e.g. a content
 * agent's seo-* / content-* skills) are preserved.
 *
 * This worker-only list is applied by the on-disk boot strip, not by
 * getDefaultHintedSkills or getEffectiveSkillsConfig, because main and
 * coordinator legitimately keep several of these names. Retired names that
 * apply to every role live separately in RETIRED_HINTED_SKILLS and have both
 * runtime and boot-time guards.
 *
 * To retire another default worker hint, add its name here. This is intentionally
 * the former worker-facing platform/meta tail, plus the legacy `general` extras
 * (google-workspace, web-tools, sidecar) and
 * the older `fold-search` alias -- kept as an explicit list (not derived) so it's
 * obvious which names get retired.
 */
export const DEPRECATED_HINTED_SKILLS: readonly string[] = [
  "things-we-can-do",
  "agent-ops",
  "player-one-system",
  "skill-learning",
  "fold-api",
  "fold-search",
  "search-index",
  "toolbox",
  "keiro",
  "playwright",
  "google-workspace",
  "web-tools",
  "sidecar",
  // Retired outright (not router-covered): the skill was hardwired to a
  // nonexistent private project and is pruned from the bundle (2026-07-02).
  "fact-checker",
];

/** Retired hinted names stripped for every role, including router roles. */
export const RETIRED_HINTED_SKILLS: readonly string[] = [
  "context-search", // -> search-router; no replacement default hint
  "user-prompt", // -> removed 2026-10-08 with its tool; cards replace it (ui-cards DECISIONS 48)
  "work-router", // -> found by context_search (searchable since 2026-11-08); never hinted
  "agent-memory", // ordinary saves go straight through nano-saving-memory + save_memory
  "team-management", // -> retired with team pages (Teams, 2026-11-11); team-manage is found by context_search
];

/**
 * Default force-loaded skills per agent role/id, read from the agent-profile
 * table and the worker kinds (agents/agent-profiles/); the nano-skill layers
 * they are built from are in agent-profiles/layers.ts.
 *
 * Ordering within each list is retained inside the shared and role-specific
 * cache groups. Universal nano-skills lead the shared prefix; role identity,
 * responsibilities and domain skills follow after the shared boundary.
 * `sandbox` is keyed by the literal pseudo-role so callers can request it when
 * they know the agent is sandboxed (getDefaultForceLoadedSkillsForAgent).
 */
export const ROLE_FORCE_DEFAULTS: Record<string, string[]> = {
  main: [...AGENT_PROFILES.main.forceLoadedSkills],
  coordinator: [...AGENT_PROFILES.coordinator.forceLoadedSkills],
  ...Object.fromEntries(WORKER_KIND_IDS.map((kind) => [kind, workerKindForceLoadedSkills(kind)])),
  engram: [...AGENT_PROFILES.engram.forceLoadedSkills],
  passthrough: [...AGENT_PROFILES.passthrough.forceLoadedSkills],
  sandbox: [...AGENT_PROFILES.public.forceLoadedSkills],
};

/** Fallback baseline for any agent id not in ROLE_FORCE_DEFAULTS. */
const DEFAULT_FORCE: readonly string[] = UNKEYED_FORCE_LOADED_SKILLS;

/** Get the default hinted skills for an agent (by id or role). */
export function getDefaultHintedSkills(agentId: string): string[] {
  return (ROLE_HINT_DEFAULTS[agentId] ?? [...DEFAULT_HINTS])
    .filter((name) => !RETIRED_HINTED_SKILLS.includes(name))
    .slice(0, HINT_CAP);
}

/**
 * Resolve the agent's effective hinted skill names as a Set.
 *
 * Honours per-agent PromptConfig overrides when a workspace is available;
 * otherwise falls back to role defaults. Used by search to boost skills the
 * agent already sees in its prompt -- a small nudge so near-tie matches
 * surface from the agent's own toolkit, not enough to leapfrog genuinely
 * better non-hinted matches.
 */
export async function resolveEffectiveHintedSkills(agentId: string, workspaceDir?: string): Promise<Set<string>> {
  if (workspaceDir) {
    try {
      const config = await getPromptConfigCached(workspaceDir);
      const effective = getEffectiveSkillsConfig(config, agentId, false);
      return new Set(effective.hinted);
    } catch {
      // fall through to role defaults
    }
  }
  return new Set(getDefaultHintedSkills(agentId));
}

/** Get the default force-loaded skills for an agent (by id or role).
 *  Deprecated entries are always stripped (see DEPRECATED_FORCE_LOADED_SKILLS). */
export function getDefaultForceLoadedSkills(agentId: string): string[] {
  const list = ROLE_FORCE_DEFAULTS[agentId] ?? [...DEFAULT_FORCE];
  return list.filter((s) => !DEPRECATED_FORCE_LOADED_SKILLS.includes(s));
}

export interface CacheSharedSkillNames {
  /** Force-loaded bodies present in every ordinary, non-sandbox role. */
  forceLoaded: ReadonlySet<string>;
  /** Hinted catalogue rows present in every ordinary, non-sandbox role. */
  hinted: ReadonlySet<string>;
}

const CACHE_SHARED_ROLE_IDS = Object.keys(ROLE_FORCE_DEFAULTS).filter(
  (role) => role !== "engram" && role !== "passthrough" && role !== "sandbox",
);

function intersectRoleSkillDefaults(getDefaults: (role: string) => readonly string[]): string[] {
  const [firstRole, ...remainingRoles] = CACHE_SHARED_ROLE_IDS;
  if (!firstRole) {
    return [];
  }
  const remainingSets = remainingRoles.map((role) => new Set(getDefaults(role)));
  return getDefaults(firstRole).filter((name) => remainingSets.every((roleSkills) => roleSkills.has(name)));
}

const CACHE_SHARED_SKILL_NAMES: CacheSharedSkillNames = {
  forceLoaded: new Set(intersectRoleSkillDefaults(getDefaultForceLoadedSkills)),
  hinted: new Set(intersectRoleSkillDefaults(getDefaultHintedSkills)),
};

let cacheSharedWithAdds: { adds: readonly string[]; names: CacheSharedSkillNames } | undefined;

/**
 * Skill names that can safely lead every ordinary agent prompt. The sets are
 * derived from role defaults so adding or removing a universal skill updates
 * cache ordering through the same source of truth as prompt configuration.
 * The install's operator additions join them: they go wherever `nano-guard`
 * goes, which is every ordinary role, so they belong to the shared prefix.
 * Built on first use, after the packages are read, and again only when they
 * change (a test installing another set).
 */
export function getCacheSharedSkillNames(): CacheSharedSkillNames {
  const adds = installForceLoadAdds();
  if (adds.length === 0) {
    return CACHE_SHARED_SKILL_NAMES;
  }
  if (cacheSharedWithAdds?.adds !== adds) {
    cacheSharedWithAdds = {
      adds,
      names: {
        forceLoaded: new Set([...CACHE_SHARED_SKILL_NAMES.forceLoaded, ...adds]),
        hinted: CACHE_SHARED_SKILL_NAMES.hinted,
      },
    };
  }
  return cacheSharedWithAdds.names;
}

/**
 * TEMPORARY experiment switch: drop the catalogue tables from the base prompt.
 *
 * Set `PLAYER_ONE_HIDE_PROMPT_CATALOGUES=1` and the hinted-skills tables
 * (`## Available Skills` / `## Additional Skills` / `## Agent Skills`), the
 * hinted-tools table (`## Available Tools`) and the toolsets table all render
 * empty. Nothing else changes: force-loaded skills and tools are untouched,
 * and every catalogued entry stays reachable through `context_search`,
 * `skills_load`, `tools_search` and `tools_load`.
 *
 * The point is to measure what those tables are actually buying. They are the
 * largest variable block in the prompt, and the same ground is covered by the
 * search tools; if agents cope without them, the tables should be replaced by
 * feeding the list into `context_search` rather than into every prompt.
 *
 * Env-only and read per call, so it flips with a runtime restart and no
 * deploy. Delete this switch once the question is settled.
 */
export function arePromptCataloguesHidden(): boolean {
  return /^(1|true|yes|on)$/i.test((process.env.PLAYER_ONE_HIDE_PROMPT_CATALOGUES ?? "").trim());
}

// ---------------------------------------------------------------------------
// Tiered tools defaults (mirrors the skills tier model -- see
// private-repo/1p/plans/tiered-tools-visibility/PLAN.md). Force-loaded = full schema on
// the API tools field every turn. Hinted = a one-line `name -- description`
// row in the `## Available Tools` table in the system prompt; agent calls
// `tools_load` to pull the full schema in for the rest of the session.
// Discoverable = registry minus the two; found via `tools_search`.
// ---------------------------------------------------------------------------

/**
 * Discovery + memory kernel that every active agent loads, regardless of role.
 * Lets any agent search for skills/tools/context and load what it needs.
 * `context_search` is the unified Fold + FTS + skills + flows + tools fan-out
 * (see plugin/src/tools/context-search.ts).
 *
 * Retired from the kernel (2026-08-05, operator directive): `summarise_file`,
 * `skills_search` and `oc_context_usage`. They are now progressively loaded
 * for every loader-capable agent, like the rest of the catalogue. All three
 * stay in the role allowlists (TOOLS_ANY_ACTIVE / TOOLS_SEARCH), so they are
 * hinted in `## Available Tools` and attach through `tools_load`.
 *
 * Jailed agents are a separate story and have their own list below
 * (TOOLS_JAILED_KERNEL): they have no `tools_load` (see requiresToolLoader in
 * tools-visibility.ts) and their hints are suppressed, so a tool missing from
 * their list is unreachable, not deferred.
 */
export const TOOLS_DISCOVERY_KERNEL = [
  // Every trusted team-chat participant must be able to answer an incoming
  // teammate message without loading another tool first. Jailed agents use
  // TOOLS_JAILED_KERNEL and never receive team chat.
  "teammate",
  // The one search primitive in the kernel: a unified Fold + FTS + skills +
  // flows + tools fan-out, so skill and tool discovery both start here.
  // `skills_search` is deliberately NOT in the kernel -- it is a narrower
  // second-pass search that the agent loads on demand like any other tool.
  "context_search",
  "skills_load",
  // `tools_search` left the kernel on 2026-11-07 (Frank): the hydrated
  // context_search judges every tool, MCP tools included, and attaches what a
  // brief needs in the same call, while tools_search only keyword-matched and
  // invited repeated manual searches (nine on one mai probe). It stays
  // loadable by name.
  "tools_load",
  // Secure-item discovery and purpose-bound access is a basic capability for
  // every ordinary agent. The runtime factory still excludes sandbox and
  // passthrough agents even if a stale config names it.
  "oc_vault",
  // save_memory is force-loaded for every non-passthrough agent. Earlier
  // it was kernel-excluded for schema-weight reasons, but Frank's
  // directive: the save step of search/work/save is universal and
  // must not require a tools_load round-trip. Per-system access checks
  // (memory_systems.access_json) still gate WHICH systems an agent can
  // write into.
  "save_memory",
  "todo",
];

/**
 * Worker / general kernel, extracted so the two roles can share it.
 *
 * The task lifecycle (task_claim / task_link_session / task_complete /
 * task_fail / task_submit_plan / task_log / task_attach) is DEFERRED, not
 * removed: every one of those tools stays in the worker allowlist via
 * TOOLS_WORKER_TASK, so the worker attaches them with a single
 * `tools_load({ toolsets: ["job-manage"] })` at the top of a task. A worker only
 * needs them when it is actually running a task, and the job-worker skill
 * already starts with a verb (`task_link_session`) that was never in this
 * kernel -- so the first-call load is the existing path, not a new one.
 *
 * Do NOT confuse this with dropping them from the role's tool policy. That
 * happened once for `general` and broke job execution outright: the tools were
 * unreachable, not deferred.
 *
 * `write` is deferred alongside them: `edit` covers changes to a file that
 * already exists, which is most of the work, and creating a new file is a
 * deliberate enough act to be worth a load. This currently leaves the worker
 * kernel identical to main's -- intentional for now, but they stay separate
 * lists because the roles are free to diverge again.
 */

/** The discovery kernel as it stood before the lean kernel, for spotting stored copies. */
const OLD_DISCOVERY_KERNEL = [
  "teammate",
  "context_search",
  "skills_load",
  "tools_search",
  "tools_load",
  "oc_vault",
  "save_memory",
  "todo",
];

/** The coordinator's run-control extras before the lean kernel. */
const OLD_COORDINATOR_EXTRAS = [
  "read",
  "write",
  "workspace_list_files",
  "workspace_read_file",
  "workspace_write_file",
  "task_add",
  "task_fail",
  "task_drop",
  "task_retry",
  "task_spawn_worker",
  "job_status",
  "job_cancel",
  "job_resume",
  "job_request_input",
  "job_provide_input",
  "run_complete",
  "job_close",
  "worker_list",
  "worker_status",
  "worker_cancel",
  "session_digest",
  "operator_ask",
  "operator_notify",
  "operator_open_chat",
];

/**
 * The role defaults before the lean kernel, as provisioning persisted them into
 * prompt-config.json (with and without `tools_search`). A stored list equal to
 * one of these is an old default, not an operator's choice, so it reads as the
 * current default; any other stored list is the operator's and wins as before.
 */
const SUPERSEDED_TOOL_DEFAULTS: readonly (readonly string[])[] = [
  ["read", "edit", "exec"],
  OLD_COORDINATOR_EXTRAS,
  ["read", "edit", "exec", "flow_build"],
  ["read", "write"],
].flatMap((extras) => [
  [...OLD_DISCOVERY_KERNEL, ...extras],
  [...OLD_DISCOVERY_KERNEL.filter((name) => name !== "tools_search"), ...extras],
]);

function isSupersededToolDefault(stored: readonly string[]): boolean {
  const key = [...new Set(stored)].toSorted().join(",");
  return SUPERSEDED_TOOL_DEFAULTS.some((old) => [...new Set(old)].toSorted().join(",") === key);
}

/** Whether an agent takes the lean kernel: every active, non-jailed agent. */
function usesLeanToolKernel(agentId: string): boolean {
  return agentId !== "passthrough" && agentId !== "engram";
}

/**
 * Default force-loaded tools per role. Every role inherits the discovery
 * kernel; role-specific tools cover the calls the agent makes constantly
 * (file ops for active agents, run control for coordinators). Anything a role
 * needs only while doing a particular kind of work -- the task lifecycle for
 * workers included -- is deferred to `tools_load`.
 *
 * These defaults take effect when `tools.forceLoaded` is empty in the
 * agent's prompt-config.json. Per-agent overrides win.
 */
export const ROLE_TOOL_FORCE_DEFAULTS: Record<string, string[]> = {
  // main = search and load only (Frank, 2026-11-07): context_search finds and
  // attaches what a task needs, tools_load attaches a tool by name and it joins
  // the same turn, skills_load loads a skill by name. Everything else, even
  // read/edit/exec, save_memory, oc_vault, teammate, todo, timer and the card
  // tools, loads on demand; nano-tool-naming names them so no search is needed.
  // This reverses two earlier pins: save_memory "must not require a tools_load
  // round-trip" and teammate "must answer a team message without loading"; a
  // loaded tool now joins the running turn, so each costs one call.
  main: [...AGENT_PROFILES.main.forceLoadedTools],
  // Every active role takes the lean kernel (Frank, 2026-11-07: "this should
  // of course apply to non main agents too"). The coordinator's run-control
  // tools, the worker's file and shell tools and flow_build load by name; the
  // old lists are kept in OLD_COORDINATOR_EXTRAS / SUPERSEDED_TOOL_DEFAULTS
  // only to recognise stored copies of them.
  coordinator: [...AGENT_PROFILES.coordinator.forceLoadedTools],
  worker: [...AGENT_PROFILES.worker.forceLoadedTools],
  // `general` is the catch-all worker shape: the literal agent named
  // "general" on every install plus any Forge agent that didn't match a
  // more specific role. Same kernel as worker so they can claim/complete/
  // fail tasks. Earlier split dropped these tools from general and broke
  // job execution -- see engram inbox 2026-05-11.
  general: [...AGENT_PROFILES.worker.forceLoadedTools],
  // `flowdown-compiler` agent: worker kernel plus `flow_build` (the build
  // acceptance gate is the climax of every compile). Without an explicit
  // entry the inferred role falls to "worker", and `flow_build` would only
  // be hinted -- the compile worker would either reach for `exec` + curl
  // /tools/invoke (slow, breaks parallel tool use) or have to `tools_load`
  // it on every turn. Mirrors the same agent's skill kernel at line ~308.
  // See engram/inbox/2026-05-15-phase9-live-e2e-on-mai.md.
  "flowdown-compiler": [...AGENT_PROFILES.worker.forceLoadedTools],
  sandbox: [...AGENT_PROFILES.public.forceLoadedTools],
  engram: [...AGENT_PROFILES.engram.forceLoadedTools],
  passthrough: [...AGENT_PROFILES.passthrough.forceLoadedTools],
};

/**
 * Default hinted tools per role. Empty arrays mean "use the role's hint
 * recipe in tools-visibility.ts" (which by default hints every plugin tool
 * in the registry that isn't already force-loaded). Operators can pin an
 * explicit list per agent via the prompt config UI.
 */
export const ROLE_TOOL_HINT_DEFAULTS: Record<string, string[]> = {
  main: [...AGENT_PROFILES.main.hintedTools],
  coordinator: [...AGENT_PROFILES.coordinator.hintedTools],
  worker: [...AGENT_PROFILES.worker.hintedTools],
  general: [...AGENT_PROFILES.worker.hintedTools],
  sandbox: [...AGENT_PROFILES.public.hintedTools],
  engram: [...AGENT_PROFILES.engram.hintedTools],
  passthrough: [...AGENT_PROFILES.passthrough.hintedTools],
};

/** Fallback baseline for any agent id not in ROLE_TOOL_FORCE_DEFAULTS. */
const DEFAULT_TOOL_FORCE: readonly string[] = AGENT_PROFILES.worker.forceLoadedTools;

/**
 * Get the default force-loaded tools for an agent. Resolution order:
 *   1. Direct match on agentId (e.g. "main", "coordinator", "worker")
 *   2. Role inference from the agent identity (catches Forge-named agents
 *      like "stella" that should be treated as workers)
 *   3. DEFAULT_TOOL_FORCE fallback
 *
 * Without step 2, any agent whose id is not literally a known role key
 * (every Forge-created worker, sandboxed agent, custom name, etc.) falls
 * straight to DEFAULT_TOOL_FORCE -- which has no task lifecycle tools, so
 * workers can't claim/complete/fail their assigned tasks. That broke the
 * job lifecycle in production until fixed.
 */
export function getDefaultForceLoadedTools(agentId: string): string[] {
  if (ROLE_TOOL_FORCE_DEFAULTS[agentId]) {
    return ROLE_TOOL_FORCE_DEFAULTS[agentId];
  }
  const role = inferPromptConfigRoleHint({ agentId });
  return ROLE_TOOL_FORCE_DEFAULTS[role] ?? [...DEFAULT_TOOL_FORCE];
}

/**
 * Get the default hinted tools for an agent. Same resolution order as
 * getDefaultForceLoadedTools.
 */
export function getDefaultHintedTools(agentId: string): string[] {
  if (ROLE_TOOL_HINT_DEFAULTS[agentId]) {
    return ROLE_TOOL_HINT_DEFAULTS[agentId];
  }
  const role = inferPromptConfigRoleHint({ agentId });
  return ROLE_TOOL_HINT_DEFAULTS[role] ?? [];
}

/**
 * The tools an agent loads from its first call and is hinted when its
 * prompt-config.json names none: those of the exact profile its row names (the
 * coding profile's file and shell tools), else the ones its id names. For a
 * caller that knows the agent is not jailed.
 */
export function getAgentDefaultTools(agentId: string): ToolsConfig {
  const exact = exactAgentProfile(agentId);
  return exact
    ? { forceLoaded: [...exact.forceLoadedTools], hinted: [...exact.hintedTools] }
    : { forceLoaded: getDefaultForceLoadedTools(agentId), hinted: getDefaultHintedTools(agentId) };
}

/**
 * Resolve the effective tools config, falling back to role defaults when
 * the agent has not set explicit lists. Sandboxed agents always use the
 * sandbox kernel and never inherit the wider discoverable surface.
 */
export function getEffectiveToolsConfig(
  config: PromptConfig,
  agentId: string,
  isSandbox: boolean = false,
): ToolsConfig {
  if (agentId === "engram") {
    return { forceLoaded: [], hinted: [] };
  }
  const tools = config.tools ?? { forceLoaded: [], hinted: [] };
  const configuredForce = stripDeprecatedForceLoadedToolNames(tools.forceLoaded).filter(
    (name) => !((isSandbox || agentId === "passthrough") && (name === "oc_vault" || name === "oc_vault_manage")),
  );
  // Cards (private-repo/1p/plans/ui-cards/, DECISIONS 5 and 48): every agent asks with a
  // card, so `ui_show` rides every turn the way `todo` and `timer` do, and an
  // ordinary agent also holds `ui_update`. A discoverable card tool was found
  // by tools_search and then passed over on the first live run (2026-10-08).
  // A sandboxed agent holds `ui_show` alone (SANDBOX_BUILTINS), named here too
  // so an agent whose stored list predates it still gets it, and no `timer`
  // (operator ruling, 2026-10-20: its callbacks are paid turns a visitor could
  // schedule).
  // The lean kernel takes none of these: an agent loads them by name when it
  // needs them (nano-tool-list names them), Frank 2026-11-07.
  const lean = !isSandbox && usesLeanToolKernel(agentId);
  const universallyRequired =
    agentId === "passthrough" || lean
      ? []
      : isSandbox
        ? ["todo", "ui_show"]
        : ["todo", "timer", "ui_show", "ui_update"];
  const universallyRequiredVault = !isSandbox && agentId !== "passthrough" && !lean ? ["oc_vault"] : [];
  if (isSandbox) {
    const base = configuredForce.length > 0 ? configuredForce : getDefaultForceLoadedTools("sandbox");
    // ADVERTISEMENT half of jailed reachability: a sandboxed agent has no
    // tools_load and hints are suppressed, so its targeted `sandbox_` dynamic
    // tools must ride the API tools field every turn or the model can never
    // call them -- hot-registered + allowlisted but unadvertised was exactly
    // the "agent apologises instead of using its tool" failure. Enforcement
    // is unchanged: dispatch still passes the fail-closed invoke gate
    // (isToolReachableBySandboxAgent), and only `sandbox_`-prefixed dynamics
    // targeted at THIS agent (or its `support` group) are added.
    const dynamics = listToolsForAgent(agentId, "support").filter((n) => n.startsWith("sandbox_"));
    // Cut to the jail's ceiling: a stored prompt-config can name anything,
    // including a tool the operator has since ruled off the floor (2026-10-20),
    // and this list is what the jailed turn advertises.
    const withinJail = jailCeiling(agentId);
    return {
      forceLoaded: [...new Set([...base, ...universallyRequired, ...dynamics])].filter((name) => withinJail(name)),
      hinted: [],
    };
  }
  const storedIsOldDefault = lean && isSupersededToolDefault(configuredForce);
  const defaults = getAgentDefaultTools(agentId);
  return {
    forceLoaded: [
      ...new Set([
        ...(configuredForce.length > 0 && !storedIsOldDefault ? configuredForce : defaults.forceLoaded),
        ...universallyRequired,
        ...universallyRequiredVault,
      ]),
    ],
    hinted: tools.hinted.length > 0 ? tools.hinted : defaults.hinted,
  };
}

function stripDeprecatedForceLoadedToolNames(forceLoaded: string[]): string[] {
  return forceLoaded.filter((name) => !DEPRECATED_FORCE_LOADED_TOOLS.includes(name));
}

/**
 * Resolve the default force-loaded skills for an agent, respecting the
 * sandbox flag. Sandboxed agents get the public profile's set (SANDBOX_FORCE); they
 * do not inherit the full nano baseline or nano-agent-security. Non-sandboxed
 * agents fall through to the per-role default via getDefaultForceLoadedSkills.
 */
export function getDefaultForceLoadedSkillsForAgent(agentId: string, isSandbox: boolean): string[] {
  if (isSandbox) {
    return [...AGENT_PROFILES.public.forceLoadedSkills];
  }
  return getDefaultForceLoadedSkills(agentId);
}

function mergeBaselineNanoSkills(forceLoaded: string[]): string[] {
  return [...new Set([...NANO_BASELINE, ...SECURITY, ...forceLoaded])];
}

/** Get the effective skills config, falling back to role defaults for empty arrays.
 *
 *  Runtime guard: regardless of where the entries came from -- role defaults,
 *  persisted overrides, or a stale config on disk that hasn't been migrated yet
 *  -- any name in DEPRECATED_FORCE_LOADED_SKILLS is stripped before the list
 *  reaches the system prompt builder. This is the critical "can never reach
 *  the LLM" layer; the disk migration in agent-provision.ts is a courtesy that
 *  also keeps prompt-config.json files honest. A persisted nano-* name that no
 *  longer ships anywhere is dropped the same way (operator-force-load.ts).
 *
 *  The install's operator additions are appended last, after the deprecated
 *  filter, wherever the list carries `nano-guard`: a tenant's list cannot drop
 *  or move them, and retiring a name from the bundle does not strip a package
 *  that still adds it.
 */
export function getEffectiveSkillsConfig(
  config: PromptConfig,
  agentId: string,
  isSandbox: boolean = false,
): SkillsConfig {
  if (agentId === "passthrough") {
    return { forceLoaded: [], hinted: [] };
  }
  const skills = config.skills ?? { forceLoaded: [], hinted: [] };
  // The exact profile the agent's row names (the coding profile): its
  // lists are the whole of what the agent carries, so they stand in for the
  // ones its id names, and a stored list adds to them with none of the shared
  // nano layer put back. The jail comes first: a jailed agent's lists are the
  // jail's, whatever its row says.
  const exact = isSandbox ? undefined : exactAgentProfile(agentId);
  // Sandboxed agents use the dedicated kernel set, never the full nano
  // baseline or nano-agent-security. Hints stay empty because they leak
  // platform internals to the customer-facing LLM.
  const defaultForce = isSandbox
    ? getDefaultForceLoadedSkillsForAgent(agentId, true)
    : exact
      ? [...exact.forceLoadedSkills]
      : getDefaultForceLoadedSkills(agentId);
  const defaultHints = isSandbox ? [] : exact ? [...exact.hintedSkills] : getDefaultHintedSkills(agentId);
  const persistedForce = skills.forceLoaded.filter((name) => !isStaleForceLoadedSkill(name));
  const resolvedForce =
    persistedForce.length > 0
      ? isSandbox
        ? [...new Set([...persistedForce, ...SANDBOX_REQUIRED])]
        : exact
          ? [...new Set([...exact.forceLoadedSkills, ...persistedForce])]
          : mergeBaselineNanoSkills(persistedForce)
      : defaultForce;
  return {
    forceLoaded: withOperatorForceLoads(resolvedForce.filter((s) => !DEPRECATED_FORCE_LOADED_SKILLS.includes(s))),
    hinted: (skills.hinted.length > 0 ? skills.hinted : defaultHints).filter((s) => !RETIRED_HINTED_SKILLS.includes(s)),
  };
}

/** Migrate a v1 config to v2 by adding the skills section. */
function migrateConfig(config: any): PromptConfig {
  if (config && config.version === 1 && !config.skills) {
    return { ...config, version: 2, skills: { forceLoaded: [], hinted: [] } };
  }
  return withCurrentSkillIds(config);
}

/**
 * The persisted skill lists with a shipped skill an older build named under
 * its old id read as the id it ships under now (`canon/legacy-names.ts`,
 * ruling 45). Without it an agent silently loses a hinted or force-loaded
 * skill after the rename. Anything that is not a list is left for the caller
 * to refuse.
 */
function withCurrentSkillIds(config: any): PromptConfig {
  const skills = config?.skills;
  if (!skills || !Array.isArray(skills.forceLoaded) || !Array.isArray(skills.hinted)) {
    return config;
  }
  const forceLoaded = normalizeLegacySkillIds(skills.forceLoaded);
  const hinted = normalizeLegacySkillIds(skills.hinted);
  if (forceLoaded === skills.forceLoaded && hinted === skills.hinted) {
    return config;
  }
  return { ...config, skills: { ...skills, forceLoaded, hinted } };
}

/**
 * A prompt-config.json as a file holds it: the base prompt's mode is whatever
 * the build that wrote it knew.
 */
type StoredPromptConfig = Omit<PromptConfig, "basePrompt"> & {
  basePrompt?: { mode?: string; customText?: string };
};

function hasCurrentBasePromptMode(config: StoredPromptConfig): config is PromptConfig {
  const mode = config.basePrompt?.mode;
  return mode === "custom" || mode === "none";
}

/**
 * Read a stored config's basePrompt.mode as one of the two there are: "none"
 * stays, and anything else is "custom", with any custom text kept.
 *
 * This is a stored-data migration, not a mode. There were two more, `full` and
 * `minimal`, which stopped doing anything when the prompt builder took over
 * the whole system prompt, and every read has coerced them since. They are
 * gone from the type, and this stays for what still depends on it: a file
 * written before this release still says `full` or `minimal`, and it is read
 * as it is until the boot's pass has rewritten it.
 */
export function coerceToCustomMode(config: StoredPromptConfig): {
  config: PromptConfig;
  changed: boolean;
} {
  if (hasCurrentBasePromptMode(config)) {
    return { config, changed: false };
  }
  return {
    config: {
      ...config,
      basePrompt: {
        mode: "custom",
        customText: config.basePrompt?.customText, // preserve any prior custom text
      },
    },
    changed: true,
  };
}

// ---------------------------------------------------------------------------
// Role defaults
// ---------------------------------------------------------------------------

function defaultActiveConfig(): PromptConfig {
  return {
    version: 2,
    basePrompt: { mode: "custom" },
    bootstrap: {
      // Only toggleable files appear in config. Always-loaded files are excluded (always on).
      // SOUL.md, IDENTITY.md, and TOOLS.md are off by default (force-disabled in bootstrap hook).
      standard: Object.fromEntries(USER_TOGGLEABLE_FILES.map((f) => [f, !DEFAULT_OFF_FILES.has(f)])),
      custom: [],
    },
    plugin: {
      jobContext: true,
      skillPreload: true,
    },
    skills: { forceLoaded: [], hinted: [] },
    tools: { forceLoaded: [], hinted: [] },
  };
}

/**
 * The reserved system agents' config: passthrough relays and Engram. Player One
 * supplies Engram's complete native prompt, so the plugin's ordinary prompt
 * builder and bootstrap content stay disabled for both.
 */
function defaultReservedConfig(): PromptConfig {
  return {
    version: 2,
    basePrompt: { mode: "none" },
    bootstrap: {
      standard: Object.fromEntries(USER_TOGGLEABLE_FILES.map((f) => [f, false])),
      custom: [],
    },
    plugin: {
      jobContext: false,
      skillPreload: false,
    },
    skills: { forceLoaded: [], hinted: [] },
    tools: { forceLoaded: [], hinted: [] },
  };
}

export type AgentRoleHint = "main" | "coordinator" | "worker" | "engram" | "passthrough" | "sandbox";

function normaliseRoleText(value: string | undefined): string {
  return (
    value
      ?.toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim() ?? ""
  );
}

function includesAny(haystack: string, needles: readonly string[]): boolean {
  const paddedHaystack = ` ${haystack} `;
  return needles.some((needle) => {
    const normalisedNeedle = normaliseRoleText(needle);
    if (!normalisedNeedle) {
      return false;
    }
    return paddedHaystack.includes(` ${normalisedNeedle} `);
  });
}

/**
 * Infer which curated worker stack best matches an agent's identity text.
 *
 * Forge-created agents have friendly IDs like `stella` that do not line up with
 * ROLE_*_DEFAULTS keys. We infer from the human-facing fields instead so blank
 * Forge agents can still inherit the right default stack.
 *
 * The words never make an agent a debugger: that kind is the built-in Debugger
 * agent alone, by its id. Its stack force-loads the skill for inspecting how a
 * Player One job ran, and a card that said "testing", "qa" or "bug" used to get
 * it too, so a QA tester or a throwaway test agent carried that skill on every
 * call (operator, 2026-11-11). Such an agent now takes whichever later kind its
 * words suggest, or general.
 */
export function inferSkillsRoleHint(params: {
  agentId?: string;
  domain?: string;
  title?: string;
  description?: string;
  sandbox?: boolean;
}): SkillsRoleHint {
  if (params.sandbox) {
    return "sandbox";
  }

  const directId = normaliseRoleText(params.agentId);
  switch (directId) {
    case "main":
    case "coordinator":
    case "general":
    case "coder":
    case "writer":
    case "designer":
    case "researcher":
    case "sysadmin":
    case "debugger":
    case "engram":
    case "passthrough":
      return directId;
  }

  const haystack = normaliseRoleText(
    [params.agentId, params.domain, params.title, params.description].filter(Boolean).join(" "),
  );

  if (!haystack) {
    return "general";
  }

  if (
    includesAny(haystack, [
      "sysadmin",
      "devops",
      "site reliability",
      "sre",
      "platform engineer",
      "infrastructure",
      "infra",
      "kubernetes",
      "cloud",
      "security engineer",
      "security",
    ])
  ) {
    return "sysadmin";
  }

  if (
    includesAny(haystack, ["designer", "design", "ux", "ui", "creative", "brand", "motion", "video", "illustration"])
  ) {
    return "designer";
  }

  if (
    includesAny(haystack, [
      "writer",
      "writing",
      "copywriter",
      "copy",
      "editorial",
      "content",
      "seo",
      "blog",
      "social media",
    ])
  ) {
    return "writer";
  }

  if (
    includesAny(haystack, [
      "researcher",
      "research",
      "analyst",
      "analytics",
      "data",
      "bi",
      "business intelligence",
      "insight",
      "insights",
    ])
  ) {
    return "researcher";
  }

  if (
    includesAny(haystack, [
      "coder",
      "developer",
      "engineer",
      "software",
      "frontend",
      "backend",
      "fullstack",
      "mobile",
      "web",
      "app",
      "code",
    ])
  ) {
    return "coder";
  }

  return "general";
}

export function inferPromptConfigRoleHint(params: {
  agentId?: string;
  domain?: string;
  title?: string;
  description?: string;
  sandbox?: boolean;
}): AgentRoleHint {
  const skillRole = inferSkillsRoleHint(params);
  if (
    skillRole === "main" ||
    skillRole === "coordinator" ||
    skillRole === "engram" ||
    skillRole === "passthrough" ||
    skillRole === "sandbox"
  ) {
    return skillRole;
  }
  return "worker";
}

export function buildForgedSkillsConfig(params: {
  agentId?: string;
  domain?: string;
  title?: string;
  description?: string;
  sandbox?: boolean;
  forceLoaded?: string[];
  hinted?: string[];
  /** The profile the creator chose for the agent, if any. */
  profile?: string;
}): SkillsConfig {
  const roleHint = inferSkillsRoleHint(params);
  const explicitForceLoaded = Array.isArray(params.forceLoaded) ? params.forceLoaded.map(String).filter(Boolean) : [];
  const explicitHinted = Array.isArray(params.hinted) ? params.hinted.map(String).filter(Boolean) : [];

  // An exact profile's own lists are read from the agent's row, so only what
  // the pack adds is stored: writing a role's defaults here would give a
  // coding agent the whole worker stack back.
  const exact = !params.sandbox && isAgentProfileId(params.profile) && AGENT_PROFILES[params.profile].exact === true;
  const roleForceDefaults = exact ? [] : getDefaultForceLoadedSkillsForAgent(roleHint, !!params.sandbox);
  const roleHintDefaults = params.sandbox || exact ? [] : getDefaultHintedSkills(roleHint);

  return {
    forceLoaded: [...new Set([...roleForceDefaults, ...explicitForceLoaded])],
    hinted: [...new Set([...explicitHinted, ...roleHintDefaults])],
  };
}

/** Get the default PromptConfig for a given role or profile: the one its agent profile seeds. */
export function getDefaultConfig(role: AgentRoleHint | AgentProfileId): PromptConfig {
  return defaultConfigOfShape(AGENT_PROFILES[profileForRoleHint(role)].promptConfig);
}

function defaultConfigOfShape(shape: PromptConfigShape): PromptConfig {
  switch (shape) {
    case "reserved":
      return defaultReservedConfig();
    // For a sandboxed agent the sandbox-agent-core skill is the entire kernel
    // prompt -- no job context, no hints.
    case "sandbox":
      return defaultSandboxConfig();
    case "active":
      return defaultActiveConfig();
  }
}

/** Map of all role defaults (for the UI "reset to defaults" feature). */
export const DEFAULT_CONFIGS: Record<AgentRoleHint, PromptConfig> = {
  main: getDefaultConfig("main"),
  coordinator: getDefaultConfig("coordinator"),
  worker: getDefaultConfig("worker"),
  engram: getDefaultConfig("engram"),
  passthrough: getDefaultConfig("passthrough"),
  sandbox: getDefaultConfig("sandbox"),
};

/**
 * Prompt config for sandboxed agents.
 *
 * Sandbox agents use the same tiered force-load path as every other role --
 * `skillPreload: true`. The kernel (`sandbox-agent-core`) and notebook
 * (`sandbox-remember`) live in `runtime/assets/skills-agent/sandbox/` -> sync to
 * `~/.1p/skills-sandbox/`. The force-loaded render is still plain prompt
 * text with no "## Force-loaded Skills" wrapper -- since 2026-09-15 each file
 * carries a `## <skill>/SKILL.md` header and a `---` rule between files (see
 * prompt/file-blocks.ts), which names the file without framing the kernel as
 * "a skill it was given".
 * Per-agent overrides work: each sandbox agent's prompt-config.json can
 * customise `skills.forceLoaded` so different sandboxed agents can have
 * different core instructions.
 *
 * - Base: "custom", as for every active agent: the prompt builder writes the
 *   whole prompt, and for a jailed agent that is the force-loaded block and
 *   the bootstrap files. It said "minimal" until agent profiles phase 4; every
 *   read coerced that to "custom", so the seeded file changed and no prompt did.
 * - Bootstrap: AGENTS.md + ROLE.md enabled. SENTRY / SOUL / IDENTITY /
 *   TOOLS / MEMORY all off. A left-over SUGGESTIONS.md (suggestions are
 *   rows since 2026-10-20) is *not* in the allow-list: loading it back
 *   would let prompt-injection persist. The floor enforces it too --
 *   canon/agent-write-only-workspace-files.ts owns the name,
 *   agents/sandbox/write-only-files.ts hides it on the bridge.
 * - Plugin: no job context; `skillPreload: true` so the tiered hook
 *   renders the force-loaded block; no update notices.
 * - Skills: force-loaded = the public profile's list (agent-profiles/table.ts);
 *   hinted = [] (none -- discoverable skills and hints leak platform
 *   internals for customer-facing bots).
 */
function defaultSandboxConfig(): PromptConfig {
  return {
    version: 2,
    basePrompt: { mode: "custom" },
    bootstrap: {
      standard: {
        "AGENTS.md": true,
        "ROLE.md": true,
        "SENTRY.md": false,
        "SOUL.md": false,
        "IDENTITY.md": false,
        "TOOLS.md": false,
        "MEMORY.md": false,
        "memory.md": false,
      },
      custom: [],
    },
    plugin: {
      jobContext: false,
      skillPreload: true,
      updates: false,
    },
    // The role's declared default, not a hand-copy of its first two entries.
    // It was the copy, and `agent_create` seeds THIS config for a jailed agent
    // (`writePromptConfigIfMissing`) -- so a plain-created sandboxed agent had
    // a prompt-config whose force-load block stopped at `sandbox-remember`,
    // and `call-reply` never reached it. Only agents forged through a pack got
    // the full set, because apply-pack.ts goes via buildForgedSkillsConfig.
    // `getEffectiveSkillsConfig` still unions SANDBOX_REQUIRED on top, and an
    // agent with a config already on disk keeps whatever it has.
    skills: { forceLoaded: [...AGENT_PROFILES.public.forceLoadedSkills], hinted: [] },
    tools: { forceLoaded: [], hinted: [] },
  };
}

// ---------------------------------------------------------------------------
// Smart defaults (checks which files actually exist on disk)
// ---------------------------------------------------------------------------

/**
 * Build a prompt config seeded from role defaults, but only enable files
 * that actually exist in the workspace. Files that don't exist are set to false
 * so the UI doesn't show phantom toggles.
 */
export async function buildSmartDefault(workspaceDir: string, role: AgentRoleHint): Promise<PromptConfig> {
  const base = getDefaultConfig(role);
  const exists = (file: string) =>
    fs.access(path.join(workspaceDir, file)).then(
      () => true,
      () => false,
    );
  // Every check at once: this runs for each core agent on every boot, where an
  // await in a row waits its turn on a loop the rest of the boot is holding.
  const [standard, custom] = await Promise.all([
    Promise.all(USER_TOGGLEABLE_FILES.map((filename) => exists(filename))),
    Promise.all(base.bootstrap.custom.map((entry) => exists(entry.path))),
  ]);
  // A missing toggleable file is disabled so it doesn't show as a phantom
  // toggle; a present one keeps the role default.
  USER_TOGGLEABLE_FILES.forEach((filename, i) => {
    if (!standard[i]) {
      base.bootstrap.standard[filename] = false;
    }
  });
  base.bootstrap.custom.forEach((entry, i) => {
    if (!custom[i]) {
      entry.enabled = false;
    }
  });
  return base;
}

// ---------------------------------------------------------------------------
// Read / Write
// ---------------------------------------------------------------------------

/** How many agents' files the boot reads at once. */
const PER_AGENT_BOOT_CONCURRENCY = 8;

/** One agent for the boot's prompt-config pass. */
export type PromptConfigBootTarget = {
  id: string;
  workspace: string;
  /**
   * Strip the worker-only hint tail (`DEPRECATED_HINTED_SKILLS`) too. False for
   * the router and orchestrator roles, which keep COMMON_HINTS.
   */
  stripWorkerHints: boolean;
};

/** What the boot's pass did to one agent's prompt-config.json. */
export type PromptConfigBootOutcome = {
  id: string;
  /** The file was rewritten, once, with every change below. */
  changed: boolean;
  /** basePrompt.mode was not custom (or none) and now is. */
  modeCoerced: boolean;
  removedForceLoadedSkills: string[];
  removedForceLoadedTools: string[];
  removedHintedSkills: string[];
  /** Set when the file needed a rewrite and the write failed. */
  error?: string;
};

/**
 * The boot's one pass over every agent's prompt-config.json: basePrompt.mode
 * coerced to custom (or none for passthrough and Engram), and the deprecated
 * force-loaded skills, force-loaded tools and retired hints stripped. One read
 * per agent and at most one write, several agents at a time, the outcomes in
 * input order. Never throws; a missing or unreadable file is left alone.
 *
 * It was two boot steps and four reads per agent. `prompt-mode:enforce` read
 * every file for the mode, in one of the two boot-task slots, and core agent
 * provisioning waited behind it for that slot and then read every file three
 * more times, one strip at a time and one agent after another: on tenant-1a2b3c4e
 * at 0.3.269, 3.6 s of enforcement and then 12.1 s of provisioning, the last
 * boot step to close before readiness. The rules are the ones the separate
 * steps applied; `stripDeprecated*FromConfig` below apply them one at a time.
 */
export async function reconcilePromptConfigsAtBoot(
  targets: readonly PromptConfigBootTarget[],
): Promise<PromptConfigBootOutcome[]> {
  const outcomes = await runTasksWithConcurrency({
    tasks: targets.map((target) => () => reconcilePromptConfigInWorkspace(target)),
    limit: PER_AGENT_BOOT_CONCURRENCY,
  });
  return outcomes.results;
}

/**
 * The ids whose agents keep COMMON_HINTS, so the worker hint-strip passes
 * them by: the router and orchestrator roles.
 */
const KEEPS_WORKER_HINTS: ReadonlySet<string> = new Set(["main", "coordinator", "flowdown-compiler", "passthrough"]);

/**
 * The pass's target for one registration. A main or a coordinator can carry
 * an id of its own, so each is also known the way the tool sweep knows it:
 * main by `default`, the coordinator by the `messaging` tools profile.
 */
export function promptConfigTargetOf(
  agent: { id: string; default?: unknown; tools?: { profile?: unknown } },
  workspace: string,
): PromptConfigBootTarget {
  return {
    id: agent.id,
    workspace,
    stripWorkerHints: !(KEEPS_WORKER_HINTS.has(agent.id) || !!agent.default || agent.tools?.profile === "messaging"),
  };
}

/**
 * The pass for one agent's file. The boot runs it over every agent; a newly
 * registered agent's file is put through it once, at registration
 * (`agent-record/settle.ts`), since its workspace may be one an earlier agent
 * of the id left and the file in it as old as that agent.
 */
export async function reconcilePromptConfigInWorkspace(
  target: PromptConfigBootTarget,
): Promise<PromptConfigBootOutcome> {
  const outcome: PromptConfigBootOutcome = {
    id: target.id,
    changed: false,
    modeCoerced: false,
    removedForceLoadedSkills: [],
    removedForceLoadedTools: [],
    removedHintedSkills: [],
  };
  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(path.join(target.workspace, PROMPT_CONFIG_FILENAME), "utf-8"));
  } catch {
    // Missing file or unreadable -- skip silently, as each step did.
    return outcome;
  }
  if (!parsed || (parsed.version !== 1 && parsed.version !== 2)) {
    return outcome;
  }
  try {
    const coerced = coerceToCustomMode(migrateConfig(parsed));
    const skills = withoutDeprecatedForceLoadedSkills(coerced.config);
    const tools = withoutDeprecatedForceLoadedTools(skills.config);
    const hints = withoutRetiredHints(tools.config, target.stripWorkerHints);
    outcome.modeCoerced = coerced.changed;
    outcome.removedForceLoadedSkills = skills.removed;
    outcome.removedForceLoadedTools = tools.removed;
    outcome.removedHintedSkills = hints.removed;
    if (!coerced.changed && skills.removed.length === 0 && tools.removed.length === 0 && hints.removed.length === 0) {
      return outcome;
    }
    await writePromptConfig(target.workspace, hints.config);
    outcome.changed = true;
  } catch (err) {
    // A malformed file (a list that is not a list) or a failed write: named
    // by the caller, and the next boot tries again.
    outcome.error = err instanceof Error ? err.message : String(err);
  }
  return outcome;
}

/** Read prompt-config.json from a workspace directory. Returns null if missing or invalid. */
export async function readPromptConfig(workspaceDir: string): Promise<PromptConfig | null> {
  try {
    const raw = await fs.readFile(path.join(workspaceDir, PROMPT_CONFIG_FILENAME), "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && (parsed.version === 1 || parsed.version === 2)) {
      const migrated = migrateConfig(parsed);
      return coerceToCustomMode(migrated).config;
    }
    return null;
  } catch {
    return null;
  }
}

/** Write prompt-config.json to a workspace directory. Invalidates cache for that workspace. */
export async function writePromptConfig(workspaceDir: string, config: PromptConfig): Promise<void> {
  await fs.writeFile(path.join(workspaceDir, PROMPT_CONFIG_FILENAME), JSON.stringify(config, null, 2) + "\n", "utf-8");
  // Invalidate cache
  configCache.delete(workspaceDir);
}

/** Write prompt-config.json only if it doesn't already exist. Returns true if written. */
export async function writePromptConfigIfMissing(workspaceDir: string, config: PromptConfig): Promise<boolean> {
  const filePath = path.join(workspaceDir, PROMPT_CONFIG_FILENAME);
  try {
    await fs.writeFile(filePath, JSON.stringify(config, null, 2) + "\n", {
      encoding: "utf-8",
      flag: "wx",
    });
    return true;
  } catch (err: any) {
    if (err.code === "EEXIST") {
      return false;
    }
    throw err;
  }
}

/**
 * Strip every name in `DEPRECATED_FORCE_LOADED_SKILLS` from an agent's
 * persisted `skills.forceLoaded` list and rewrite the file. Idempotent --
 * safe to run on every boot; once nothing matches it is a no-op.
 *
 * This is the on-disk layer of the deprecation guard. The runtime layer in
 * `getEffectiveSkillsConfig` already prevents these names from rendering
 * into the system prompt, so this function exists only to keep the file
 * honest -- so an operator opening PromptTab sees the same list the LLM
 * sees, and so future code can trust the file on disk.
 *
 * To retire a skill, append its name to `DEPRECATED_FORCE_LOADED_SKILLS`.
 * No new migration code needed; the call site in `agent-provision.ts`
 * picks up the additions automatically.
 *
 * Returns true if the file was modified, false otherwise (no config on
 * disk, no deprecated entries, or no `skills` field).
 */
export async function stripDeprecatedForceLoadedFromConfig(
  workspaceDir: string,
): Promise<{ changed: boolean; removed: string[] }> {
  const config = await readPromptConfig(workspaceDir);
  if (!config) {
    return { changed: false, removed: [] };
  }
  const { config: next, removed } = withoutDeprecatedForceLoadedSkills(config);
  if (removed.length === 0) {
    return { changed: false, removed: [] };
  }
  await writePromptConfig(workspaceDir, next);
  return { changed: true, removed };
}

/**
 * Strip retired hinted names from an agent's persisted `skills.hinted` list and
 * rewrite the file. Idempotent and preserves every unrelated hint.
 *
 * `RETIRED_HINTED_SKILLS` applies to every role. `DEPRECATED_HINTED_SKILLS`
 * contains the broader worker-only platform/meta tail, selected by the caller.
 * The runtime also filters `RETIRED_HINTED_SKILLS` so a stale file cannot expose
 * an old name before the boot migration runs.
 *
 * Returns the removed names, or an empty result when there is no config, no
 * hinted list, or nothing to strip.
 */
export async function stripDeprecatedHintedFromConfig(
  workspaceDir: string,
  includeWorkerOnly: boolean = true,
): Promise<{ changed: boolean; removed: string[] }> {
  const config = await readPromptConfig(workspaceDir);
  if (!config) {
    return { changed: false, removed: [] };
  }
  const { config: next, removed } = withoutRetiredHints(config, includeWorkerOnly);
  if (removed.length === 0) {
    return { changed: false, removed: [] };
  }
  await writePromptConfig(workspaceDir, next);
  return { changed: true, removed };
}

/**
 * Remove the named skills from an agent's persisted `skills.forceLoaded` and
 * rewrite the file, leaving every other entry as it is. For a caller that
 * undoes, once, something creation wrote there (the agent-profiles fill); a
 * name retired for everyone belongs in `DEPRECATED_FORCE_LOADED_SKILLS`
 * instead, which the boot strips on every start.
 */
export async function removeForceLoadedSkillsFromConfig(
  workspaceDir: string,
  names: readonly string[],
): Promise<{ changed: boolean; removed: string[] }> {
  const config = await readPromptConfig(workspaceDir);
  const forceLoaded = config?.skills?.forceLoaded;
  if (!config?.skills || !Array.isArray(forceLoaded)) {
    return { changed: false, removed: [] };
  }
  const removed = forceLoaded.filter((name) => names.includes(name));
  if (removed.length === 0) {
    return { changed: false, removed: [] };
  }
  await writePromptConfig(workspaceDir, {
    ...config,
    skills: { ...config.skills, forceLoaded: forceLoaded.filter((name) => !names.includes(name)) },
  });
  return { changed: true, removed };
}

export async function stripDeprecatedForceLoadedToolsFromConfig(
  workspaceDir: string,
): Promise<{ changed: boolean; removed: string[] }> {
  const config = await readPromptConfig(workspaceDir);
  if (!config) {
    return { changed: false, removed: [] };
  }
  const { config: next, removed } = withoutDeprecatedForceLoadedTools(config);
  if (removed.length === 0) {
    return { changed: false, removed: [] };
  }
  await writePromptConfig(workspaceDir, next);
  return { changed: true, removed };
}

// The three strips as pure steps: the single-file functions above and the
// boot's one pass (`reconcilePromptConfigsAtBoot`) both apply these, so the
// rules have one home. Each returns the config it was given when it removes
// nothing.

type StripStep = { config: PromptConfig; removed: string[] };

/** A force-loaded name no prompt may carry: deprecated, or a nano-* name nothing ships any more. */
function isRetiredForceLoadedSkill(name: string): boolean {
  return DEPRECATED_FORCE_LOADED_SKILLS.includes(name) || isStaleForceLoadedSkill(name);
}

function withoutDeprecatedForceLoadedSkills(config: PromptConfig): StripStep {
  const skills = config.skills;
  const removed = (skills?.forceLoaded ?? []).filter(isRetiredForceLoadedSkill);
  if (!skills || removed.length === 0) {
    return { config, removed: [] };
  }
  const forceLoaded = skills.forceLoaded.filter((n) => !isRetiredForceLoadedSkill(n));
  return { config: { ...config, skills: { ...skills, forceLoaded } }, removed };
}

function withoutRetiredHints(config: PromptConfig, includeWorkerOnly: boolean): StripStep {
  const skills = config.skills;
  const retired = includeWorkerOnly
    ? new Set([...RETIRED_HINTED_SKILLS, ...DEPRECATED_HINTED_SKILLS])
    : new Set(RETIRED_HINTED_SKILLS);
  const removed = (skills?.hinted ?? []).filter((n) => retired.has(n));
  if (!skills || removed.length === 0) {
    return { config, removed: [] };
  }
  const hinted = skills.hinted.filter((n) => !retired.has(n));
  return { config: { ...config, skills: { ...skills, hinted } }, removed };
}

function withoutDeprecatedForceLoadedTools(config: PromptConfig): StripStep {
  const tools = config.tools;
  const removed = (tools?.forceLoaded ?? []).filter((n) => DEPRECATED_FORCE_LOADED_TOOLS.includes(n));
  if (!tools || removed.length === 0) {
    return { config, removed: [] };
  }
  return {
    config: {
      ...config,
      tools: { ...tools, forceLoaded: stripDeprecatedForceLoadedToolNames(tools.forceLoaded) },
    },
    removed,
  };
}

/**
 * @deprecated Use `stripDeprecatedForceLoadedFromConfig` instead. Kept as a
 * thin shim so any external import (or in-flight branch) keeps compiling
 * while callers migrate. Remove after one release cycle.
 */
export async function stripDeprecatedAgentCoreFromConfig(workspaceDir: string): Promise<boolean> {
  const { changed } = await stripDeprecatedForceLoadedFromConfig(workspaceDir);
  return changed;
}

// ---------------------------------------------------------------------------
// Cache (5s TTL)
// ---------------------------------------------------------------------------

const CACHE_TTL_MS = 5_000;

interface CacheEntry {
  config: PromptConfig;
  expiry: number;
}

/**
 * ONE cache per process, not one per module graph.
 *
 * The plugin loader builds a second graph over this module (it reaches it
 * through the `player-one/plugin-sdk/player-one-prompt-config` seam), so a module-scoped
 * `new Map()` would be two Maps: a write through one would leave the other
 * serving a stale config for up to the TTL, and an explicit invalidation would
 * clear only half. Proved in `config.plugin-graph-singleton.test.ts`.
 */
const configCache = resolveGlobalSingleton(
  Symbol.for("player-one.prompt-config.read-cache.v1"),
  () => new Map<string, CacheEntry>(),
);

/** Read config with caching. Falls back to role default if no file exists. */
export async function getPromptConfigCached(workspaceDir: string, roleHint?: AgentRoleHint): Promise<PromptConfig> {
  const now = Date.now();
  const cached = configCache.get(workspaceDir);
  if (cached && cached.expiry > now) {
    return cached.config;
  }

  const config = await readPromptConfig(workspaceDir);
  const resolved = config ?? getDefaultConfig(roleHint ?? "worker");

  configCache.set(workspaceDir, { config: resolved, expiry: now + CACHE_TTL_MS });
  return resolved;
}

/** Invalidate a specific cache entry (called on write). */
export function invalidatePromptConfigCache(workspaceDir: string): void {
  configCache.delete(workspaceDir);
}

/** Invalidate the entire cache (e.g. on runtime restart). */
export function clearPromptConfigCache(): void {
  configCache.clear();
}

// ---------------------------------------------------------------------------
// Helpers for hook integration
// ---------------------------------------------------------------------------

/** Check if a standard bootstrap file is enabled in the config. */
export function isBootstrapFileEnabled(config: PromptConfig, filename: string): boolean {
  // Always-loaded files cannot be disabled
  if ((ALWAYS_LOADED_FILES as readonly string[]).includes(filename)) {
    return true;
  }
  // `standard` is a `Record<string, boolean>`, so the index read is typed `boolean`
  // while a filename the config has never carried reads `undefined`. Say so, or the
  // two branches below read to the compiler as though the key is always present.
  const val: boolean | undefined = config.bootstrap.standard[filename];
  // Files in DEFAULT_OFF_FILES are off unless explicitly enabled
  if (val === undefined && DEFAULT_OFF_FILES.has(filename)) {
    return false;
  }
  // A filename with no row is enabled; only an explicit `false` turns it off. Kept as a
  // comparison, not `val ?? true`: a truthy non-boolean would be returned as itself.
  return val !== false;
}

/** Get all enabled custom file paths from the config. */
export function getEnabledCustomFiles(config: PromptConfig): string[] {
  return config.bootstrap.custom.filter((f) => f.enabled).map((f) => f.path);
}

/** Check if the base prompt should be suppressed (none mode). */
export function shouldSuppressBasePrompt(config: PromptConfig): boolean {
  return config.basePrompt.mode === "none";
}

/** Get custom system prompt text if mode is "custom". */
export function getCustomBasePrompt(config: PromptConfig): string | undefined {
  if (config.basePrompt.mode === "custom") {
    return config.basePrompt.customText;
  }
  return undefined;
}

/**
 * Whether this agent's prompt carries the skills loaded for a session (a pin, a
 * `persistent` load, a start's skills). It does not when the base prompt is
 * suppressed or replaced by custom text, nor when skill preload is off: the
 * builder (`agents/prompt/builder-hook.ts`) returns before its skills section on
 * each of those, so a loaded skill is in such an agent's window only if a tool
 * result put it there.
 */
export function promptCarriesLoadedSkills(config: PromptConfig): boolean {
  return !shouldSuppressBasePrompt(config) && !getCustomBasePrompt(config) && config.plugin.skillPreload;
}
