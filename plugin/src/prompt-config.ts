/**
 * Per-agent prompt configuration system.
 *
 * Controls what gets injected into each agent's LLM prompt:
 * - Base system prompt mode (full / minimal / none / custom)
 * - Bootstrap file toggles (AGENTS.md, ROLE.md, etc.)
 * - Custom file injection (e.g. engram/memory.md)
 * - Plugin context toggles (job context, updates, skill preloading)
 * - Custom prepend/append text
 *
 * Config is stored as prompt-config.json in each agent's workspace root.
 * All logic is plugin-side -- no OpenClaw core modifications.
 */

import * as fs from "fs/promises";
import * as path from "path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SkillsConfig {
  /** Skills with full SKILL.md content injected into the system prompt. */
  forceLoaded: string[];
  /** Skills shown as name + description hints in the prompt. Empty = role defaults. */
  hinted: string[];
}

export interface PromptConfig {
  version: 1 | 2;
  basePrompt: {
    /** "full" = standard OpenClaw system prompt, "minimal" = bare minimum,
     *  "none" = no system prompt (passthrough), "custom" = user-provided text */
    mode: "full" | "minimal" | "none" | "custom";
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
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Bootstrap files that OpenClaw auto-injects from the workspace root.
 *
 * Split into two categories:
 * - ALWAYS_LOADED: OpenClaw loads these unconditionally (if they exist). Not user-toggleable.
 * - USER_TOGGLEABLE: Files the user can enable/disable via the prompt config UI.
 *
 * MEMORY.md / memory.md are OpenClaw's native memory slots (loaded only if present on disk).
 * ENGRAM.md is NOT a standard OpenClaw file -- if needed, add it as a custom file.
 */
const ALWAYS_LOADED_FILES = [
  "BOOTSTRAP.md",
] as const;

const USER_TOGGLEABLE_FILES = [
  "AGENTS.md",
  "ROLE.md",
  "HEARTBEAT.md",
  "SOUL.md",
  "IDENTITY.md",
  "TOOLS.md",
  "USER.md",
  "MEMORY.md",
  "memory.md",
] as const;

/** Files that are OFF by default (OpenClaw core injects these but we strip them). */
const DEFAULT_OFF_FILES: readonly string[] = ["HEARTBEAT.md", "SOUL.md", "IDENTITY.md", "TOOLS.md"];

/**
 * Files that are ALWAYS stripped from bootstrap, regardless of config.
 * These are permanently disabled -- the bootstrap hook force-removes them
 * even if the user's prompt-config.json explicitly enables them.
 */
export const FORCE_DISABLED_FILES: readonly string[] = ["SOUL.md", "IDENTITY.md", "TOOLS.md"];

/** All standard bootstrap file names (for hook filtering). */
export const STANDARD_BOOTSTRAP_FILES = [
  ...ALWAYS_LOADED_FILES,
  ...USER_TOGGLEABLE_FILES,
] as const;

/** Files shown in the UI toggle list (excludes always-loaded files). */
export const TOGGLEABLE_BOOTSTRAP_FILES = USER_TOGGLEABLE_FILES;

const CONFIG_FILENAME = "prompt-config.json";

// ---------------------------------------------------------------------------
// Tiered skills defaults (role-based, max 10 hinted per agent)
// ---------------------------------------------------------------------------

// Ordered by importance -- role-specific hints are prepended and the whole
// list is sliced to 10, so entries at the end of COMMON_HINTS may be dropped.
const COMMON_HINTS = [
  "context-search",
  "agent-ops",
  "agent-memory",
  "agency-system",
  "user-prompt",
  "skill-learning",
  "fold-search",
  "search-index",
  "toolbox",
  "keiro",
  "playwright",
];

/**
 * Default hinted skills per agent role/id. Capped at 10 (via slice(0, 10)
 * in getDefaultHintedSkills). Role-specific hints MUST come first so they
 * survive the cap -- COMMON_HINTS is already 10 entries, so anything after
 * it gets dropped.
 */
export const ROLE_HINT_DEFAULTS: Record<string, string[]> = {
  main: ["create-agent", "work-router", "system-knowledge", "cron-scheduling", "web-tools", "google-workspace", ...COMMON_HINTS],
  coordinator: ["work-router", "job-debugger", "plan-update", "synthesize", ...COMMON_HINTS],
  general: ["work-router", "google-workspace", "web-tools", "sidecar", ...COMMON_HINTS],
  coder: ["git-workspace", "frontend-design", "website-builder", ...COMMON_HINTS],
  writer: ["british-writing-style", "literature-review", "fact-checker", "synthesize", ...COMMON_HINTS],
  designer: ["frontend-design", "laws-of-ux", "website-builder", ...COMMON_HINTS],
  researcher: ["academic-deep-research", "literature-review", "fact-checker", "jina-reader", "synthesize", ...COMMON_HINTS],
  sysadmin: ["git-workspace", "web-tools", ...COMMON_HINTS],
  debugger: ["job-debugger", ...COMMON_HINTS],
};

const DEFAULT_HINTS = ["work-router", "google-workspace", "web-tools", ...COMMON_HINTS];

/**
 * Nano-skills: small, focused skills carved from the old monolithic agent-core.
 * Each is a single rule or pointer. Agents force-load the subset they need.
 *
 * Ordering matters -- nano-skills render first in the force-loaded section
 * (anchored in skills-visibility.ts), and within that block they render in
 * list order. Put identity and the operating loop first.
 */

/** Nano-skills that every active agent loads. The baseline operating kit. */
const NANO_BASELINE = [
  "nano-loop",          // 1-2-3 search/work/save loop -- central operating principle
  "nano-tool-naming",   // oc_ prefix rule
  "nano-narration",     // one-sentence narration before tool calls
  "nano-good-citizen",  // rate-limit, respect shared systems
  "nano-boundaries",    // read freely / ask first / never exfiltrate
];

/** Nano-skills added for agents that touch platform configuration. */
const NANO_CONFIG = ["nano-config-safety"];

/** Nano-skills added for the main user-facing agent (full operating prompt). */
const NANO_MAIN_EXTRAS = [
  "nano-identity",       // you are Easy (platform intro + routing)
  "nano-config-safety",  // config-change gate
  "nano-services",       // services.json registry
  "nano-silent-reply",   // NO_REPLY convention
  "nano-anti-ai-voice",  // don't sound like AI
];

/** Nano-skills added for agents whose output is user-facing prose. */
const NANO_PROSE = ["nano-anti-ai-voice"];

/** Security baseline for all non-sandbox agents. */
const SECURITY = ["agent-security"];

/**
 * Force-loaded skills for sandboxed agents. `sandbox-agent-core` is the
 * entire kernel prompt -- it replaces the nano-skill stack AND the
 * agent-security guardrails. Sandboxed agents explicitly do NOT inherit
 * the nano baseline; their invariants live in sandbox-agent-core.
 */
const SANDBOX_FORCE = ["sandbox-agent-core"];

/**
 * Default force-loaded skills per agent role/id.
 *
 * Ordering within each list is the render order -- nano-skills must come
 * first (the identity/loop sets up the operating model before anything else),
 * then agent-security, then role-specific domain skills.
 */
export const ROLE_FORCE_DEFAULTS: Record<string, string[]> = {
  /** Main user-facing agent: the full nano-skill stack (baseline + extras). */
  main: [
    "nano-identity",
    "nano-loop",
    "nano-tool-naming",
    "nano-config-safety",
    "nano-narration",
    "nano-good-citizen",
    "nano-boundaries",
    "nano-services",
    "nano-silent-reply",
    "nano-anti-ai-voice",
    ...SECURITY,
  ],
  coordinator: [...NANO_BASELINE, ...NANO_CONFIG, ...SECURITY, "work-router", "job-coordinator"],
  coder: [...NANO_BASELINE, ...SECURITY, "job-worker-code"],
  writer: [...NANO_BASELINE, ...NANO_PROSE, ...SECURITY, "job-worker-writing"],
  designer: [...NANO_BASELINE, ...NANO_PROSE, ...SECURITY, "job-worker-creative"],
  researcher: [...NANO_BASELINE, ...SECURITY, "job-worker-research"],
  sysadmin: [...NANO_BASELINE, ...NANO_CONFIG, "nano-services", ...SECURITY, "job-worker-sysadmin"],
  debugger: [...NANO_BASELINE, ...SECURITY, "job-debugger"],
  general: [...NANO_BASELINE, ...SECURITY],
  /** Sandboxed agents (any sandbox=true). Keyed by the literal 'sandbox'
   *  pseudo-role so callers can request it when they know the agent is
   *  sandboxed. See getDefaultForceLoadedSkillsForAgent(). */
  sandbox: [...SANDBOX_FORCE],
};

/** Fallback baseline for any agent id not in ROLE_FORCE_DEFAULTS. */
const DEFAULT_FORCE = [...NANO_BASELINE, ...SECURITY];

/** Get the default hinted skills for an agent (by id or role). */
export function getDefaultHintedSkills(agentId: string): string[] {
  return (ROLE_HINT_DEFAULTS[agentId] ?? DEFAULT_HINTS).slice(0, 10);
}

/** Get the default force-loaded skills for an agent (by id or role). */
export function getDefaultForceLoadedSkills(agentId: string): string[] {
  return ROLE_FORCE_DEFAULTS[agentId] ?? DEFAULT_FORCE;
}

/**
 * Resolve the default force-loaded skills for an agent, respecting the
 * sandbox flag. Sandboxed agents get ONLY `sandbox-agent-core`; they do
 * not inherit agent-core or agent-security. Non-sandboxed agents fall
 * through to the per-role default via getDefaultForceLoadedSkills.
 */
export function getDefaultForceLoadedSkillsForAgent(
  agentId: string,
  isSandbox: boolean,
): string[] {
  if (isSandbox) return [...SANDBOX_FORCE];
  return getDefaultForceLoadedSkills(agentId);
}

/** Get the effective skills config, falling back to role defaults for empty arrays. */
export function getEffectiveSkillsConfig(config: PromptConfig, agentId: string, isSandbox: boolean = false): SkillsConfig {
  const skills = config.skills ?? { forceLoaded: [], hinted: [] };
  // Sandboxed agents: force-loaded defaults to ONLY `sandbox-agent-core`
  // (the kernel prompt), never agent-core or agent-security. Hinted list
  // is empty -- hints leak platform internals to the customer-facing LLM.
  const defaultForce = isSandbox
    ? getDefaultForceLoadedSkillsForAgent(agentId, true)
    : getDefaultForceLoadedSkills(agentId);
  const defaultHints = isSandbox ? [] : getDefaultHintedSkills(agentId);
  return {
    forceLoaded: skills.forceLoaded.length > 0 ? skills.forceLoaded : defaultForce,
    hinted: skills.hinted.length > 0 ? skills.hinted : defaultHints,
  };
}

/** Migrate a v1 config to v2 by adding the skills section. */
function migrateConfig(config: any): PromptConfig {
  if (config && config.version === 1 && !config.skills) {
    return { ...config, version: 2, skills: { forceLoaded: [], hinted: [] } };
  }
  return config;
}

/**
 * Coerce the loaded config so basePrompt.mode is always "custom".
 *
 * Custom mode is the only supported mode for active agents -- it gives the
 * plugin's before_prompt_build hook full control over the system prompt and
 * keeps OpenClaw from emitting its built-in base prompt sections.
 *
 * Passthrough agents keep "none" (suppresses prompt entirely). Everything else
 * is coerced to "custom" with empty customText (the hook builds the prompt).
 */
export function coerceToCustomMode(config: PromptConfig): { config: PromptConfig; changed: boolean } {
  const mode = config.basePrompt?.mode;
  if (mode === "custom" || mode === "none") return { config, changed: false };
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

function defaultActiveConfig(_mode: "full" | "minimal"): PromptConfig {
  // Mode parameter retained for legacy call sites; all active agents now use "custom".
  return {
    version: 2,
    basePrompt: { mode: "custom" },
    bootstrap: {
      // Only toggleable files appear in config. Always-loaded files are excluded (always on).
      // SOUL.md, IDENTITY.md, and TOOLS.md are off by default (force-disabled in bootstrap hook).
      standard: Object.fromEntries(USER_TOGGLEABLE_FILES.map((f) => [f, !DEFAULT_OFF_FILES.includes(f)])),
      custom: [],
    },
    plugin: {
      jobContext: true,
      skillPreload: true,
    },
    skills: { forceLoaded: [], hinted: [] },
  };
}

function defaultPassthroughConfig(): PromptConfig {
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
  };
}

export type AgentRoleHint = "main" | "coordinator" | "worker" | "passthrough" | "sandbox";

/** Get the default PromptConfig for a given role. */
export function getDefaultConfig(role: AgentRoleHint): PromptConfig {
  if (role === "passthrough") return defaultPassthroughConfig();
  // Sandboxed agents get a minimal base. The sandbox-agent-core skill is the
  // entire kernel prompt -- no OpenClaw base, no job/skill preload chatter.
  if (role === "sandbox") return defaultSandboxConfig();
  // Workers get minimal base prompt (saves ~22k tokens); main and coordinator get full.
  if (role === "worker") return defaultActiveConfig("minimal");
  return defaultActiveConfig("full");
}

/** Map of all role defaults (for the UI "reset to defaults" feature). */
export const DEFAULT_CONFIGS: Record<AgentRoleHint, PromptConfig> = {
  main: getDefaultConfig("main"),
  coordinator: getDefaultConfig("coordinator"),
  worker: getDefaultConfig("worker"),
  passthrough: getDefaultConfig("passthrough"),
  sandbox: getDefaultConfig("sandbox"),
};

/**
 * Prompt config for sandboxed agents.
 *
 * - Base: "minimal" kernel. `sandbox-agent-core` is the sole force-loaded
 *   skill and contains the entire operating contract.
 * - Bootstrap: AGENTS.md + ROLE.md enabled. HEARTBEAT / SOUL / IDENTITY /
 *   TOOLS / USER / MEMORY all off. SUGGESTIONS.md is *not* in the allowlist
 *   (it's agent-write-only; loading it back would let prompt-injection
 *   persist).
 * - Plugin: no job context, no skill-preload chatter, no update notices.
 * - Skills: force-loaded = ["sandbox-agent-core"]; hinted = [] (none --
 *   discoverable skills and hints leak platform internals).
 */
function defaultSandboxConfig(): PromptConfig {
  return {
    version: 2,
    basePrompt: { mode: "minimal" },
    bootstrap: {
      standard: {
        "AGENTS.md": true,
        "ROLE.md": true,
        "HEARTBEAT.md": false,
        "SOUL.md": false,
        "IDENTITY.md": false,
        "TOOLS.md": false,
        "USER.md": false,
        "MEMORY.md": false,
        "memory.md": false,
      },
      custom: [],
    },
    plugin: {
      jobContext: false,
      skillPreload: false,
      updates: false,
    },
    skills: { forceLoaded: ["sandbox-agent-core"], hinted: [] },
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
export async function buildSmartDefault(
  workspaceDir: string,
  role: AgentRoleHint,
): Promise<PromptConfig> {
  const base = getDefaultConfig(role);
  // Check which toggleable files exist
  for (const filename of USER_TOGGLEABLE_FILES) {
    try {
      await fs.access(path.join(workspaceDir, filename));
      // File exists -- use the role default (true for full, false for passthrough)
    } catch {
      // File missing -- disable it so it doesn't show as a phantom toggle
      base.bootstrap.standard[filename] = false;
    }
  }
  // Check custom files too
  for (const custom of base.bootstrap.custom) {
    try {
      await fs.access(path.join(workspaceDir, custom.path));
    } catch {
      custom.enabled = false;
    }
  }
  return base;
}

// ---------------------------------------------------------------------------
// Read / Write
// ---------------------------------------------------------------------------

/**
 * Boot-time enforcement: scan the given workspace directories and ensure each
 * prompt-config.json has basePrompt.mode = "custom" (or "none" for passthrough).
 * Persists changes to disk so subsequent reads do not need re-coercion.
 *
 * Returns the list of agent ids whose config was rewritten.
 */
export async function enforceCustomModeOnDisk(workspaceDirs: Array<{ id: string; workspace: string }>): Promise<string[]> {
  const rewritten: string[] = [];
  for (const { id, workspace } of workspaceDirs) {
    const filePath = path.join(workspace, CONFIG_FILENAME);
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      const parsed = JSON.parse(raw);
      if (!parsed || (parsed.version !== 1 && parsed.version !== 2)) continue;
      const migrated = migrateConfig(parsed);
      const { config: coerced, changed } = coerceToCustomMode(migrated);
      if (changed) {
        await fs.writeFile(filePath, JSON.stringify(coerced, null, 2) + "\n", "utf-8");
        configCache.delete(workspace);
        rewritten.push(id);
      }
    } catch {
      // Missing file or unreadable -- skip silently.
    }
  }
  return rewritten;
}

/** Read prompt-config.json from a workspace directory. Returns null if missing or invalid. */
export async function readPromptConfig(workspaceDir: string): Promise<PromptConfig | null> {
  try {
    const raw = await fs.readFile(path.join(workspaceDir, CONFIG_FILENAME), "utf-8");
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
  await fs.writeFile(
    path.join(workspaceDir, CONFIG_FILENAME),
    JSON.stringify(config, null, 2) + "\n",
    "utf-8",
  );
  // Invalidate cache
  configCache.delete(workspaceDir);
}

/** Write prompt-config.json only if it doesn't already exist. Returns true if written. */
export async function writePromptConfigIfMissing(workspaceDir: string, config: PromptConfig): Promise<boolean> {
  const filePath = path.join(workspaceDir, CONFIG_FILENAME);
  try {
    await fs.writeFile(filePath, JSON.stringify(config, null, 2) + "\n", { encoding: "utf-8", flag: "wx" });
    return true;
  } catch (err: any) {
    if (err.code === "EEXIST") return false;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Cache (5s TTL)
// ---------------------------------------------------------------------------

const CACHE_TTL_MS = 5_000;

interface CacheEntry {
  config: PromptConfig;
  expiry: number;
}

const configCache = new Map<string, CacheEntry>();

/** Read config with caching. Falls back to role default if no file exists. */
export async function getPromptConfigCached(
  workspaceDir: string,
  roleHint?: AgentRoleHint,
): Promise<PromptConfig> {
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

/** Invalidate the entire cache (e.g. on gateway restart). */
export function clearPromptConfigCache(): void {
  configCache.clear();
}

// ---------------------------------------------------------------------------
// Helpers for hook integration
// ---------------------------------------------------------------------------

/** Check if a standard bootstrap file is enabled in the config. */
export function isBootstrapFileEnabled(config: PromptConfig, filename: string): boolean {
  // Always-loaded files cannot be disabled
  if ((ALWAYS_LOADED_FILES as readonly string[]).includes(filename)) return true;
  const val = config.bootstrap.standard[filename];
  // Files in DEFAULT_OFF_FILES are off unless explicitly enabled
  if (val === undefined && DEFAULT_OFF_FILES.includes(filename)) return false;
  return val !== false;
}

/** Get all enabled custom file paths from the config. */
export function getEnabledCustomFiles(config: PromptConfig): string[] {
  return config.bootstrap.custom
    .filter((f) => f.enabled)
    .map((f) => f.path);
}

/** Check if the base prompt should be suppressed (none mode). */
export function shouldSuppressBasePrompt(config: PromptConfig): boolean {
  return config.basePrompt.mode === "none";
}

/** Get custom system prompt text if mode is "custom". */
export function getCustomBasePrompt(config: PromptConfig): string | undefined {
  if (config.basePrompt.mode === "custom") return config.basePrompt.customText;
  return undefined;
}
