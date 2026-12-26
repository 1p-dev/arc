import * as fs from "fs/promises";
import * as path from "path";
import { resolveAvatarAssetsDir } from "../../canon/avatar-assets.js";
import { resolvePlayerOneConfigPath } from "../../canon/paths.js";
import { agentFilesEnabled, listAgentEntryFiles } from "../../config/agent-files.js";
import { composeAgentsIntoConfig, mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { syncBuiltinAgentCardPicture } from "../../flowdown/runtime/agent-card-picture.js";
import { ensureAgentCard, unnamedAgentCardName } from "../../flowdown/runtime/agent-card.js";
import { DEFAULT_AGENT_ID } from "../../routing/session-key.js";
/**
 * Agent provisioning -- ensures core agents exist on plugin startup.
 *
 * Call `ensureCoreAgents(logger)` from plugin register().
 * This creates agent entries in 1p.json and bootstraps their workspaces
 * with their role-appropriate workspace and prompt configuration. Reserved
 * passthrough and Engram agents receive no ordinary bootstrap files.
 *
 * Idempotent: skips agents that already exist in config. Existing workspace
 * files are never overwritten.
 *
 * SPLIT (chunk 13). At 1,210 lines this file held three separable jobs. The
 * boot sweep stays here; the tool-policy resolution moved verbatim to
 * `provision-tool-policy.ts` and the agent-entry canon to
 * `agent-entry-canon.ts`. This module remains the ENTRY POINT and re-exports
 * both, so every consumer and the `player-one-agent-provision` seam are untouched --
 * see `agent-provision-export-surface.test.ts`, which pins that surface.
 */
import { textFromUnknown } from "../../shared/unknown-text.js";
import { getAgentVoiceConfig, setAgentVoiceConfig } from "../../voice/config.js";
import { syncHarnessAgentPicture } from "../agent-harness/picture.js";
// The plugin-sdk alias for `writeAgentProfile`; runtime code uses the real name.
import {
  checkRegisteredSeed,
  seededHarnessAgentEntry,
  seededHarnessAgentName,
  settleSeededHarnessAgent,
} from "../agent-harness/seed.js";
import { SEEDED_HARNESS_AGENTS, type SeededHarnessAgent } from "../agent-harness/seeded.js";
import { settleNewAgentRecord } from "../agent-record/settle.js";
import { isBootstrapAgentRegistration } from "../agent-scope.js";
import { ensureAuthProfileSymlink, isAuthSingleStore } from "../auth-profiles/symlinks.js";
import { ENGRAM_AGENT_ID } from "../policy/system-agents.js";
import {
  getDefaultConfig,
  getDefaultForceLoadedSkills,
  getDefaultHintedSkills,
  readPromptConfig,
  promptConfigTargetOf,
  reconcilePromptConfigsAtBoot,
  writePromptConfig,
  writePromptConfigIfMissing,
  type PromptConfig,
  type PromptConfigBootTarget,
} from "../prompt-config/config.js";
import { isEffectiveSandboxActive } from "../sandbox/sandboxed-agents.js";
import { SKILL_CATALOGUE } from "../skills/renamed-skills.js";
import { sameResolvedConfig, type ResolvedToolConfig } from "../tools/policy/agent-groups.js";
import { bootstrapAgentWorkspace, seedMainAgentWorkspace, type AgentRole } from "./agent-workspace-bootstrap.js";
import { resolveAgentWorkspaceDirSync, resolveDefaultAgentId } from "./agent-workspace.js";
import { WORKER_PLUGIN_TOOLS, isRetainedAgentToolPolicy, resolveAgentTools } from "./provision-tool-policy.js";
import type { ProvisionDeps, ProvisionLogger } from "./provision-types.js";
const FLOWDOWN_COMPILER_AGENT_ID = "flowdown-compiler";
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

import {
  CORE_AGENTS,
  type AgentDef,
  agentDir,
  agentWorkspaceDir,
  canonicaliseEngramAgentEntry,
  findAgent,
  persistCanonicalEngramProfile,
  stableStringify,
  stripUnknownAgentKeys,
} from "./agent-entry-canon.js";

// The surface consumers and the plugin seam import. Re-exported rather than
// moved so the split changes no call site.
export type { ProvisionDeps, ProvisionLogger } from "./provision-types.js";
export {
  WORKER_PLUGIN_TOOLS,
  _resetUnknownRoleWarningsForTests,
  ensureOrdinaryAgentRuntimeTools,
  isRetainedAgentToolPolicy,
  resolveAgentTools,
} from "./provision-tool-policy.js";
export { ALLOWED_AGENT_KEYS, canonicaliseEngramAgentEntry, isCoreAgentId } from "./agent-entry-canon.js";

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
  if (next.tools) {
    delete next.tools;
  }

  const changed =
    !existing ||
    JSON.stringify(base.plugin) !== JSON.stringify(next.plugin) ||
    JSON.stringify(base.skills ?? { forceLoaded: [], hinted: [] }) !== JSON.stringify(next.skills) ||
    base.tools !== undefined;
  if (!changed) {
    return;
  }

  await writePromptConfig(workspace, next);
  log.info("agent-provision: enforced Flowdown compiler force-loaded skills (tools handled by role kernel)");
}

/**
 * A built-in agent's picture follows its shipped asset, on its contact card
 * (operator ruling, 2026-10-27; `flowdown/runtime/agent-card-picture.ts`):
 * replaced only when the asset's digest is not the one the card records, and
 * never over a picture the operator chose. An unchanged asset costs one read,
 * one hash and one card read, and says nothing.
 *
 * Every core agent takes this path now. Before, `engram` and
 * `flowdown-compiler` rewrote their workspace `avatar.webp` from the asset
 * whenever the bytes differed and every other core agent was seeded once, so
 * an updated asset reached only those two.
 */
async function syncAgentPictureFromAsset(
  agentId: string,
  assetFilename: string,
  log: ProvisionLogger,
  avatarAssetsDir: string,
): Promise<void> {
  let asset: Buffer;
  try {
    asset = await fs.readFile(path.join(avatarAssetsDir, assetFilename));
  } catch (err) {
    log.warn(`agent-provision: built-in picture ${assetFilename} for '${agentId}' unreadable: ${textFromUnknown(err)}`);
    return;
  }
  try {
    const outcome = await syncBuiltinAgentCardPicture({ agentId, asset });
    if (outcome === "set") {
      log.info(`agent-provision: '${agentId}' picture set from its built-in asset`);
    } else if (outcome === "refused") {
      log.warn(`agent-provision: built-in picture ${assetFilename} for '${agentId}' was refused by the re-encode`);
    }
  } catch (err) {
    log.warn(`agent-provision: failed to set '${agentId}' picture: ${textFromUnknown(err)}`);
  }
}

/**
 * A seeded harness agent's picture is drawn from its harness's logo
 * (`agent-harness/picture.ts`), kept the way a core agent's built-in picture
 * is: on every boot, by digest, never over the operator's.
 */
async function syncSeededHarnessAgentPicture(
  seed: SeededHarnessAgent,
  log: ProvisionLogger,
  avatarAssetsDir: string,
): Promise<void> {
  try {
    const outcome = await syncHarnessAgentPicture(seed.agentId, seed.harness, avatarAssetsDir);
    if (outcome === "set") {
      log.info(`agent-provision: '${seed.agentId}' picture set from its harness's logo`);
    } else if (outcome === "refused" || outcome === "unreadable") {
      log.warn(`agent-provision: '${seed.agentId}' picture could not be drawn from its harness's logo (${outcome})`);
    }
  } catch (err) {
    log.warn(`agent-provision: failed to set '${seed.agentId}' picture: ${textFromUnknown(err)}`);
  }
}

/**
 * Seed voice-config.json for an agent if it doesn't already exist.
 * Uses the default voice from the agent definition.
 */
function seedVoiceConfig(def: AgentDef, log: { info: (msg: string) => void; warn: (msg: string) => void }): void {
  if (!def.voice) {
    return;
  }
  const existing = getAgentVoiceConfig(def.id);
  if (existing) {
    return;
  } // already configured -- don't overwrite
  try {
    setAgentVoiceConfig(def.id, {
      ttsVoiceId: def.voice.ttsVoiceId,
      ttsVoiceName: def.voice.ttsVoiceName,
    });
    log.info(`agent-provision: seeded voice config for '${def.id}' (${def.voice.ttsVoiceName})`);
  } catch (err) {
    log.warn(`agent-provision: failed to seed voice config for '${def.id}': ${textFromUnknown(err)}`);
  }
}

/** @deprecated Use ensureCoreAgents instead. */
export const ensurePlannerAgents = ensureCoreAgents;

/**
 * Provision the debugger agent on demand (called by /debug command).
 * Not part of CORE_AGENTS -- only materialises when the operator requests it.
 */
export async function ensureDebuggerAgent(log: ProvisionLogger, deps: ProvisionDeps = {}): Promise<void> {
  const avatarAssetsDir = deps.avatarAssetsDir ?? resolveAvatarAssetsDir();
  // Existence pre-check on a composed read; the registration itself happens
  // under the shared config lock below (#139), re-checked against the fresh
  // in-lock config, so it can neither clobber nor be clobbered by concurrent
  // writers -- and the running runtime sees the new agent immediately.
  let config: Record<string, any>;
  try {
    config = composeAgentsIntoConfig(
      JSON.parse(await fs.readFile(resolvePlayerOneConfigPath(), "utf-8")) as Record<string, any>,
    );
  } catch {
    throw new Error("Could not read 1p.json");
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
    // `skill-catalogue` replaced the per-audience catalogues; the old
    // `skill-catalogue-worker` resolved to nothing after that (#899).
    skills: ["job-debugger", SKILL_CATALOGUE],
    tools: {
      profile: "coding",
      alsoAllow: [
        "web_search",
        "web_fetch",
        "browser",
        "oc_message",
        "oc_agents_list",
        ...WORKER_PLUGIN_TOOLS,
        "debug_session_list",
        "debug_session_read",
        "debug_job_trace",
      ],
    },
    subagents: { allowAgents: ["*"] },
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
    log.warn(`agent-provision: failed to bootstrap debugger workspace: ${textFromUnknown(err)}`);
  }

  // Its name, emoji and picture, on its own contact card.
  try {
    ensureAgentCard({ agentId: "debugger", name: "Debugger", emoji: "🔍" });
    await syncAgentPictureFromAsset("debugger", "general.webp", log, avatarAssetsDir);
  } catch (err) {
    log.warn(`agent-provision: failed to make the debugger's contact card: ${textFromUnknown(err)}`);
  }

  try {
    const outcome = await mutateConfigFile(
      (fresh) => {
        if (findAgent(fresh, "debugger")) {
          return SKIP_WRITE;
        }
        if (!fresh.agents) {
          fresh.agents = {};
        }
        if (!Array.isArray(fresh.agents.list)) {
          fresh.agents.list = [];
        }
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
      log.info("agent-provision: wrote debugger agent to 1p.json");
      // Newly registered, under its fixed id: it keeps what is stored under
      // that id and has its profile row now (agent-record/settle.ts).
      await settleNewAgentRecord("debugger", { keepsStoredRecord: true });
    }
  } catch (err) {
    throw new Error(`Failed to write 1p.json: ${textFromUnknown(err)}`, { cause: err });
  }
}

/**
 * Whether the platform still answers as its implicit `main`: nothing is registered, and no registration file
 * is there unread (that agent is registered, and only looks absent).
 */
function isMainImplicit(config: Record<string, any>): boolean {
  return isBootstrapAgentRegistration(config) && (!agentFilesEnabled() || listAgentEntryFiles().issues.length === 0);
}

export async function ensureCoreAgents(log: ProvisionLogger, deps: ProvisionDeps = {}): Promise<void> {
  const avatarAssetsDir = deps.avatarAssetsDir ?? resolveAvatarAssetsDir();
  // Read config
  let raw: string;
  try {
    raw = await fs.readFile(resolvePlayerOneConfigPath(), "utf-8");
  } catch {
    log.warn("agent-provision: could not read 1p.json, skipping");
    return;
  }

  let config: Record<string, any>;
  try {
    config = composeAgentsIntoConfig(JSON.parse(raw));
  } catch {
    log.warn("agent-provision: could not parse 1p.json, skipping");
    return;
  }

  if (!config.agents) {
    config.agents = {};
  }
  if (!Array.isArray(config.agents.list)) {
    config.agents.list = [];
  }

  let configChanged = false;
  const createdCoreAgentIds: string[] = [];
  let engramCanonicalParams: { workspace: string; agentDir: string; tools: ResolvedToolConfig } | undefined;
  // With nothing registered the platform answers as its bootstrap `main`. The first registration below ends
  // that, so `main` is registered in the same write, in the workspace it already resolves to.
  const addingMain = isMainImplicit(config);
  let mainLeftOut = false;
  if (addingMain) {
    config.agents.list.push({
      id: DEFAULT_AGENT_ID,
      default: true,
      workspace: resolveAgentWorkspaceDirSync(DEFAULT_AGENT_ID, { config }),
      subagents: { allowAgents: ["*"] },
    });
    createdCoreAgentIds.push(DEFAULT_AGENT_ID);
    configChanged = true;
  }

  for (const def of CORE_AGENTS) {
    deps.signal?.throwIfAborted();
    const existing = findAgent(config, def.id);

    if (existing) {
      // Use the actual workspace path from config (may differ from default)
      const configuredWorkspace =
        typeof existing.workspace === "string" ? existing.workspace : agentWorkspaceDir(def.id);
      const existingWorkspace = def.role === "engram" ? agentWorkspaceDir(def.id) : configuredWorkspace;

      // Passthrough agent: ensure tools are denied.
      //
      // The boot-time `cleanPassthroughWorkspace` sweep that used to run here is
      // gone. It existed to undo bootstrap files that `ensureAgentWorkspace`
      // re-seeded on every passthrough turn, because its guard read an OPTIONAL
      // `agentId` that no call site passed. That guard is armed now (the
      // parameter is required, so the compiler holds all nine sites to it), so
      // nothing seeds the workspace and there is nothing to clean. Pinned by
      // `platform-tests/unit/passthrough-workspace-stays-bare.test.ts`.
      if (def.role === "passthrough") {
        // Ensure tools deny-all is set on existing passthrough agents.
        if (!existing.tools || !Array.isArray(existing.tools.deny) || !existing.tools.deny.includes("*")) {
          existing.tools = { deny: ["*"] };
          configChanged = true;
          log.info("agent-provision: set tools.deny=['*'] on passthrough agent");
        }
        // Seed passthrough prompt config (mode: "none")
        try {
          await writePromptConfigIfMissing(existingWorkspace, getDefaultConfig("passthrough"));
        } catch {
          /* non-fatal */
        }
        await syncAgentPictureFromAsset(def.id, def.avatarAsset, log, avatarAssetsDir);
        continue;
      }

      if (def.role === "engram") {
        const canonicalAgentDir = agentDir(def.id);
        const targetTools = resolveAgentTools(def.id, def.role, false);
        // Kept so the transaction below can canonicalise the FRESH entry too.
        // Canonicalising only this snapshot leaves the write-back copying just
        // `tools`, so a key outside ENGRAM_AGENT_ENTRY_KEYS
        // survives on disk and the next boot repeats the whole pass -- the
        // "restored Engram's canonical system configuration" line verify-09 saw
        // on every boot on mai.
        engramCanonicalParams = {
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
          log.warn(`agent-provision: failed to enforce Engram prompt config: ${textFromUnknown(err)}`);
        }
        await syncAgentPictureFromAsset(def.id, def.avatarAsset, log, avatarAssetsDir);
        try {
          await persistCanonicalEngramProfile();
        } catch (err) {
          log.warn(`agent-provision: failed to enforce Engram profile: ${textFromUnknown(err)}`);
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
          log.info(
            `agent-provision: resolved ${def.id} tools (profile=${targetTools.profile ?? "none"}, ${(targetTools.allow ?? targetTools.alsoAllow ?? []).length} allow, ${(targetTools.deny ?? []).length} deny)`,
          );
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
        log.warn(`agent-provision: failed to ensure workspace files for '${def.id}': ${textFromUnknown(err)}`);
      }
      await syncAgentPictureFromAsset(def.id, def.avatarAsset, log, avatarAssetsDir);
      if (def.id === "flowdown-compiler") {
        try {
          await ensureFlowdownCompilerPromptConfig(existingWorkspace, log);
        } catch (err) {
          log.warn(`agent-provision: failed to enforce Flowdown compiler prompt config: ${textFromUnknown(err)}`);
        }
      }
      seedVoiceConfig(def, log);
      continue;
    }

    // New agent -- add to config
    const workspace = agentWorkspaceDir(def.id);
    const agDir = agentDir(def.id);

    // Its name, emoji and picture are its contact card's, made with the agent.
    ensureAgentCard({ agentId: def.id, name: def.name, emoji: def.emoji });
    const entry: Record<string, any> = {
      id: def.id,
      workspace,
      agentDir: agDir,
      skills: def.role === "engram" ? [] : def.skills,
      ...(def.role === "engram" ? {} : { subagents: { allowAgents: ["*"] } }),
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
      log.warn(`agent-provision: failed to bootstrap workspace for '${def.id}': ${textFromUnknown(err)}`);
    }

    // Symlink auth-profiles.json to the canonical file -- ONLY when single-store
    // is opted out. With single-store (the default) every agent resolves the
    // canonical directly, so a new agent needs no per-agent symlink.
    if (!isAuthSingleStore()) {
      try {
        ensureAuthProfileSymlink(agDir);
        ensureAuthProfileSymlink(path.join(agDir, "agent"));
      } catch (err) {
        log.warn(`agent-provision: failed to symlink auth-profiles for '${def.id}': ${textFromUnknown(err)}`);
      }
    }

    await syncAgentPictureFromAsset(def.id, def.avatarAsset, log, avatarAssetsDir);
    if (def.id === "flowdown-compiler") {
      try {
        await ensureFlowdownCompilerPromptConfig(workspace, log);
      } catch (err) {
        log.warn(`agent-provision: failed to enforce Flowdown compiler prompt config: ${textFromUnknown(err)}`);
      }
    } else if (def.id === "engram") {
      try {
        await writePromptConfig(workspace, getDefaultConfig("engram"));
      } catch (err) {
        log.warn(`agent-provision: failed to enforce Engram prompt config: ${textFromUnknown(err)}`);
      }
      try {
        await persistCanonicalEngramProfile();
      } catch (err) {
        log.warn(`agent-provision: failed to enforce Engram profile: ${textFromUnknown(err)}`);
      }
    }
    seedVoiceConfig(def, log);
  }

  // The seeded harness agents, `claude` and `codex` (agent-harness/seeded.ts),
  // registered in this same write when missing. What is stored about one is
  // settled after the write (`settleSeededHarnessAgent`), and one already
  // registered is checked then (`checkRegisteredSeed`).
  const createdHarnessSeeds: SeededHarnessAgent[] = [];
  for (const seed of SEEDED_HARNESS_AGENTS) {
    deps.signal?.throwIfAborted();
    if (findAgent(config, seed.agentId)) {
      continue;
    }
    ensureAgentCard({ agentId: seed.agentId, name: seededHarnessAgentName(seed) });
    config.agents.list.push(
      seededHarnessAgentEntry(seed, { workspace: agentWorkspaceDir(seed.agentId), agentDir: agentDir(seed.agentId) }),
    );
    createdCoreAgentIds.push(seed.agentId);
    createdHarnessSeeds.push(seed);
    configChanged = true;
    log.info(`agent-provision: registered harness agent '${seed.agentId}' (${seed.harness})`);
  }
  const createdHarnessIds = new Set(createdHarnessSeeds.map((seed) => seed.agentId));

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
  // "stripped unknown key" followed by "failed to write 1p.json" while
  // the whole sweep (resolved tool policies, identity fixes, new core agent
  // registrations) was dropped on the floor.
  stripUnknownAgentKeys(config.agents.list, (message) => {
    configChanged = true;
    log.info(message);
  });

  // Sweep non-core agents: resolve each one's tool config from its stored
  // group + overrides. Main agent (default: true) is resolved like any other
  // -- the `main` group is explicit and no longer special-cased.
  const coreIds = new Set(CORE_AGENTS.map((d) => d.id));
  for (const agent of config.agents.list) {
    // A harness agent registered just now has its profile's policy; its tool
    // override is stored after the write, and resolved from at the next boot.
    if (!agent.id || coreIds.has(agent.id) || createdHarnessIds.has(agent.id)) {
      continue;
    }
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
    // the support-group rewrite and silently strip main to the support tool
    // surface on every boot.
    const isSandbox = isEffectiveSandboxActive(agent, config.agents?.defaults?.sandbox);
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
    const { setAgentOwner, getAgentOwner } = await import("../sandbox/ownership.js");
    for (const agent of config.agents.list) {
      // The classifier, not the key's presence: an agent that opted out with
      // `{mode: "off"}` is not a sandboxed agent and has no owner to record
      // (#649). Recording one was harmless -- an agent with no owner is owned
      // by "main" by convention, which is what this would have written -- but
      // it put rows in plugin-state.json for agents the rest of the platform
      // does not consider jailed.
      if (!agent.id || !isEffectiveSandboxActive(agent, config.agents?.defaults?.sandbox)) {
        continue;
      }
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

  // The boot's one pass over every agent's prompt-config.json
  // (`reconcilePromptConfigsAtBoot`): basePrompt.mode coerced to custom, and
  // the deprecated names stripped. The force-loaded strip was added for the
  // agent-core -> nano-* split (2026-04-16) and now covers any demoted skill
  // (e.g. work-router). The hinted strip (2026-07-01) retires the legacy
  // platform/meta worker hints now covered by the force-loaded router layer --
  // it runs for WORKER agents only, skipping the reserved roles that
  // legitimately keep COMMON_HINTS. Retired renamed hints are stripped for
  // every role. Idempotent, preserves every other entry (incl. per-pack hints),
  // and only touches disk when something actually changes -- boot-only,
  // nothing added to the per-turn path.
  //
  // One read per agent, several agents at a time. This was three reads per
  // agent one after another here, after `prompt-mode:enforce` had read every
  // file once more in a boot-task slot this step then waited for: 3.6 s and
  // 12.1 s on tenant-1a2b3c4e at 0.3.269, the provisioning the last boot step to
  // close before readiness.
  const promptTargets: PromptConfigBootTarget[] = [];
  for (const agent of config.agents.list) {
    if (typeof agent?.id !== "string" || agent.id.length === 0) {
      continue;
    }
    // The router and orchestrator roles are kept out of the worker hint-strip
    // by the target's own rule (`promptConfigTargetOf`).
    promptTargets.push(
      promptConfigTargetOf(agent, typeof agent.workspace === "string" ? agent.workspace : agentWorkspaceDir(agent.id)),
    );
  }
  const promptOutcomes = await reconcilePromptConfigsAtBoot(promptTargets);
  const modeCoerced: string[] = [];
  for (const outcome of promptOutcomes) {
    if (outcome.error) {
      log.warn(`agent-provision: failed to migrate prompt-config for '${outcome.id}': ${outcome.error}`);
      continue;
    }
    if (outcome.modeCoerced) {
      modeCoerced.push(outcome.id);
    }
    if (outcome.removedForceLoadedSkills.length > 0) {
      log.info(
        `agent-provision: stripped deprecated force-loaded skill(s) [${outcome.removedForceLoadedSkills.join(", ")}] from '${outcome.id}'`,
      );
    }
    if (outcome.removedForceLoadedTools.length > 0) {
      log.info(
        `agent-provision: stripped deprecated force-loaded tool(s) [${outcome.removedForceLoadedTools.join(", ")}] from '${outcome.id}'`,
      );
    }
    if (outcome.removedHintedSkills.length > 0) {
      log.info(
        `agent-provision: stripped deprecated hinted skill(s) [${outcome.removedHintedSkills.join(", ")}] from '${outcome.id}'`,
      );
    }
  }
  // The line the separate `prompt-mode:enforce` step used to write.
  if (modeCoerced.length === 0) {
    log.info(`[prompt-mode] all ${promptTargets.length} agent configs already use custom mode`);
  } else {
    log.info(`[prompt-mode] coerced ${modeCoerced.length} agent config(s) to custom: ${modeCoerced.join(", ")}`);
  }

  deps.signal?.throwIfAborted();
  if (configChanged) {
    // Under the shared config lock with a fresh in-lock read and a runtime
    // snapshot refresh (#139). This replaces a hand-rolled fresh-re-read merge
    // that still raced other writers between its read and its raw write, and
    // whose disk-only write left the runtime's pinned snapshot stale -- the
    // #137 clobber class: the runtime's next own config write reverted the
    // sweep's tool/identity sync until the following restart.
    // The ids this write registers, refilled by each attempt.
    const registeredIds: string[] = [];
    try {
      const outcome = await mutateConfigFile(
        (fresh) => {
          const before = stableStringify(fresh);
          // Asked again of the locked read: an agent registered while this pass was working keeps the default,
          // and one registered as `main` keeps its own tools.
          mainLeftOut = addingMain && !isMainImplicit(fresh);
          registeredIds.length = 0;
          registeredIds.push(...createdCoreAgentIds.filter((id) => !(mainLeftOut && id === DEFAULT_AGENT_ID)));
          if (Array.isArray(fresh.agents?.list)) {
            for (const agent of fresh.agents.list) {
              const ours = config.agents.list.find((a: any) => a.id === agent.id);
              if (!ours || (addingMain && agent.id === DEFAULT_AGENT_ID)) {
                continue;
              }
              // Only where it DIFFERS. Assigning unconditionally replaced a
              // stored object with a freshly built one of equal content but
              // different key and array order, which is a change to any
              // order-sensitive comparison and to nothing else.
              if (!sameResolvedConfig(agent.tools ?? {}, ours.tools ?? {})) {
                agent.tools = ours.tools;
              }
              // No `identity`: this pass no longer writes one. An agent's
              // emoji and picture are its contact card's (2026-10-27), and
              // copying the snapshot's over the fresh read could only revert
              // a theme changed in between.
            }
            // Append only the core registrations this pass intentionally created.
            // Never copy unrelated entries from the pre-lock snapshot into fresh.
            for (const agentId of registeredIds) {
              const ours = config.agents.list.find((a: any) => a.id === agentId);
              if (ours && !fresh.agents.list.find((a: any) => a.id === agentId)) {
                fresh.agents.list.push(ours);
              }
            }
            // The two repairs that decide whether this write is ACCEPTED and
            // whether the next boot has anything left to do. Both were applied to
            // the pre-lock snapshot only, and the merge above copies nothing but
            // `tools`, so neither ever reached disk:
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
            fresh.agents.list = registeredIds
              .map((agentId) => config.agents.list.find((a: any) => a.id === agentId))
              .filter(Boolean);
          }
          // A reconciler writes when the content differs and not otherwise.
          // `mutateConfigFile` has no diff check of its own -- any return but
          // SKIP_WRITE writes -- so without this a `configChanged` flag raised by
          // a repair that turns out to be a no-op against the fresh config still
          // moves the file's bytes and mtime on every boot. That is what
          // `platform-tests/unit/boot-config-not-rewritten.test.ts` exists to forbid for
          // the other boot writers, and this one is now held to it too.
          if (stableStringify(fresh) === before) {
            return SKIP_WRITE;
          }
          return true;
          // Generous lock budget: boot writers queue on the shared config lock.
        },
        {
          lockTimeoutMs: 60_000,
          agentFileReviveIds: registeredIds,
          label: "core-agents-provision",
          signal: deps.signal,
        },
      );
      if (outcome !== SKIP_WRITE) {
        log.info("agent-provision: updated 1p.json with core agents");
        // Each core agent this pass registered is the built-in agent of its
        // id, coming back when its registration was missing: it keeps what is
        // stored under that id, the operator's tool override above all, and
        // has its profile row now (agent-record/settle.ts).
        for (const agentId of registeredIds) {
          const seed = createdHarnessSeeds.find((candidate) => candidate.agentId === agentId);
          if (seed) {
            await settleSeededHarnessAgent(seed, agentWorkspaceDir(agentId), log);
            await syncSeededHarnessAgentPicture(seed, log, avatarAssetsDir);
            continue;
          }
          // Only once `main` is really registered here: a card made earlier would give its name to whoever
          // registered `main` in between.
          if (agentId === DEFAULT_AGENT_ID) {
            ensureAgentCard({ agentId, name: unnamedAgentCardName(agentId) });
          }
          await settleNewAgentRecord(agentId, { keepsStoredRecord: true });
        }
      }
    } catch (err) {
      if (deps.signal?.aborted) {
        throw err;
      }
      log.warn(`agent-provision: failed to write 1p.json: ${textFromUnknown(err)}`);
    }
  }
  deps.signal?.throwIfAborted();
  for (const seed of SEEDED_HARNESS_AGENTS) {
    if (!createdHarnessIds.has(seed.agentId) && findAgent(config, seed.agentId)) {
      if (await checkRegisteredSeed(seed, log)) {
        await syncSeededHarnessAgentPicture(seed, log, avatarAssetsDir);
      }
    }
  }

  // Who the default is was read before the lock, and an agent registered since has changed it. The next boot
  // seeds that one.
  if (mainLeftOut) {
    return;
  }

  // Seed the main/default agent workspace with our templates.
  // Uses writeIfMissing so it only writes files that don't exist yet --
  // on a fresh install this seeds our templates before Player One's first
  // session triggers its own bootstrap; on an existing install it's a no-op.
  //
  // Match Player One's default-agent selection, then honour that registration's
  // custom or shared workspace path.
  const mainId = resolveDefaultAgentId(config);
  const defaultWorkspace = resolveAgentWorkspaceDirSync(mainId, { config });
  try {
    const seeded = await seedMainAgentWorkspace(defaultWorkspace);
    if (seeded.length > 0) {
      log.info(`agent-provision: seeded main agent workspace at ${defaultWorkspace} (${seeded.join(", ")})`);
    }
  } catch (err) {
    log.warn(`agent-provision: failed to seed main agent workspace: ${textFromUnknown(err)}`);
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
        log.warn(`agent-provision: failed to seed main voice config: ${textFromUnknown(err)}`);
      }
    }
  }
}
