/**
 * Agent provisioning -- ensures core agents exist on plugin startup.
 *
 * Call `ensureCoreAgents(logger)` from plugin register().
 * This creates agent entries in openclaw.json and bootstraps their workspaces
 * with their role-appropriate workspace and prompt configuration. Reserved
 * passthrough and Engram agents receive no ordinary bootstrap files.
 *
 * Idempotent: skips agents that already exist in config. Existing workspace
 * files are never overwritten.
 */

import { composeAgentsIntoConfig, mutateConfigFile, SKIP_WRITE } from "easy/plugin-sdk/easy-config";
import * as fs from "fs/promises";
import { existsSync } from "fs";
import * as path from "path";
import { getConfigPath, statePath, workspaceDir } from "easy/plugin-sdk/easy-paths";
import {
  resolveAgentWorkspaceDirSync,
  resolveDefaultAgentId,
} from "easy/plugin-sdk/easy-agent-workspace";
import {
  bootstrapAgentWorkspace,
  cleanPassthroughWorkspace,
  seedMainAgentWorkspace,
  type AgentRole,
} from "easy/plugin-sdk/easy-agent-provisioning";
import {
  getDefaultConfig,
  getDefaultForceLoadedSkills,
  getDefaultHintedSkills,
  readPromptConfig,
  stripDeprecatedForceLoadedFromConfig,
  stripDeprecatedForceLoadedToolsFromConfig,
  stripDeprecatedHintedFromConfig,
  writePromptConfig,
  writePromptConfigIfMissing,
  type PromptConfig,
} from "easy/plugin-sdk/easy-prompt-config";
import { getAgentVoiceConfig, setAgentVoiceConfig } from "easy/plugin-sdk/easy-voice";
import { ensureAuthProfileSymlink, isAuthSingleStore } from "easy/plugin-sdk/easy-agent-provisioning";
import { applyDynamicTools, resolveTools, sameResolvedConfig, type ResolvedToolConfig, type ToolGroup } from "easy/plugin-sdk/tool-policy";
import { getAgentToolConfig } from "easy/plugin-sdk/easy-tool-registry";
import { getTaggedLogger } from "easy/plugin-sdk/easy-infra";
import { listToolsForAgent } from "easy/plugin-sdk/easy-dynamic-tools";
import {
  type AgentProfile,
  BUILTIN_PROFILES,
  ENGRAM_AGENT_ID,
  isActiveSandboxMode,
  persistAgentProfile,
} from "easy/plugin-sdk/easy-agents";
const AVATAR_FILENAME = "avatar.webp";
const FLOWDOWN_COMPILER_AGENT_ID = "flowdown-compiler";
const TOOLS_LOAD_NAME = "tools_load";
const TEAMMATE_TOOL_NAME = "teammate";
const ENGRAM_AGENT_ENTRY_KEYS = new Set([
  "id",
  "name",
  "workspace",
  "agentDir",
  "skills",
  "identity",
  "tools",
]);
const FLOWDOWN_SKILL_HINTS = [
  "flowdown",
  "flowdown-compile",
  "flowdown-compile-coordinator",
  // Per-kind worker procedure skills. Today only the Node flavour exists;
  // future kinds (Python, node-red, etc.) add sibling entries here.
  "flowdown-compiler-node",
  "flowdown-compiler-system",
  "flow-router",
  "flowdown-tools",
  "provider-setup",
  // Contacts directory — flows that ask/notify people resolve through it.
  // System primer + CRUD how-to are both hinted so the compiler agent
  // can load them via skills_load when the source mentions named contacts
  // or operator-routed asks. See contactsSystem / contacts-manage.
  "contacts-system",
  "contacts-manage",
  "trigger-debugging",
  "engineering-backend-architect",
  "engineering-database-optimizer",
];

/**
 * Legacy worker tool list -- kept as a re-export for code that imports
 * WORKER_PLUGIN_TOOLS directly (e.g. debugger provisioning). New code
 * should resolve via `resolveTools("worker")` instead.
 */
export const WORKER_PLUGIN_TOOLS = (() => {
  const cfg = resolveTools("worker");
  return cfg.alsoAllow ?? [];
})();

/**
 * Map a role to its default group. Sandbox takes absolute precedence:
 * a sandboxed agent is ALWAYS the support group, regardless of role
 * inference. This is the single most load-bearing check in the sweep --
 * without it, the worker inference rewrites a sandboxed agent's tool
 * set on every boot, broadening its surface to things like
 * workspace_delete / oc_sessions_spawn.
 */
const KNOWN_AGENT_ROLES: ReadonlySet<string> = new Set<AgentRole>([
  "worker",
  "coordinator",
  "engram",
  "passthrough",
]);

/**
 * Agents whose unrecognised role has already been logged this process. One
 * line per agent, not per call: tool resolution runs on every boot sweep and
 * every `agent.tools.set`, and a misconfigured agent must not flood the
 * journal with the same sentence (#574, operator: "log it when it happens").
 */
const warnedUnknownRoles = new Set<string>();

/** @internal -- tests only. */
export function _resetUnknownRoleWarningsForTests(): void {
  warnedUnknownRoles.clear();
}

function defaultGroupForRole(role: AgentRole, isDefault: boolean, isSandbox: boolean, agentId?: string): ToolGroup {
  if (isSandbox) return "support";
  if (isDefault) return "main";
  if (agentId === "engram") return "engram";
  if (role === "coordinator") return "coordinator";
  if (role === "passthrough") return "passthrough";
  // Anything else lands on worker. A role the type does not admit can still
  // arrive at runtime -- from a stored config written by an older build, or a
  // caller passing a tool-group name where a role belongs -- and it used to
  // be treated as worker in silence. The fallback stays, by ruling; it now
  // says so once.
  if (!KNOWN_AGENT_ROLES.has(role as string)) {
    const key = agentId ?? "<no agent id>";
    if (!warnedUnknownRoles.has(key)) {
      warnedUnknownRoles.add(key);
      getTaggedLogger("agent-provision").warn(
        { evt: "unknown-agent-role", agent: key, role: String(role), resolvedAs: "worker" },
        "role is not a known AgentRole (worker, coordinator, engram, passthrough); resolving its tools as worker",
      );
    }
  }
  return "worker";
}

/**
 * Resolve the effective tool config for an agent by layering operator
 * overrides on top of the group template. Falls back to the role default
 * when no operator config exists. `isSandbox` pins the group to `support`.
 *
 * Exported as THE single resolution path: the boot sweep (below), the
 * agent.tools.set RPC (agent-tools-rpc.ts), and any future writer must all
 * resolve through here so dynamic tools (`applyDynamicTools`) and the sandbox
 * support-group pin can never be dropped by a parallel implementation.
 */
export function resolveAgentTools(
  agentId: string,
  role: AgentRole,
  isDefault: boolean,
  isSandbox: boolean = false,
): ResolvedToolConfig {
  // Sandbox is non-negotiable: ALWAYS support group, no stored overrides.
  // An operator cannot widen a sandboxed agent's surface via the tool
  // config UI or site_admin. The support group's explicit allow/deny lists
  // are the ceiling, not the floor.
  if (isSandbox) {
    const base = resolveTools("support");
    // EasyClaw's construction pipeline INTERSECTS the top-level allow
    // (agentPolicy step) with the jail policy (the "sandbox tools.allow"
    // step) -- see applyToolPolicyPipeline in easyclaw pi-tools.ts. Jail
    // floor names missing from the top-level allow (sandbox_search,
    // sandbox_skills_load -- in SANDBOX_BUILTINS but not SUPPORT_TOOLS)
    // are therefore stripped at construction even though the fail-closed
    // invoke gate (isToolReachableBySandboxAgent) permits them. Union the
    // jail allow into the exclusive allow so construction and dispatch
    // agree; the jail deny (serve_file) still wins in the sandbox step
    // and the invoke gate, so this widens nothing.
    const jailAllow = base.sandbox?.tools?.allow ?? [];
    if (jailAllow.length > 0) {
      base.allow = Array.from(new Set([...(base.allow ?? []), ...jailAllow])).sort();
    }
    const dynamicNames = listToolsForAgent(agentId, "support");
    return applyDynamicTools(base, dynamicNames);
  }
  // Engram is a reserved system agent. Its exact run-scoped wrapper surface
  // cannot be widened by stored overrides or dynamic tools.
  if (agentId === "engram" || role === "engram") {
    return resolveTools("engram");
  }
  const stored = getAgentToolConfig(agentId);
  const group: ToolGroup = stored?.group ?? defaultGroupForRole(role, isDefault, false, agentId);
  const overrides = stored
    ? { alsoAllow: stored.alsoAllow, deny: stored.deny }
    : undefined;
  const base = resolveTools(group, overrides);
  const dynamicNames = listToolsForAgent(agentId, group);
  return applyDynamicTools(base, dynamicNames);
}

/** A deliberately hand-authored restricted policy that is not represented by
 * the named tool groups. Sandboxed agents are always pinned to Support.
 *
 * Two shapes qualify, for the same reason: no group template emits them for a
 * non-sandboxed agent, so the sweep finding one means an operator wrote it.
 *
 *  - `profile: "minimal"` -- not emitted by any template at all.
 *  - a top-level `allow` with no `profile` -- an exclusive allowlist. The only
 *    group that emits a bare `allow` is `support`, and resolveAgentTools reaches
 *    it only when isSandbox; every other group emits `profile` + `alsoAllow`.
 *
 * The second was missing, and the sweep rewrote a hand-authored
 * `{"tools":{"allow":["read"]}}` into a coding profile plus a 104-name
 * alsoAllow 40 seconds after boot, which is how #339's live test came to be
 * run against a policy nobody wrote (#588). An operator's exclusive allowlist
 * is the most restrictive thing they can express; losing it silently at boot
 * is the worst direction for that mistake to go.
 */
export function isRetainedAgentToolPolicy(
  tools: ResolvedToolConfig,
  agentId: string,
  isSandbox: boolean,
): boolean {
  // `support` is the one template that emits a bare `allow`, and a non-sandboxed
  // agent can be carrying one left over from when it WAS sandboxed. That is a
  // resolved policy, not an authored one, so it stays sweepable; otherwise
  // un-sandboxing an agent would strand it on the support surface for ever.
  const isSupportResolved = sameResolvedConfig(tools, resolveTools("support"));
  const handAuthored =
    tools.profile === "minimal" ||
    (!tools.profile && Array.isArray(tools.allow) && tools.allow.length > 0 && !isSupportResolved);
  return handAuthored && !isSandbox && agentId !== "passthrough" && agentId !== ENGRAM_AGENT_ID;
}

/**
 * Restore the progressive-disclosure entry point without changing a
 * hand-authored agent contract. In particular, `profile: "minimal"` is an
 * explicit restricted policy, not a stale worker profile to replace.
 */
export function ensureOrdinaryAgentRuntimeTools(
  tools: ResolvedToolConfig,
  agentId: string,
  isSandbox: boolean,
): ResolvedToolConfig {
  if (
    !agentId ||
    isSandbox ||
    agentId === "passthrough" ||
    agentId === ENGRAM_AGENT_ID ||
    tools.deny?.includes("*")
  ) {
    return tools;
  }

  const key = Array.isArray(tools.allow) ? "allow" : "alsoAllow";
  const required = [TOOLS_LOAD_NAME];
  // Exclusive allowlists represent public/support agents. They keep team chat
  // out unless it was explicitly granted; profile-backed internal agents must
  // always be able to answer an accepted A2A request.
  if (!tools.allow || tools.allow.includes(TEAMMATE_TOOL_NAME)) {
    required.push(TEAMMATE_TOOL_NAME);
  }
  const current = tools[key] ?? [];
  const missing = required.filter((name) => !current.includes(name));
  const next = missing.length === 0 ? current : [...current, ...missing];
  const requiredSet = new Set(required);
  const nextDeny = tools.deny?.filter((name) => !requiredSet.has(name));
  const changed = next !== current || nextDeny?.length !== tools.deny?.length;
  if (!changed) return tools;

  return {
    ...tools,
    [key]: next,
    ...(nextDeny ? { deny: nextDeny } : {}),
  };
}

/**
 * Provisioning view over `BUILTIN_PROFILES` — the subset that needs an
 * on-disk workspace + openclaw.json entry spun up at plugin boot.
 *
 * Source of truth for the agent data is the gateway's
 * `agents/registry/builtin-profiles.ts` — provisioning
 * fields (description, avatarAsset, emoji, voice) live on `AgentProfile`
 * alongside the runtime routing fields (capabilities, strengths,
 * antiPatterns, preloadSkills). This file just narrows the shape down
 * to what `ensureCoreAgents` needs and filters to profiles that carry
 * an `avatarAsset` (the marker that means "please provision this").
 *
 * The `main` agent is provisioned by EasyClaw itself via its
 * `default: true` slot and so does not carry an avatarAsset in the
 * registry — that's why it falls out of this list naturally.
 *
 * **Post-Forge-redesign scope**: fresh installs get `coordinator`,
 * `passthrough`, and a lightweight `general` worker. Every specialist
 * (coder / writer / designer / researcher / sysadmin / debugger / etc.)
 * moved to template packs under `plugin/templates/packs/<id>/` -- operators
 * pick them up from the Forge catalogue when needed rather than getting
 * them by default. `general` stays core so basic throwaway tasks have a
 * place to go without burning main's heavy context.
 *
 * On upgrades: existing installs keep their already-provisioned specialists
 * untouched. The non-core agent sweep (`resolveAgentTools` loop below) still
 * resolves tools / groups / skills for them using stored config, so they
 * continue working exactly as before. The only behavioural change is that
 * fresh installs no longer get them out of the box.
 */
type AgentDef = {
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

const CORE_AGENTS: AgentDef[] = BUILTIN_PROFILES.filter(
  (p): p is AgentProfile & { avatarAsset: string } => Boolean(p.avatarAsset),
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
 * `agent_delete` to refuse. `main` is not in CORE_AGENTS (EasyClaw's own
 * default slot) — callers guard it separately.
 */
export function isCoreAgentId(agentId: string): boolean {
  return CORE_AGENTS.some((a) => a.id === agentId);
}

function agentWorkspaceDir(agentId: string): string {
  return workspaceDir(agentId);
}

function agentDir(agentId: string): string {
  return statePath("agents", agentId);
}

function findAgent(config: Record<string, any>, agentId: string): Record<string, any> | undefined {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) return undefined;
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
    if (ENGRAM_AGENT_ENTRY_KEYS.has(key)) continue;
    delete entry[key];
    changed = true;
  }
  const set = (key: string, value: unknown) => {
    if (entry[key] === value) return;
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
  const identityKeys = entry.identity && typeof entry.identity === "object"
    ? Object.keys(entry.identity)
    : [];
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
 * `tests/unit/agent-provision-allowed-keys.test.ts` compares the two sets.
 */
export const ALLOWED_AGENT_KEYS = new Set([
  "id", "default", "name", "workspace", "agentDir", "model",
  "thinkingDefault", "reasoningDefault", "fastModeDefault",
  "skills", "memorySearch", "humanDelay", "sentry", "heartbeat",
  "identity", "groupChat", "subagents", "sandbox",
  "params", "tools", "runtime", "emoji",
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
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Drop every key outside `ALLOWED_AGENT_KEYS` from each entry. `report` is
 * called once per removed key; the in-lock pass passes a no-op so the same
 * removal is not logged twice per boot.
 */
function stripUnknownAgentKeys(
  list: Array<Record<string, any>>,
  report: (message: string) => void,
): boolean {
  let changed = false;
  for (const agent of list) {
    if (!agent || typeof agent !== "object") continue;
    for (const key of Object.keys(agent)) {
      if (ALLOWED_AGENT_KEYS.has(key)) continue;
      delete agent[key];
      changed = true;
      report(`agent-provision: stripped unknown key '${key}' from agent '${agent.id}'`);
    }
  }
  return changed;
}

async function persistCanonicalEngramProfile(): Promise<void> {
  const profile = BUILTIN_PROFILES.find((candidate) => candidate.agentId === ENGRAM_AGENT_ID);
  if (!profile) throw new Error("Engram builtin profile is missing");
  await persistAgentProfile({ ...profile, preloadSkills: [] });
}

async function ensureFlowdownCompilerPromptConfig(
  workspace: string,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<void> {
  const existing = await readPromptConfig(workspace);
  const base: PromptConfig = existing ?? getDefaultConfig("worker");
  const requiredForce = getDefaultForceLoadedSkills(FLOWDOWN_COMPILER_AGENT_ID);
  const requiredHints = getDefaultHintedSkills(FLOWDOWN_COMPILER_AGENT_ID);
  const currentForce = Array.isArray(base.skills?.forceLoaded) ? base.skills.forceLoaded : [];
  const currentHints = Array.isArray(base.skills?.hinted) ? base.skills.hinted : [];
  // Tools force-loading for this agent is handled by ROLE_TOOL_FORCE_DEFAULTS
  // in prompt-config.ts (worker kernel + flow_build). Do NOT set a per-agent
  // tools.forceLoaded override here — the override REPLACES the role kernel
  // (see getEffectiveToolsConfig), which would silently strip read/write/exec/
  // task_claim/etc. and leave the worker with only the listed tools.
  // Strip any previously-set per-agent tools override so the role kernel wins.
  const next: PromptConfig = {
    ...base,
    plugin: {
      ...base.plugin,
      skillPreload: true,
    },
    skills: {
      forceLoaded: [...new Set([...requiredForce, ...currentForce, "flowdown-compiler-system"])],
      hinted: [...new Set([...requiredHints, ...currentHints, ...FLOWDOWN_SKILL_HINTS])],
    },
  };
  // Drop any tools field that was written by a prior version of this function;
  // the role kernel now carries flow_build via ROLE_TOOL_FORCE_DEFAULTS.
  if (next.tools) delete next.tools;

  const changed =
    !existing ||
    JSON.stringify(base.plugin) !== JSON.stringify(next.plugin) ||
    JSON.stringify(base.skills ?? { forceLoaded: [], hinted: [] }) !== JSON.stringify(next.skills) ||
    base.tools !== undefined;
  if (!changed) return;

  await writePromptConfig(workspace, next);
  log.info("agent-provision: enforced Flowdown compiler force-loaded skills (tools handled by role kernel)");
}

/** Resolve the avatars asset directory relative to this module. */
export function avatarAssetsDir(): string {
  const thisFile = new URL(import.meta.url).pathname;
  // On Windows the pathname starts with /C:/ -- normalize
  const normalised = process.platform === "win32" ? thisFile.slice(1) : thisFile;
  const moduleDir = path.dirname(normalised);
  const candidates = [
    // mai loads root index.ts/index.js copies from the plugin directory.
    path.resolve(moduleDir, "assets", "avatars"),
    // Source and dist builds resolve via src/.. or dist/...
    path.resolve(moduleDir, "..", "assets", "avatars"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[1]!;
}

/** Resolve the spare-avatar-pool asset directory (plugin/assets/avatar-pool) --
 *  the canonical home for the bundled unassigned pool images + index.json.
 *  Same candidate-path strategy as avatarAssetsDir(). */
export function avatarPoolDir(): string {
  const thisFile = new URL(import.meta.url).pathname;
  const normalised = process.platform === "win32" ? thisFile.slice(1) : thisFile;
  const moduleDir = path.dirname(normalised);
  const candidates = [
    path.resolve(moduleDir, "assets", "avatar-pool"),
    path.resolve(moduleDir, "..", "assets", "avatar-pool"),
    path.resolve(moduleDir, "..", "..", "assets", "avatar-pool"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[1]!;
}

/**
 * Copy an avatar asset into the agent's workspace as `avatar.png`.
 * Idempotent -- skips if the target already exists.
 */
async function copyAvatarToWorkspace(
  workspace: string,
  assetFilename: string,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<boolean> {
  const src = path.join(avatarAssetsDir(), assetFilename);
  const dest = path.join(workspace, AVATAR_FILENAME);
  try {
    await fs.access(dest);
    return false; // already exists
  } catch {
    // doesn't exist yet, proceed
  }
  try {
    await fs.mkdir(workspace, { recursive: true });
    await fs.copyFile(src, dest);
    return true;
  } catch (err) {
    log.warn(`agent-provision: failed to copy avatar ${assetFilename} to ${dest}: ${err}`);
    return false;
  }
}

/**
 * Refresh an agent's workspace avatar from the bundled asset, but only when the
 * bytes actually differ.
 *
 * The comparison is the point. This used to `copyFile` unconditionally and
 * return true every time, so the two agents that take this path -- `engram` and
 * `flowdown-compiler` -- rewrote their avatar and logged
 * "refreshed '<id>' avatar" on EVERY boot, for ever, whether or not anything
 * had changed. Its own comment claimed it was "a single file copy when the
 * source mtime is newer; no-op otherwise", which is what it should have been
 * doing and never was.
 *
 * Returns true only when it wrote, so the caller's log line means what it says.
 */
async function copyAvatarToWorkspaceOverwrite(
  workspace: string,
  assetFilename: string,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<boolean> {
  const src = path.join(avatarAssetsDir(), assetFilename);
  const dest = path.join(workspace, AVATAR_FILENAME);
  try {
    const source = await fs.readFile(src);
    // Byte comparison rather than mtime: the asset ships in the image, so its
    // mtime moves with every build while the content is identical. An mtime
    // check would have "refreshed" on every deploy, which is the behaviour this
    // is fixing.
    try {
      const current = await fs.readFile(dest);
      if (current.equals(source)) return false;
    } catch {
      // Missing or unreadable: fall through and write it.
    }
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(dest, source);
    return true;
  } catch (err) {
    log.warn(`agent-provision: failed to refresh avatar ${assetFilename} to ${dest}: ${err}`);
    return false;
  }
}

/**
 * Seed voice-config.json for an agent if it doesn't already exist.
 * Uses the default voice from the agent definition.
 */
function seedVoiceConfig(
  def: AgentDef,
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): void {
  if (!def.voice) return;
  const existing = getAgentVoiceConfig(def.id);
  if (existing) return; // already configured -- don't overwrite
  try {
    setAgentVoiceConfig(def.id, {
      ttsVoiceId: def.voice.ttsVoiceId,
      ttsVoiceName: def.voice.ttsVoiceName,
    });
    log.info(`agent-provision: seeded voice config for '${def.id}' (${def.voice.ttsVoiceName})`);
  } catch (err) {
    log.warn(`agent-provision: failed to seed voice config for '${def.id}': ${err}`);
  }
}

/** @deprecated Use ensureCoreAgents instead. */
export const ensurePlannerAgents = ensureCoreAgents;

/**
 * Provision the debugger agent on demand (called by /debug command).
 * Not part of CORE_AGENTS -- only materialises when the operator requests it.
 */
export async function ensureDebuggerAgent(
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<void> {
  // Existence pre-check on a composed read; the registration itself happens
  // under the shared config lock below (#139), re-checked against the fresh
  // in-lock config, so it can neither clobber nor be clobbered by concurrent
  // writers -- and the running gateway sees the new agent immediately.
  let config: Record<string, any>;
  try {
    config = composeAgentsIntoConfig(
      JSON.parse(await fs.readFile(getConfigPath(), "utf-8")) as Record<string, any>,
    );
  } catch {
    throw new Error("Could not read openclaw.json");
  }

  if (findAgent(config, "debugger")) {
    log.info("agent-provision: debugger agent already exists");
    return;
  }

  const workspace = agentWorkspaceDir("debugger");
  const agDir = agentDir("debugger");

  const debuggerEntry: Record<string, any> = {
    id: "debugger",
    name: "Debugger",
    workspace,
    agentDir: agDir,
    skills: ["job-debugger", "skill-catalogue-worker"],
    tools: { profile: "coding", alsoAllow: ["web_search", "web_fetch", "browser", "oc_message", "oc_agents_list", ...WORKER_PLUGIN_TOOLS, "debug_session_list", "debug_session_read", "debug_job_trace"] },
    subagents: { allowAgents: ["*"] },
    identity: {
      name: "Debugger",
      emoji: "🔍",
      avatar: AVATAR_FILENAME,
    },
  };

  try {
    const result = await bootstrapAgentWorkspace({
      workspace,
      agentDir: agDir,
      name: "Debugger",
      domain: "debugging",
      description:
        "Session inspection and token analysis agent. Traces job execution across agent sessions, reads full LLM transcripts, analyses token usage, and identifies waste or miscoordination.",
      role: "worker",
    });
    log.info(`agent-provision: created 'debugger' (${result.filesWritten.length} files at ${workspace})`);
  } catch (err) {
    log.warn(`agent-provision: failed to bootstrap debugger workspace: ${err}`);
  }

  // Copy a suitable avatar
  await copyAvatarToWorkspace(workspace, "general.webp", log);

  try {
    const outcome = await mutateConfigFile(
      (fresh) => {
        if (findAgent(fresh, "debugger")) return SKIP_WRITE;
        if (!fresh.agents) fresh.agents = {};
        if (!Array.isArray(fresh.agents.list)) fresh.agents.list = [];
        fresh.agents.list.push(debuggerEntry);
        return true;
      },
      {
        // Generous lock budget: creation must queue behind other writers.
        lockTimeoutMs: 60_000,
        agentFileReviveIds: ["debugger"],
        label: "debugger-agent-provision",
      },
    );
    if (outcome !== SKIP_WRITE) {
      log.info("agent-provision: wrote debugger agent to openclaw.json");
    }
  } catch (err) {
    throw new Error(`Failed to write openclaw.json: ${err}`);
  }
}

export async function ensureCoreAgents(
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<void> {
  // Read config
  let raw: string;
  try {
    raw = await fs.readFile(getConfigPath(), "utf-8");
  } catch {
    log.warn("agent-provision: could not read openclaw.json, skipping");
    return;
  }

  let config: Record<string, any>;
  try {
    config = composeAgentsIntoConfig(JSON.parse(raw));
  } catch {
    log.warn("agent-provision: could not parse openclaw.json, skipping");
    return;
  }

  if (!config.agents) config.agents = {};
  if (!Array.isArray(config.agents.list)) config.agents.list = [];

  let configChanged = false;
  const createdCoreAgentIds: string[] = [];
  let engramCanonicalParams:
    | { name: string; emoji: string; workspace: string; agentDir: string; tools: ResolvedToolConfig }
    | undefined;
  for (const def of CORE_AGENTS) {
    const existing = findAgent(config, def.id);

    if (existing) {
      // Use the actual workspace path from config (may differ from default)
      const configuredWorkspace = typeof existing.workspace === "string"
        ? existing.workspace
        : agentWorkspaceDir(def.id);
      const existingWorkspace = def.role === "engram"
        ? agentWorkspaceDir(def.id)
        : configuredWorkspace;

      // Passthrough agent: clean up stale files and ensure tools are denied.
      if (def.role === "passthrough") {
        try {
          const removed = await cleanPassthroughWorkspace(existingWorkspace);
          if (removed.length > 0) {
            log.info(`agent-provision: cleaned passthrough workspace (${removed.join(", ")})`);
          }
        } catch (err) {
          log.warn(`agent-provision: failed to clean passthrough workspace: ${err}`);
        }
        // Ensure tools deny-all is set on existing passthrough agents.
        if (!existing.tools || !Array.isArray(existing.tools.deny) || !existing.tools.deny.includes("*")) {
          existing.tools = { deny: ["*"] };
          configChanged = true;
          log.info("agent-provision: set tools.deny=['*'] on passthrough agent");
        }
        // Seed passthrough prompt config (mode: "none")
        try {
          await writePromptConfigIfMissing(existingWorkspace, getDefaultConfig("passthrough"));
        } catch { /* non-fatal */ }
        if (!existing.identity || typeof existing.identity !== "object") existing.identity = {};
        if (existing.identity.avatar !== AVATAR_FILENAME) {
          existing.identity.avatar = AVATAR_FILENAME;
          configChanged = true;
          log.info(`agent-provision: set identity.avatar on '${def.id}'`);
        }
        await copyAvatarToWorkspace(existingWorkspace, def.avatarAsset, log);
        continue;
      }

      if (def.role === "engram") {
        const canonicalAgentDir = agentDir(def.id);
        const targetTools = resolveAgentTools(def.id, def.role, false);
        // Kept so the transaction below can canonicalise the FRESH entry too.
        // Canonicalising only this snapshot leaves the write-back copying just
        // `tools` and `identity`, so a key outside ENGRAM_AGENT_ENTRY_KEYS
        // survives on disk and the next boot repeats the whole pass -- the
        // "restored Engram's canonical system configuration" line verify-09 saw
        // on every boot on mai.
        engramCanonicalParams = {
          name: def.name,
          emoji: def.emoji,
          workspace: existingWorkspace,
          agentDir: canonicalAgentDir,
          tools: targetTools,
        };
        if (canonicaliseEngramAgentEntry(existing, engramCanonicalParams)) {
          configChanged = true;
          log.info("agent-provision: restored Engram's canonical system configuration");
        }
        try {
          await fs.mkdir(existingWorkspace, { recursive: true });
          await writePromptConfig(existingWorkspace, getDefaultConfig("engram"));
        } catch (err) {
          log.warn(`agent-provision: failed to enforce Engram prompt config: ${err}`);
        }
        const refreshed = await copyAvatarToWorkspaceOverwrite(existingWorkspace, def.avatarAsset, log);
        if (refreshed) log.info("agent-provision: refreshed 'engram' avatar");
        try {
          await persistCanonicalEngramProfile();
        } catch (err) {
          log.warn(`agent-provision: failed to enforce Engram profile: ${err}`);
        }
        continue;
      }

      // Resolve the target tool config from the agent's group + overrides.
      // Falls back to the role default when no operator override is stored.
      {
        const targetTools = resolveAgentTools(def.id, def.role, !!existing.default);
        const current: ResolvedToolConfig = existing.tools ?? {};
        if (!sameResolvedConfig(current, targetTools)) {
          existing.tools = targetTools;
          configChanged = true;
          log.info(`agent-provision: resolved ${def.id} tools (profile=${targetTools.profile ?? "none"}, ${((targetTools.allow ?? targetTools.alsoAllow) ?? []).length} allow, ${(targetTools.deny ?? []).length} deny)`);
        }
      }

      // Ensure workspace files exist (writeIfMissing -- won't overwrite).
      // This fills in any files that were deleted or never created.
      try {
        await bootstrapAgentWorkspace({
          workspace: existingWorkspace,
          agentDir: agentDir(def.id),
          name: def.name,
          domain: def.domain,
          description: def.description,
          role: def.role,
        });
      } catch (err) {
        log.warn(`agent-provision: failed to ensure workspace files for '${def.id}': ${err}`);
      }
      if (!existing.identity || typeof existing.identity !== "object") existing.identity = {};
      if (existing.identity.avatar !== AVATAR_FILENAME) {
        existing.identity.avatar = AVATAR_FILENAME;
        configChanged = true;
        // Said out loud, like every other branch that decides to write. These
        // two identity branches were the only ones that set `configChanged`
        // silently, so a boot could decide to rewrite the config and leave no
        // record of why -- the same gap as the unlabelled `Config overwrite:`
        // line, one level down.
        log.info(`agent-provision: set identity.avatar on '${def.id}'`);
      }
      if (def.id === "flowdown-compiler") {
        const refreshed = await copyAvatarToWorkspaceOverwrite(existingWorkspace, def.avatarAsset, log);
        if (refreshed) log.info(`agent-provision: refreshed '${def.id}' avatar`);
        try {
          await ensureFlowdownCompilerPromptConfig(existingWorkspace, log);
        } catch (err) {
          log.warn(`agent-provision: failed to enforce Flowdown compiler prompt config: ${err}`);
        }
      } else if (def.id === "engram") {
        // engram landed as a core agent after the avatar was missing on
        // the first deploy. Re-check on every boot so the asset catches up on
        // existing installs; `copyAvatarToWorkspaceOverwrite` compares the
        // bytes first, so a converged install writes nothing and says nothing.
        const refreshed = await copyAvatarToWorkspaceOverwrite(existingWorkspace, def.avatarAsset, log);
        if (refreshed) log.info(`agent-provision: refreshed '${def.id}' avatar`);
      } else {
        await copyAvatarToWorkspace(existingWorkspace, def.avatarAsset, log);
      }
      seedVoiceConfig(def, log);
      continue;
    }

    // New agent -- add to config
    const workspace = agentWorkspaceDir(def.id);
    const agDir = agentDir(def.id);

    const entry: Record<string, any> = {
      id: def.id,
      name: def.name,
      workspace,
      agentDir: agDir,
      skills: def.role === "engram" ? [] : def.skills,
      ...(def.role === "engram" ? {} : { subagents: { allowAgents: ["*"] } }),
      identity: {
        name: def.name,
        emoji: def.emoji,
        avatar: AVATAR_FILENAME,
      },
    };
    // Resolve the tool config from the agent's group (defaults to role group).
    entry.tools = resolveAgentTools(def.id, def.role, false);
    config.agents.list.push(entry);
    createdCoreAgentIds.push(def.id);
    configChanged = true;

    // Bootstrap workspace with all files
    try {
      const result = await bootstrapAgentWorkspace({
        workspace,
        agentDir: agDir,
        name: def.name,
        domain: def.domain,
        description: def.description,
        role: def.role,
      });
      log.info(`agent-provision: created '${def.id}' (${result.filesWritten.length} files at ${workspace})`);
    } catch (err) {
      log.warn(`agent-provision: failed to bootstrap workspace for '${def.id}': ${err}`);
    }

    // Symlink auth-profiles.json to the canonical file -- ONLY when single-store
    // is opted out. With single-store (the default) every agent resolves the
    // canonical directly, so a new agent needs no per-agent symlink.
    if (!isAuthSingleStore()) {
      try {
        ensureAuthProfileSymlink(agDir);
        ensureAuthProfileSymlink(path.join(agDir, "agent"));
      } catch (err) {
        log.warn(`agent-provision: failed to symlink auth-profiles for '${def.id}': ${err}`);
      }
    }

    // Copy avatar into workspace
    await copyAvatarToWorkspace(workspace, def.avatarAsset, log);
    if (def.id === "flowdown-compiler") {
      try {
        await ensureFlowdownCompilerPromptConfig(workspace, log);
      } catch (err) {
        log.warn(`agent-provision: failed to enforce Flowdown compiler prompt config: ${err}`);
      }
    } else if (def.id === "engram") {
      try {
        await writePromptConfig(workspace, getDefaultConfig("engram"));
      } catch (err) {
        log.warn(`agent-provision: failed to enforce Engram prompt config: ${err}`);
      }
      try {
        await persistCanonicalEngramProfile();
      } catch (err) {
        log.warn(`agent-provision: failed to enforce Engram profile: ${err}`);
      }
    }
    seedVoiceConfig(def, log);
  }

  // Strip keys not in the AgentEntrySchema to prevent .strict() validation failures.
  // These can leak in via site_admin update_agent or other unguarded writes.
  //
  // This pass runs TWICE, on two different objects, and it has to. Here it runs
  // on the pre-lock snapshot, where its only job is to set `configChanged` so
  // the transaction below is opened at all. `stripUnknownAgentKeys` runs again
  // on the FRESH config inside the lock, and that is the copy the schema
  // validates and the writer persists. Stripping only the snapshot -- which is
  // what this did until 2026-08-29 -- prevented nothing: the fresh config still
  // carried the key, `.strict()` refused the write, and every boot logged
  // "stripped unknown key" followed by "failed to write openclaw.json" while
  // the whole sweep (resolved tool policies, identity fixes, new core agent
  // registrations) was dropped on the floor.
  stripUnknownAgentKeys(config.agents.list, (message) => {
    configChanged = true;
    log.info(message);
  });

  // Sweep non-core agents: resolve each one's tool config from its stored
  // group + overrides. Main agent (default: true) is resolved like any other
  // -- the `main` group is explicit and no longer special-cased.
  const coreIds = new Set(CORE_AGENTS.map(d => d.id));
  for (const agent of config.agents.list) {
    if (!agent.id || coreIds.has(agent.id)) continue;
    // Infer role from current tools when no override is stored. This lets
    // the sweep respect pre-existing coordinator configs on agents that
    // were never touched through the new UI. Sandbox flag takes priority
    // -- a sandboxed agent is always the support group, no matter what
    // profile or skills the entry currently has. This prevents the worker
    // inference from broadening a sandboxed agent's tool surface on
    // every boot (e.g. picking up workspace_delete,
    // oc_sessions_spawn -- catastrophic for a public-facing bot).
    // A `sandbox: {mode: "off"}` block is a valid NOT-sandboxed marker on
    // main. Use the shared classifier so an opt-out block doesn't trigger
    // the support-group rewrite (incident surfaced on host.example.com 2026-04-18
    // where main was silently stripped to the support tool surface on
    // every boot because of a vestigial `sandbox: {mode: "off"}` entry).
    const isSandbox = isActiveSandboxMode(agent.sandbox);
    const storedRole: AgentRole = agent.tools?.profile === "messaging" ? "coordinator" : "worker";
    const current: ResolvedToolConfig = agent.tools ?? {};
    // `minimal` is not emitted by any group template. It represents an
    // intentionally restricted, hand-authored role, so never replace it with
    // worker defaults during the ordinary provisioning sweep.
    const target = isRetainedAgentToolPolicy(current, agent.id, isSandbox)
      ? current
      : resolveAgentTools(agent.id, storedRole, !!agent.default, isSandbox);
    if (!sameResolvedConfig(current, target)) {
      agent.tools = target;
      configChanged = true;
      log.info(`agent-provision: synced ${agent.id} tools via group resolver`);
    }
  }

  // Sandbox migration: record ownerAgentId="main" in plugin-state if it has
  // not been set yet. Kernel + notebook skills load via the tiered force-load
  // path (see defaultSandboxConfig); no native-injection migration is needed.
  {
    const { setAgentOwner, getAgentOwner } = await import("easy/plugin-sdk/easy-agents");
    for (const agent of config.agents.list) {
      if (!agent.id || !agent.sandbox) continue;
      // Record owner.
      try {
        if (!getAgentOwner(agent.id)) {
          await setAgentOwner(agent.id, "main");
          log.info(`agent-provision: set ownerAgentId='main' for sandboxed agent '${agent.id}'`);
        }
      } catch {
        // Non-fatal.
      }
    }
  }

  // Deprecated skills migration: strip names listed by prompt-config.ts
  // from each agent's persisted `skills.forceLoaded` / `skills.hinted`. The
  // force-loaded strip was added for the agent-core -> nano-* split (2026-04-16)
  // and now covers any demoted skill (e.g. work-router). The hinted strip
  // (2026-07-01) retires the legacy platform/meta worker hints now covered by the
  // force-loaded router layer -- it runs for WORKER agents only, skipping the
  // reserved roles that legitimately keep COMMON_HINTS. Retired renamed hints
  // are stripped for every role. Both paths are idempotent,
  // preserve every other entry (incl. per-pack hints), and only touch disk when a
  // name actually matches -- boot-only, nothing added to the per-turn path.
  const RESERVED_HINT_AGENTS = new Set(["main", "coordinator", FLOWDOWN_COMPILER_AGENT_ID, "passthrough"]);
  for (const agent of config.agents.list) {
    if (!agent.id) continue;
    const ws = typeof agent.workspace === "string" ? agent.workspace : agentWorkspaceDir(agent.id);
    try {
      const { changed, removed } = await stripDeprecatedForceLoadedFromConfig(ws);
      if (changed) {
        log.info(`agent-provision: stripped deprecated force-loaded skill(s) [${removed.join(", ")}] from '${agent.id}'`);
      }
      const toolResult = await stripDeprecatedForceLoadedToolsFromConfig(ws);
      if (toolResult.changed) {
        log.info(`agent-provision: stripped deprecated force-loaded tool(s) [${toolResult.removed.join(", ")}] from '${agent.id}'`);
      }
      // Reserve the ROUTER/ORCHESTRATOR roles from the worker hint-strip so they
      // keep COMMON_HINTS. Identify them the way the rest of this file does --
      // main by `default`, coordinator by the `messaging` tools profile -- not by
      // literal id, since a main/coordinator can carry a non-canonical id.
      const reservedFromHintStrip =
        RESERVED_HINT_AGENTS.has(agent.id) ||
        !!agent.default ||
        agent.tools?.profile === "messaging";
      const hintResult = await stripDeprecatedHintedFromConfig(ws, !reservedFromHintStrip);
      if (hintResult.changed) {
        log.info(`agent-provision: stripped deprecated hinted skill(s) [${hintResult.removed.join(", ")}] from '${agent.id}'`);
      }
    } catch (err) {
      log.warn(`agent-provision: failed to migrate prompt-config for '${agent.id}': ${err}`);
    }
  }

  if (configChanged) {
    // Under the shared config lock with a fresh in-lock read and a runtime
    // snapshot refresh (#139). This replaces a hand-rolled fresh-re-read merge
    // that still raced other writers between its read and its raw write, and
    // whose disk-only write left the gateway's pinned snapshot stale -- the
    // #137 clobber class: the gateway's next own config write reverted the
    // sweep's tool/identity sync until the following restart.
    try {
      const outcome = await mutateConfigFile((fresh) => {
        const before = stableStringify(fresh);
        if (Array.isArray(fresh.agents?.list)) {
          for (const agent of fresh.agents.list) {
            const ours = config.agents.list.find((a: any) => a.id === agent.id);
            if (!ours) continue;
            // Only where it DIFFERS. Assigning unconditionally replaced a
            // stored object with a freshly built one of equal content but
            // different key and array order, which is a change to any
            // order-sensitive comparison and to nothing else.
            if (!sameResolvedConfig(agent.tools ?? {}, ours.tools ?? {})) {
              agent.tools = ours.tools;
            }
            if (stableStringify(agent.identity) !== stableStringify(ours.identity)) {
              agent.identity = ours.identity;
            }
          }
          // Append only the core registrations this pass intentionally created.
          // Never copy unrelated entries from the pre-lock snapshot into fresh.
          for (const agentId of createdCoreAgentIds) {
            const ours = config.agents.list.find((a: any) => a.id === agentId);
            if (ours && !fresh.agents.list.find((a: any) => a.id === agentId)) {
              fresh.agents.list.push(ours);
            }
          }
          // The two repairs that decide whether this write is ACCEPTED and
          // whether the next boot has anything left to do. Both were applied to
          // the pre-lock snapshot only, and the merge above copies nothing but
          // `tools` and `identity`, so neither ever reached disk:
          //
          //  - the unknown-key strip. `.strict()` validates THIS object, so a
          //    key the snapshot pass removed but this one still carries makes
          //    the write fail outright and drops the whole sweep.
          //  - the Engram canonicalisation. Without it a key outside
          //    ENGRAM_AGENT_ENTRY_KEYS survives here, and the next boot repeats
          //    the canonicalisation, the log line and this write, for ever.
          //
          // Both operate on the fresh read, so neither can resurrect anything
          // from the stale snapshot -- and both SAY when they change something.
          // They were silent, on the reasoning that the snapshot pass had
          // already logged what it found. That reasoning is wrong: these run on
          // a DIFFERENT object, so they can repair something the snapshot pass
          // never saw, and then the boot writes with nothing in the journal
          // naming the reason. Every other branch that decides to write says
          // why; these are inside the transaction, so they must too.
          stripUnknownAgentKeys(fresh.agents.list, (message) => {
            log.info(`${message} (in the write transaction)`);
          });
          if (engramCanonicalParams) {
            const freshEngram = fresh.agents.list.find((a: any) => a?.id === ENGRAM_AGENT_ID);
            if (freshEngram && canonicaliseEngramAgentEntry(freshEngram, engramCanonicalParams)) {
              log.info(
                "agent-provision: restored Engram's canonical system configuration (in the write transaction)",
              );
            }
          }
        } else {
          fresh.agents ??= {};
          fresh.agents.list = createdCoreAgentIds
            .map((agentId) => config.agents.list.find((a: any) => a.id === agentId))
            .filter(Boolean);
        }
        // A reconciler writes when the content differs and not otherwise.
        // `mutateConfigFile` has no diff check of its own -- any return but
        // SKIP_WRITE writes -- so without this a `configChanged` flag raised by
        // a repair that turns out to be a no-op against the fresh config still
        // moves the file's bytes and mtime on every boot. That is what
        // `tests/unit/boot-config-not-rewritten.test.ts` exists to forbid for
        // the other boot writers, and this one is now held to it too.
        if (stableStringify(fresh) === before) return SKIP_WRITE;
        return true;
        // Generous lock budget: boot writers queue on the shared config lock.
      }, {
        lockTimeoutMs: 60_000,
        agentFileReviveIds: createdCoreAgentIds,
        label: "core-agents-provision",
      });
      if (outcome !== SKIP_WRITE) {
        log.info("agent-provision: updated openclaw.json with core agents");
      }
    } catch (err) {
      log.warn(`agent-provision: failed to write openclaw.json: ${err}`);
    }
  }

  // Seed the main/default agent workspace with our templates.
  // Uses writeIfMissing so it only writes files that don't exist yet --
  // on a fresh install this seeds our templates before EasyClaw's first
  // session triggers its own bootstrap; on an existing install it's a no-op.
  //
  // Match EasyClaw's default-agent selection, then honour that registration's
  // custom or shared workspace path.
  const mainId = resolveDefaultAgentId(config);
  const defaultWorkspace = resolveAgentWorkspaceDirSync(mainId, { config });
  try {
    const seeded = await seedMainAgentWorkspace(defaultWorkspace);
    if (seeded.length > 0) {
      log.info(`agent-provision: seeded main agent workspace at ${defaultWorkspace} (${seeded.join(", ")})`);
    }
  } catch (err) {
    log.warn(`agent-provision: failed to seed main agent workspace: ${err}`);
  }

  // Seed main agent voice config
  {
    const existing = getAgentVoiceConfig(mainId);
    if (!existing) {
      try {
        setAgentVoiceConfig(mainId, {
          ttsVoiceId: "Xb7hH8MSUJpSbSDYk0k2",
          ttsVoiceName: "Alice",
        });
        log.info("agent-provision: seeded voice config for main agent");
      } catch (err) {
        log.warn(`agent-provision: failed to seed main voice config: ${err}`);
      }
    }
  }

}
