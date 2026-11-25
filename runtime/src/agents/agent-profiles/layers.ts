/**
 * The building blocks agent profiles are made of: the nano-skill layers and
 * the tool kernels. Each list is declared once here; the profile table
 * (`table.ts`) and the worker kinds (`worker-kinds.ts`) compose them, and
 * `prompt-config/config.ts` reads the composed lists through them.
 *
 * Moved verbatim out of `prompt-config/config.ts` with the agent-profile table
 * (private-repo/1p/plans/agent-profiles/PLAN.md). A skill added to a layer
 * reaches every profile built from it.
 */

import { SANDBOX_BUILTINS } from "../tools/policy/agent-groups-access.js";
import { LEAN_TOOL_KERNEL as LEAN_TOOL_KERNEL_NAMES } from "../tools/policy/lean-tool-kernel.js";
import { TEAMMATE_SEND_TOOL_NAME, TEAMMATE_TOOL_NAME } from "../tools/policy/teammate-tools.js";

/**
 * Nano-skills: small, focused skills carved from the old monolithic agent-core.
 * Each is a single rule or pointer. Agents force-load the subset they need.
 *
 * Ordering matters within each cache scope. The prompt builder moves the
 * universal intersection ahead of role-specific entries, then preserves this
 * list order inside both groups.
 */

/** Nano-skills that every active agent loads. The baseline operating kit. */
export const NANO_BASELINE = [
  "nano-loop", // 1-2-3 search/work/save skeleton
  "nano-saving-memory", // universal direct save_memory route
  "nano-skill-loading", // use skills_load/search before filesystem reads; skill-data can be hidden
  "nano-delegate", // detect specialists + delegate (spawn as background helper, cross-agent)
  // nano-jobs left on 2026-11-11 (Frank): its event rules ride in the job
  // event texts and the job tools' descriptions, its nesting gate in
  // job-coordinator and job-worker, its policy line in work-router.
  "nano-team", // teams exist; leave agentId off a teammate start to place work; team-router has the rest
  "nano-follow-through", // never "I'll look into it" without a concrete next action
  "nano-tool-naming", // oc_ prefix rule
  "nano-tool-list", // the lean tool kernel: the basic tools to load by name (2026-11-07)
  "nano-guard", // install-neutral guard: harmful material, disk preflight, suspected uploads, hammering
  "nano-boundaries", // read freely / ask first / never exfiltrate
  "nano-anti-ai-voice", // voice rules -- don't sound like AI (applies everywhere)
  "nano-silent-reply", // NO_REPLY convention for group/channel/auto messages (every agent)
  "nano-common-router", // agent boundaries: only main does that; a remote teammate result -> remote-agent-writing (the router map moved to the searchable common-router, 2026-11-07)
  "nano-misc", // tiny pointers for interrupt-driven skills (load-on-trigger, e.g. PENDING_FLOW_ASKS -> flow-ask-mediator)
  "nano-todo", // maintain a conversation TODO list for multi-step or changing work
  "nano-pins", // what pins are, why to use them, and which tool manages them (Frank, 2026-11-10)
  "nano-context-notices", // context notices come from the system, unseen by the user: follow them (Frank, 2026-11-10)
];

/** Nano-skills added for agents that touch platform configuration. */
export const NANO_CONFIG = ["nano-config-safety"];

/**
 * Nano-skills exclusive to the main user-facing agent. Identity lives
 * separately so it can anchor main's role-specific prompt tail.
 * `nano-config-safety` is also in NANO_CONFIG (coordinator/sysadmin) but
 * dedup via Set in skills-visibility.ts means double-listing is safe.
 */
export const NANO_MAIN_EXTRAS = [
  "nano-main-router", // main-specific loop extensions (compaction recovery, saving, comms, tech level; the Fold and engram search detail moved to memory-router)
  "nano-main-responsibilities", // main owns restricted platform administration -- points at `responsibilities` for the full list
  "nano-config-safety", // config-change gate
  "nano-services", // services.json registry
];

/**
 * Nano-skills added for worker agents. Workers execute ordinary task, skill
 * and credential work but do not own restricted platform administration.
 * `nano-worker-responsibilities` carries that boundary; the shared
 * job-creator contract is the searchable `work-router`.
 * Main and coordinator explicitly DO NOT get the worker boundary skill.
 */
export const NANO_WORKER = ["nano-worker-responsibilities"];

/** Security baseline for all non-sandbox agents. */
export const SECURITY = ["nano-agent-security"];

/**
 * The part of the baseline a coding agent keeps (Frank, 2026-11-10: "almost no
 * base prompt"): the host rules, the boundaries, and how tools, skills, pins
 * and context notices work. Each is a NANO_BASELINE name, in that list's
 * order; the rest of the baseline is for talking with a person or for running
 * jobs and memory, and a coding agent loads a skill by name when a task needs
 * one.
 */
export const NANO_CODING = [
  "nano-skill-loading",
  "nano-tool-list",
  "nano-guard",
  "nano-boundaries",
  "nano-pins",
  "nano-context-notices",
];

/**
 * The craft rules every coder starts from: a checklist before it starts and
 * code kept in small pieces the next agent can understand (Frank, 2026-11-13).
 * Force-loaded for the coding profile and the `coder` worker kind. Unlike the
 * nano layer it is not part of the base prompt: an agent's stored skill list
 * may leave it out or put the operator's own rules in its place.
 */
export const CODING_PRACTICES = ["coding-best-practices"];

/**
 * Default force-loaded skills for sandboxed agents. Loaded via the same
 * tiered force-load path every other role uses -- `defaultSandboxConfig`
 * sets `skillPreload: true` and the kernel + notebook live under
 * `runtime/assets/skills-agent/sandbox/` (-> `~/.1p/skills-sandbox/`).
 * The force-loaded render is plain prompt text under a `## <skill>/SKILL.md`
 * header: the kernel is named as a file, not framed as "a skill it was
 * given", so it keeps its authority. Sandboxed agents do NOT
 * inherit the full nano baseline: their operating contract is the sandbox
 * kernel plus a small required nano set. Per-agent prompt config can customise
 * the rest, but cannot remove SANDBOX_REQUIRED.
 */
export const SANDBOX_REQUIRED = ["nano-guard", "nano-todo"];
// `call-reply` is last: appending keeps every earlier position, and the
// force-loaded block is a prompt-prefix cache key. It is loaded for sandbox
// runs and nowhere else -- no other role has `call_say` on its surface.
export const SANDBOX_FORCE = [
  "sandbox-agent-core",
  "sandbox-remember",
  "nano-silent-reply",
  ...SANDBOX_REQUIRED,
  "call-reply",
];

// Hints kept for the ROUTER/ORCHESTRATOR roles (main, coordinator) and the
// flowdown-compiler -- NOT workers. A hint is a catalogue row the agent pays
// for on every turn, so a name earns one only when nothing force-loaded
// already points at it: a skill named by nano-loop, nano-main-router or
// nano-misc is reached for free, and hinting it again is duplicate token cost.
// Every other bundled skill is reached through context_search, which nano-loop
// makes the first call and whose judge reads every searchable skill's description
// (the router map left the prefix for the searchable common-router,
// 2026-11-07). Only
// `things-we-can-do`, the META catalogue that answers "what can you do", earns
// a resident row. Workers do not get this list: their force-loaded router
// layer plus their job-worker-<domain> core already reach everything here.
export const COMMON_HINTS = ["things-we-can-do"];

/**
 * Every active agent's whole default tool surface (Frank, 2026-11-07). The
 * names are owned by tools/policy/lean-tool-kernel.ts, which the turn's tools
 * filter also falls back to; this is the mutable copy the profiles share.
 */
export const LEAN_TOOL_KERNEL: string[] = [...LEAN_TOOL_KERNEL_NAMES];

/**
 * A coding agent's tools from the first call: the three loaders, and the file
 * and shell tools it uses on every task (Frank, 2026-11-10). The rest of its
 * group loads by name.
 */
export const CODING_TOOL_KERNEL: string[] = [...LEAN_TOOL_KERNEL_NAMES, "read", "edit", "write", "exec"];

/**
 * The agent tools a harness agent's session MCP lists from the start, beside its session tools and the three that find,
 * load and call the rest (`mcp-server/tools/session-tool-loading.ts`): its one messaging tool, whichever of the pair its
 * policy holds, and `save_memory`, so it saves what it learned without a search first (arc skills redesign, 24 Nov
 * 2026; its first prompt says so, `HARNESS_SAVE_MEMORY_BRIEF`). Everything else of its policy is found and loaded on
 * demand, as an Arc agent's is (harness agents round, lane U, 22 Nov 2026: the whole list cost a harness 60,000 tokens a
 * session, and Copilot CLI on GPT-4.1 could not start).
 */
export const HARNESS_TOOL_KERNEL: string[] = [TEAMMATE_TOOL_NAME, TEAMMATE_SEND_TOOL_NAME, "save_memory"];

/**
 * The worker group's tools that only do something in the web interface: cards
 * in the chat, the tabs and panel beside it, the sidebar's chat folders, how
 * team messages are drawn there, and an agent's picture. A coding agent
 * carries "nothing of the web interface" (Frank, 2026-11-10), so its profile
 * leaves them out of the group.
 */
export const WEB_INTERFACE_TOOLS: string[] = [
  "ui_show",
  "ui_update",
  "panels",
  "panel_command",
  "chat_folders",
  "team_chat_display",
  "avatar_browse",
  "avatar_set",
];

/**
 * What a harness agent's coding harness does itself: files, the shell, the web
 * and a browser. Its session MCP serves none of them (plan `harness-agents`,
 * decision 12: "it leaves out what the harness does itself").
 */
export const HARNESS_OWN_TOOLS: string[] = [
  "read",
  "write",
  "edit",
  "apply_patch",
  "exec",
  "process",
  "web_search",
  "web_fetch",
  "browser",
];

/**
 * The worker group's tools a harness agent is not given: the web-interface
 * tools, what its harness does itself, and the starts and settings that stay
 * Arc's own (another runtime's spawn, schedules, the gateway's settings and the
 * site's administration). The session MCP serves the agent's tools by its tool
 * policy, so this list is what it never serves (round contract 7).
 */
export const HARNESS_WITHOUT_TOOLS: string[] = [
  ...WEB_INTERFACE_TOOLS,
  ...HARNESS_OWN_TOOLS,
  "sessions_spawn",
  "cron",
  "gateway",
  "site_admin",
];

/**
 * Load list for JAILED (sandboxed) agents. Deliberately separate from
 * TOOLS_DISCOVERY_KERNEL: a jailed agent has no `tools_load` and its hint rows
 * are suppressed, so nothing can be attached later. Its load list IS its whole
 * tool surface, which makes "force-loaded" the wrong axis to reason about here
 * -- the only question is what the jail may reach at all.
 *
 * So the list is the jail-safe floor itself (`SANDBOX_BUILTINS`), not a
 * hand-picked subset of it. The old subset advertised 7 of those tools and
 * left the rest -- `sandbox_search`, `sandbox_skills_load`,
 * `sandbox_memory_search`, `sandbox_search_get_file`, `timer`,
 * `suggestion_record`, `onboarding_complete` -- reachable but unadvertised
 * unless the persisted jail allowlist happened to be readable. It also carried
 * `tools_search`, which is dead weight in a jail: there is no loader to follow
 * it with.
 *
 * This is the FALLBACK floor. When the agent's persisted jail allowlist can be
 * read, that list is the authority and this one is clamped to it
 * (agents/prompt/builder-hook.ts, tools phase), so a narrowed jail never
 * advertises a tool the fail-closed invoke gate would then refuse.
 * Enforcement never depends on this list: dispatch is gated by
 * `isToolReachableBySandboxAgent`.
 */
export const TOOLS_JAILED_KERNEL: string[] = [...SANDBOX_BUILTINS];
