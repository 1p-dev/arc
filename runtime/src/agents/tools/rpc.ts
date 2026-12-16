import * as fs from "fs/promises";
import { resolvePlayerOneConfigPath } from "../../canon/paths.js";
/**
 * Runtime RPC handlers for per-agent tool configuration.
 *
 * Exposes five methods used by the UI Tools tab on AgentDetail:
 * - `agent.tools.get` -- read stored group + overrides + resolved config
 * - `agent.tools.set` -- write group + overrides, resolve, patch 1p.json;
 *   a changed group, or a cleared override, is also the agent's profile row
 *   (`agent-profiles/tool-group-change.ts`)
 * - `agent.tools.catalogue` -- list groups, profiles and every known tool for
 *   the pickers
 * - `agent.tools.staleName.preview` -- every agent and list carrying one tool
 *   name, for the instance-wide cleanup a rename leaves behind (#658)
 * - `agent.tools.staleName.remove` -- take that name out of every one of them
 *
 * Config writes go through `mutateConfigFile` (locked composed read + atomic
 * write + in-process runtime snapshot refresh), so the running gateway sees
 * the change immediately -- no dependence on the config-file watcher, which
 * never fires on k8s volumes. Resolution goes through `resolveAgentTools`,
 * the same path the provisioning sweep uses, so operator saves keep the
 * agent's dynamic tools and a sandboxed agent stays pinned to the jail group.
 */
import { composeAgentsIntoConfig, mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { resolveAgentProfileId } from "../agent-profiles/resolve.js";
import {
  profileToolOverrideOfChosenRow,
  recordProfileOfChosenToolGroup,
  recordProfileWithoutToolOverride,
} from "../agent-profiles/tool-group-change.js";
import { ENGRAM_AGENT_ID } from "../policy/system-agents.js";
import type { AgentRole } from "../registry/agent-workspace-bootstrap.js";
import {
  ensureOrdinaryAgentRuntimeTools,
  isRetainedAgentToolPolicy,
  resolveAgentTools,
} from "../registry/provision.js";
import { isEffectiveSandboxActive } from "../sandbox/sandboxed-agents.js";
import { isKnownCoreToolId, listToolProfileGrants } from "../tool-catalog.js";
import { listToolsForAgent } from "./dynamic/catalogue.js";
import {
  getGroupTemplate,
  listGroups,
  readToolGroup,
  sameResolvedConfig,
  type ResolvedToolConfig,
  type ToolGroup,
} from "./policy/agent-groups.js";
import {
  classifyStaleToolName,
  findToolNameInResolvedPolicy,
  findToolNameInStoredPolicy,
  normaliseStaleToolName,
  removeToolNameFromResolvedPolicy,
  removeToolNameFromStoredPolicy,
  type ResolvedPolicyList,
  type StoredPolicyList,
  type ToolNameClassification,
} from "./policy/stale-tool-name.js";
import {
  deleteAgentToolConfig,
  getAgentToolConfig,
  getAllAgentToolConfigs,
  setAgentToolConfig,
} from "./registry/agent-tool-config.js";
import { listTools } from "./registry/catalog.js";

type Logger = {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error?: (msg: string) => void;
};

type GatewayMethodContext = {
  params: Record<string, unknown> | null | undefined;
  respond: (ok: boolean, payload?: unknown) => void;
};

type RegisterGatewayMethod = (name: string, handler: (ctx: GatewayMethodContext) => Promise<void> | void) => void;

/**
 * What the registrar needs from its host: a way to register a method, and a
 * logger. The plugin passes its `api`; nothing here depends on that type.
 */
export type AgentToolsRpcHost = {
  registerGatewayMethod: RegisterGatewayMethod;
  logger: Logger;
};

export function registerAgentToolsRpc(api: AgentToolsRpcHost): void {
  api.registerGatewayMethod("agent.tools.get", handleGet);
  api.registerGatewayMethod("agent.tools.set", (ctx) => handleSet(ctx, api.logger));
  api.registerGatewayMethod("agent.tools.catalogue", handleCatalogue);
  api.registerGatewayMethod("agent.tools.staleName.preview", handleStaleNamePreview);
  api.registerGatewayMethod("agent.tools.staleName.remove", (ctx) => handleStaleNameRemove(ctx, api.logger));
}

// ── agent.tools.get ──────────────────────────────────────────────────

async function handleGet(ctx: GatewayMethodContext): Promise<void> {
  const agentId = typeof ctx.params?.agentId === "string" ? ctx.params.agentId : null;
  if (!agentId) {
    ctx.respond(false, { error: "missing_agent_id" });
    return;
  }
  const stored = getAgentToolConfig(agentId);
  const loaded = await readAgentEntryWithDefaults(agentId);
  if (!loaded) {
    ctx.respond(false, { error: "unknown_agent", agentId });
    return;
  }
  const { entry, defaultSandbox } = loaded;
  const currentTools = (entry?.tools as ResolvedToolConfig | undefined) ?? {};
  const isSandbox = isEffectiveSandboxActive(entry, defaultSandbox);
  const retainedAgentPolicy = !stored && isRetainedAgentToolPolicy(currentTools, agentId, isSandbox);
  const retainedResolved = retainedAgentPolicy
    ? ensureOrdinaryAgentRuntimeTools(currentTools, agentId, isSandbox)
    : currentTools;

  // A retained hand-authored policy has no named-group input. Report the
  // actual policy instead of inferring Worker and silently broadening it on save.
  const group = retainedAgentPolicy ? null : (stored?.group ?? inferGroupFromConfig(currentTools));
  const alsoAllow = retainedAgentPolicy
    ? (retainedResolved.alsoAllow ?? retainedResolved.allow ?? [])
    : (stored?.alsoAllow ?? []);
  const deny = retainedAgentPolicy ? (retainedResolved.deny ?? []) : (stored?.deny ?? []);
  // Resolve through the SAME path set/clear writes (dynamic tools applied,
  // sandbox pinned to the jail group) so get can never report a config that
  // set would refuse to apply.
  const resolved = retainedAgentPolicy
    ? retainedResolved
    : resolveAgentTools(agentId, deriveStoredRole(entry), !!entry.default, isSandbox);

  const agentProfile = resolveAgentProfileId(agentId);

  ctx.respond(true, {
    agentId,
    agentProfile,
    stored: stored !== null,
    policySource: retainedAgentPolicy ? "agent-config" : stored ? "operator-override" : "role-default",
    group,
    alsoAllow,
    deny,
    resolved,
    current: currentTools,
  });
}

// ── agent.tools.set ──────────────────────────────────────────────────

async function handleSet(ctx: GatewayMethodContext, logger: Logger): Promise<void> {
  const params = (ctx.params ?? {}) as {
    agentId?: string;
    group?: string;
    alsoAllow?: unknown;
    deny?: unknown;
    clear?: boolean;
    replaceAgentPolicy?: boolean;
  };
  const agentId = typeof params.agentId === "string" ? params.agentId : null;
  if (!agentId) {
    ctx.respond(false, { error: "missing_agent_id" });
    return;
  }
  if (agentId === "engram") {
    ctx.respond(false, {
      error: "protected_system_agent",
      message: "Engram's target-scoped tool surface is fixed.",
    });
    return;
  }
  const loaded = await readAgentEntryWithDefaults(agentId);
  if (!loaded) {
    ctx.respond(false, { error: "unknown_agent", agentId });
    return;
  }
  const { entry, defaultSandbox } = loaded;
  const storedCurrent = getAgentToolConfig(agentId);
  const currentTools = (entry.tools as ResolvedToolConfig | undefined) ?? {};
  const isSandbox = isEffectiveSandboxActive(entry, defaultSandbox);
  const retainedAgentPolicy = !storedCurrent && isRetainedAgentToolPolicy(currentTools, agentId, isSandbox);

  // Explicit "clear" removes the operator override and falls back to the
  // role default resolved by the provisioning sweep. An agent whose chosen
  // profile narrows its group (a coding agent) goes back to the override its
  // creation stored instead, and keeps its profile row. Not over a policy the
  // operator wrote by hand in the agent's registration: replacing that needs
  // the same confirmation a set asks for (`replaceAgentPolicy`).
  if (params.clear === true) {
    let profileTools: ReturnType<typeof profileToolOverrideOfChosenRow>;
    try {
      profileTools = retainedAgentPolicy ? undefined : profileToolOverrideOfChosenRow(agentId);
      if (profileTools) {
        await setAgentToolConfig(agentId, profileTools);
      }
    } catch (err) {
      ctx.respond(false, { error: "clear_failed", message: String(err) });
      return;
    }
    if (profileTools) {
      ctx.respond(true, { agentId, cleared: true, resolved: await reconcileAgentTools(agentId, logger) });
      return;
    }
    if (!storedCurrent) {
      const retainedResolved = retainedAgentPolicy
        ? ensureOrdinaryAgentRuntimeTools(currentTools, agentId, isSandbox)
        : currentTools;
      ctx.respond(true, {
        agentId,
        cleared: false,
        unchanged: true,
        resolved: retainedResolved,
      });
      return;
    }
    try {
      await deleteAgentToolConfig(agentId);
    } catch (err) {
      ctx.respond(false, { error: "clear_failed", message: String(err) });
      return;
    }
    const fallback = await reconcileAgentTools(agentId, logger);
    // The choice of a group is taken back, and the agent's profile row with
    // it: what the agent is worked out to be from the registration as the
    // reconcile left it.
    await recordProfileWithoutToolOverride(agentId);
    ctx.respond(true, { agentId, cleared: true, resolved: fallback });
    return;
  }

  // A tab loaded before a group's name went still sends the old one; it is
  // stored under the name the group has now.
  const group = readToolGroup(params.group);
  if (!group) {
    ctx.respond(false, { error: "invalid_group", value: params.group });
    return;
  }
  if (retainedAgentPolicy && params.replaceAgentPolicy !== true) {
    ctx.respond(false, {
      error: "agent_policy_replacement_requires_confirmation",
      message: "This agent has a custom restricted tool policy. Confirm replacing it with a named tool group.",
    });
    return;
  }
  const alsoAllow = sanitiseList(params.alsoAllow);
  const deny = sanitiseList(params.deny);

  let stored;
  try {
    stored = await setAgentToolConfig(agentId, {
      group,
      alsoAllow,
      deny,
    });
  } catch (err) {
    ctx.respond(false, { error: "persist_failed", message: String(err) });
    return;
  }
  // Another group than the tab showed for the agent is the operator's choice
  // of what the agent is, and its profile row says so. A save that keeps the
  // group changes lists only.
  const groupBefore = storedCurrent?.group ?? (retainedAgentPolicy ? null : inferGroupFromConfig(currentTools));
  if (group !== groupBefore) {
    await recordProfileOfChosenToolGroup(agentId, group);
  }

  const resolved = await reconcileAgentTools(agentId, logger);
  ctx.respond(true, { agentId, stored, resolved });
}

// ── an approved permission request ───────────────────────────────────

/**
 * An approved permission request's tool change (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9), applied as the Tools tab's save is:
 * the stored override, widened by `allow` and narrowed by `deny`, then
 * reconciled through the one resolution path. No agent tool reaches this; the
 * operator's approval does. Throws, with words for the operator, when the
 * agent cannot take the change, and then nothing is written.
 */
export async function applyAgentToolRequest(
  agentId: string,
  change: { group?: string; allow: readonly string[]; deny: readonly string[] },
  logger: Logger,
): Promise<ResolvedToolConfig> {
  if (agentId === ENGRAM_AGENT_ID) {
    throw new Error("Engram's tools are fixed.");
  }
  const loaded = await readAgentEntryWithDefaults(agentId);
  if (!loaded) {
    throw new Error(`There is no agent "${agentId}".`);
  }
  const { entry, defaultSandbox } = loaded;
  if (isEffectiveSandboxActive(entry, defaultSandbox)) {
    throw new Error(`${agentId} is sandboxed: its tools are fixed by its jail.`);
  }
  const stored = getAgentToolConfig(agentId);
  const currentTools = (entry.tools as ResolvedToolConfig | undefined) ?? {};
  if (!stored && isRetainedAgentToolPolicy(currentTools, agentId, false)) {
    throw new Error(`${agentId} has a custom restricted tool policy. Change it on its Tools tab.`);
  }
  const named = change.group ?? stored?.group ?? inferGroupFromConfig(currentTools);
  const group = readToolGroup(named);
  if (!group) {
    throw new Error(`There is no tool group "${named}".`);
  }
  const allow = new Set(change.allow);
  const deny = new Set(change.deny);
  await setAgentToolConfig(agentId, {
    group,
    alsoAllow: [...(stored?.alsoAllow ?? []), ...allow].filter((tool) => !deny.has(tool)),
    deny: [...(stored?.deny ?? []), ...deny].filter((tool) => !allow.has(tool)),
  });
  // A group the operator approved is a group the operator chose, as on the tab.
  if (group !== (stored?.group ?? inferGroupFromConfig(currentTools))) {
    await recordProfileOfChosenToolGroup(agentId, group);
  }
  return await reconcileAgentTools(agentId, logger);
}

/** Whether a tool name is one this instance knows: a core tool or a registered one. */
export function isKnownToolName(name: string): boolean {
  return isKnownCoreToolId(name) || listTools().some((tool) => tool.name === name);
}

// ── agent.tools.catalogue ────────────────────────────────────────────

/**
 * Groups, profiles and every known tool name, for the Tools tab's pickers.
 *
 * `profiles` was added for #729. The Tools tab's deny picker offered the group
 * template and nothing else, so the core tools an agent gets from its Player One
 * profile but from no template -- `memory_search`, the `sessions_*` family,
 * `cron`, `webhook`, `image`; thirteen of them on the coding profile -- were
 * rendered disabled with no message, and could not be blocked at all. The tab
 * had no way to learn which those were, and guessing is what produced the bug.
 * The key is additive: an older UI reading this payload ignores it.
 */
function handleCatalogue(ctx: GatewayMethodContext): void {
  const groups = listGroups().map((g) => ({
    ...g,
    template: getGroupTemplate(g.id),
  }));
  const tools = listTools().map((t) => ({
    name: t.name,
    label: t.label ?? null,
    description: t.description,
    source: t.source,
  }));
  ctx.respond(true, { groups, profiles: listToolProfileGrants(), tools });
}

// ── agent.tools.staleName.* ──────────────────────────────────────────

/** One place a tool name was found: which store, and which list in it. */
type StaleNameOccurrence = {
  /** `override` is plugin-state.json's toolConfig; `config` is 1p.json. */
  store: "override" | "config";
  list: ResolvedPolicyList | StoredPolicyList;
};

type StaleNameMatch = {
  agentId: string;
  /** The agent's group, or null for a hand-authored policy that has none. */
  group: ToolGroup | null;
  policySource: "operator-override" | "agent-config" | "role-default";
  occurrences: StaleNameOccurrence[];
  /**
   * True when re-resolving this agent would put the name straight back: it is
   * in the shipped group template, or it is one of the agent's dynamic tools.
   * The apply skips these rather than writing a change the next boot sweep
   * reverts, and the skip names the group so the fix is obvious -- for a name
   * a rename retired, take it out of the template (#658).
   */
  restoredByResolution: boolean;
  restoredFrom?: "group-template" | "dynamic-tool";
  hasStoredOverride: boolean;
};

/**
 * The live tool set, as the unknown-entry warning classifies against it: the
 * catalogue (plugin tools plus the built-in mirror) and the shipped core ids
 * (`stripPluginOnlyAllowlist` reads the same pair). Sharing the authority is
 * what stops the preview calling a name dead that the warning does not, and
 * the other way round.
 */
function registeredToolNames(): Set<string> {
  const names = new Set<string>();
  for (const tool of listTools()) {
    names.add(normaliseStaleToolName(tool.name));
  }
  return names;
}

/** Every list of a resolved config, flattened, for a template membership test. */
function namesInResolvedConfig(tools: ResolvedToolConfig): string[] {
  return [
    ...(tools.allow ?? []),
    ...(tools.alsoAllow ?? []),
    ...(tools.deny ?? []),
    ...(tools.sandbox?.tools?.allow ?? []),
    ...(tools.sandbox?.tools?.deny ?? []),
  ].map(normaliseStaleToolName);
}

/**
 * Walk every agent once and report where the name lives.
 *
 * Both stores are read, because a purge that misses either is undone: the
 * operator override in plugin-state.json is what `resolveAgentTools` layers on
 * the group template to rebuild `agents.list[].tools` at boot.
 */
async function scanAgentsForToolName(name: string): Promise<StaleNameMatch[]> {
  const { entries, defaultSandbox } = await readAgentConfigSnapshot();
  const storedByAgent = getAllAgentToolConfigs();
  const seen = new Set<string>();
  const matches: StaleNameMatch[] = [];

  const consider = (agentId: string, entry: Record<string, any> | null) => {
    if (!agentId || seen.has(agentId)) {
      return;
    }
    seen.add(agentId);
    const stored = storedByAgent[agentId] ?? null;
    const currentTools = (entry?.tools as ResolvedToolConfig | undefined) ?? {};
    const isSandbox = isEffectiveSandboxActive(entry, defaultSandbox);
    const retainedAgentPolicy = !stored && !!entry && isRetainedAgentToolPolicy(currentTools, agentId, isSandbox);

    const occurrences: StaleNameOccurrence[] = [
      ...findToolNameInStoredPolicy(stored, name).map((list) => ({ store: "override" as const, list })),
      ...findToolNameInResolvedPolicy(currentTools, name).map((list) => ({ store: "config" as const, list })),
    ];
    if (occurrences.length === 0) {
      return;
    }

    // Mirror resolveAgentTools' own group choice: sandbox pins to support and
    // beats every stored override, so a preview that reported the stored group
    // there would answer the template question against the wrong template.
    // For an agent with no stored group this is `inferGroupFromConfig`, the
    // same best-effort `agent.tools.get` reports. A wrong guess costs at most a
    // removal the next sweep restores, and a second preview says so; it cannot
    // remove anything the resolution was not already going to hand back.
    const group: ToolGroup | null = retainedAgentPolicy
      ? null
      : isSandbox
        ? "support"
        : (stored?.group ?? inferGroupFromConfig(currentTools));
    let restoredFrom: StaleNameMatch["restoredFrom"];
    if (group && namesInResolvedConfig(getGroupTemplate(group)).includes(name)) {
      restoredFrom = "group-template";
    } else if (group && listToolsForAgent(agentId, group).map(normaliseStaleToolName).includes(name)) {
      restoredFrom = "dynamic-tool";
    }

    matches.push({
      agentId,
      group,
      policySource: retainedAgentPolicy ? "agent-config" : stored ? "operator-override" : "role-default",
      occurrences,
      restoredByResolution: restoredFrom !== undefined,
      ...(restoredFrom !== undefined && { restoredFrom }),
      hasStoredOverride: stored !== null,
    });
  };

  for (const entry of entries) {
    consider(typeof entry?.id === "string" ? entry.id : "", entry);
  }
  // An override can outlive its agent's entry; report it so the cleanup is
  // complete rather than leaving a name behind in a store nobody looks at.
  for (const agentId of Object.keys(storedByAgent)) {
    consider(agentId, null);
  }
  return matches.toSorted((a, b) => a.agentId.localeCompare(b.agentId));
}

function describeMatch(match: StaleNameMatch) {
  return {
    agentId: match.agentId,
    group: match.group,
    policySource: match.policySource,
    occurrences: match.occurrences,
    restoredByResolution: match.restoredByResolution,
    ...(match.restoredFrom !== undefined && { restoredFrom: match.restoredFrom }),
  };
}

async function handleStaleNamePreview(ctx: GatewayMethodContext): Promise<void> {
  const name = normaliseStaleToolName(typeof ctx.params?.name === "string" ? ctx.params.name : "");
  if (!name) {
    ctx.respond(false, { error: "missing_tool_name" });
    return;
  }
  const registered = registeredToolNames();
  if (isKnownCoreToolId(name)) {
    registered.add(name);
  }
  const classified: { classification: ToolNameClassification; aliasOf?: string } = classifyStaleToolName(
    name,
    registered,
  );
  const matches = await scanAgentsForToolName(name);
  ctx.respond(true, {
    name,
    classification: classified.classification,
    ...(classified.aliasOf !== undefined && { aliasOf: classified.aliasOf }),
    agents: matches.map(describeMatch),
    agentCount: matches.length,
    occurrenceCount: matches.reduce((total, match) => total + match.occurrences.length, 0),
    removableCount: matches.filter((match) => !match.restoredByResolution && match.agentId !== ENGRAM_AGENT_ID).length,
  });
}

/**
 * Take the name out of one agent: the operator override first, then the
 * resolved config, each through the writer that owns it.
 *
 * The removal is surgical on BOTH stores rather than a purge of the override
 * followed by `reconcileAgentTools`. Re-resolving would be the canonical write
 * for a policy CHANGE, and it is what `agent.tools.set` does, but this is not a
 * change of policy: it is the deletion of a name that grants nothing, or, for
 * a retired spelling, its rewrite as the tool's current name, which means the
 * same (`stale-tool-name.ts`). An agent
 * whose stored config has drifted from its group template -- an older
 * `TOOL_CONFIG_VERSION`, a hand edit, a template that has moved on -- would
 * come back from a re-resolution with a different tool surface, and an operator
 * clearing one dead name across fourteen agents must not be handed fourteen
 * silent policy changes with it. The sweep still reconciles them on its own
 * schedule, exactly as it would have.
 *
 * That is also why a name the resolution would restore is refused upstream
 * instead of being written and reverted, and why a hand-authored policy is
 * edited in place: re-resolving one would replace it with the role default
 * (#588, from the other side).
 */
async function removeStaleNameFromAgent(
  match: StaleNameMatch,
  name: string,
): Promise<{ lists: StaleNameOccurrence[] }> {
  let wrote = false;
  if (match.hasStoredOverride) {
    const stored = getAgentToolConfig(match.agentId);
    if (!stored) {
      throw new Error("stored tool config disappeared");
    }
    const pruned = removeToolNameFromStoredPolicy(stored, name);
    if (pruned.removedFrom.length > 0) {
      await setAgentToolConfig(match.agentId, {
        group: stored.group,
        alsoAllow: pruned.stored.alsoAllow,
        deny: pruned.stored.deny,
      });
      wrote = true;
    }
  }

  await mutateConfigFile(
    (config) => {
      const list = Array.isArray(config?.agents?.list) ? (config.agents.list as any[]) : null;
      const entry = list?.find((a) => a.id === match.agentId);
      if (!entry) {
        return SKIP_WRITE;
      }
      const current = (entry.tools ?? {}) as ResolvedToolConfig;
      const pruned = removeToolNameFromResolvedPolicy(current, name);
      if (pruned.removedFrom.length === 0) {
        return SKIP_WRITE;
      }
      entry.tools = pruned.tools;
      wrote = true;
      return true;
    },
    { label: "agent-tools-stale-name-remove" },
  );
  if (!wrote) {
    // The scan found the name and neither store had it by the time we wrote:
    // the agent's policy changed underneath us, or its entry is gone. Report
    // it rather than counting it as removed.
    throw new Error("the agent's tool policy changed while the removal ran; nothing was written");
  }
  return { lists: match.occurrences };
}

async function handleStaleNameRemove(ctx: GatewayMethodContext, logger: Logger): Promise<void> {
  const params = (ctx.params ?? {}) as { name?: unknown; agentIds?: unknown };
  const name = normaliseStaleToolName(typeof params.name === "string" ? params.name : "");
  if (!name) {
    ctx.respond(false, { error: "missing_tool_name" });
    return;
  }
  const requested = Array.isArray(params.agentIds)
    ? new Set(params.agentIds.filter((id): id is string => typeof id === "string" && id.length > 0))
    : null;
  if (requested?.size === 0) {
    ctx.respond(false, { error: "empty_agent_ids" });
    return;
  }

  const matches = (await scanAgentsForToolName(name)).filter((match) => !requested || requested.has(match.agentId));
  const removed: Array<{ agentId: string; occurrences: StaleNameOccurrence[] }> = [];
  const skipped: Array<{ agentId: string; reason: string; group?: ToolGroup | null }> = [];
  const failed: Array<{ agentId: string; message: string }> = [];

  // Sequential, and one agent's failure never ends the run: a bulk cleanup that
  // stops at the first bad entry leaves the operator worse off than before,
  // with no way to tell which agents were done.
  for (const match of matches) {
    if (match.agentId === ENGRAM_AGENT_ID) {
      skipped.push({ agentId: match.agentId, reason: "protected_system_agent" });
      logger.info(`agent.tools.staleName.remove: ${match.agentId} skipped (protected system agent)`);
      continue;
    }
    if (match.restoredByResolution) {
      skipped.push({
        agentId: match.agentId,
        reason: match.restoredFrom ?? "restored_by_resolution",
        group: match.group,
      });
      logger.info(
        `agent.tools.staleName.remove: ${match.agentId} skipped -- "${name}" comes from the ${match.restoredFrom ?? "resolution"} for group ${match.group ?? "none"}, so removing it would not hold`,
      );
      continue;
    }
    try {
      const result = await removeStaleNameFromAgent(match, name);
      removed.push({ agentId: match.agentId, occurrences: result.lists });
      logger.info(
        `agent.tools.staleName.remove: ${match.agentId} -- removed "${name}" from ${result.lists
          .map((occurrence) => `${occurrence.store}.${occurrence.list}`)
          .join(", ")}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failed.push({ agentId: match.agentId, message });
      logger.warn(`agent.tools.staleName.remove: ${match.agentId} failed -- ${message}`);
    }
  }

  ctx.respond(true, { name, matched: matches.length, removed, skipped, failed });
}

// ── Helpers ──────────────────────────────────────────────────────────

function sanitiseList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((v): v is string => typeof v === "string" && v.length > 0);
}

async function readAgentConfigSnapshot(): Promise<{
  entries: Array<Record<string, any>>;
  defaultSandbox: unknown;
}> {
  try {
    const raw = await fs.readFile(resolvePlayerOneConfigPath(), "utf-8");
    const config = composeAgentsIntoConfig(JSON.parse(raw));
    const list = config?.agents?.list;
    return {
      entries: Array.isArray(list) ? list : [],
      defaultSandbox: config?.agents?.defaults?.sandbox,
    };
  } catch {
    return { entries: [], defaultSandbox: undefined };
  }
}

export async function readAgentEntryWithDefaults(
  agentId: string,
): Promise<{ entry: Record<string, any>; defaultSandbox: unknown } | null> {
  const { entries, defaultSandbox } = await readAgentConfigSnapshot();
  const entry = entries.find((a: any) => a.id === agentId) ?? null;
  return entry ? { entry, defaultSandbox } : null;
}

export async function readAgentEntry(agentId: string): Promise<Record<string, any> | null> {
  return (await readAgentEntryWithDefaults(agentId))?.entry ?? null;
}

/**
 * Role derivation for resolveAgentTools, shared by get + set/clear. Mirrors
 * the boot sweep's profile check, PLUS the deny-all signal the sweep never
 * needs: core `passthrough` is enforced by a separate boot path the sweep
 * skips, so without this branch a `clear` here would live-widen deny-all to
 * the worker toolset until the next boot.
 */
function deriveStoredRole(entry: Record<string, any>): AgentRole {
  if (entry.tools?.deny?.includes("*")) {
    return "passthrough";
  }
  if (entry.tools?.profile === "messaging") {
    return "coordinator";
  }
  return "worker";
}

/** Best-effort guess of the group for an agent that has no stored override. */
function inferGroupFromConfig(tools: ResolvedToolConfig): ToolGroup {
  if (tools.deny?.includes("*")) {
    return "passthrough";
  }
  // A jail block is the support group's alone, and `onboarding_complete` in a
  // bare allow is a non-sandboxed support agent's. The jail no longer names
  // `onboarding_complete` (operator ruling, 2026-10-20), so it cannot be the
  // mark for a jailed agent any more.
  if (tools.sandbox?.tools || tools.allow?.includes("onboarding_complete")) {
    return "support";
  }
  if (tools.profile === "messaging") {
    return "coordinator";
  }
  if (tools.profile === "full") {
    return "main";
  }
  return "worker";
}

/**
 * Recompute the agent's effective tool config and write it back, live.
 *
 * Resolution is `resolveAgentTools` -- the SAME path the boot provisioning
 * sweep uses -- so the stored override (just written or just cleared by the
 * caller) is layered on the group template, the agent's dynamic tools are
 * re-applied (`applyDynamicTools`; the old inline resolveTools() call here
 * silently dropped them), and a sandboxed agent stays pinned to the jail
 * group regardless of any stored override. Persisted via `mutateConfigFile`,
 * whose atomic write also refreshes the in-process runtime snapshot -- the
 * old `writeConfigAtomic` was disk-only and relied on a file watcher that
 * never fires on k8s volumes.
 *
 * A resolution the agent's entry already holds is acknowledged WITHOUT a
 * write (`SKIP_WRITE`), by the same predicate the boot sweep skips on
 * (`sameResolvedConfig`), so the two writers of `agents.list[].tools` agree
 * on what counts as a change. Rewriting the live config for a no-op save is
 * the class the 2026-06-04 no-op `config.patch` rule closed on the other
 * config surface: acknowledge, do not write.
 */
async function reconcileAgentTools(agentId: string, logger: Logger): Promise<ResolvedToolConfig> {
  let target: ResolvedToolConfig = {};
  let found = false;
  let unchanged = false;
  try {
    const result = await mutateConfigFile(
      (config) => {
        const list = Array.isArray(config?.agents?.list) ? (config.agents.list as any[]) : null;
        const entry = list?.find((a) => a.id === agentId);
        if (!entry) {
          return SKIP_WRITE;
        }
        found = true;
        const isSandbox = isEffectiveSandboxActive(entry, config?.agents?.defaults?.sandbox);
        target = resolveAgentTools(agentId, deriveStoredRole(entry), !!entry.default, isSandbox);
        const current: ResolvedToolConfig = (entry.tools ?? {}) as ResolvedToolConfig;
        if (sameResolvedConfig(current, target)) {
          unchanged = true;
          return SKIP_WRITE;
        }
        entry.tools = target;
        return true;
      },
      { label: "agent-tools-reconcile" },
    );
    if (result === SKIP_WRITE && !found) {
      logger.warn(`agent.tools.set: agent ${agentId} not found in 1p.json`);
      return {};
    }
    if (unchanged) {
      logger.info(
        `agent.tools.set: ${agentId} already resolved (${target.profile ?? "no-profile"}, ${(target.allow ?? target.alsoAllow ?? []).length} allow, ${(target.deny ?? []).length} deny); nothing written`,
      );
      return target;
    }
    logger.info(
      `agent.tools.set: wrote ${agentId} (${target.profile ?? "no-profile"}, ${(target.allow ?? target.alsoAllow ?? []).length} allow, ${(target.deny ?? []).length} deny)`,
    );
  } catch (err) {
    logger.warn(`agent.tools.set: failed to write 1p.json: ${String(err)}`);
  }
  return target;
}
