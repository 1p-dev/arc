/**
 * Agent profiles: what an agent of each kind starts with.
 *
 * One table says, for each profile, the tool group its agents may use, the
 * tools loaded from the first call, the skills force-loaded into the base
 * prompt and those hinted, which default prompt-config.json it seeds, and which
 * other blocks its base prompt has. The role tables in
 * `prompt-config/config.ts` and the role-to-group mapping in
 * `registry/provision-tool-policy.ts` read these lists; none keeps a copy.
 * Plan: private-repo/1p/plans/agent-profiles/PLAN.md.
 *
 * Which profile an agent has is a row of `agent_profiles` in 1p.db (store.ts,
 * resolve.ts). Not to be confused with two older meanings of "profile": an
 * agent's card (`profile.json`, the `AgentProfile` type in
 * registry/builtin-profiles.ts) and the tool policy's own `tools.profile`
 * field, the base tool list a group starts from.
 */

import type { ToolGroup } from "../tools/policy/agent-groups.js";
import { TEAMMATE_SEND_TOOL_NAME, TEAMMATE_TOOL_NAME } from "../tools/policy/teammate-tools.js";
import {
  CODING_PRACTICES,
  CODING_TOOL_KERNEL,
  COMMON_HINTS,
  HARNESS_TOOL_KERNEL,
  HARNESS_WITHOUT_TOOLS,
  LEAN_TOOL_KERNEL,
  NANO_BASELINE,
  NANO_CODING,
  NANO_CONFIG,
  NANO_MAIN_EXTRAS,
  SANDBOX_FORCE,
  SECURITY,
  TOOLS_JAILED_KERNEL,
  WEB_INTERFACE_TOOLS,
} from "./layers.js";
import { workerKindForceLoadedSkills, workerKindHintedSkills } from "./worker-kinds.js";

export const AGENT_PROFILE_IDS = [
  "main",
  "coordinator",
  "worker",
  "coding",
  "public",
  "engram",
  "passthrough",
  "harness",
] as const;

export type AgentProfileId = (typeof AGENT_PROFILE_IDS)[number];

/**
 * Base prompt blocks a profile may leave out. Each is a gate on top of the
 * rules that already decide the block (the jail's above all), never a way
 * round them.
 */
export type PromptBlocks = {
  /** The `## Cards` guidance, for an agent that holds `ui_show`. */
  readonly cards: boolean;
  /** The toolsets table. */
  readonly toolsetsTable: boolean;
  /** The operator's card after ROLE.md. */
  readonly operatorCard: boolean;
  /** The chat-surface skills (`channel-<name>`, `ui-assistant`). */
  readonly channelSkills: boolean;
  /** ALL-AGENTS.md and PROJECT-AGENTS.md above the agent's own AGENTS.md. */
  readonly instructionFiles: boolean;
};

/**
 * Which default prompt-config.json a profile seeds: the active agents' one, the
 * sandboxed agents' one, or the reserved system agents' one, which suppresses
 * the native prompt.
 */
export type PromptConfigShape = "active" | "sandbox" | "reserved";

export type AgentProfileDefinition = {
  readonly toolGroup: ToolGroup;
  /** Tools of the group this profile's agents are not given. */
  readonly withoutTools?: readonly string[];
  /**
   * Tools of the group this profile's agents hold a narrower tool in place
   * of: each key is left out as `withoutTools` are, and its value, a tool no
   * group names and that does strictly less, is given by name. The one way a
   * profile gives a tool from outside its group.
   */
  readonly inPlaceOf?: Readonly<Record<string, string>>;
  readonly forceLoadedTools: readonly string[];
  readonly hintedTools: readonly string[];
  readonly forceLoadedSkills: readonly string[];
  readonly hintedSkills: readonly string[];
  readonly promptConfig: PromptConfigShape;
  readonly blocks: PromptBlocks;
  /**
   * Set when the lists above are the whole of what the profile's agent starts
   * with: none of the shared nano layer is added back, and a skill list in the
   * agent's own prompt-config.json replaces the profile's own skills but never
   * its nano and security ones. Such a profile is read from the
   * agent's row (row.ts), which only a creator gives it. The other profiles'
   * skills and loaded tools are still looked up by the agent's id, as before
   * profiles, until the plan's last phase.
   */
  readonly exact?: true;
  /** The role template (`assets/workspace-templates/roles/<name>.md`) its agent gets when its creator writes no role. */
  readonly roleTemplate?: string;
  /** The domain its agent's card names when its creator gives none. A profile without one needs the creator's. */
  readonly domain?: string;
};

const EVERY_BLOCK: PromptBlocks = {
  cards: true,
  toolsetsTable: true,
  operatorCard: true,
  channelSkills: true,
  instructionFiles: true,
};

const NO_BLOCK: PromptBlocks = {
  cards: false,
  toolsetsTable: false,
  operatorCard: false,
  channelSkills: false,
  instructionFiles: false,
};

export const AGENT_PROFILES: Readonly<Record<AgentProfileId, AgentProfileDefinition>> = {
  /**
   * The agent that talks with the operator: the full nano-skill stack. The
   * list keeps identity first for role-tail ordering, while cache assembly
   * promotes the shared baseline and security ahead of it. Its force-loaded
   * text names agent-router (nano-main-router), system-knowledge and
   * player-one-system (nano-main-identity) and skill-learning (nano-loop); the
   * rest context_search finds from their descriptions.
   */
  main: {
    toolGroup: "main",
    forceLoadedTools: LEAN_TOOL_KERNEL,
    hintedTools: [],
    forceLoadedSkills: ["nano-main-identity", ...NANO_BASELINE, ...NANO_MAIN_EXTRAS, ...SECURITY],
    hintedSkills: [...COMMON_HINTS],
    promptConfig: "active",
    blocks: EVERY_BLOCK,
  },
  /**
   * Orchestrates jobs and workers. schedule-router and editing-documents are
   * found by context_search. The skill for inspecting how a job ran is not
   * hinted here: nothing gives it to an agent, and whoever needs it loads it
   * by name (operator, 2026-11-11).
   */
  coordinator: {
    toolGroup: "coordinator",
    forceLoadedTools: LEAN_TOOL_KERNEL,
    hintedTools: [],
    forceLoadedSkills: [...NANO_BASELINE, ...NANO_CONFIG, ...SECURITY, "job-coordinator"],
    hintedSkills: ["plan-update", "synthesize", ...COMMON_HINTS],
    promptConfig: "active",
    blocks: EVERY_BLOCK,
  },
  /** Domain work. A writer, designer and the rest are this profile with their kind (worker-kinds.ts). */
  worker: {
    toolGroup: "worker",
    forceLoadedTools: LEAN_TOOL_KERNEL,
    hintedTools: [],
    forceLoadedSkills: workerKindForceLoadedSkills("general"),
    hintedSkills: workerKindHintedSkills("general"),
    promptConfig: "active",
    blocks: EVERY_BLOCK,
  },
  /**
   * Background coding work, with almost no base prompt (Frank, 2026-11-10:
   * "It carries no major tools or skills and nothing of the web interface").
   * The worker's group less the web-interface tools, with the file and shell
   * tools loaded from the first call; seven nano skills, the coding craft
   * rules (`coding-best-practices`, Frank 2026-11-13) and no hint; no cards
   * guidance, toolsets table, operator card or chat-surface skill. It keeps
   * the host rules, the instruction files, ROLE.md and its workspace line.
   * It answers and reports with `teammate_send` and starts no chat, so it
   * holds that in place of `teammate` (Frank, 2026-11-11: "coders aren't
   * starting sub tasks usually").
   */
  coding: {
    toolGroup: "worker",
    withoutTools: WEB_INTERFACE_TOOLS,
    inPlaceOf: { [TEAMMATE_TOOL_NAME]: TEAMMATE_SEND_TOOL_NAME },
    forceLoadedTools: CODING_TOOL_KERNEL,
    hintedTools: [],
    forceLoadedSkills: [...NANO_CODING, ...SECURITY, ...CODING_PRACTICES],
    hintedSkills: [],
    promptConfig: "active",
    blocks: { cards: false, toolsetsTable: false, operatorCard: false, channelSkills: false, instructionFiles: true },
    exact: true,
    roleTemplate: "coding",
    domain: "coding",
  },
  /**
   * Customer-facing agents, sandboxed or not. Sandboxing is not a profile
   * choice: the jail stays the boundary, and a sandboxed agent's skills and
   * tools come from these lists through the jail's own checks.
   */
  public: {
    toolGroup: "support",
    forceLoadedTools: TOOLS_JAILED_KERNEL,
    hintedTools: [],
    forceLoadedSkills: SANDBOX_FORCE,
    hintedSkills: [],
    promptConfig: "sandbox",
    blocks: EVERY_BLOCK,
  },
  /** Memory Space sleep. Player One supplies its whole native prompt and tool surface. */
  engram: {
    toolGroup: "engram",
    forceLoadedTools: [],
    hintedTools: [],
    forceLoadedSkills: [],
    hintedSkills: [],
    promptConfig: "reserved",
    blocks: EVERY_BLOCK,
  },
  /** Bare relays, with no agent logic and no tools. */
  passthrough: {
    toolGroup: "passthrough",
    forceLoadedTools: [],
    hintedTools: [],
    forceLoadedSkills: [],
    hintedSkills: [],
    promptConfig: "reserved",
    blocks: EVERY_BLOCK,
  },
  /**
   * An agent whose chats run on a coding harness (Claude Code, Codex; plan
   * `harness-agents`, part 2). Its row of `agent_harness` names the harness.
   * Arc builds no prompt for it: what it starts with is the hand-over in the
   * harness's system prompt (`agent-harness/hand-over.ts`), so every block and
   * skill here is off. Its tool group is the worker's less what the harness
   * does itself and the web-interface tools; that policy is what its session
   * MCP serves, and its loaded tools are the ones that MCP lists from the
   * start, the rest found and loaded on demand (`HARNESS_TOOL_KERNEL`). Always
   * a chosen row, never a guess: only the creation of a harness agent, or the
   * seeding of `claude` and `codex`, gives it (`agent-harness/seed.ts`).
   */
  harness: {
    toolGroup: "worker",
    withoutTools: HARNESS_WITHOUT_TOOLS,
    forceLoadedTools: HARNESS_TOOL_KERNEL,
    hintedTools: [],
    forceLoadedSkills: [],
    hintedSkills: [],
    promptConfig: "reserved",
    blocks: NO_BLOCK,
    exact: true,
    domain: "coding",
  },
};

/**
 * The skills an agent gets when its id names neither a profile nor a worker
 * kind and its own prompt-config.json lists none. Skill defaults are still
 * looked up by the agent's literal id, as before profiles; this keeps an
 * unmatched agent's prompt exactly what it was. Using the agent's stored
 * profile instead is a later phase of the plan.
 */
export const UNKEYED_FORCE_LOADED_SKILLS: readonly string[] = [...NANO_BASELINE, ...SECURITY];

export function isAgentProfileId(value: unknown): value is AgentProfileId {
  return typeof value === "string" && (AGENT_PROFILE_IDS as readonly string[]).includes(value);
}

/** The profile behind a prompt-config role hint: the same names, with `sandbox` read as `public`. */
export function profileForRoleHint(role: AgentProfileId | "sandbox"): AgentProfileId {
  return role === "sandbox" ? "public" : role;
}
