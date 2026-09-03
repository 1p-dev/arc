/**
 * The canonical shape of an agent entry in the config: which ids are core,
 * which keys are allowed to exist on one, and the fixed form Engram's entry is
 * held to.
 *
 * Split verbatim out of `provision.ts` (chunk 13). Bodies are unchanged.
 */
import * as fs from "fs/promises";
import * as path from "path";
import { easyStatePath, easyWorkspaceDir, resolveEasyConfigPath } from "../../canon/paths.js";
import { composeAgentsIntoConfig, mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { getAgentVoiceConfig, setAgentVoiceConfig } from "../../voice/config.js";
// The plugin-sdk alias for `writeAgentProfile`; runtime code uses the real name.
import { writeAgentProfile } from "../agent-registry.js";
import { ensureAuthProfileSymlink, isAuthSingleStore } from "../auth-profiles/symlinks.js";
import { ENGRAM_AGENT_ID } from "../policy/system-agents.js";
import {} from "../prompt-config/config.js";
import { sameResolvedConfig, type ResolvedToolConfig } from "../tools/policy/agent-groups.js";
import { type AgentRole } from "./agent-workspace-bootstrap.js";
import {} from "./agent-workspace.js";
import { type AgentProfile, BUILTIN_PROFILES } from "./builtin-profiles.js";
import type { ProvisionLogger } from "./provision-types.js";

export const AVATAR_FILENAME = "avatar.webp";
const ENGRAM_AGENT_ENTRY_KEYS = new Set(["id", "name", "workspace", "agentDir", "skills", "identity", "tools"]);

export type AgentDef = {
  id: string;
  name: string;
  domain: string;
  description: string;
  skills: string[];
  avatarAsset: string;
  emoji: string;
  role: AgentRole;
  voice?: { ttsVoiceId: string; ttsVoiceName: string };
};

export const CORE_AGENTS: AgentDef[] = BUILTIN_PROFILES.filter((p): p is AgentProfile & { avatarAsset: string } =>
  Boolean(p.avatarAsset),
).map((p) => ({
  id: p.agentId,
  name: p.name,
  domain: p.domain,
  description: p.description ?? "",
  skills: p.preloadSkills ?? [],
  avatarAsset: p.avatarAsset,
  emoji: p.emoji ?? "",
  role: p.role as AgentRole,
  voice: p.voice,
}));

/**
 * Is this a core-provisioned agent id? `ensureCoreAgents` re-creates these on
 * every boot, so deleting one is a foot-gun (it silently resurrects). Used by
 * `agent_delete` to refuse. `main` is not in CORE_AGENTS (Easy's own
 * default slot) — callers guard it separately.
 */
export function isCoreAgentId(agentId: string): boolean {
  return CORE_AGENTS.some((a) => a.id === agentId);
}

export function agentWorkspaceDir(agentId: string): string {
  return easyWorkspaceDir(agentId);
}

export function agentDir(agentId: string): string {
  return easyStatePath("agents", agentId);
}

export function findAgent(config: Record<string, any>, agentId: string): Record<string, any> | undefined {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) {
    return undefined;
  }
  return list.find((a: any) => a.id === agentId);
}

export function canonicaliseEngramAgentEntry(
  entry: Record<string, any>,
  params: {
    name: string;
    emoji: string;
    workspace: string;
    agentDir: string;
    tools: ResolvedToolConfig;
  },
): boolean {
  let changed = false;
  for (const key of Object.keys(entry)) {
    if (ENGRAM_AGENT_ENTRY_KEYS.has(key)) {
      continue;
    }
    delete entry[key];
    changed = true;
  }
  const set = (key: string, value: unknown) => {
    if (entry[key] === value) {
      return;
    }
    entry[key] = value;
    changed = true;
  };
  set("id", ENGRAM_AGENT_ID);
  set("name", params.name);
  set("workspace", params.workspace);
  set("agentDir", params.agentDir);
  if (!Array.isArray(entry.skills) || entry.skills.length > 0) {
    entry.skills = [];
    changed = true;
  }
  if (!sameResolvedConfig((entry.tools ?? {}) as ResolvedToolConfig, params.tools)) {
    entry.tools = params.tools;
    changed = true;
  }
  const identityKeys = entry.identity && typeof entry.identity === "object" ? Object.keys(entry.identity) : [];
  if (
    !entry.identity ||
    typeof entry.identity !== "object" ||
    entry.identity.name !== params.name ||
    entry.identity.emoji !== params.emoji ||
    entry.identity.avatar !== AVATAR_FILENAME ||
    identityKeys.some((key) => !["name", "emoji", "avatar"].includes(key))
  ) {
    entry.identity = {
      name: params.name,
      emoji: params.emoji,
      avatar: AVATAR_FILENAME,
    };
    changed = true;
  }
  return changed;
}

/**
 * Keys an agent entry may carry: a hand-kept mirror of `AgentEntrySchema`.
 * Anything else fails that schema's `.strict()` check, so an entry carrying one
 * cannot be written at all -- not the entry, not the file. They leak in through
 * `site_admin update_agent` and other unguarded writers.
 *
 * The mirror has to be exact in BOTH directions, and only became load-bearing
 * on 2026-08-29. Before that the strip ran on a snapshot that was thrown away,
 * so a key missing from this list cost nothing; now the strip runs on the
 * config that gets written, and a missing key means the sweep DELETES an
 * operator's valid block on the next boot. `sentry` was missing when this
 * became live and would have been the first casualty.
 * `platform-tests/unit/agent-provision-allowed-keys.test.ts` compares the two sets.
 */
export const ALLOWED_AGENT_KEYS = new Set([
  "id",
  "default",
  "name",
  "workspace",
  "agentDir",
  "model",
  "thinkingDefault",
  "reasoningDefault",
  "fastModeDefault",
  "skills",
  "memorySearch",
  "humanDelay",
  "sentry",
  "heartbeat",
  "identity",
  "groupChat",
  "subagents",
  "sandbox",
  "params",
  "tools",
  "runtime",
  "emoji",
]);

/**
 * A serialisation that does not depend on key order.
 *
 * The write decision below compares the fresh config before and after this
 * pass's edits. `JSON.stringify` would make that decision depend on the ORDER
 * keys happen to sit in, and the sweep itself reorders things: it assigns
 * freshly built `tools` / `identity` objects whose key and array order come
 * from the resolver rather than from disk. So a config that needed no change at
 * all could still serialise differently and be written -- content-identical,
 * with only `meta.lastTouchedAt` moving. That is what deploy 26 did, and it is
 * the same class of defect as the key-order-sensitive compare in the dev-fake
 * reconciler.
 *
 * `sameResolvedConfig` already sorts before comparing tool lists, which is why
 * the pre-lock pass got this right and only the transaction got it wrong.
 */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Drop every key outside `ALLOWED_AGENT_KEYS` from each entry. `report` is
 * called once per removed key; the in-lock pass passes a no-op so the same
 * removal is not logged twice per boot.
 */
export function stripUnknownAgentKeys(list: Array<Record<string, any>>, report: (message: string) => void): boolean {
  let changed = false;
  for (const agent of list) {
    if (!agent || typeof agent !== "object") {
      continue;
    }
    for (const key of Object.keys(agent)) {
      if (ALLOWED_AGENT_KEYS.has(key)) {
        continue;
      }
      delete agent[key];
      changed = true;
      report(`agent-provision: stripped unknown key '${key}' from agent '${agent.id}'`);
    }
  }
  return changed;
}

export async function persistCanonicalEngramProfile(): Promise<void> {
  const profile = BUILTIN_PROFILES.find((candidate) => candidate.agentId === ENGRAM_AGENT_ID);
  if (!profile) {
    throw new Error("Engram builtin profile is missing");
  }
  await writeAgentProfile({ ...profile, preloadSkills: [] });
}
