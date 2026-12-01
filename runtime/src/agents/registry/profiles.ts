/**
 * An agent's composed capability profile: its card on disk over the built-in
 * defaults, for agents the registration authority actually admits.
 *
 * Registration comes from the composed `agents.list` and nowhere else, so a
 * stale or orphaned `profile.json` stays inert and an unreadable authority
 * fails closed. The two reserved system agents are the exception in the other
 * direction: engram and passthrough resolve to their fixed built-ins whether
 * or not they are registered, and a card on disk may not override them.
 */

import { readFileSync, statSync } from "node:fs";
import { resolvePlayerOneConfigPath } from "../../canon/paths.js";
import { composeAgentsIntoConfig } from "../../config/mutate.js";
import {
  clearAgentProfileCache,
  getAgentRegistryRecord,
  loadAgentRegistry,
  writeAgentProfile,
  type AgentRegistryRecord,
} from "../agent-registry.js";
import { ENGRAM_AGENT_ID } from "../policy/system-agents.js";
import { BUILTIN_PROFILES, type AgentProfile } from "./builtin-profiles.js";

// THERE IS DELIBERATELY NO IN-PROCESS PROFILE MAP HERE.
//
// There used to be one, hydrated once at gateway boot. An agent created out of
// process -- by another writer, a restore, an import -- never entered it, so
// the coordinator's agent-selection block and context_search's `agents`
// provider reported that agent as non-existent until the next restart, while
// agents_list (which re-reads config every call) listed it correctly. Profiles
// now come from the runtime registry, which revalidates each profile.json by
// stat on every read. Do not reintroduce a cache at this layer.

type RawConfigCacheEntry = {
  mtimeMs: number;
  size: number;
  ctimeMs: number;
  ino: number;
  raw: Record<string, any>;
};

const rawRegistrationConfigCache = new Map<string, RawConfigCacheEntry>();

/** Clear the stat-validated raw 1p.json cache used by registration reads. */
export function clearRegistrationConfigCache(): void {
  rawRegistrationConfigCache.clear();
}

/**
 * Read 1p.json (cached by path + stat metadata) and compose per-agent files
 * into it. Fails closed (returns null) whenever the registration authority is
 * missing or unreadable.
 */
export function readCachedRegistrationConfig(): Record<string, any> | null {
  try {
    const configPath = resolvePlayerOneConfigPath();
    const stat = statSync(configPath);
    const cached = rawRegistrationConfigCache.get(configPath);
    let raw: Record<string, any>;
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.ino === stat.ino
    ) {
      raw = cached.raw;
    } else {
      raw = JSON.parse(readFileSync(configPath, "utf-8"));
      rawRegistrationConfigCache.set(configPath, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        ctimeMs: stat.ctimeMs,
        ino: stat.ino,
        raw,
      });
    }
    return composeAgentsIntoConfig(raw);
  } catch {
    // Registration authority is unavailable. Profile metadata must never
    // become a fallback roster, including after an earlier successful read.
    try {
      rawRegistrationConfigCache.delete(resolvePlayerOneConfigPath());
    } catch {
      // ignore path resolution error
    }
    return null;
  }
}

function currentConfig(): Record<string, any> | null {
  return readCachedRegistrationConfig();
}

function isReservedProfile(agentId: string): boolean {
  return agentId === ENGRAM_AGENT_ID || agentId === "passthrough";
}

function builtinFor(agentId: string): AgentProfile | undefined {
  return BUILTIN_PROFILES.find((p) => p.agentId === agentId);
}

/** Reserved system agents in BUILTIN_PROFILES declaration order. */
function reservedBuiltins(): AgentProfile[] {
  return BUILTIN_PROFILES.filter((p) => isReservedProfile(p.agentId));
}

/**
 * Compose a profile from the agent's card on disk over its built-in defaults.
 *
 * The built-in layer is what keeps `role` populated: built-ins carry no
 * profile.json, and a role-less `main` / `coordinator` / `engram` /
 * `passthrough` would silently either vanish from dispatch routing or become
 * dispatchable, depending on which filter reads it.
 */
function composeProfile(record: AgentRegistryRecord): AgentProfile | undefined {
  // Reserved system agents have fixed profiles: their prompts and tools are
  // isolated from ordinary worker configuration, so a profile.json on disk
  // must never override them. This replaces the old registerAgent()
  // early-return for engram, and additionally pins passthrough -- whose card
  // has been seen carrying `role: worker`, which advertised the relay
  // endpoint as a dispatchable teammate in every coordinator's selection
  // block even though it has no tools to do the work.
  if (isReservedProfile(record.agentId)) {
    const reserved = builtinFor(record.agentId);
    if (reserved) {
      // The name and emoji are still the agent's card's, as for every agent.
      return { ...reserved, name: record.name, emoji: record.emoji };
    }
  }
  const builtin = builtinFor(record.agentId);
  const card = record.profile;
  if (!card && !builtin) {
    // A registered agent with neither card nor built-in still routes; it just
    // has no capability metadata yet.
    return {
      agentId: record.agentId,
      name: record.name,
      ...(record.emoji ? { emoji: record.emoji } : {}),
      domain: "general",
      role: "worker",
      capabilities: [],
      strengths: "",
      antiPatterns: [],
    };
  }
  const merged: AgentProfile = {
    ...(builtin ?? ({} as AgentProfile)),
    ...card,
    agentId: record.agentId,
    // Its contact card's (`agents/agent-name.ts`, `agents/agent-emoji.ts`),
    // never a built-in's or a profile's copy.
    name: record.name,
    emoji: record.emoji,
    domain: card?.domain || builtin?.domain || "general",
    role: (card?.role as AgentProfile["role"]) || builtin?.role || "worker",
    capabilities: card?.capabilities ?? builtin?.capabilities ?? [],
    strengths: card?.strengths || builtin?.strengths || "",
    antiPatterns: card?.antiPatterns ?? builtin?.antiPatterns ?? [],
  };
  // The model override lives in 1p.json and is runtime-only; it is
  // deliberately never persisted into profile.json.
  const modelPrimary = (record.entry as { model?: { primary?: string } } | undefined)?.model?.primary;
  if (modelPrimary) {
    merged.model = modelPrimary;
  }
  return merged;
}

export function getAgentProfile(agentId: string): AgentProfile | undefined {
  const config = currentConfig();
  // Reserved system agents resolve even with no registration row, and even
  // when the authority is unreadable. Everything else fails closed.
  if (!config) {
    return isReservedProfile(agentId) ? builtinFor(agentId) : undefined;
  }
  const record = getAgentRegistryRecord(config, agentId);
  if (record) {
    return composeProfile(record);
  }
  return isReservedProfile(agentId) ? builtinFor(agentId) : undefined;
}

export function getAllAgentProfiles(preloadedConfig?: Record<string, any> | null): AgentProfile[] {
  const config = preloadedConfig === undefined ? currentConfig() : preloadedConfig;
  if (!config) {
    // Authority unreadable: reserved system agents only. Profile metadata must
    // never become a fallback roster.
    return reservedBuiltins();
  }
  const registry = loadAgentRegistry(config);
  const profiles: AgentProfile[] = [];
  for (const record of registry.values()) {
    const profile = composeProfile(record);
    if (profile) {
      profiles.push(profile);
    }
  }
  // Reserved system agents are always present, registered or not.
  for (const reserved of reservedBuiltins()) {
    if (!registry.has(reserved.agentId)) {
      profiles.push(reserved);
    }
  }
  return profiles;
}

/** Profile metadata enriches registered agents; it never creates one. */
export function profilesForRegisteredAgents(
  profiles: AgentProfile[],
  registeredAgentIds: Iterable<string>,
): AgentProfile[] {
  const registered = new Set(registeredAgentIds);
  return profiles.filter((profile) => registered.has(profile.agentId));
}

/** Get the preloaded skill names for an agent. */
export function getPreloadSkills(agentId: string): string[] {
  const profile = getAgentProfile(agentId);
  return profile?.preloadSkills ?? [];
}

/**
 * Persist a preloadSkills override for an agent.
 *
 * Writes profile.json, then drops the cached copy so the next read sees it
 * without waiting for a stat tick. The model override is stripped on the way
 * out: it lives in the config file and is runtime-only, deliberately never
 * persisted into the card.
 */
export async function setPreloadSkills(agentId: string, skills: string[]): Promise<void> {
  if (agentId === ENGRAM_AGENT_ID) {
    return;
  }
  const existing = getAgentProfile(agentId);
  if (!existing) {
    return;
  }
  const { model: _runtimeOnlyModel, ...persistable } = {
    ...existing,
    preloadSkills: skills,
  } as AgentProfile & { model?: string };
  await writeAgentProfile(persistable as Parameters<typeof writeAgentProfile>[0]);
  clearAgentProfileCache(agentId);
}

/**
 * Load preloadSkills overrides from legacy config agent entries.
 * Migration path only -- current agents carry preloadSkills in profile.json.
 */
export async function loadPreloadSkillsFromConfig(
  agentEntries: Array<{ id: string; preloadSkills?: string[] }>,
): Promise<void> {
  for (const entry of agentEntries) {
    if (entry.preloadSkills && Array.isArray(entry.preloadSkills)) {
      await setPreloadSkills(entry.id, entry.preloadSkills);
    }
  }
}

/**
 * Build a structured text block listing all agent profiles for injection
 * into the coordinator's system prompt.
 */
export function buildAgentSelectionBlock(allowedAgentIds: ReadonlySet<string>, unavailableReason?: string): string {
  const profiles = getAllAgentProfiles().filter((p) => p.role === "worker" && allowedAgentIds.has(p.agentId));
  const lines: string[] = ["### Available Agents", ""];

  if (profiles.length === 0) {
    lines.push(unavailableReason ?? "(no worker agents are available in this job's Project)");
  } else {
    for (const p of profiles) {
      const modelTag = p.model ? ` [model: ${p.model}]` : "";
      lines.push(`**${p.agentId}** (${p.name})${modelTag}: ${p.strengths}`);
    }
  }

  lines.push("");
  lines.push("### Agent Selection Rules");
  lines.push("");
  lines.push("1. Assign tasks only to agents listed above.");
  lines.push("2. Read each agent's strengths and pick the best match for the task.");
  lines.push("3. When multiple agents could fit, prefer the specialist over `general`.");
  lines.push("4. If no listed agent fits, report the gap instead of guessing another agent id.");
  lines.push(
    "5. When the job names agents for its work (its members, or their ids in the brief or a task), give the work to them. Assigning a task elsewhere needs `assignmentReason`, which the task records and the operator sees.",
  );

  return lines.join("\n");
}
