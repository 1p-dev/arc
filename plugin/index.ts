import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import fsSync from "node:fs";
import * as nodePath from "path";
import * as os from "os";
import * as path from "path";

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { createOrchestrationService } from "./src/orchestrator.js";
import {
  getCuratedAnthropicCatalog,
  shouldSuppressAnthropicModel,
} from "./src/anthropic-catalog.js";
import { loadPreloadSkillsFromConfig, registerAgent } from "./src/agent-registry.js";
import {
  sessionIndexOnStart,
  sessionIndexOnMessage,
  sessionIndexOnEnd,
  sessionIndexSetPinned,
  sessionIndexSetKind,
  sessionIndexSetTitle,
  sessionIndexAddTokens,
  sessionIndexDelete,
  sessionIndexList,
  sessionIndexGet,
  sessionIndexCount,
  sessionIndexSearch,
  sessionIndexStats,
  sessionIndexUsage,
  sessionIndexBulkUpsert,
  sessionIndexReconcile,
  type SessionIndexBulkEntry,
} from "./src/session-index.js";
import {
  type PromptConfig,
  type AgentRoleHint,
  STANDARD_BOOTSTRAP_FILES,
  TOGGLEABLE_BOOTSTRAP_FILES,
  getPromptConfigCached,
  readPromptConfig,
  writePromptConfig,
  enforceCustomModeOnDisk,
  getDefaultConfig,
  DEFAULT_CONFIGS,
  getEnabledCustomFiles,
  isBootstrapFileEnabled,
  FORCE_DISABLED_FILES,
  getDefaultHintedSkills,
  getDefaultForceLoadedSkills,
} from "./src/prompt-config.js";
import {
  resolveRoleHint,
  resolveSkillsRoleHint,
  resolveAgentWorkspaceDir,
} from "./src/role-resolvers.js";
import { registerAgentTools } from "./src/register-agent-tools.js";
import { registerWorkspaceRpcs } from "./src/rpc/workspace.js";
import { registerJobRpcs } from "./src/rpc/job.js";
import { installPromptBuilderHook } from "./src/hooks/prompt-builder.js";
import { registerAgentManagementRpcs } from "./src/rpc/agent-management.js";
import { installVoiceTunnelAndRpcs } from "./src/rpc/voice.js";
import { registerOnboardRpcs } from "./src/rpc/onboard.js";
import { registerChatRpcs } from "./src/rpc/chat.js";
import { getVoiceModelOverride } from "./src/voice-sessions.js";

// Tool factories that index.ts still references directly (the bulk
// registration block moved to register-agent-tools.ts).
import { setupOperatorChannel } from "./src/setup-operator-channel.js";
import { registerFlowRuntimeGateway } from "./src/flowRuntimeGateway.js";
import { registerFlowTriggerGateway } from "./src/flowTriggerRuntime.js";
import { bindEventBus as bindEventBusV4 } from "./src/runtime-v4/eventBus.js";
import {
  getRuntimeCapabilities as getRuntimeCapabilitiesV4,
  listFeatureStatuses as listFeatureStatusesV4,
} from "./src/runtime-v4/capabilities.js";
import { registerWebhookVerbs } from "./src/webhooks/webhookVerbs.js";
import { registerWebhookIngressRoute } from "./src/webhooks/webhookIngress.js";
import {
  startDispatcher as startDispatcherV4,
  autoTouchForSession as autoTouchForSessionV4,
} from "./src/runtime-v4/dispatcher.js";
import { registerCoreVerbs as registerCoreVerbsV4 } from "./src/runtime-v4/verbs.js";
import { registerAskVerbs as registerAskVerbsV4 } from "./src/runtime-v4/asks.js";
import { registerAskHumanVerbs as registerAskHumanVerbsV4 } from "./src/runtime-v4/askHuman.js";
import { registerContactsVerbs as registerContactsVerbsV4 } from "./src/runtime-v4/contactsVerbs.js";
import { registerContactsGateway as registerContactsGatewayV4 } from "./src/runtime-v4/contactsGateway.js";
import {
  createContactsManageTool as createContactsManageToolV4,
  createContactListsManageTool as createContactListsManageToolV4,
} from "./src/runtime-v4/contactsAgentTools.js";
import {
  createFlowRunsStartTool as createFlowRunsStartToolV4,
  createFlowRunsGetTool as createFlowRunsGetToolV4,
  createFlowRunsListTool as createFlowRunsListToolV4,
  createFlowRunsEventsTool as createFlowRunsEventsToolV4,
  createFlowRunsTreeTool as createFlowRunsTreeToolV4,
} from "./src/runtime-v4/flowRunsTool.js";
import { createFlowBuildTool as createFlowBuildToolV4 } from "./src/runtime-v4/flowBuildTool.js";
import { ensureMediatorAgent } from "./src/runtime-v4/mediatorAgent.js";
import {
  createCompleteAskTool as createCompleteAskToolV4,
  createFailAskTool as createFailAskToolV4,
  createTouchAskTool as createTouchAskToolV4,
  createExtendAskTool as createExtendAskToolV4,
} from "./src/runtime-v4/mediatorTools.js";
import { registerFlowProviderGateway } from "./src/flowProviderRuntime.js";
import { startFlowCronScheduler } from "./src/flowCronScheduler.js";
import {
  ensureGatewayWarmup,
  getGatewayWarmupState,
} from "./src/gateway-warmup.js";
import { resolveWorkspaceIdForLocalPathSync } from "./src/coordination-context.js";
import { serveFileHttpHandler } from "./src/tools/serve-file.js";
import { recordPluginTool } from "./src/tool-registry.js";
import { recordToolFailure, detectToolFailure, TOOL_FAILURE_INLINE_HINT, TOOL_SUCCESS_AFTER_FAILURE_HINT, consumeSuccessHint } from "./src/turn-failures.js";
import { recordToolCallOutcome } from "./src/tool-not-found-tracker.js";
import { handleFlowdownLint } from "./src/tools/flowdown-lint.js";
import { handleFlowdownCheckCapabilities } from "./src/tools/flowdown-check-capabilities.js";
import { listFlows as flowListFlows } from "./src/flowList.js";
import {
  getRun as flowGetRun,
  getRunTree as flowGetRunTree,
  listEvents as flowListEvents,
  listRuns as flowListRuns,
  countRuns as flowCountRuns,
} from "./src/flowRegistry.js";
import { stopArtifactRun } from "./src/flowArtifactRunner.js";
import { loadToolConfigCache } from "./src/agent-tool-config.js";
import { loadAgentOwnershipCache } from "./src/agent-ownership.js";
import { loadSecretStoreCache } from "./src/dynamic-tools/secret-store.js";
import { registerAllOnBoot as registerDynamicToolsOnBoot } from "./src/dynamic-tools/registrar.js";
import {
  setStateDir,
  listSessionKeys,
  loadSessionStore,
  resolveSessionFile,
  readTranscript,
  readSystemPrompt,
  analyseTranscriptTokens,
  estimateTokens,
  parseAgentIdFromKey,
  findDeletedTranscriptById,
} from "./src/tools/debug-utils.js";
import { startAuthHealthCheck } from "./src/auth-health.js";
import { startPassthroughReaper } from "./src/passthrough-reaper.js";
import { ensureAuthProfileSymlinks } from "./src/auth-profiles-link.js";
import {
  workspaceList,
  workspaceGet,
  ensureDefaultWorkspace,
  ensureAgentWorkspaces,
  workspaceAutoPinMain,
  migrateJobsToDefaultWorkspace,
} from "./src/tools/workspace-manager.js";
import {
  resolveFlow as flowResolverResolve,
  invalidateWorkspaceIndex as flowResolverInvalidate,
} from "../flowdown/lib/resolver.js";
import { jobsHttpHandler } from "./src/http-handler.js";
import { handleWorkspaceOAuthCallback } from "./src/tools/workspace-sync.js";
import { ensureToolsDenied, registerToolDenyHook } from "./src/tool-deny.js";
import { registerCoordinatorSpawnGuard } from "./src/coordinator-spawn-guard.js";
import { registerSpawnNoopGuard } from "./src/spawn-noop-guard.js";
import { getBuildInfo } from "./src/build-info.js";
import {
  foldStatus,
  foldHealth,
  foldAttach,
  foldDetach,
  foldGetProject,
  foldGetStats,
  foldReindex,
  foldSearch,
  foldListMemories,
  foldListProjects,
} from "./src/tools/fold-manager.js";
import { ensureOrchestrationSkills } from "./src/skills-sync.js";
import { saveAssistantImages, detectAssistantImages, type SavedAssistantImage } from "./src/assistant-images.js";
import { ensureCoreAgents } from "./src/agent-provision.js";
import { initUpdates, consumeUpdatesForAgent, hasPendingUpdates } from "./src/updates.js";
import { checkUpdateGate, readUpdateStatus, clearUpdateGate } from "./src/update-gate.js";
import { createBrandingHttpHandler, registerSiteSettingsRpc } from "./src/site-settings.js";
import { initializePluginEvents, getReindexSchedulerStats } from "./src/events/init.js";
import { emitAgentsUpdated, emitSessionIndexUpdated, emitWorkspaceFilesUpdated } from "./src/events/publishers.js";
import { getSearchIndexerStatus, querySearchIndex, triggerSearchIndexerFullReindex } from "./src/events/search-indexer.js";
import type { SearchQueryParams } from "./src/events/search-indexer.js";
import { getLatestDomainEventSeq, listDomainEventsSince } from "./src/events/store.js";
import type { DomainEventType } from "./src/events/types.js";
import {
  listWorkspaceDirectory,
  initLocalWorkspace,
  mkdirWorkspace,
  deleteWorkspacePath,
  renameWorkspacePath,
  moveWorkspacePath,
  copyWorkspacePath,
  crossMoveWorkspacePath,
  readWorkspaceFileForDownload,
  searchWorkspace,
  writeWorkspaceFileFromBase64,
  getWorkspaceProtection,
  isProtectedPath,
} from "./src/workspace.js";

const teamOrchestration = {
  id: "team-orchestration",
  name: "Job Orchestration",
  description: "First-class job coordination with task lists, runs, and messaging",
  version: "0.1.0",
  configSchema: emptyPluginConfigSchema(),

  register(api: OpenClawPluginApi) {
    const buildInfo = getBuildInfo();
    api.logger.info(`[plugin] build: ${buildInfo.commit} @ ${buildInfo.builtAt}`);
    const stateDir = api.runtime.state.resolveStateDir();
    setStateDir(stateDir);

    // ── Event loop lag monitor (singleton via globalThis) ─────────────
    // Plugin register() is called multiple times (hooks vs gateway methods
    // vs each agent context). Guard with globalThis so only one runs.
    if (!(globalThis as any).__elMonitor) {
      (globalThis as any).__elMonitor = true;
      const EL_CHECK_MS = 200;
      let elLastCheck = Date.now();
      const elInterval = setInterval(() => {
        const now = Date.now();
        const lag = now - elLastCheck - EL_CHECK_MS;
        elLastCheck = now;
        if (lag > 200) {
          api.logger.warn(`[event-loop] blocked for ${lag}ms (check interval: ${EL_CHECK_MS}ms)`);
        }
      }, EL_CHECK_MS);
      elInterval.unref();
    }

    initializePluginEvents(api);

    // ── Anthropic model catalogue (plugin-authoritative) ──────────────
    // Hide the bundled OpenClaw Anthropic rows we don't want in the picker
    // and inject a curated list with fresh metadata (1M context on 4.6,
    // 4.7 as soon as Anthropic ships it). See src/anthropic-catalog.ts
    // for the allowlist. Guarded so double-evaluation doesn't double-register.
    if (!(globalThis as any).__anthropicProviderRegistered) {
      (globalThis as any).__anthropicProviderRegistered = true;
      // Resolve stateDir once -- the hook context doesn't always carry it,
      // and the cache path is stable per install.
      const resolveStateDir = (): string => {
        const home = process.env.HOME || process.env.USERPROFILE || "";
        return nodePath.join(home, ".openclaw");
      };
      api.logger.info(`[anthropic-catalog] registering provider hook`);
      (api as any).registerProvider({
        id: "anthropic",
        label: "Anthropic (curated)",
        augmentModelCatalog: async () => {
          api.logger.info(`[anthropic-catalog] augmentModelCatalog called`);
          try {
            const out = await getCuratedAnthropicCatalog(resolveStateDir());
            api.logger.info(
              `[anthropic-catalog] returning ${out.length} curated entries`,
            );
            return out;
          } catch (err) {
            api.logger.warn(
              `[anthropic-catalog] augment failed: ${String(err)}`,
            );
            return [];
          }
        },
        suppressBuiltInModel: (ctx: { provider: string; modelId: string }) => {
          if (ctx.provider !== "anthropic") return undefined;
          const suppress = shouldSuppressAnthropicModel(ctx.modelId);
          if (suppress) {
            api.logger.info(
              `[anthropic-catalog] suppress ${ctx.provider}/${ctx.modelId}`,
            );
          }
          return suppress ? { suppress: true } : undefined;
        },
      });
    }

    // Ensure denied tools are in the config (persisted) and register runtime guard
    ensureToolsDenied(api.logger).catch(() => {});
    registerToolDenyHook(api);
    registerCoordinatorSpawnGuard(api);
    registerSpawnNoopGuard(api);

    // Ensure orchestration skills are deployed and enabled
    ensureOrchestrationSkills(api.logger).catch(() => {});

    // ── Boot-time enforcement: every active agent's prompt-config.json must
    // have basePrompt.mode = "custom" (or "none" for passthrough). The plugin
    // hook owns the system prompt; OpenClaw's built-in base prompt is bypassed
    // wholesale via custom mode. Guarded by globalThis so it runs once per boot.
    if (!(globalThis as any).__promptModeEnforced) {
      (globalThis as any).__promptModeEnforced = true;
      const agents = (api.config?.agents?.list ?? []) as Array<{ id: string; workspace?: string }>;
      const targets = agents
        .filter((a) => typeof a.workspace === "string" && a.workspace.length > 0)
        .map((a) => ({ id: a.id, workspace: a.workspace as string }));
      enforceCustomModeOnDisk(targets)
        .then((rewritten) => {
          if (rewritten.length === 0) {
            api.logger.info(`[prompt-mode] all ${targets.length} agent configs already use custom mode`);
          } else {
            api.logger.info(`[prompt-mode] coerced ${rewritten.length} agent config(s) to custom: ${rewritten.join(", ")}`);
          }
        })
        .catch((err) => api.logger.warn(`[prompt-mode] enforcement failed: ${err instanceof Error ? err.message : String(err)}`));
    }

    // Gate: RPCs that depend on agent profiles await this promise.
    // The register function can fire multiple times in the OpenClaw harness
    // (same pattern already guarded by __elMonitor / __anthropicProviderRegistered
    // / __promptModeEnforced above). If we run the profile-hydration IIFE
    // on each register call the per-invocation logs fire N times and, worse,
    // concurrent ensureAgentWorkspaces calls race and create duplicate
    // workspace rows per agent. A module-level gate serialises all register
    // callers onto the same single-fire promise.
    type StartupGate = { ran: boolean; profilesReady: Promise<void>; resolve: () => void };
    const g = globalThis as unknown as { __aaStartupGate?: StartupGate };
    if (!g.__aaStartupGate) {
      let resolve!: () => void;
      const profilesReady = new Promise<void>((r) => { resolve = r; });
      g.__aaStartupGate = { ran: false, profilesReady, resolve };
    }
    const resolveProfilesReady = g.__aaStartupGate.resolve;
    const profilesReady = g.__aaStartupGate.profilesReady;
    const alreadyRan = g.__aaStartupGate.ran;
    g.__aaStartupGate.ran = true;
    if (alreadyRan) {
      api.logger.info("[startup] plugin re-registered; skipping profile hydration + core-agent provisioning (one-shot gate)");
    }

    // ── Agent profile hydration (independent -- no config writes) ───────
    // Disk (profile.json) is the single source of truth. Builtins and
    // config-only agents are seeded on first run, then loaded from disk.
    if (!alreadyRan) (async () => {
      try {
        const { loadPersistedProfiles, persistAgentProfile } = await import("./src/tools/debug-utils.js");
        const { getAgentProfile, BUILTIN_PROFILES } = await import("./src/agent-registry.js");

        const raw = await fs.readFile(nodePath.join(process.env.HOME || require("os").homedir(), ".openclaw", "openclaw.json"), "utf-8");
        const config = JSON.parse(raw);

        // Legacy preloadSkills from plugin-state.json (used for seeding only)
        const profileStateDir = api.runtime.state.resolveStateDir();
        const pluginStatePath = nodePath.join(profileStateDir, "plugin-state.json");
        let pluginState: Record<string, unknown> = {};
        try { pluginState = JSON.parse(await fs.readFile(pluginStatePath, "utf-8")); } catch { /* first run */ }
        const preloadMap: Record<string, string[]> = (pluginState?.preloadSkills ?? {}) as Record<string, string[]>;

        // 1. Load existing profiles from disk
        const persistedProfiles = await loadPersistedProfiles();
        const persistedIds = new Set(persistedProfiles.map((p: any) => p.agentId));

        // 2. Seed builtins that have no profile.json yet
        let seeded = 0;
        for (const builtin of BUILTIN_PROFILES) {
          if (persistedIds.has(builtin.agentId)) continue;
          const profile = { ...builtin, preloadSkills: preloadMap[builtin.agentId] ?? builtin.preloadSkills ?? [] };
          await persistAgentProfile(profile);
          persistedProfiles.push(profile);
          persistedIds.add(builtin.agentId);
          seeded++;
        }

        // 3. Seed config-only agents that have no profile.json yet
        const configAgents = config?.agents?.list ?? [];
        for (const entry of configAgents) {
          if (!entry?.id || persistedIds.has(entry.id)) continue;
          const domainSkill = (entry.skills ?? []).find((s: string) => s.startsWith("job-worker-"));
          const domain = domainSkill ? domainSkill.replace("job-worker-", "") : "general";
          const profile = {
            agentId: entry.id, name: entry.name || entry.id, domain,
            role: "worker" as const, capabilities: [`${domain}-specialist`],
            strengths: `Specialist in ${domain} tasks.`, antiPatterns: [] as string[],
            preloadSkills: preloadMap[entry.id] ?? [],
          };
          await persistAgentProfile(profile);
          persistedProfiles.push(profile);
          persistedIds.add(entry.id);
          seeded++;
        }

        if (seeded > 0) api.logger.info(`[startup] seeded ${seeded} agent profile(s) to disk`);

        // 4. Register all profiles in memory
        for (const profile of persistedProfiles) registerAgent(profile as any);
        api.logger.info(`[startup] loaded ${persistedProfiles.length} agent profile(s) from disk`);

        // Apply model overrides from openclaw.json (runtime only, not persisted)
        for (const entry of configAgents) {
          if (!entry?.id) continue;
          const modelPrimary = entry.model?.primary;
          if (modelPrimary) {
            const existing = getAgentProfile(entry.id);
            if (existing && existing.model !== modelPrimary) registerAgent({ ...existing, model: modelPrimary });
          }
        }
      } catch (err) {
        api.logger.warn(`[startup] profile hydration failed: ${err}`);
      } finally {
        resolveProfilesReady!();
      }
    })();

    // Ensure core agents are provisioned (coordinator + planners),
    // then register their workspaces as named workspaces in the DB.
    // Same single-fire gate: see __aaStartupGate above. Concurrent
    // ensureCoreAgents + ensureAgentWorkspaces calls race and produce
    // duplicate workspace rows per agent; the gate prevents that.
    if (!alreadyRan) ensureCoreAgents(api.logger)
      .then(async () => {
        try {
          const raw = await fs.readFile(nodePath.join(process.env.HOME || require("os").homedir(), ".openclaw", "openclaw.json"), "utf-8");
          const config = JSON.parse(raw);
          const agents: Array<{ id: string; name: string; workspace: string; agentDir?: string }> = [];
          for (const entry of config?.agents?.list ?? []) {
            if (entry?.id && entry?.workspace) {
              agents.push({ id: entry.id, name: entry.name || entry.id, workspace: entry.workspace, agentDir: entry.agentDir });
            }
          }

          // Migrate: clean pluginData from openclaw.json if present
          const pluginStatePath = nodePath.join(stateDir, "plugin-state.json");
          let pluginState: Record<string, unknown> = {};
          try { pluginState = JSON.parse(await fs.readFile(pluginStatePath, "utf-8")); } catch { /* */ }
          const preloadMap: Record<string, string[]> = (pluginState?.preloadSkills ?? {}) as Record<string, string[]>;
          if (config?.pluginData) {
            const legacyMap: Record<string, string[]> = config.pluginData?.preloadSkills ?? {};
            if (Object.keys(legacyMap).length > 0) {
              const merged = { ...preloadMap, ...legacyMap };
              pluginState.preloadSkills = merged;
              await fs.writeFile(pluginStatePath, JSON.stringify(pluginState, null, 2) + "\n", "utf-8");
              loadPreloadSkillsFromConfig(Object.entries(merged).map(([id, skills]) => ({ id, preloadSkills: skills })));
            }
            delete config.pluginData;
            const configPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
            await fs.writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
            api.logger.info("[startup] removed pluginData from openclaw.json");
          }
          if (agents.length > 0) {
            const result = await ensureAgentWorkspaces(agents);
            if (result.registered > 0) api.logger.info(`[workspace] registered ${result.registered} agent workspace(s)`);
            if (result.cleanedUp > 0) api.logger.info(`[workspace] cleaned up ${result.cleanedUp} duplicate agent workspace row(s)`);
            const mainEntry = (config?.agents?.list ?? []).find((a: any) => a.default);
            if (mainEntry?.id) await workspaceAutoPinMain(mainEntry.id);

            // Auto-attach Fold to every agent workspace's `fold/` subdir if it
            // isn't already attached. Best-effort; never blocks startup. Skips
            // silently when Fold is not configured (no FOLD_URL).
            try {
              const { ensureFoldAttachedForAgentWorkspaces } = await import("./src/tools/fold-manager.js");
              const fa = await ensureFoldAttachedForAgentWorkspaces(api.logger);
              if (fa.attached > 0) api.logger.info(`[workspace] auto-attached Fold to ${fa.attached} agent workspace(s)`);
              if (fa.failed > 0) api.logger.warn(`[workspace] Fold auto-attach failed for ${fa.failed} workspace(s)`);
            } catch (err) {
              api.logger.warn(`[workspace] Fold auto-attach pass failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }

          const allAgentIds = (config?.agents?.list ?? []).filter((a: any) => a.id).map((a: any) => a.id as string);
          await initUpdates(allAgentIds, api.logger);
        } catch (err) {
          api.logger.warn(`[workspace] agent workspace registration failed: ${err}`);
        }
      })
      .catch(() => {});

    // Bootstrap: ensure default workspace exists and migrate legacy job dirs
    ensureDefaultWorkspace()
      .then(() => migrateJobsToDefaultWorkspace())
      .catch((err: unknown) => console.error("[workspace] startup migration failed:", err));

    // Ensure all agent auth-profiles.json files symlink to the canonical file.
    ensureAuthProfileSymlinks(api.logger);

    // Proactive OAuth token health monitor.
    startAuthHealthCheck(api.logger);

    // Clean up stale passthrough sessions (12h retention, hourly sweep).
    startPassthroughReaper(api.logger);

    // ── Onboarding status cache ─────────────────────────────────────────
    // Check once at startup, cache the result. The onboarding.status RPC
    // re-reads the state file when the cached value is false so completion
    // mid-pod-life is observed without a gateway restart.
    // Two signals: workspace-state.json has setupCompletedAt, OR
    // BOOTSTRAP.md doesn't exist (legacy installs that completed before
    // the marker was introduced).
    {
      const fsSync = require("fs");
      const wsDir = nodePath.join(os.homedir(), ".openclaw", "workspaces", "main");
      const statePath = nodePath.join(wsDir, ".openclaw", "workspace-state.json");
      const bootstrapPath = nodePath.join(wsDir, "BOOTSTRAP.md");
      let done = false;
      try {
        const raw = fsSync.readFileSync(statePath, "utf-8");
        done = raw.includes('"setupCompletedAt"');
      } catch { /* no state file */ }
      if (!done) {
        try { fsSync.accessSync(bootstrapPath); } catch { done = true; }
      }
      (globalThis as any).__onboardingDone = done;
    }

    // ── Update gate (boot-time, once per gateway process) ────────────────
    // Reads update-db.json next to main's workspace-state.json, compares to
    // the current plugin version, and drops UPDATE.md into main's workspace
    // if the version moved forward. Cleared permanently via site_admin
    // (clear_update) or the update.clear RPC. Escape hatch:
    // OPENCLAW_UPDATE_GATE=off|skip|disabled.
    //
    // Skipped if onboarding hasn't completed (fresh installs seed update-db
    // at the current version instead, so onboarding doesn't co-trigger).
    // Guarded by globalThis for OpenClaw's double plugin evaluation.
    if (!(globalThis as any).__updateGateChecked) {
      (globalThis as any).__updateGateChecked = true;
      const mainEntry = (((api as any).config?.agents?.list ?? []) as Array<{ default?: boolean; workspace?: string }>)
        .find((a) => a?.default);
      const mainWs = (typeof mainEntry?.workspace === "string" && mainEntry.workspace.length > 0)
        ? mainEntry.workspace
        : nodePath.join(os.homedir(), ".openclaw", "workspaces", "main");
      const currentVersion = getBuildInfo().version;
      if (!(globalThis as any).__onboardingDone) {
        api.logger.info(`[update-gate] onboarding not complete -- skipping gate check`);
      } else {
        void checkUpdateGate({ mainWorkspace: mainWs, currentVersion, logger: api.logger })
          .catch((err) => api.logger.warn(`[update-gate] check failed: ${err instanceof Error ? err.message : String(err)}`));
      }
      (globalThis as any).__updateGateMainWorkspace = mainWs;
      (globalThis as any).__updateGateCurrentVersion = currentVersion;
    }

    // ── Jiti warm-up + readiness gate ───────────────────────────────────
    // Warm-up always runs in the background and drives an explicit state file.
    // Health checks stay fast because they read the state, but readiness only
    // flips once the model-catalog compile path has completed successfully.
    void ensureGatewayWarmup(api);

    // Suppress base prompt sections handled by skills or channel injection.
    // Set at plugin init so it's available when buildAgentSystemPrompt runs
    // (which happens before the before_prompt_build hook).
    (globalThis as any).__promptSuppressSections = new Set(["replyTags", "messaging", "heartbeats"]);

    // Guard: the plugin module may be loaded multiple times (OpenClaw calls
    // loadOpenClawPlugins from 4 callsites). Only register the orchestration
    // service once to avoid duplicate polling timers and race conditions.
    const gOrch = globalThis as Record<string, unknown>;
    if (!gOrch.__teamOrchestrationServiceRegistered) {
      gOrch.__teamOrchestrationServiceRegistered = true;
      api.registerService(
        createOrchestrationService({
          subagentRun: (params) => api.runtime.subagent.run(params),
        }),
      );
    }

    // --- Wrap api.registerTool so every plugin tool definition lands in
    // the tool-registry (used by tools_search and context_search "tool"
    // source). The wrapper invokes the factory with a stub ctx to extract
    // name/description/parameters; if the factory needs real ctx and throws,
    // we silently skip registry insertion (the tool still registers normally).
    {
      const origRegisterTool = (api as any).registerTool.bind(api);
      const stubCtx: any = { agentId: "__registry_probe__", sessionKey: "", workspaceDir: "" };
      (api as any).registerTool = (factory: any, ...rest: any[]) => {
        try {
          const def = typeof factory === "function" ? factory(stubCtx) : factory;
          if (def && typeof def === "object") recordPluginTool(def);
        } catch { /* factory needs real ctx -- skip registry capture */ }
        return origRegisterTool(factory, ...rest);
      };
    }

    // Bulk agent-tool registrations live in register-agent-tools.ts. The wrap
    // installed above is captured by api.registerTool, so it still fires for
    // every factory registered inside this call.
    registerAgentTools(api);

    // --- /trace hidden command ---
    // Creates the debugger agent on demand and tells the user how to use it.
    // Note: "debug" is a reserved OpenClaw built-in command, so we use "trace".
    api.registerCommand({
      name: "trace",
      description: "Launch the session debugger agent for inspecting job execution and token usage.",
      acceptsArgs: true,
      requireAuth: true,
      handler: async (ctx: any) => {
        // Ensure the debugger agent exists
        const configPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
        let config: any;
        try {
          config = JSON.parse(await fs.readFile(configPath, "utf-8"));
        } catch {
          return { text: "Could not read openclaw.json. Is the gateway running?" };
        }

        const existing = (config?.agents?.list ?? []).find((a: any) => a.id === "debugger");
        if (!existing) {
          // Provision the debugger agent on first use
          try {
            const { ensureDebuggerAgent } = await import("./src/agent-provision.js");
            await ensureDebuggerAgent(api.logger);
          } catch (err: any) {
            return { text: `Failed to provision debugger agent: ${err.message}` };
          }
        }

        const jobHint = ctx.args?.trim()
          ? `\n\nStart with: debug_job_trace(jobId: "${ctx.args.trim()}")`
          : "";

        return {
          text: `🔍 **Debug Agent Ready**\n\nStart a chat with the **debugger** agent to inspect sessions, trace job execution, and analyse token usage.\n\nAvailable tools (on all agents):\n- \`debug_session_list\` -- find sessions by agent, label, or recency\n- \`debug_session_read\` -- read full transcripts with system prompts and token breakdown\n- \`debug_job_trace\` -- trace a complete job across all agent sessions${jobHint}`,
        };
      },
    });

    api.registerHttpRoute({
      path: "/__jobs__",
      handler: jobsHttpHandler,
      auth: "plugin",
      match: "prefix",
    });
    api.registerHttpRoute({
      path: "/__files__",
      handler: serveFileHttpHandler,
      auth: "plugin",
      match: "prefix",
    });
    api.registerHttpRoute({
      path: "/__branding__",
      handler: createBrandingHttpHandler(stateDir),
      auth: "plugin",
      match: "prefix",
    });

    // Agent avatar HTTP route. The gateway's `agents.list` RPC used to
    // embed each agent's avatar.webp as an inline base64 data URL, which
    // broke the connection for tenants with many agents (see G1 fork patch
    // in openclaw/src/gateway/session-utils.ts). agents.list now returns a
    // URL pointing at this route instead, and the UI lazy-loads each
    // avatar on demand via a normal <img> fetch.
    const agentAvatarHttpHandler = async (req: any, res: any) => {
      try {
        const parsedUrl = new URL(req.url ?? "/", "http://localhost");
        // Path shape: /__avatars__/<agentId>
        const match = parsedUrl.pathname.match(/^\/__avatars__\/([^/]+)\/?$/);
        if (!match) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("not found");
          return;
        }
        const agentId = decodeURIComponent(match[1] ?? "");
        if (!agentId) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("bad agent id");
          return;
        }
        // Resolve workspace dir and join with the configured avatar filename
        // from openclaw.json. Default to 'avatar.webp' if not specified.
        const configPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
        let avatarFilename = "avatar.webp";
        let workspaceDir: string | undefined;
        try {
          const config = JSON.parse(await fs.readFile(configPath, "utf-8"));
          const agent = (config?.agents?.list ?? []).find(
            (a: any) => a?.id === agentId || (a?.default && agentId === "main"),
          );
          if (agent?.workspace) workspaceDir = agent.workspace;
          const configured =
            typeof agent?.identity?.avatar === "string" ? agent.identity.avatar.trim() : "";
          if (configured) avatarFilename = configured;
        } catch { /* fall through to default */ }
        if (!workspaceDir) {
          workspaceDir = nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
        }
        // Guard against path traversal: the resolved avatar path must be
        // inside the workspace directory.
        let avatarPath = nodePath.resolve(workspaceDir, avatarFilename);
        const workspaceRoot = nodePath.resolve(workspaceDir);
        if (!avatarPath.startsWith(workspaceRoot + nodePath.sep) && avatarPath !== workspaceRoot) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("invalid avatar path");
          return;
        }
        let data: Buffer;
        try {
          data = await fs.readFile(avatarPath);
        } catch {
          const fallbackPath = nodePath.resolve(workspaceDir, "avatar.webp");
          if (fallbackPath !== avatarPath) {
            try {
              data = await fs.readFile(fallbackPath);
              avatarPath = fallbackPath;
            } catch {
              res.writeHead(404, { "Content-Type": "text/plain" });
              res.end("avatar not found");
              return;
            }
          } else {
            res.writeHead(404, { "Content-Type": "text/plain" });
            res.end("avatar not found");
            return;
          }
        }
        // Guess a content type from the extension. WebP is the default.
        const ext = nodePath.extname(avatarPath).toLowerCase();
        const contentType =
          ext === ".webp"
            ? "image/webp"
            : ext === ".png"
              ? "image/png"
              : ext === ".jpg" || ext === ".jpeg"
                ? "image/jpeg"
                : ext === ".gif"
                  ? "image/gif"
                  : ext === ".svg"
                    ? "image/svg+xml"
                    : "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": data.length,
          "Cache-Control": "public, max-age=300",
        });
        res.end(data);
      } catch (err) {
        api.logger.warn(
          `[__avatars__] handler error: ${err instanceof Error ? err.message : String(err)}`,
        );
        try {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end("server error");
        } catch { /* ignore */ }
      }
    };
    api.registerHttpRoute({
      path: "/__avatars__",
      handler: agentAvatarHttpHandler,
      auth: "plugin",
      match: "prefix",
    });

    const oauthCallbackHandler = async (req: any, res: any) => {
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      const result = await handleWorkspaceOAuthCallback({
        code: parsedUrl.searchParams.get("code") ?? undefined,
        error: parsedUrl.searchParams.get("error") ?? undefined,
        state: parsedUrl.searchParams.get("state") ?? undefined,
      });
      res.writeHead(result.statusCode, { "Content-Type": "text/html; charset=utf-8" });
      res.end(result.html);
    };
    api.registerHttpRoute({
      path: "/oauth/callback",
      handler: oauthCallbackHandler,
      auth: "plugin",
    });
    // Backward-compatible alias for older generated callback URLs.
    api.registerHttpRoute({
      path: "/plugin/team-orchestration/oauth/callback",
      handler: oauthCallbackHandler,
      auth: "plugin",
    });

    // -----------------------------------------------------------------------
    // Prompt config: bootstrap file filtering via agent:bootstrap hook
    // -----------------------------------------------------------------------

    api.registerHook(
      "agent:bootstrap",
      async (event: any) => {
        const ctx = event.context;
        if (!ctx?.workspaceDir || !ctx?.agentId) return;

        const config = await getPromptConfigCached(ctx.workspaceDir, resolveRoleHint(ctx.agentId));

        // Filter bootstrap files: remove missing files and apply config toggles
        ctx.bootstrapFiles = (ctx.bootstrapFiles ?? []).filter((f: any) => {
          // Never include files that don't exist on disk
          if (f.missing) return false;
          const name = typeof f.name === "string" ? f.name : "";
          // Force-disabled files are always stripped, regardless of config
          if ((FORCE_DISABLED_FILES as readonly string[]).includes(name)) return false;
          if ((STANDARD_BOOTSTRAP_FILES as readonly string[]).includes(name)) {
            return isBootstrapFileEnabled(config, name);
          }
          return true; // Non-standard files pass through
        });

        // Inject enabled custom files from workspace.
        // Deduplicate by absolute path -- OpenClaw evaluates the plugin twice
        // (hooks context + gateway context), so this hook can fire twice per
        // bootstrap call.  Without dedup the same custom file gets appended
        // on each invocation.
        const existingPaths = new Set(
          (ctx.bootstrapFiles as any[]).map((f: any) => typeof f.path === "string" ? f.path : ""),
        );

        // ROLE.md is not a standard OpenClaw bootstrap file, so we inject it
        // as a custom file when the config has it enabled.
        const customPaths = getEnabledCustomFiles(config);
        if (isBootstrapFileEnabled(config, "ROLE.md")) {
          customPaths.unshift("ROLE.md");
        }

        for (const customPath of customPaths) {
          try {
            const absPath = nodePath.join(ctx.workspaceDir, customPath);
            if (existingPaths.has(absPath)) continue; // Already present
            const content = await fs.readFile(absPath, "utf-8");
            ctx.bootstrapFiles.push({
              name: nodePath.basename(customPath),
              path: absPath,
              content,
              missing: false,
            });
            existingPaths.add(absPath);
          } catch {
            // Skip missing custom files silently
          }
        }
      },
      { name: "team-orchestration.prompt-config.bootstrap", description: "Filter and inject bootstrap files based on per-agent prompt config" },
    );

    // -----------------------------------------------------------------------
    // System prompt capture via llm_input hook
    // -----------------------------------------------------------------------

    // In-memory cache of the last-seen LLM input per agent, keyed by agentId.
    // Persisted to .prompt-capture.json in each agent's workspace so it survives restarts.
    const CAPTURE_FILENAME = ".prompt-capture.json";

    interface CapturedTool {
      name: string;
      description: string;
      schema: unknown;
    }

    interface CapturedLlmInput {
      systemPrompt: string;
      userPrompt: string;
      historyCount: number;
      provider: string;
      model: string;
      imagesCount: number;
      tools: CapturedTool[];
      capturedAt: number;
      /** Actual input token count from the provider's response, filled in by
       *  the `llm_output` hook once usage data is available. Null until the
       *  first response lands; stale captures (still running) will still be
       *  null even though capturedAt is set. Prefer this over UI char-based
       *  estimates when present. */
      inputTokens?: number | null;
      /** Actual output token count from the provider's response. Same
       *  nullability semantics as inputTokens. */
      outputTokens?: number | null;
    }

    /**
     * Reduce a raw Pi SDK tool definition to the three fields the UI needs.
     * Pi tools are class instances with closures and runtime state attached; we
     * only want the name, human description, and JSON parameter schema so the
     * capture file stays small and serialisable.
     */
    function summariseTool(raw: any): CapturedTool | null {
      if (!raw || typeof raw !== "object") return null;
      const name = typeof raw.name === "string" ? raw.name : "";
      if (!name) return null;
      const description = typeof raw.description === "string" ? raw.description : "";
      const schema =
        raw.parameters ??
        raw.inputSchema ??
        raw.input_schema ??
        raw.schema ??
        null;
      return { name, description, schema };
    }

    function summariseTools(raw: unknown): CapturedTool[] {
      if (!Array.isArray(raw)) return [];
      const out: CapturedTool[] = [];
      for (const t of raw) {
        const s = summariseTool(t);
        if (s) out.push(s);
      }
      return out;
    }

    // Use globalThis to share the cache across plugin evaluations -- OpenClaw
    // evaluates the plugin function separately for hooks (agent runner) and
    // gateway methods (server context), creating separate closures.  Without a
    // shared reference the llm_input hook writes to one Map while the RPC
    // handler reads from another.
    const _g = globalThis as any;
    if (!_g.__llmInputCache) _g.__llmInputCache = new Map<string, CapturedLlmInput>();
    const llmInputCache: Map<string, CapturedLlmInput> = _g.__llmInputCache;

    /** Read persisted capture from disk into the in-memory cache. */
    async function loadCaptureFromDisk(agentId: string): Promise<CapturedLlmInput | null> {
      try {
        const workspaceDir = await resolveAgentWorkspaceDir(agentId);
        const raw = await fs.readFile(nodePath.join(workspaceDir, CAPTURE_FILENAME), "utf-8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.systemPrompt === "string" && typeof parsed.capturedAt === "number") {
          // Normalise legacy captures that only had systemPrompt
          const full: CapturedLlmInput = {
            systemPrompt: parsed.systemPrompt,
            userPrompt: parsed.userPrompt ?? "",
            historyCount: parsed.historyCount ?? 0,
            provider: parsed.provider ?? "",
            model: parsed.model ?? "",
            imagesCount: parsed.imagesCount ?? 0,
            tools: Array.isArray(parsed.tools) ? parsed.tools : [],
            capturedAt: parsed.capturedAt,
            inputTokens: typeof parsed.inputTokens === "number" ? parsed.inputTokens : null,
            outputTokens: typeof parsed.outputTokens === "number" ? parsed.outputTokens : null,
          };
          llmInputCache.set(agentId, full);
          return full;
        }
      } catch { /* missing or invalid */ }
      return null;
    }

    /** Persist capture to disk (fire-and-forget, errors logged). */
    function saveCapturedToDisk(agentId: string, data: CapturedLlmInput) {
      resolveAgentWorkspaceDir(agentId).then((workspaceDir) => {
        fs.writeFile(
          nodePath.join(workspaceDir, CAPTURE_FILENAME),
          JSON.stringify(data) + "\n",
          "utf-8",
        ).catch((err: unknown) => {
          api.logger.warn(`[prompt-capture] failed to persist for ${agentId}: ${err}`);
        });
      }).catch(() => {});
    }

    // Emit workspace.files.updated when built-in write/edit tools modify workspace files.
    // The plugin's own workspace_write_file emits directly; this covers OpenClaw's native tools.
    const FILE_WRITE_TOOLS = new Set(["write", "edit"]);
    let cachedWorkspaces: Array<{ id: string; localPath: string }> | null = null;
    let cacheTime = 0;
    async function getWorkspaceCache() {
      const now = Date.now();
      if (!cachedWorkspaces || now - cacheTime > 30_000) {
        cachedWorkspaces = (await workspaceList()).map((w: any) => ({ id: w.id, localPath: nodePath.resolve(w.localPath) }));
        cacheTime = now;
      }
      return cachedWorkspaces;
    }

    api.on("after_tool_call", async (event: any, ctx: any) => {
      const tn = event?.toolName;

      // Record tool-call failures into the per-session failure tracker so the
      // next prompt build can remind the agent to save the fix to a skill.
      // detectToolFailure() handles all the heuristics (explicit error flags,
      // non-zero exit codes, shell-style error markers in text output).
      try {
        const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "";
        if (sessionKey && tn) {
          const rawResult = event?.result ?? event?.output ?? event?.toolResult;
          const failureMessage = detectToolFailure({
            isError: event?.isError,
            error: event?.error,
            result: rawResult,
          });
          if (failureMessage) recordToolFailure(sessionKey, tn, failureMessage);
          // Track consecutive "Tool X not found" failures so the next prompt
          // build can break the agent out of a retry loop with a strong
          // warning. Catches the long-tail case where the in-memory promotion
          // store died (gateway restart) AND disk persistence + history
          // self-healing both missed.
          recordToolCallOutcome({
            sessionKey,
            toolName: typeof tn === "string" ? tn : undefined,
            isError: !!event?.isError,
            resultText: typeof rawResult === "string"
              ? rawResult
              : (typeof event?.error === "string" ? event.error : ""),
          });
        }
      } catch { /* never break the hook chain on failure tracking */ }

      if (tn === "write" || tn === "edit" || tn === "apply_diff" || tn === "patch" || (typeof tn === "string" && /write|edit|file/i.test(tn))) {
        api.logger.info(`[after_tool_call] toolName=${tn} params_keys=${Object.keys(event?.params ?? {}).join(",")}`);
      }
      if (!FILE_WRITE_TOOLS.has(tn)) return;
      const filePath = event?.params?.path ?? event?.params?.file_path ?? event?.params?.filePath;
      if (typeof filePath !== "string") { api.logger.info(`[after_tool_call] no path in params for ${tn}`); return; }
      try {
        const resolved = nodePath.resolve(filePath);
        const workspaces = await getWorkspaceCache();
        for (const ws of workspaces) {
          if (resolved.startsWith(ws.localPath + nodePath.sep) || resolved === ws.localPath) {
            api.logger.info(`[after_tool_call] matched workspace=${ws.id} for ${tn} path=${filePath}`);
            const relativePath = nodePath.relative(ws.localPath, resolved).replace(/\\/g, "/");
            emitWorkspaceFilesUpdated(ws.id, {
              action: event.toolName,
              origin: "builtin_tool",
              ...(relativePath && relativePath !== "." ? { path: relativePath } : {}),
            });
            break;
          }
        }
      } catch (err) { api.logger.warn(`[after_tool_call] error: ${err}`); }
    });

    api.on(
      "llm_input",
      async (event: any, ctx: any) => {
        const agentId = ctx?.agentId;
        const systemPrompt = event?.systemPrompt;
        if (!agentId || typeof systemPrompt !== "string") return;
        // Reset token counts to null here -- they'll be filled in by the
        // llm_output hook below when the provider response lands. Stale
        // values from a previous turn would mis-represent the new capture.
        const data: CapturedLlmInput = {
          systemPrompt,
          userPrompt: typeof event.prompt === "string" ? event.prompt : "",
          historyCount: Array.isArray(event.historyMessages) ? event.historyMessages.length : 0,
          provider: typeof event.provider === "string" ? event.provider : "",
          model: typeof event.model === "string" ? event.model : "",
          imagesCount: typeof event.imagesCount === "number" ? event.imagesCount : 0,
          tools: summariseTools(event.tools),
          capturedAt: Date.now(),
          inputTokens: null,
          outputTokens: null,
        };
        llmInputCache.set(agentId, data);
        saveCapturedToDisk(agentId, data);
      },
    );

    // Patch actual token usage onto the most recent capture for this agent.
    // Fires after the provider response lands. OpenClaw forwards usage as
    // `{ input, output, cacheRead, cacheWrite, totalTokens }`. For display
    // purposes we want the FULL input context the LLM processed, which with
    // prompt caching splits into three buckets:
    //   input       = new/uncached input (often tiny when caching hits)
    //   cacheRead   = cached context read from prior turns
    //   cacheWrite  = new context written to the cache this turn
    // Effective input tokens = input + cacheRead + cacheWrite. That's what
    // the LLM actually saw and what maps back to the system prompt + history
    // + user message in size terms (cost differs between buckets).
    api.on(
      "llm_output",
      (event: any, ctx: any) => {
        const agentId = ctx?.agentId;
        if (!agentId) return;
        const usage = event?.usage;
        if (!usage) return;
        const input = typeof usage.input === "number" ? usage.input : 0;
        const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
        const cacheWrite = typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
        const totalInput = input + cacheRead + cacheWrite;
        const output = typeof usage.output === "number" ? usage.output : null;
        if (totalInput === 0 && output == null) return;
        const cached = llmInputCache.get(agentId);
        if (!cached) return;
        const updated: CapturedLlmInput = {
          ...cached,
          inputTokens: totalInput > 0 ? totalInput : cached.inputTokens ?? null,
          outputTokens: output ?? cached.outputTokens ?? null,
        };
        llmInputCache.set(agentId, updated);
        saveCapturedToDisk(agentId, updated);
      },
    );

    // --- Flowdown linting (UI) ---
    api.registerGatewayMethod("flowdown.lint", handleFlowdownLint);
    api.registerGatewayMethod("flowdown.checkCapabilities", handleFlowdownCheckCapabilities);

    // --- Flowdown engine (UI + tools) ---
    registerFlowRuntimeGateway(api);
    registerFlowTriggerGateway(api);
    registerFlowProviderGateway(api);
    startFlowCronScheduler(api);

    // --- Flow Runtime v4 (sidecar; runs alongside v3) ---
    // The v4 stack registers its own flow.runtime.* RPCs, listens for
    // events, and runs the await/ask dispatcher + sweep. v3 is
    // unaffected; v4 is inert unless an artifact calls the new verbs.
    // Order matters: bindEventBus before startDispatcher so internal
    // providers can publish during boot if they need to.
    bindEventBusV4(api);
    registerCoreVerbsV4(api);

    // Capability snapshot: log a single warning per feature that's gated
    // behind missing deployment-time configuration so the operator sees
    // the misconfig once at boot rather than discovering it from a flow
    // failure later. Same data is exposed via `flow.runtime.capabilities`
    // so UI and the LLM compiler can degrade gracefully.
    for (const { name, status } of listFeatureStatusesV4()) {
      if (!status.available) {
        api.logger?.warn?.(
          `[runtime-v4] feature "${name}" is unavailable: ${status.reason ?? "(no reason)"}`,
        );
      }
    }
    api.registerGatewayMethod(
      "flow.runtime.capabilities",
      ({ respond }: { respond: (ok: boolean, payload?: unknown) => void }) => {
        respond(true, { capabilities: getRuntimeCapabilitiesV4() });
      },
    );
    registerAskVerbsV4(api);
    registerAskHumanVerbsV4(api);
    registerContactsVerbsV4(api);
    // UI-facing CRUD methods for the /manage/contacts page (gateway
    // namespace `contacts.*` and `contacts.lists.*`). Mirrors the
    // agent-tool surface so the UI and the LLM stay in lockstep.
    registerContactsGatewayV4(api);
    registerWebhookVerbs(api);
    registerWebhookIngressRoute(api);
    startDispatcherV4(api);
    // Auto-provision the `mediator` system agent. Idempotent — no-ops
    // if the agent already exists in this workspace's config. Fires
    // asynchronously so a slow config write doesn't block plugin boot.
    void ensureMediatorAgent(api).catch((err) =>
      api.logger?.warn?.(`[runtime-v4] mediator agent provisioning failed: ${(err as Error).message}`),
    );

    // Contacts directory mutation tool. The agent runs all CRUD over
    // contacts + their channel rows through this single tool; reads
    // go through rt.contacts.* gateway methods (callable from flows
    // too). Workspace scoping: until multi-workspace tenancy lands,
    // we anchor everything under a stable "default" workspaceId. The
    // schema and CRUD already index on workspaceId, so swapping to a
    // real per-tenant id later is a search-and-replace, not a rewrite.
    api.registerTool((_ctx: any) => createContactsManageToolV4("default"));
    // contact_lists_manage: top-level CRUD for the named directories
    // (main, guest lists, team rosters, etc.) that own contacts. Lives
    // alongside contacts_manage so the LLM can create a list and then
    // populate it in two tool calls.
    api.registerTool((_ctx: any) => createContactListsManageToolV4("default"));

    // Flow run management — exposes flow.runs.start / get as agent
    // tools so an operator can fire a v4 flow from chat and watch it.
    // Without these, an LLM trying to "run my flow" falls back to ad-hoc
    // shell or misuses OpenClaw's `gateway` built-in (which is for
    // process management, not RPC calls).
    api.registerTool((_ctx: any) => createFlowRunsStartToolV4());
    api.registerTool((_ctx: any) => createFlowRunsGetToolV4());
    // Read-side: list / events / tree -- agent-debug surface so the LLM
    // can answer "why did run X fail" without falling back to raw SQLite.
    // Bundled into the `flow-runs` toolset alongside flow_runs_start/get.
    api.registerTool((_ctx: any) => createFlowRunsListToolV4());
    api.registerTool((_ctx: any) => createFlowRunsEventsToolV4());
    api.registerTool((_ctx: any) => createFlowRunsTreeToolV4());
    // flow_build is the v4 build acceptance gate — workers used to hand-roll
    // a WebSocket gateway client to reach flow.build (an anti-pattern lifted
    // into flowdown-compiler-node/SKILL.md the hard way after several worker
    // sessions reinvented it). Exposing it as a plugin tool here means the
    // worker just calls it like flow_runs_start. See flowBuildTool.ts.
    api.registerTool((_ctx: any) => createFlowBuildToolV4());

    // Pattern A mediator tools — complete_ask / fail_ask / touch / extend.
    // The host LLM (the agent that owns the session targeted by ask_human)
    // calls these to wrap up a pending ask. Each tool scope-checks the
    // calling session's sessionKey against the ask's mediatorSessionKey
    // before mutating, so the tools are safe to expose universally.
    // sessionKey is captured at factory time because per-call ctx does
    // not reliably carry session context for plugin tools (same caveat
    // as tools_load above).
    api.registerTool((ctx: any) => createCompleteAskToolV4(ctx?.sessionKey));
    api.registerTool((ctx: any) => createFailAskToolV4(ctx?.sessionKey));
    api.registerTool((ctx: any) => createTouchAskToolV4(ctx?.sessionKey));
    api.registerTool((ctx: any) => createExtendAskToolV4(ctx?.sessionKey));

    // Flow conversation lock — note: the actual muzzle happens in the
    // existing inbound_claim handler in setup-operator-channel.ts.
    // When a flow's artifact calls channel_send, flowRuntimeGateway
    // both acquires the lock AND binds the conversation to our plugin
    // session via createConversationBindingRecord. OpenClaw then fires
    // inbound_claim for every subsequent inbound on that chat (it
    // only fires for plugin-bound conversations) — the handler checks
    // the lock and returns { handled: true } to swallow. The agent
    // never sees the inbound, so it never replies. No outbound
    // intercept is needed.

    api.registerGatewayMethod("flowdown.startRun", async ({ params, respond }: any) => {
      const flowName = typeof params?.flowName === "string" ? params.flowName : "";
      respond(false, {
        error: "flowdown_v1_disabled",
        message: [
          "This system has been disabled. We're now using the new Flowdown v2 compiled-artifact runtime.",
          flowName ? `Requested flow: ${flowName}.` : null,
          "Compile the FLOW.md through a managed Flowdown compile job, then start the accepted artifact with flow.runs.start.",
        ].filter(Boolean).join(" "),
      });
    });
    api.registerGatewayMethod("flowdown.getRun", async ({ params, respond }: any) => {
      const run = flowGetRun(params?.runId);
      if (!run) return respond(false, { error: "not_found" });
      respond(true, { run });
    });
    api.registerGatewayMethod("flowdown.getRunEvents", async ({ params, respond }: any) => {
      const events = flowListEvents({
        runId: params?.runId,
        limit: typeof params?.limit === "number" ? params.limit : undefined,
      });
      respond(true, { events });
    });
    api.registerGatewayMethod("flowdown.getRunTree", async ({ params, respond }: any) => {
      const tree = flowGetRunTree(params?.runId);
      respond(true, tree);
    });
    api.registerGatewayMethod("flowdown.listRuns", async ({ params, respond }: any) => {
      const filter = {
        workspaceId: params?.workspaceId,
        status: params?.status,
      };
      const runs = flowListRuns({
        ...filter,
        limit: typeof params?.limit === "number" ? params.limit : undefined,
        offset: typeof params?.offset === "number" ? params.offset : undefined,
      });
      const total = flowCountRuns(filter);
      respond(true, { runs, total });
    });
    api.registerGatewayMethod("flowdown.respondToWait", async ({ params, respond }: any) => {
      respond(false, {
        error: "flowdown_interpreter_removed",
        message: "Flowdown v1 operator waits were removed. Compiled artifacts must use the Flowdown v2 runtime API.",
      });
    });
    api.registerGatewayMethod("flowdown.cancelRun", async ({ params, respond }: any) => {
      try {
        const run = await stopArtifactRun(params?.runId, params?.reason ?? "cancelled_by_operator");
        respond(true, { cancelled: true, run });
      } catch (e: any) {
        respond(false, { error: "cancel_failed", message: e?.message ?? String(e) });
      }
    });

    // --- Flow definitions (walks workspace flows/ dirs + joins triggers) ---

    api.registerGatewayMethod("flowdown.listFlows", async ({ params, respond }: any) => {
      try {
        const flows = await flowListFlows({
          workspaceId: typeof params?.workspaceId === "string" ? params.workspaceId : undefined,
        });
        respond(true, { flows });
      } catch (e: any) {
        respond(false, { error: "list_flows_failed", message: e?.message ?? String(e) });
      }
    });

    // Resolve a flow name (or workspace-relative path) to a concrete file
    // using the same registry the engine uses at runtime. This is what the
    // visualiser calls when the operator clicks a RUN FLOW chip -- without
    // it the UI was guessing by filesystem convention and breaking for any
    // non-flat layout.
    //
    // Params: { workspaceId: string, name: string }
    // Response on success: { path, name, filename, modifiedAt, workspaceId }
    //   where `path` is workspace-relative (e.g. "flows/handle-new-enquiry.flow.md")
    //   so the UI can pass it straight to openFlowdown / pushFlowdownSubflow.
    api.registerGatewayMethod("flowdown.resolveFlow", async ({ params, respond }: any) => {
      const workspaceId = params?.workspaceId as string | undefined;
      const name = params?.name as string | undefined;
      if (!workspaceId) return respond(false, { error: "missing_workspace_id" });
      if (!name) return respond(false, { error: "missing_name" });
      try {
        const ws = await workspaceGet(workspaceId);
        if (!ws?.localPath) {
          return respond(false, { error: "workspace_not_found", message: `No local path for workspace ${workspaceId}` });
        }
        const entry = flowResolverResolve(name, {
          workspaceLocalPath: ws.localPath,
          workspaceId,
        });
        if (!entry) {
          return respond(false, {
            error: "flow_not_found",
            message: `No flow "${name}" in workspace ${ws.name || workspaceId}. Check that it exists under flows/ and its "# Flow:" header matches.`,
          });
        }
        // Return the path as workspace-relative so the UI can use it with
        // openFlowdown / pushFlowdownSubflow (which take relative paths).
        const abs = entry.path.replace(/\\/g, "/");
        const root = ws.localPath.replace(/\\/g, "/").replace(/\/+$/, "");
        const relative = abs.startsWith(root + "/")
          ? abs.slice(root.length + 1)
          : entry.filename;
        respond(true, {
          workspaceId,
          name: entry.name,
          filename: entry.filename,
          path: relative,
          absolutePath: abs,
          modifiedAt: entry.modifiedAt,
        });
      } catch (e: any) {
        respond(false, { error: "resolve_failed", message: e?.message ?? String(e) });
      }
    });

    // Proxy a provider connection test from the UI (avoids CORS).
    api.registerGatewayMethod("provider.test", async ({ params, respond }: any) => {
      const { url, authKey, body, method: httpMethod } = params ?? {};
      if (!url) return respond(false, { error: "missing_params", message: "url required" });
      try {
        const headers: Record<string, string> = {};
        const isPost = body !== undefined && body !== null;
        if (isPost) headers["Content-Type"] = "application/json";
        if (authKey) headers["Authorization"] = `Bearer ${authKey}`;
        const res = await fetch(url, {
          method: httpMethod ?? (isPost ? "POST" : "GET"),
          headers,
          body: isPost ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(60_000),
        });
        const text = await res.text();
        if (!res.ok) {
          let errMsg = `${res.status} ${res.statusText}`;
          try { const j = JSON.parse(text); errMsg = j.error?.message || j.error || errMsg; } catch {}
          return respond(false, { error: "provider_error", message: errMsg });
        }
        respond(true, { data: JSON.parse(text) });
      } catch (e: any) {
        respond(false, { error: "fetch_failed", message: e?.message ?? String(e) });
      }
    });

    // Drop the flow registry cache for a workspace (e.g. after the LLM
    // writes a new flow file). The resolver already has a 60s TTL so this
    // is only needed for immediate visibility.
    api.registerGatewayMethod("flowdown.invalidateFlowIndex", async ({ params, respond }: any) => {
      const workspaceId = params?.workspaceId as string | undefined;
      if (!workspaceId) return respond(false, { error: "missing_workspace_id" });
      flowResolverInvalidate(workspaceId);
      respond(true, { ok: true });
    });

    // ── Operator channel ────────────────────────────────────────────────
    setupOperatorChannel(api);

    api.registerGatewayMethod("prompt-config.system-prompt", async ({ params, respond }: any) => {
      const agentId = params?.agentId;
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      // Try in-memory first, then fall back to disk
      let cached = llmInputCache.get(agentId);
      if (!cached) cached = await loadCaptureFromDisk(agentId) ?? undefined;
      if (!cached) return respond(true, { agentId, systemPrompt: null, capturedAt: null });
      respond(true, {
        agentId,
        systemPrompt: cached.systemPrompt,
        userPrompt: cached.userPrompt,
        historyCount: cached.historyCount,
        provider: cached.provider,
        model: cached.model,
        imagesCount: cached.imagesCount,
        tools: cached.tools ?? [],
        capturedAt: cached.capturedAt,
        inputTokens: cached.inputTokens ?? null,
        outputTokens: cached.outputTokens ?? null,
      });
    });

    // -----------------------------------------------------------------------
    // Passthrough agent: model override and prompt stripping for provider tests
    // -----------------------------------------------------------------------

    // Map of sessionKey → { provider, model } for pending provider tests.
    // Set by the UI via the test session key convention:
    //   agent:passthrough:test:<provider>/<model>
    const PASSTHROUGH_AGENT_ID = "passthrough";
    const PASSTHROUGH_TEST_PREFIX = `agent:${PASSTHROUGH_AGENT_ID}:test:`;

    api.on("before_model_resolve", (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";

      if (ctx.agentId === PASSTHROUGH_AGENT_ID) {
        // Explicit test override via session key convention
        if (sessionKey.startsWith(PASSTHROUGH_TEST_PREFIX)) {
          const suffix = sessionKey.slice(PASSTHROUGH_TEST_PREFIX.length);
          const slashIdx = suffix.indexOf("/");
          if (slashIdx >= 0) {
            const providerOverride = suffix.slice(0, slashIdx);
            const modelOverride = suffix.slice(slashIdx + 1);
            if (providerOverride && modelOverride) {
              api.logger.info(`passthrough: model override → ${providerOverride}/${modelOverride}`);
              return { providerOverride, modelOverride, disableFailover: true };
            }
          }
        }
      }

      return getVoiceModelOverride(sessionKey);
    });

    // Passthrough session cleanup is handled by the periodic reaper
    // (startPassthroughReaper) -- 12h retention, hourly sweep. The previous
    // agent_end hook was unreliable and left thousands of orphan transcripts.

    // -----------------------------------------------------------------------
    // Session index hooks
    // -----------------------------------------------------------------------

    api.on("session_start", (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
      const sessionId = typeof _event.sessionId === "string" ? _event.sessionId : "";
      if (!sessionKey) return;
      try {
        sessionIndexOnStart({ sessionKey, sessionId, agentId: ctx.agentId });
        emitSessionIndexUpdated(sessionKey, { action: "session_start", agentId: ctx.agentId });
      } catch (err) {
        api.logger.warn(`session-index: session_start failed: ${err}`);
      }
    });

    api.on("session_end", (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
      if (!sessionKey) return;
      try {
        sessionIndexOnEnd({
          sessionKey,
          messageCount: typeof _event.messageCount === "number" ? _event.messageCount : undefined,
          durationMs: typeof _event.durationMs === "number" ? _event.durationMs : undefined,
        });
        emitSessionIndexUpdated(sessionKey, { action: "session_end", agentId: ctx.agentId });
      } catch (err) {
        api.logger.warn(`session-index: session_end failed: ${err}`);
      }
    });

    api.on("before_message_write", (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
      if (!sessionKey) return;
      const msg = _event.message;
      if (!msg) return;
      // Extract text content from the message
      const role = typeof msg.role === "string" ? msg.role : undefined;
      let text = "";
      if (typeof msg.content === "string") {
        text = msg.content;
      } else if (Array.isArray(msg.content)) {
        text = msg.content
          .filter((p: any) => p.type === "text" && typeof p.text === "string")
          .map((p: any) => p.text)
          .join("\n");
      }
      if (!text.trim()) return;
      try {
        sessionIndexOnMessage({ sessionKey, text, role, agentId: ctx.agentId });
        emitSessionIndexUpdated(sessionKey, { action: "message", agentId: ctx.agentId });
      } catch (err) {
        api.logger.warn(`session-index: before_message_write failed: ${err}`);
      }

      // Flow Runtime v4 — outbound auto-touch (SURFACE.md § 7). When
      // the assistant produces a non-empty outbound on a session that
      // owns open pending asks, reset their idle deadlines. This is
      // the outbound counterpart to the inbound auto-touch already in
      // the dispatcher's message_received handler. Without this, an
      // ask whose host is doing all the talking would idle-time-out
      // mid-conversation. Best-effort only; failures are logged but
      // never block the message write.
      if (role === "assistant") {
        try {
          autoTouchForSessionV4(sessionKey);
        } catch (err) {
          api.logger.warn(`[runtime-v4 auto-touch] outbound: ${(err as Error).message}`);
        }
      }
    });

    api.on("llm_output", (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
      if (!sessionKey) return;
      const usage = _event.usage;
      if (!usage) return;
      const input = typeof usage.input === "number" ? usage.input : 0;
      const output = typeof usage.output === "number" ? usage.output : 0;
      if (input === 0 && output === 0) return;
      try {
        sessionIndexAddTokens(sessionKey, input, output);
      } catch (err) {
        api.logger.warn(`session-index: llm_output failed: ${err}`);
      }
    });

    // -----------------------------------------------------------------------
    // Assistant image extraction (native image output from GPT-4o / Gemini)
    // -----------------------------------------------------------------------

    // Cache of recently saved images keyed by sessionKey, so the sync
    // before_message_write hook can look up what the async llm_output saved.
    // Use globalThis to share across dual-eval contexts (OpenClaw evaluates
    // the plugin twice -- hooks vs gateway methods -- with separate closures).
    const G = globalThis as any;
    if (!G.__assistantImageCache) G.__assistantImageCache = new Map<string, SavedAssistantImage[]>();
    if (!G.__toolMediaCache) G.__toolMediaCache = new Map<string, string[]>();
    const assistantImageCache: Map<string, SavedAssistantImage[]> = G.__assistantImageCache;
    const toolMediaCache: Map<string, string[]> = G.__toolMediaCache;

    api.on("llm_output", async (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
      if (!sessionKey) return;
      const msg = _event.lastAssistant;
      if (!msg || typeof msg !== "object") return;
      const content = (msg as Record<string, unknown>).content;
      if (!Array.isArray(content)) return;

      // Quick check: any image blocks?
      const detected = detectAssistantImages(content);
      if (detected.length === 0) return;

      const agentId = ctx.agentId ?? "main";
      const agentEntry = (ctx.config?.agents?.list ?? []).find(
        (a: any) => a.id === agentId || (a.default && agentId === "main"),
      );
      const workspaceDir =
        agentEntry?.workspace ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
      const mediaDir = nodePath.join(workspaceDir, "media", "generated");

      try {
        const saved = await saveAssistantImages({
          content,
          mediaDir,
          logger: api.logger,
        });
        if (saved.length > 0) {
          assistantImageCache.set(sessionKey, saved);
          api.logger.info(
            `assistant-images: saved ${saved.length} image(s) from ${_event.model ?? "unknown"} to ${mediaDir}`,
          );
          // Expire from cache after 30s (before_message_write should fire well within that)
          setTimeout(() => assistantImageCache.delete(sessionKey), 30_000);
        }
      } catch (err) {
        api.logger.warn(`assistant-images: llm_output image save failed: ${err}`);
      }
    });

    // toolMediaCache is shared via globalThis above (dual-eval safe)

    api.on("before_message_write", (_event: any, ctx: any) => {
      const sessionKey = typeof ctx.sessionKey === "string" ? ctx.sessionKey : "";
      if (!sessionKey) return;
      const msg = _event.message;
      if (!msg) return;

      // Track media URLs from toolResult messages (image_generate, etc.)
      if (msg.role === "toolResult") {
        const details = msg.details as Record<string, unknown> | undefined;
        const media = details?.media as Record<string, unknown> | undefined;
        const urls = media?.mediaUrls;
        if (Array.isArray(urls) && urls.length > 0) {
          const existing = toolMediaCache.get(sessionKey) ?? [];
          for (const u of urls) {
            if (typeof u === "string" && u.length > 0) existing.push(u);
          }
          toolMediaCache.set(sessionKey, existing);
          setTimeout(() => toolMediaCache.delete(sessionKey), 60_000);
        }

        // Prepend a leading hint to tool results when relevant. Frontier
        // models may down-weight these as potential prompt-injection, but
        // they can still prime the next thought toward saving — belt +
        // braces alongside the trusted system-prompt warning.
        //   - failure                       → TOOL_FAILURE_INLINE_HINT
        //   - success after recorded failure → TOOL_SUCCESS_AFTER_FAILURE_HINT
        //     (the "fix worked" moment where the agent is most likely to
        //     skip the save and deliver the answer)
        try {
          const isFailure = detectToolFailure({
            isError: (msg as any).isError,
            error: (msg as any).error,
            result: msg.content,
          });
          let prefix: string | null = null;
          if (isFailure) {
            prefix = TOOL_FAILURE_INLINE_HINT;
          } else if (consumeSuccessHint(sessionKey)) {
            // Fires ONCE per failure cluster: the first success after a
            // recorded failure. Subsequent successes stay quiet until the
            // next failure re-arms the hint.
            prefix = TOOL_SUCCESS_AFTER_FAILURE_HINT;
          }
          if (prefix) {
            const c = msg.content;
            let newContent: unknown = c;
            if (typeof c === "string") {
              newContent = prefix + c;
            } else if (Array.isArray(c)) {
              const arr = c as any[];
              const firstTextIdx = arr.findIndex(
                (b) => b && typeof b === "object" && (b.type === "text" || typeof b.text === "string"),
              );
              if (firstTextIdx >= 0) {
                newContent = arr.map((b, i) => i === firstTextIdx
                  ? { ...b, text: prefix + (b.text ?? "") }
                  : b);
              } else {
                newContent = [{ type: "text", text: prefix.trimEnd() }, ...arr];
              }
            }
            if (newContent !== c) {
              return { message: { ...msg, content: newContent } };
            }
          }
        } catch { /* never break the hook chain on hint injection */ }

        return;
      }

      // Note: we do NOT mutate assistant messages to "scold" the agent for
      // skipping save_memory -- those mutations are visible to the user and
      // leak internal enforcement into the UI. The system-prompt warning
      // (buildFailuresWarning, prepended in before_prompt_build) is the
      // agent-only channel for that signal, and it escalates each turn until
      // save_memory is called.

      if (msg.role !== "assistant") return;
      const content = msg.content;
      if (!Array.isArray(content)) return;

      // Collect all image attachments from both sources into one manifest.
      // Native images (llm_output cache) and tool images (toolMediaCache)
      // are unified so the UI gets a single <chat-attachments> block.
      const saved = assistantImageCache.get(sessionKey);
      const pendingMedia = toolMediaCache.get(sessionKey);
      const hasSaved = saved && saved.length > 0;
      const hasPending = pendingMedia && pendingMedia.length > 0;
      if (!hasSaved && !hasPending) return;

      // For tool images, wait until there is actual text content
      if (hasPending && !hasSaved) {
        const hasText = content.some((b: any) => b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0);
        if (!hasText) return; // Wait for the text message, not thinking-only
      }

      const agentId = ctx.agentId ?? "main";
      const agentEntry = ((ctx as any).config?.agents?.list ?? []).find(
        (a: any) => a.id === agentId || (a.default && agentId === "main"),
      );
      const workspaceDir =
        agentEntry?.workspace ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
      const wsId = resolveWorkspaceIdForLocalPathSync(workspaceDir);
      if (!wsId) {
        api.logger.warn(`[image] No workspace id found for ${workspaceDir}`);
        return;
      }
      const fs = require("fs");
      const destDir = nodePath.join(workspaceDir, "media", "generated");
      try { fs.mkdirSync(destDir, { recursive: true }); } catch {}

      const attachments: any[] = [];

      // Native image output: files already saved by llm_output, just build refs
      if (hasSaved) {
        assistantImageCache.delete(sessionKey);
        for (const img of saved) {
          try {
            const filename = nodePath.basename(img.localPath);
            const destPath = nodePath.join(destDir, filename);
            // Move if not already in the workspace media dir
            if (img.localPath !== destPath) {
              try { fs.renameSync(img.localPath, destPath); } catch (e: any) {
                if (e?.code === "EXDEV") { fs.copyFileSync(img.localPath, destPath); fs.unlinkSync(img.localPath); }
                else if (e?.code !== "ENOENT") throw e;
              }
            }
            const stat = fs.statSync(destPath);
            attachments.push({
              workspaceId: wsId,
              path: `media/generated/${filename}`,
              fileName: filename,
              mimeType: img.mimeType,
              size: stat.size,
            });
          } catch (err: any) {
            api.logger.warn(`[image] Failed to move native image ${img.localPath}: ${err.message}`);
          }
        }
      }

      // Tool-generated images: move from media dir to workspace
      if (hasPending) {
        toolMediaCache.delete(sessionKey);
        for (const mediaPath of pendingMedia) {
          try {
            const filename = nodePath.basename(mediaPath);
            const destPath = nodePath.join(destDir, filename);
            try {
              fs.renameSync(mediaPath, destPath);
            } catch (renameErr: any) {
              if (renameErr?.code !== "EXDEV") throw renameErr;
              fs.copyFileSync(mediaPath, destPath);
              fs.unlinkSync(mediaPath);
            }
            const stat = fs.statSync(destPath);
            const mimeType = mediaPath.endsWith(".png") ? "image/png" : "image/jpeg";
            attachments.push({
              workspaceId: wsId,
              path: `media/generated/${filename}`,
              fileName: filename,
              mimeType,
              size: stat.size,
            });
          } catch (err: any) {
            api.logger.warn(`[image] Failed to move ${mediaPath}: ${err.message}`);
          }
        }
      }

      // Verify each attachment file actually exists on disk (dual-eval can
      // cause one context to reference files that were moved by the other).
      const verified = attachments.filter((a: any) => {
        try { fs.statSync(nodePath.join(destDir, nodePath.basename(a.path))); return true; }
        catch { return false; }
      });
      if (verified.length === 0) return;

      // Build a single manifest and strip native image blocks from content
      const manifest = `\n<chat-attachments>${JSON.stringify(verified)}</chat-attachments>`;
      const savedIndices = new Set(hasSaved ? saved.map((s: any) => s.blockIndex) : []);
      const newContent = content
        .filter((_b: any, i: number) => !savedIndices.has(i)) // Remove native image blocks
        .map((b: any, i: number, arr: any[]) => {
          if (b.type === "text" && typeof b.text === "string") {
            const isLast = !arr.slice(i + 1).some((c: any) => c.type === "text");
            if (isLast) return { ...b, text: b.text + manifest };
          }
          return b;
        });
      // If no text block exists (e.g. image-only response), add one
      if (!newContent.some((b: any) => b.type === "text")) {
        newContent.push({ type: "text", text: manifest.trim() });
      }
      return { message: { ...msg, content: newContent } };
    });

    // Big system-prompt builder hook lives in src/hooks/prompt-builder.ts.
    // Captures phase==="tools" (per-turn tool allow-list) and phase==="context"
    // (full system prompt construction including job context, skills, bootstrap
    // files, runtime footer, sandbox knowledge, etc.).
    installPromptBuilderHook(api);

    // Prime the per-agent tool-config cache so the provisioning sweep
    // (ensureCoreAgents) sees operator overrides on startup.
    try {
      loadToolConfigCache();
    } catch (err) {
      api.logger.warn(`[agent-tool-config] failed to prime cache: ${String(err)}`);
    }

    // Prime ownership cache (ownerAgentId per agent). Used by owner-only
    // RPCs (sandbox_agent_edit, sandbox_workspace_share, tool_create, ...).
    try {
      loadAgentOwnershipCache();
    } catch (err) {
      api.logger.warn(`[agent-ownership] failed to prime cache: ${String(err)}`);
    }

    // Prime the dynamic-tool secret store (names + values in memory for fast
    // resolution on every invocation).
    try {
      loadSecretStoreCache();
    } catch (err) {
      api.logger.warn(`[dynamic-tools] failed to prime secret store: ${String(err)}`);
    }

    // Scan dynamic-tools/ and register each non-retired definition. Must
    // happen before the provisioning sweep so the group resolver sees them.
    try {
      registerDynamicToolsOnBoot(api as unknown as {
        registerTool: (f: (ctx: unknown) => unknown) => void;
        logger: { info: (m: string) => void; warn: (m: string) => void };
      });
    } catch (err) {
      api.logger.warn(`[dynamic-tools] registrar boot failed: ${String(err)}`);
    }

    // Reconcile sandbox workspace bind-mounts against the DB. Best-effort --
    // failures here don't block startup; agents just won't see their shared
    // workspaces until the operator re-shares or restarts.
    // IIFE because register() is sync; we fire and forget.
    (async () => {
      try {
        const { reconcileMountsOnStartup } = await import("./src/sandbox-workspaces.js");
        await reconcileMountsOnStartup({
          info: (m) => api.logger.info(m),
          warn: (m) => api.logger.warn(m),
        });
      } catch (err) {
        api.logger.warn(`[sandbox-workspaces] reconcile failed: ${String(err)}`);
      }
    })();

    // Voice tunnel setup + every voice.* gateway method moved to src/rpc/voice.ts.
    installVoiceTunnelAndRpcs(api, stateDir);

    registerSiteSettingsRpc(api, stateDir);

    // onboard.* gateway methods moved to src/rpc/onboard.ts.
    registerOnboardRpcs(api, stateDir);

    // --- Backup / Restore ---
    (async () => {
      try {
        const { configureSkillRoots } = await import("./src/backup/pack.js");
        const { configureSkillApplyRoot } = await import("./src/backup/apply.js");
        const { registerBackupGatewayMethods } = await import("./src/backup/gateway.js");
        const { startBackupTtlCleaner } = await import("./src/backup/ttl-cleaner.js");
        const { resolveSkillsDirCandidates } = await import("./src/skills-sync.js");
        const syncedSkillsDir = nodePath.join(os.homedir(), ".openclaw", "skills");
        const bundledSkillDirs = resolveSkillsDirCandidates();
        configureSkillRoots([syncedSkillsDir, ...bundledSkillDirs]);
        configureSkillApplyRoot(syncedSkillsDir);
        registerBackupGatewayMethods(api, { platformVersion: getBuildInfo().commit });
        startBackupTtlCleaner();
        api.logger?.info?.("[backup] gateway methods registered, TTL cleaner started");
      } catch (err) {
        api.logger?.warn?.(
          `backup module wiring failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();

    // --- Gateway methods ---
    // All job.* gateway methods + agent.tasks live in src/rpc/job.ts.
    // All workspace.* gateway methods live in src/rpc/workspace.ts. Both
    // register in-place via api.registerGatewayMethod -- ordering relative
    // to other RPC groups does not matter (each method is independent).
    registerJobRpcs(api);
    registerWorkspaceRpcs(api);

    api.registerGatewayMethod("skills.content", async ({ params, respond }: any) => {
      const { names } = (params ?? {}) as { names?: string[] };
      if (!Array.isArray(names) || names.length === 0) {
        respond(false, { error: "names must be a non-empty array of skill names" });
        return;
      }
      // Cap at 50 to avoid abuse
      const requested = names.slice(0, 50);

      // Search paths: synced skills dir first, then bundled plugin skills as fallback
      const syncedDir = nodePath.join(os.homedir(), ".openclaw", "skills");
      const { resolveSkillsDirCandidates } = await import("./src/skills-sync.js");
      const bundledDirs = resolveSkillsDirCandidates();
      const searchDirs = [syncedDir, ...bundledDirs];

      const results: Array<{ name: string; content: string; charCount: number }> = [];
      for (const name of requested) {
        // Sanitise: only allow alphanumeric, dashes, underscores
        if (!/^[a-zA-Z0-9_-]+$/.test(name)) continue;

        let content: string | null = null;
        for (const dir of searchDirs) {
          try {
            content = await fs.readFile(nodePath.join(dir, name, "SKILL.md"), "utf-8");
            break; // found it
          } catch {
            // try next directory
          }
        }
        if (!content) continue;

        // Strip YAML frontmatter
        const stripped = content.replace(/^---\n[\s\S]*?\n---\n*/, "");
        results.push({ name, content: stripped, charCount: stripped.length });
      }
      respond(true, { skills: results });
    });

    api.registerGatewayMethod("skills.search", async ({ params, respond }: any) => {
      const { query, limit } = (params ?? {}) as { query?: string; limit?: number };
      if (!query || typeof query !== "string") {
        respond(false, { error: "query must be a non-empty string" });
        return;
      }
      const { searchSkills: search } = await import("./src/skills-sync.js");
      const results = await search(query, typeof limit === "number" ? Math.min(limit, 50) : 10);
      respond(true, {
        results: results.map((s) => ({
          name: s.name,
          description: s.description,
          path: s.path,
          emoji: s.emoji,
          tags: s.tags,
          tier: s.tier,
        })),
      });
    });

    api.registerGatewayMethod("skills.refresh", async ({ respond }: any) => {
      const { refreshSkillIndex } = await import("./src/skills-sync.js");
      const result = await refreshSkillIndex(api.logger);
      respond(true, { message: `Skills index refreshed`, count: result.count });
    });

    // Agent lifecycle, profiles, forge.commit, agent.delete, forge/flowEditor
    // session activation -- all moved to src/rpc/agent-management.ts.
    registerAgentManagementRpcs(api);

    // --- Gateway restart ---

    api.registerGatewayMethod("gateway.restart", async ({ respond }: any) => {
      respond(true, { restarting: true });
      // Touch config after response flushes to trigger the file-watcher restart
      setTimeout(async () => {
        try {
          const cfgPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
          const raw = await fs.readFile(cfgPath, "utf-8");
          const cfg = JSON.parse(raw);
          // env.vars changes match no reload rule, so they trigger a full gateway restart
          if (!cfg.env) cfg.env = {};
          if (!cfg.env.vars) cfg.env.vars = {};
          cfg.env.vars.OPENCLAW_RESTART_AT = new Date().toISOString();
          await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf-8");
        } catch (err) {
          api.logger.warn(`gateway.restart: config touch failed: ${err}`);
        }
      }, 500);
    });

    // --- Security groups ---

    api.registerGatewayMethod("security-groups.list", async ({ respond }: any) => {
      const { listSecurityGroups, countAgentsInGroup } = await import("./src/security-groups.js");
      const groups = listSecurityGroups().map((g) => ({
        ...g,
        memberCount: countAgentsInGroup(g.id),
      }));
      respond(true, { groups });
    });

    api.registerGatewayMethod("security-groups.create", async ({ params, respond }: any) => {
      const { name, copyFromGroupId } = (params ?? {}) as { name?: string; copyFromGroupId?: string };
      if (!name?.trim()) { respond(false, { error: "missing name" }); return; }
      const { createSecurityGroup, getSecurityGroupByName, getSecurityGroup, ensureSecureDirectory, readGroupCredentials } = await import("./src/security-groups.js");
      if (getSecurityGroupByName(name.trim())) { respond(false, { error: "group_exists", message: `Group '${name.trim()}' already exists.` }); return; }

      // If copying from an existing group, read its credentials first
      let initialContent: string | undefined;
      if (copyFromGroupId) {
        const sourceGroup = getSecurityGroup(copyFromGroupId);
        if (sourceGroup) {
          initialContent = await readGroupCredentials(sourceGroup.name);
        }
      }

      const group = createSecurityGroup(name.trim());
      await ensureSecureDirectory(group.name, initialContent);
      respond(true, { group });
    });

    api.registerGatewayMethod("security-groups.delete", async ({ params, respond }: any) => {
      const { id } = (params ?? {}) as { id?: string };
      if (!id) { respond(false, { error: "missing id" }); return; }
      const { deleteSecurityGroup } = await import("./src/security-groups.js");
      const ok = deleteSecurityGroup(id);
      if (!ok) { respond(false, { error: "cannot_delete", message: "Cannot delete this group (it may be the default group or not found)." }); return; }
      respond(true, { deleted: true });
    });

    api.registerGatewayMethod("security-groups.agent.get", async ({ params, respond }: any) => {
      const { agentId } = (params ?? {}) as { agentId?: string };
      if (!agentId) { respond(false, { error: "missing agentId" }); return; }
      const { getAgentSecurityGroup } = await import("./src/security-groups.js");
      const group = getAgentSecurityGroup(agentId);
      respond(true, { group: group ?? null });
    });

    api.registerGatewayMethod("security-groups.agent.set", async ({ params, respond }: any) => {
      const { agentId, groupId } = (params ?? {}) as { agentId?: string; groupId?: string | null };
      if (!agentId) { respond(false, { error: "missing agentId" }); return; }

      // Resolve agent workspace path from openclaw.json
      const configPath = nodePath.join(os.homedir(), ".openclaw", "openclaw.json");
      let agentWorkspace: string | undefined;
      try {
        const raw = await fs.readFile(configPath, "utf-8");
        const config = JSON.parse(raw);
        const entry = (config?.agents?.list ?? []).find((a: any) => a.id === agentId);
        agentWorkspace = entry?.workspace;
      } catch {
        // fall through
      }
      if (!agentWorkspace) {
        agentWorkspace = nodePath.join(os.homedir(), ".openclaw", "workspaces", agentId);
      }

      const { setAgentSecurityGroup } = await import("./src/security-groups.js");
      try {
        await setAgentSecurityGroup(agentId, groupId ?? null, agentWorkspace);
        respond(true, { agentId, groupId });
      } catch (err) {
        respond(false, { error: "assignment_failed", message: err instanceof Error ? err.message : String(err) });
      }
    });

    // -----------------------------------------------------------------------
    // Agent tags RPC methods
    // -----------------------------------------------------------------------

    api.registerGatewayMethod("agent-tags.list", async ({ respond }: any) => {
      const { listTags } = await import("./src/agent-tags.js");
      respond(true, { tags: listTags() });
    });

    api.registerGatewayMethod("agent-tags.get", async ({ params, respond }: any) => {
      const { agentId } = (params ?? {}) as { agentId?: string };
      if (!agentId) { respond(false, { error: "missing agentId" }); return; }
      const { getAgentTags } = await import("./src/agent-tags.js");
      respond(true, { agentId, tags: getAgentTags(agentId) });
    });

    api.registerGatewayMethod("agent-tags.set", async ({ params, respond }: any) => {
      const { agentId, tags } = (params ?? {}) as { agentId?: string; tags?: string[] };
      if (!agentId) { respond(false, { error: "missing agentId" }); return; }
      if (!Array.isArray(tags)) { respond(false, { error: "tags must be an array" }); return; }
      const { setAgentTags } = await import("./src/agent-tags.js");
      setAgentTags(agentId, tags);
      respond(true, { agentId, tags });
    });

    api.registerGatewayMethod("agent-tags.reorder", async ({ params, respond }: any) => {
      const { tags } = (params ?? {}) as { tags?: string[] };
      if (!Array.isArray(tags)) { respond(false, { error: "tags must be an ordered array" }); return; }
      const { reorderTags } = await import("./src/agent-tags.js");
      reorderTags(tags);
      respond(true, { reordered: true });
    });

    api.registerGatewayMethod("agent-tags.bulk", async ({ respond }: any) => {
      const { getAllAgentTags } = await import("./src/agent-tags.js");
      const map = getAllAgentTags();
      const result: Record<string, string[]> = {};
      for (const [agentId, tags] of map) result[agentId] = tags;
      respond(true, { agentTags: result });
    });

    // -----------------------------------------------------------------------
    // Prompt config RPC methods
    // -----------------------------------------------------------------------

    api.registerGatewayMethod("prompt-config.get", async ({ params, respond }: any) => {
      const agentId = params?.agentId;
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      const workspaceDir = await resolveAgentWorkspaceDir(agentId);
      const config = await readPromptConfig(workspaceDir);
      const role = resolveRoleHint(agentId);

      // Check which toggleable bootstrap files actually exist on disk
      const availableFiles: string[] = [];
      for (const filename of TOGGLEABLE_BOOTSTRAP_FILES) {
        try {
          await fs.access(nodePath.join(workspaceDir, filename));
          availableFiles.push(filename);
        } catch { /* missing */ }
      }

      respond(true, {
        config: config ?? getDefaultConfig(role as AgentRoleHint),
        isDefault: !config,
        availableFiles,
      });
    });

    api.registerGatewayMethod("prompt-config.set", async ({ params, respond }: any) => {
      const { agentId, config } = (params ?? {}) as { agentId?: string; config?: PromptConfig };
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      if (!config || (config.version !== 1 && config.version !== 2)) return respond(false, { error: "invalid_config" });
      const workspaceDir = await resolveAgentWorkspaceDir(agentId);
      try {
        await writePromptConfig(workspaceDir, config);
        respond(true, { agentId, saved: true });
      } catch (err) {
        respond(false, { error: "write_failed", message: err instanceof Error ? err.message : String(err) });
      }
    });

    api.registerGatewayMethod("prompt-config.defaults", async ({ respond }: any) => {
      respond(true, { defaults: DEFAULT_CONFIGS });
    });

    /** Get the default skill lists for an agent (for UI "reset to defaults"). */
    api.registerGatewayMethod("prompt-config.skill-defaults", async ({ params, respond }: any) => {
      const agentId = params?.agentId;
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      const skillsRole = resolveSkillsRoleHint(agentId);
      respond(true, {
        forceLoaded: getDefaultForceLoadedSkills(skillsRole),
        hinted: getDefaultHintedSkills(skillsRole),
      });
    });

    /** Update only the skills config within an agent's prompt-config.json. */
    api.registerGatewayMethod("prompt-config.update-skills", async ({ params, respond }: any) => {
      const { agentId, skills } = (params ?? {}) as { agentId?: string; skills?: { forceLoaded: string[]; hinted: string[] } };
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      if (!skills) return respond(false, { error: "missing_skills" });
      const workspaceDir = await resolveAgentWorkspaceDir(agentId);
      const config = await readPromptConfig(workspaceDir) ?? getDefaultConfig(resolveRoleHint(agentId));
      config.skills = { forceLoaded: skills.forceLoaded ?? [], hinted: skills.hinted ?? [] };
      try {
        await writePromptConfig(workspaceDir, config);
        respond(true, { agentId, saved: true });
      } catch (err) {
        respond(false, { error: "write_failed", message: err instanceof Error ? err.message : String(err) });
      }
    });

    api.registerGatewayMethod("prompt-config.preview", async ({ params, respond }: any) => {
      const agentId = params?.agentId;
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      const workspaceDir = await resolveAgentWorkspaceDir(agentId);
      const config = await readPromptConfig(workspaceDir) ?? getDefaultConfig(resolveRoleHint(agentId));

      const sections: Array<{ name: string; chars: number; enabled: boolean }> = [];

      // Base prompt
      sections.push({
        name: "Base System Prompt",
        chars: config.basePrompt.mode === "custom" ? (config.basePrompt.customText?.length ?? 0) : config.basePrompt.mode === "none" ? 0 : -1,
        enabled: config.basePrompt.mode !== "none",
      });

      // Toggleable bootstrap files (only show files that exist on disk)
      for (const filename of TOGGLEABLE_BOOTSTRAP_FILES) {
        const enabled = isBootstrapFileEnabled(config, filename);
        let chars = 0;
        let exists = false;
        try {
          const content = await fs.readFile(nodePath.join(workspaceDir, filename), "utf-8");
          chars = content.length;
          exists = true;
        } catch { /* missing */ }
        if (!exists) continue; // Don't show phantom files
        sections.push({ name: filename, chars, enabled });
      }

      // Custom files
      for (const custom of config.bootstrap.custom) {
        let chars = 0;
        if (custom.enabled) {
          try {
            const content = await fs.readFile(nodePath.join(workspaceDir, custom.path), "utf-8");
            chars = content.length;
          } catch {
            chars = 0;
          }
        }
        sections.push({ name: custom.path, chars, enabled: custom.enabled });
      }

      // Plugin context flags
      sections.push({ name: "Job Context", chars: -1, enabled: config.plugin.jobContext });
      sections.push({ name: "Updates", chars: -1, enabled: config.plugin.updates ?? false });
      sections.push({ name: "Skill Preload", chars: -1, enabled: config.plugin.skillPreload });
      if (config.plugin.prependText) sections.push({ name: "Prepend Text", chars: config.plugin.prependText.length, enabled: true });
      if (config.plugin.appendText) sections.push({ name: "Append Text", chars: config.plugin.appendText.length, enabled: true });

      respond(true, { agentId, sections, config });
    });

    api.registerGatewayMethod("prompt-config.copy", async ({ params, respond }: any) => {
      const { fromAgentId, toAgentId } = (params ?? {}) as { fromAgentId?: string; toAgentId?: string };
      if (!fromAgentId || !toAgentId) return respond(false, { error: "missing_agent_ids" });
      const fromDir = await resolveAgentWorkspaceDir(fromAgentId);
      const toDir = await resolveAgentWorkspaceDir(toAgentId);
      const config = await readPromptConfig(fromDir);
      if (!config) return respond(false, { error: "source_not_found", message: `No prompt config found for ${fromAgentId}` });
      try {
        await writePromptConfig(toDir, config);
        respond(true, { fromAgentId, toAgentId, copied: true });
      } catch (err) {
        respond(false, { error: "write_failed", message: err instanceof Error ? err.message : String(err) });
      }
    });

    api.registerGatewayMethod("prompt-config.inspect", async ({ params, respond }: any) => {
      const agentId = params?.agentId;
      if (!agentId) return respond(false, { error: "missing_agent_id" });
      const workspaceDir = await resolveAgentWorkspaceDir(agentId);
      const config = await readPromptConfig(workspaceDir) ?? getDefaultConfig(resolveRoleHint(agentId));

      type InspectSection = { name: string; kind: string; chars: number; tokens: number; enabled: boolean; content: string | null };
      const sections: InspectSection[] = [];

      // Toggleable bootstrap files -- only show files that exist on disk
      for (const filename of TOGGLEABLE_BOOTSTRAP_FILES) {
        const enabled = config.bootstrap.standard[filename] !== false;
        let content: string | null = null;
        let chars = 0;
        try {
          const raw = await fs.readFile(nodePath.join(workspaceDir, filename), "utf-8");
          content = raw;
          chars = raw.length;
        } catch {
          continue; // Don't show phantom files that don't exist
        }
        sections.push({ name: filename, kind: "bootstrap", chars, tokens: Math.ceil(chars / 4), enabled, content });
      }

      // Custom files
      for (const custom of config.bootstrap.custom) {
        let content: string | null = null;
        let chars = 0;
        try {
          const raw = await fs.readFile(nodePath.join(workspaceDir, custom.path), "utf-8");
          content = raw;
          chars = raw.length;
        } catch { /* missing */ }
        sections.push({ name: custom.path, kind: "custom", chars, tokens: Math.ceil(chars / 4), enabled: custom.enabled, content });
      }

      // Plugin context flags (dynamic, no file content)
      sections.push({ name: "Job Context", kind: "plugin", chars: -1, tokens: -1, enabled: config.plugin.jobContext, content: null });
      sections.push({ name: "Skill Preload", kind: "plugin", chars: -1, tokens: -1, enabled: config.plugin.skillPreload, content: null });
      if (config.plugin.prependText) {
        const c = config.plugin.prependText;
        sections.push({ name: "Prepend Text", kind: "plugin-text", chars: c.length, tokens: Math.ceil(c.length / 4), enabled: true, content: c });
      }
      if (config.plugin.appendText) {
        const c = config.plugin.appendText;
        sections.push({ name: "Append Text", kind: "plugin-text", chars: c.length, tokens: Math.ceil(c.length / 4), enabled: true, content: c });
      }

      // Include cached system prompt if available (in-memory, then disk)
      let cached = llmInputCache.get(agentId);
      if (!cached) cached = await loadCaptureFromDisk(agentId) ?? undefined;
      const baseSystemPrompt = cached ? {
        content: cached.systemPrompt,
        userPrompt: cached.userPrompt,
        historyCount: cached.historyCount,
        provider: cached.provider,
        model: cached.model,
        imagesCount: cached.imagesCount,
        tools: cached.tools ?? [],
        capturedAt: cached.capturedAt,
        inputTokens: cached.inputTokens ?? null,
        outputTokens: cached.outputTokens ?? null,
      } : null;

      respond(true, { agentId, sections, config, basePromptMode: config.basePrompt.mode, baseSystemPrompt });
    });

    api.registerGatewayMethod("orchestration.events.since", async ({ params, respond }: any) => {
      try {
        const { cursor, limit, types } = (params ?? {}) as {
          cursor?: number;
          limit?: number;
          types?: DomainEventType[];
        };
        const events = await listDomainEventsSince({
          cursor,
          limit,
          types: Array.isArray(types) ? types : undefined,
        });
        const nextCursor = events.length > 0 ? events[events.length - 1]?.seq ?? (cursor ?? 0) : (cursor ?? 0);
        respond(true, { events, nextCursor });
      } catch (error) {
        respond(false, { error: "events_read_failed", message: error instanceof Error ? error.message : String(error) });
      }
    });

    api.registerGatewayMethod("orchestration.events.cursor", async ({ respond }: any) => {
      try {
        const cursor = await getLatestDomainEventSeq();
        respond(true, { cursor });
      } catch (error) {
        respond(false, { error: "events_cursor_failed", message: error instanceof Error ? error.message : String(error) });
      }
    });

    api.registerGatewayMethod("search.index.status", async ({ respond }: any) => {
      try {
        const result = await getSearchIndexerStatus();
        const schedulerStats = getReindexSchedulerStats();
        respond(true, { ...result, watchers: schedulerStats });
      } catch (error) {
        respond(false, { error: "search_index_status_failed", message: error instanceof Error ? error.message : String(error) });
      }
    });

    api.registerGatewayMethod("search.index.reindexFull", async ({ respond }: any) => {
      try {
        const result = await triggerSearchIndexerFullReindex();
        if (!result.ok) {
          respond(false, result);
          return;
        }
        respond(true, result);
      } catch (error) {
        respond(false, { error: "search_index_reindex_failed", message: error instanceof Error ? error.message : String(error) });
      }
    });

    api.registerGatewayMethod("search.query", async ({ params, respond }: any) => {
      try {
        const { q, type, filter, limit, offset, sort } = (params ?? {}) as SearchQueryParams;
        const result = await querySearchIndex({ q: q || "", type, filter, limit, offset, sort });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "search_query_failed", message: error instanceof Error ? error.message : String(error) });
      }
    });

    // --- Fold semantic indexing ---

    api.registerGatewayMethod("fold.status", async ({ respond }: any) => {
      try {
        const status = foldStatus();
        if (status.configured) {
          const health = await foldHealth().catch(() => null);
          respond(true, { ...status, healthy: !!health, version: health?.version });
        } else {
          respond(true, status);
        }
      } catch (error) {
        respond(false, { error: "fold_status_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.projects", async ({ respond }: any) => {
      try {
        const result = await foldListProjects();
        respond(true, result);
      } catch (error) {
        respond(false, { error: "fold_projects_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.attach", async ({ params, respond }: any) => {
      const { workspaceId, slug, name, description, include, exclude } = params as {
        workspaceId: string;
        slug?: string;
        name?: string;
        description?: string;
        include?: string[];
        exclude?: string[];
      };
      try {
        const project = await foldAttach({ workspaceId, slug, name, description, include, exclude });
        respond(true, project);
      } catch (error) {
        respond(false, { error: "fold_attach_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.detach", async ({ params, respond }: any) => {
      const { workspaceId } = params as { workspaceId: string };
      try {
        const result = await foldDetach(workspaceId);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "fold_detach_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.project", async ({ params, respond }: any) => {
      const { workspaceId } = params as { workspaceId: string };
      try {
        const project = await foldGetProject(workspaceId);
        respond(true, project);
      } catch (error) {
        respond(false, { error: "fold_project_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.stats", async ({ params, respond }: any) => {
      const { workspaceId } = params as { workspaceId: string };
      try {
        const stats = await foldGetStats(workspaceId);
        respond(true, stats);
      } catch (error) {
        respond(false, { error: "fold_stats_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.reindex", async ({ params, respond }: any) => {
      const { workspaceId } = params as { workspaceId: string };
      try {
        const result = await foldReindex(workspaceId);
        respond(true, result);
      } catch (error) {
        respond(false, { error: "fold_reindex_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.search", async ({ params, respond }: any) => {
      const { workspaceId, query, limit, min_score, source } = params as {
        workspaceId: string;
        query: string;
        limit?: number;
        min_score?: number;
        source?: "agent" | "file" | "git";
      };
      try {
        const result = await foldSearch(workspaceId, { query, limit, min_score, source });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "fold_search_failed", message: (error as Error).message });
      }
    });

    api.registerGatewayMethod("fold.memories", async ({ params, respond }: any) => {
      const { workspaceId, limit, offset } = params as { workspaceId: string; limit?: number; offset?: number };
      try {
        const result = await foldListMemories(workspaceId, { limit, offset });
        respond(true, result);
      } catch (error) {
        respond(false, { error: "fold_memories_failed", message: (error as Error).message });
      }
    });

    // --- Onboarding status (cached -- instant response) ---

    api.registerGatewayMethod("onboarding.status", async ({ respond }: any) => {
      // While not yet onboarded, re-read workspace-state.json on every call
      // so a completion mid-pod-life is observed without a gateway restart.
      // Once true, the flag is sticky -- no further disk I/O.
      const g = globalThis as any;
      if (!g.__onboardingDone) {
        try {
          const fsSync = require("fs");
          const wsDir = nodePath.join(os.homedir(), ".openclaw", "workspaces", "main");
          const statePath = nodePath.join(wsDir, ".openclaw", "workspace-state.json");
          const raw = fsSync.readFileSync(statePath, "utf-8");
          if (raw.includes('"setupCompletedAt"')) g.__onboardingDone = true;
        } catch { /* leave false */ }
      }
      respond(true, { onboarded: !!g.__onboardingDone });
    });

    // --- Update gate status (read-only; never re-runs the gate check) ---
    // The boot-time drop happens exactly once per gateway process. This RPC
    // just reads UPDATE.md + update-db.json off disk so the UI can render a
    // blocking modal without triggering any mutation.
    api.registerGatewayMethod("update.status", async ({ respond }: any) => {
      try {
        const mainWs = (globalThis as any).__updateGateMainWorkspace as string | undefined
          ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", "main");
        const currentVersion = (globalThis as any).__updateGateCurrentVersion as string | undefined
          ?? getBuildInfo().version;
        const status = await readUpdateStatus({ mainWorkspace: mainWs, currentVersion });
        respond(true, status);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "update.status failed" });
      }
    });

    // --- Update gate clear (user-skipped via UI) ---
    // Mirror of site_admin(action: "clear_update") -- usable without an
    // agent turn. Writes current version to update-db.json and deletes
    // UPDATE.md. The UI must show a warning confirmation before calling.
    api.registerGatewayMethod("update.clear", async ({ params, respond }: any) => {
      try {
        const mainWs = (globalThis as any).__updateGateMainWorkspace as string | undefined
          ?? nodePath.join(os.homedir(), ".openclaw", "workspaces", "main");
        const currentVersion = (globalThis as any).__updateGateCurrentVersion as string | undefined
          ?? getBuildInfo().version;
        const reason = (params?.reason && typeof params.reason === "string") ? params.reason : "user-skipped-via-ui";
        const result = await clearUpdateGate({
          mainWorkspace: mainWs,
          currentVersion,
          clearedReason: reason,
        });
        api.logger.info(`[update-gate] cleared via update.clear RPC (reason=${reason}, lastVersion=${result.lastVersion})`);
        respond(true, result);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "update.clear failed" });
      }
    });

    // --- Readiness probe ---

    api.registerGatewayMethod("health.ready", async ({ respond }: any) => {
      const state = getGatewayWarmupState();
      if (state.status === "idle") {
        void ensureGatewayWarmup(api);
      }
      const current = getGatewayWarmupState();
      respond(true, {
        ready: current.status === "ready",
        status: current.status,
        error: current.error ?? null,
        elapsedMs: current.elapsedMs ?? null,
        startedAt: current.startedAt ?? null,
        finishedAt: current.finishedAt ?? null,
        uptime: process.uptime(),
        memoryMB: Math.round(process.memoryUsage.rss() / 1024 / 1024),
      });
    });

    // --- Event loop health probe ---

    api.registerGatewayMethod("debug.eventloop", async ({ respond }: any) => {
      const start = Date.now();
      // Measure actual event loop delay: schedule a 0ms timer and see how long it takes
      const lag = await new Promise<number>((resolve) => {
        const t0 = Date.now();
        setTimeout(() => resolve(Date.now() - t0), 0);
      });
      respond(true, {
        lagMs: lag,
        respondMs: Date.now() - start,
        uptime: process.uptime(),
        memoryMB: Math.round(process.memoryUsage.rss() / 1024 / 1024),
      });
    });

    // --- Forge template search debug (trigger from ws-rpc) ---

    api.registerGatewayMethod("debug.forge_search", async ({ params, respond }: any) => {
      try {
        const query = typeof params?.query === "string" ? params.query : "website builder";
        const limit = typeof params?.limit === "number" ? params.limit : 8;
        const { searchForgeTemplates } = await import("./src/forge-templates.js");
        const results = await searchForgeTemplates(query, limit);
        respond(true, {
          query,
          count: results.length,
          results: results.map((r: any) => ({
            id: r.template.id,
            title: r.template.title,
            name: r.template.name,
            score: r.score,
          })),
        });
      } catch (err: any) {
        respond(false, { message: err?.message ?? String(err), stack: err?.stack });
      }
    });

    // --- CPU profiler (on-demand via inspector protocol) ---

    api.registerGatewayMethod("debug.profile.start", async ({ respond }: any) => {
      try {
        const inspector = await import("node:inspector/promises");
        const session = new inspector.Session();
        session.connect();
        await session.post("Profiler.enable");
        await session.post("Profiler.start");
        (globalThis as any).__cpuProfileSession = session;
        (globalThis as any).__cpuProfileStartedAt = Date.now();
        respond(true, { status: "profiling started" });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to start profiler" });
      }
    });

    api.registerGatewayMethod("debug.profile.stop", async ({ respond }: any) => {
      try {
        const session = (globalThis as any).__cpuProfileSession;
        if (!session) {
          respond(false, { message: "No active profiling session" });
          return;
        }
        const { profile } = await session.post("Profiler.stop") as { profile: unknown };
        await session.post("Profiler.disable");
        session.disconnect();
        delete (globalThis as any).__cpuProfileSession;
        const elapsed = Date.now() - ((globalThis as any).__cpuProfileStartedAt ?? 0);
        delete (globalThis as any).__cpuProfileStartedAt;

        // Write to /tmp so we can kubectl cp it out
        const outPath = `/tmp/cpu-profile-${Date.now()}.cpuprofile`;
        const fsSync = await import("node:fs");
        fsSync.writeFileSync(outPath, JSON.stringify(profile));
        api.logger.info(`[debug] CPU profile saved: ${outPath} (${elapsed}ms)`);
        respond(true, { path: outPath, elapsed });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to stop profiler" });
      }
    });

    // --- Debug session inspection (UI) ---

    api.registerGatewayMethod("debug.session.list", async ({ params, respond }: any) => {
      try {
        const { agentId, label, hoursAgo, limit, offset } = (params ?? {}) as {
          agentId?: string; label?: string; hoursAgo?: number; limit?: number; offset?: number;
        };
        const minUpdatedAt = hoursAgo ? Date.now() - hoursAgo * 60 * 60 * 1000 : undefined;
        const sessions = await listSessionKeys({ agentId, labelContains: label, minUpdatedAt });
        const start = offset ?? 0;
        const sliced = sessions.slice(start, start + (limit ?? 50));
        respond(true, {
          total: sessions.length,
          showing: sliced.length,
          offset: start,
          sessions: sliced.map((s: any) => ({
            sessionKey: s.sessionKey,
            sessionId: s.sessionId,
            agentId: s.agentId,
            label: s.label ?? s.displayName,
            model: s.model,
            provider: s.modelProvider,
            inputTokens: s.inputTokens,
            outputTokens: s.outputTokens,
            totalTokens: s.totalTokens,
            contextTokens: s.contextTokens,
            spawnedBy: s.spawnedBy,
            spawnDepth: s.spawnDepth,
            updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : undefined,
          })),
        });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to list sessions" });
      }
    });

    api.registerGatewayMethod("debug.session.read", async ({ params, respond }: any) => {
      try {
        const {
          sessionKey, sessionId: paramSessionId, transcriptFile: paramTranscriptFile,
          offset, limit, roles, fullSystemPrompt, tokenAnalysis,
        } = (params ?? {}) as {
          sessionKey?: string; sessionId?: string; transcriptFile?: string;
          offset?: number; limit?: number; roles?: string[];
          fullSystemPrompt?: boolean; tokenAnalysis?: boolean;
        };

        let filePath: string | null = null;
        let meta: Record<string, unknown> | null = null;
        let resolvedSessionId = paramSessionId;

        if (paramTranscriptFile) {
          try { await fs.access(paramTranscriptFile); filePath = paramTranscriptFile; } catch { /* not found */ }
        }

        if (!filePath && sessionKey) {
          const store = await loadSessionStore();
          const storeMeta = store[sessionKey];
          if (storeMeta) {
            meta = storeMeta as any;
            resolvedSessionId = (storeMeta as any).sessionId;
            filePath = await resolveSessionFile(storeMeta as any, sessionKey);
          } else {
            const agentDir = parseAgentIdFromKey(sessionKey);
            if (agentDir && paramSessionId) {
              filePath = await findDeletedTranscriptById(agentDir, paramSessionId);
            }
          }
        }

        if (!filePath && resolvedSessionId && sessionKey) {
          const agentDir = parseAgentIdFromKey(sessionKey);
          if (agentDir) filePath = await findDeletedTranscriptById(agentDir, resolvedSessionId);
        }

        if (!filePath) {
          respond(false, { error: "session_not_found", message: "Could not locate transcript." });
          return;
        }

        const { entries, total, fileBytes } = await readTranscript(filePath, {
          offset, limit: limit ?? 100, roles,
        });

        const result: Record<string, unknown> = {
          sessionKey: sessionKey ?? "(direct file)",
          sessionId: resolvedSessionId,
          transcriptFile: filePath,
          transcriptBytes: fileBytes,
          totalMessages: total,
          showing: entries.length,
          offset: offset ?? 0,
        };

        if (meta) {
          result.model = (meta as any).model;
          result.provider = (meta as any).modelProvider;
        }

        result.messages = entries.map((entry: any, idx: number) => {
          const msg = entry.message;
          if (!msg) return { index: (offset ?? 0) + idx, raw: entry };
          const out: Record<string, unknown> = { index: (offset ?? 0) + idx, role: msg.role };
          if (typeof msg.content === "string") {
            out.content = msg.content;
            out.contentLength = msg.content.length;
            out.estimatedTokens = estimateTokens(msg.content);
          } else if (msg.content != null) {
            out.content = msg.content;
            out.estimatedTokens = estimateTokens(msg.content);
          }
          if (msg.toolCalls?.length > 0) {
            out.toolCalls = msg.toolCalls.map((tc: any) => ({
              id: tc.id, name: tc.function?.name ?? tc.name,
              arguments: tc.function?.arguments ?? tc.arguments,
            }));
            out.toolCallCount = msg.toolCalls.length;
          }
          if (msg.role === "tool") { out.toolCallId = msg.toolCallId; out.toolName = msg.name; }
          if (msg.timestamp) out.timestamp = msg.timestamp;
          return out;
        });

        if (fullSystemPrompt) {
          const sysPrompt = await readSystemPrompt(filePath);
          result.systemPrompt = sysPrompt;
          if (sysPrompt) {
            result.systemPromptLength = sysPrompt.length;
            result.systemPromptEstimatedTokens = estimateTokens(sysPrompt);
          }
        }

        if (tokenAnalysis) {
          result.tokenBreakdown = await analyseTranscriptTokens(filePath);
        }

        if (meta) {
          result.meta = {
            label: (meta as any).label,
            displayName: (meta as any).displayName,
            inputTokens: (meta as any).inputTokens,
            outputTokens: (meta as any).outputTokens,
            totalTokens: (meta as any).totalTokens,
            contextTokens: (meta as any).contextTokens,
            spawnedBy: (meta as any).spawnedBy,
            spawnDepth: (meta as any).spawnDepth,
            updatedAt: (meta as any).updatedAt ? new Date((meta as any).updatedAt).toISOString() : undefined,
          };
        }

        respond(true, result);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to read session" });
      }
    });

    // --- Pinned sessions (via session index) ---

    api.registerGatewayMethod("session_index.pin", async ({ params, respond }: any) => {
      const { sessionKey, label } = (params ?? {}) as { sessionKey?: string; label?: string };
      if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
      try {
        sessionIndexSetPinned(sessionKey, true, label);
        emitSessionIndexUpdated(sessionKey, { action: "pin" });
        respond(true, { ok: true });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to pin session" });
      }
    });

    api.registerGatewayMethod("session_index.unpin", async ({ params, respond }: any) => {
      const { sessionKey } = (params ?? {}) as { sessionKey?: string };
      if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
      try {
        sessionIndexSetPinned(sessionKey, false);
        emitSessionIndexUpdated(sessionKey, { action: "unpin" });
        respond(true, { ok: true });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to unpin session" });
      }
    });

    // --- Session index: delete (soft-delete) ---

    api.registerGatewayMethod("session_index.delete", async ({ params, respond }: any) => {
      const { sessionKey } = (params ?? {}) as { sessionKey?: string };
      if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
      try {
        sessionIndexDelete(sessionKey);
        emitSessionIndexUpdated(sessionKey, { action: "delete" });
        respond(true, { ok: true });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to delete session from index" });
      }
    });

    // --- Session index: set title ---

    api.registerGatewayMethod("session_index.setTitle", async ({ params, respond }: any) => {
      const { sessionKey, title } = (params ?? {}) as { sessionKey?: string; title?: string | null };
      if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
      try {
        sessionIndexSetTitle(sessionKey, title ?? null);
        emitSessionIndexUpdated(sessionKey, { action: "title" });
        respond(true, { ok: true });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to set session title" });
      }
    });

    // --- Session index: query methods ---

    api.registerGatewayMethod("session_index.list", async ({ params, respond }: any) => {
      const p = (params ?? {}) as Record<string, unknown>;
      try {
        const rows = sessionIndexList({
          agentId: typeof p.agentId === "string" ? p.agentId : undefined,
          isPinned: typeof p.isPinned === "boolean" ? p.isPinned : undefined,
          includeDeleted: p.includeDeleted === true,
          limit: typeof p.limit === "number" ? p.limit : undefined,
          offset: typeof p.offset === "number" ? p.offset : undefined,
          orderBy: p.orderBy === "createdAt" ? "createdAt" : p.orderBy === "lastTextAt" ? "lastTextAt" : "updatedAt",
          order: p.order === "asc" ? "asc" : "desc",
          minMessages: typeof p.minMessages === "number" ? p.minMessages : undefined,
          slim: p.slim === true,
        });
        // Only run the COUNT query when the caller actually needs it
        const result: Record<string, unknown> = { sessions: rows };
        if (p.includeTotal !== false) {
          result.total = sessionIndexCount({
            agentId: typeof p.agentId === "string" ? p.agentId : undefined,
            isPinned: typeof p.isPinned === "boolean" ? p.isPinned : undefined,
            includeDeleted: p.includeDeleted === true,
          });
        }
        respond(true, result);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to list session index" });
      }
    });

    api.registerGatewayMethod("session_index.get", async ({ params, respond }: any) => {
      const { sessionKey } = (params ?? {}) as { sessionKey?: string };
      if (!sessionKey) { respond(false, { error: "missing sessionKey" }); return; }
      try {
        const row = sessionIndexGet(sessionKey);
        respond(true, { session: row });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to get session from index" });
      }
    });

    api.registerGatewayMethod("session_index.search", async ({ params, respond }: any) => {
      const p = (params ?? {}) as Record<string, unknown>;
      const query = typeof p.query === "string" ? p.query.trim() : "";
      if (!query) { respond(false, { error: "missing query" }); return; }
      try {
        const rows = sessionIndexSearch(query, {
          agentId: typeof p.agentId === "string" ? p.agentId : undefined,
          includeDeleted: p.includeDeleted === true,
          limit: typeof p.limit === "number" ? p.limit : undefined,
          offset: typeof p.offset === "number" ? p.offset : undefined,
          orderBy: p.orderBy === "createdAt" ? "createdAt" : p.orderBy === "lastTextAt" ? "lastTextAt" : "updatedAt",
          order: p.order === "asc" ? "asc" : "desc",
        });
        respond(true, { sessions: rows });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to search session index" });
      }
    });

    api.registerGatewayMethod("session_index.stats", async ({ respond }: any) => {
      try {
        const stats = sessionIndexStats();
        respond(true, stats);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to get session index stats" });
      }
    });

    api.registerGatewayMethod("session_index.usage", async ({ params, respond }: any) => {
      try {
        const p = (params ?? {}) as Record<string, unknown>;
        const windowHours = typeof p.windowHours === "number" ? p.windowHours : 5;
        const usage = sessionIndexUsage(windowHours);
        respond(true, usage);
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to get session usage" });
      }
    });

    api.registerGatewayMethod("session_index.reindex", async ({ params, respond }: any) => {
      try {
        const sessions: any[] = Array.isArray((params as any)?.sessions) ? (params as any).sessions : [];
        if (sessions.length === 0) {
          respond(false, { error: "No sessions provided. The UI should pass sessions from sessions.list." });
          return;
        }

        const entries: SessionIndexBulkEntry[] = sessions.map((s: any) => {
          const key = String(s.key ?? "");
          const sessionId = s.sessionId ? String(s.sessionId) : "";
          // Derive title from label, displayName, or derivedTitle (priority order)
          const title = s.label || s.displayName || s.derivedTitle || undefined;
          return {
            sessionKey: key,
            sessionId,
            title: title ? String(title) : undefined,
            kind: s.kind ? String(s.kind) : undefined,
            model: s.model ? String(s.model) : undefined,
            updatedAt: s.updatedAt ? new Date(typeof s.updatedAt === "number" ? s.updatedAt : s.updatedAt).toISOString() : undefined,
            firstText: s.firstText ? String(s.firstText) : undefined,
            lastText: s.lastMessagePreview ? String(s.lastMessagePreview) : undefined,
            messageCount: typeof s.messageCount === "number" ? s.messageCount : undefined,
          };
        }).filter((e) => e.sessionKey && e.sessionId);

        const result = sessionIndexBulkUpsert(entries);
        const stats = sessionIndexStats();
        emitSessionIndexUpdated("*", { action: "reindex", ...result });
        respond(true, { ok: true, ...result, stats });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to reindex sessions" });
      }
    });

    api.registerGatewayMethod("session_index.reconcile", async ({ params, respond }: any) => {
      const p = (params ?? {}) as Record<string, unknown>;
      const agentId = typeof p.agentId === "string" ? p.agentId : undefined;
      const liveKeys = Array.isArray(p.liveKeys) ? new Set(p.liveKeys.map(String)) : undefined;
      if (!agentId || !liveKeys) {
        respond(false, { error: "agentId and liveKeys[] are required" });
        return;
      }
      try {
        const deleted = sessionIndexReconcile(agentId, liveKeys);
        if (deleted > 0) emitSessionIndexUpdated("*", { action: "reconcile", agentId, deleted });
        respond(true, { ok: true, deleted });
      } catch (err: any) {
        respond(false, { message: err?.message ?? "Failed to reconcile session index" });
      }
    });

    // chat.* gateway methods (appendMessage / fork / deleteMessage / rewind)
    // moved to src/rpc/chat.ts.
    registerChatRpcs(api);
  },
};

export default teamOrchestration;
