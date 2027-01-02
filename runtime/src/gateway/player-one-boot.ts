/**
 * The Player One boot sequence -- every one-shot side effect the plugin's
 * `boot/init.ts` used to run from `register()`, now a runtime startup step
 * (plugin-migration chunk 23). `server.impl.ts` calls `runPlayerOneBootSequence`
 * exactly once per process, inside the `before-plugins` mark and immediately
 * before `loadGatewayPlugins`, so every step still precedes the plugin's
 * remaining registration work in today's order -- and because the whole
 * stretch from here through `register()` is synchronous, every queued
 * `bootRun`/`bootTime` task still starts only after registration has primed
 * its caches (the tool-config cache before the provisioning sweep, exactly as
 * before).
 *
 * The `globalThis.__*` one-shot guards that wrapped each block are gone: they
 * existed because `register()` fired from ~7 plugin evaluation contexts per
 * process, and the register-once loader ended that world (operator ruling
 * 2026-08-30) -- a function the runtime calls once needs no per-block
 * re-entry armour. What the guards also carried -- the four cross-module
 * bridges (`__onboardingDone`, `__updateGate*`, `__aaStartupGate`,
 * `__promptSuppressSections`) -- is `src/infra/boot-state.ts` now, a typed
 * slot with the same graph-immunity.
 *
 * What did NOT move here, because it is registry work rather than process
 * work, still runs in the plugin's `register()` (plugin/index.ts): the
 * `platform.versions` RPC, the guard hooks, the three services (with the
 * pinned no-guard rule), the pressure/credential watchers, and the
 * `registerTool` wrap.
 */

import * as fs from "fs/promises";
import fsSync from "node:fs";
import * as nodePath from "path";
import { fillGuessedAgentProfiles } from "../agents/agent-profiles/fill.js";
import { readPluginStateFile, updatePluginStateFile } from "../agents/agent-record/plugin-state-file.js";
import { listAgentIds } from "../agents/agent-scope.js";
import { startAuthHealthCheck } from "../agents/auth-profiles/auth-health.js";
import { prepareAuthProfilesForBoot } from "../agents/auth-profiles/boot-prepare.js";
import { reconcileAuthProfileRegistrations } from "../agents/auth-profiles/registration-reconcile.js";
import { installPlayerOnePlanModels } from "../agents/providers/player-one-plans.js";
import { startPlayerOneTrialMove } from "../agents/providers/player-one-trial-move.js";
import { resolveDefaultAgentId, resolveDefaultAgentWorkspaceDirSync } from "../agents/registry/agent-workspace.js";
import type { AgentProfile } from "../agents/registry/builtin-profiles.js";
import { loadPreloadSkillsFromConfig, profilesForRegisteredAgents } from "../agents/registry/profiles.js";
import { ensureCoreAgents } from "../agents/registry/provision.js";
import { migrateSupersededRoutingChains } from "../agents/routing/superseded.js";
import { ensureSandboxCliCurrent } from "../agents/sandbox/cli-install.js";
import { ensureOrchestrationSkills } from "../agents/skills/sync.js";
import { warmAgentToolAllowlistCache } from "../agents/tools/policy/allowlist.js";
import { resolvePlayerOneBundledContentDir } from "../canon/bundled-content-dir.js";
import { resolvePlayerOneConfigPath, resolvePlayerOneStateDir, playerOneWorkspaceStatePath } from "../canon/paths.js";
import { confirmCatalogueCacheOnce } from "../catalog/catalogue-cache.js";
import { reloadAfterPlayerOnePlanModelChange } from "../catalog/catalogue-gateway.js";
import { checkAndFixModelRouting } from "../catalog/model-routing-check.js";
import { sessionIndexReconcileProjectMirror } from "../chat-catalog/session-index.js";
import { composeAgentsIntoConfig, mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { sweepDeadConfigLockCandidates } from "../config/write-transaction.js";
import { projectConnectionBrokerMaterial } from "../connections/material-projector.js";
import { initializePluginEvents } from "../events/init.js";
import { sleepWithAbort } from "../infra/backoff.js";
import {
  bootTime,
  bootTimeLate,
  bootTimeSync,
  bootRun,
  setBootLogger,
  setBootPeakHeapSnapshotCapture,
} from "../infra/boot-profiler.js";
import {
  armProfilesReady,
  isOnboardingDone,
  markProfilesReady,
  setOnboardingDone,
  setPromptSuppressSections,
  setUpdateGateTarget,
} from "../infra/boot-state.js";
import { startEventLoopMonitor } from "../infra/event-loop-monitor.js";
import { captureHeapSnapshot, pruneHeapSnapshots, startHeapSnapshotRetentionTimer } from "../infra/heap-snapshot.js";
import { registerSteadyReportListener } from "../infra/steady-block-profiler.js";
import { initialiseFoldEndpointCredentials } from "../knowledge/fold-endpoint-credentials.js";
import { reindexFailedFoldProjectsOnStartup } from "../knowledge/fold-first-model-reindex.js";
import { getPlayerOneBuildInfo } from "../platform/build-info.js";
import { startComponentVersionRefresh } from "../platform/component-versions.js";
import { ensureGatewayWarmup } from "../platform/gateway-warmup.js";
import type { PluginLogger } from "../plugins/types.js";
import { reconcileAgentProjectLinks } from "../projects/entity-links.js";
import { ensureProjectDefaults, registerProjectDefaultWorkspaceReconciler } from "../projects/setup.js";
import { startPassthroughReaper } from "../sessions/passthrough-reaper.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { reconcileTeamsAtBoot } from "../teams/boot.js";
import { initUpdates } from "../update-gate/agent-updates.js";
import { seedUpdateDbIfMissing } from "../update-gate/db.js";
import { checkUpdateGate } from "../update-gate/gate.js";
import { resolvePlayerOneShippedUpdatesDir } from "../update-gate/shipped-updates-dir.js";
import { startVaultBrokerControl } from "../vault/broker-control.js";
import { registerVaultExecUseBridge } from "../vault/exec-use.js";
import {
  ensureAgentWorkspaces,
  ensureDefaultWorkspace,
  ensureMemorySystemsWorkspace,
  workspaceAutoPinMain,
} from "../workspaces/manager.js";
import type { BootJobs } from "./boot-jobs.js";

/**
 * The plugin's bundled content root -- the canon's three-layout answer (source
 * checkout, image, bare metal), one element. See the chunk 23 roots step
 * (2026-08-30): `resolvePlayerOneBundledContentDir("")` answers for all three with
 * or without a loader.
 */
const bundledRoots = () => [resolvePlayerOneBundledContentDir("")];

/**
 * What a second pass through this function has to undo.
 *
 * `runPlayerOneBootSequence` is not once per process: a SIGUSR1 reload -- which is
 * what the config-change route emits (`server-reload-handlers.ts` ->
 * `emitGatewayRestart`) -- closes the server and calls `startGatewayServer`
 * again in the same process, and this function runs again with it (#685). Steps
 * that are idempotent by their own guard need nothing here; a step that
 * SUBSCRIBES has to drop the previous boot's subscription, and its disposer
 * lives here. The slot rather than module scope, for the same reason as
 * `src/infra/boot-state.ts`: a second evaluation of this module must see the
 * same box.
 */
const bootOnce = resolveGlobalSingleton<{
  disposeProjectWorkspaceReconciler: (() => void) | null;
}>(Symbol.for("player-one.gateway.boot-once"), () => ({
  disposeProjectWorkspaceReconciler: null,
}));

/**
 * Move the routing off superseded and withdrawn models before anything can
 * resolve a route. `server.impl.ts` awaits this before the boot sequence, the
 * plugins and the listener.
 *
 * Both halves used to run later: the config's pins in a background task of the
 * boot sequence, and the routing store's chains when the router first primed
 * its catalogue, after the listener was up. On one tenant (0.3.255 to
 * 0.3.274) routes resolved in between still named claude-opus-5,
 * claude-sonnet-5 and gpt-5.6-sol/terra, which were flagged unavailable, and
 * the router failed open onto them (`route.quarantine_fail_open`) for about ten
 * seconds, until "rewrote 4 stale pin(s)" and "moved 11 routing chain(s)".
 *
 * In order: the catalogue in hand is confirmed first (it names the
 * successors); then every model pin in 1p.json (agents, channels,
 * heartbeat and the rest), where a stale one moves to its successor or the
 * provider's flagship and a withdrawn one (`catalog/removed-models.ts`) is
 * dropped; then the routing store's chains (default, rules, lists). Each half
 * is fail-open: an error is logged and boot goes on, and the router's first
 * prime and the catalogue refresh run the chain migration again. Both are
 * no-ops on a converged tenant, and the pin check then never takes the config
 * lock (#879).
 */
export async function bringModelRoutingCurrent({ log }: { log: PluginLogger }): Promise<void> {
  setBootLogger(log);
  bootTimeSync("model-catalogue:confirm", () => confirmCatalogueCacheOnce(log));
  try {
    const result = await bootTime("model-routing-check", () =>
      checkAndFixModelRouting({ stateDir: resolvePlayerOneStateDir(), logger: log, apply: true }),
    );
    if (result.scanned && result.edits.length === 0) {
      log.info(`[model-routing] all references fresh`);
    }
  } catch (err) {
    log.warn(`[model-routing] check failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    await bootTime("model-routing:superseded-chains", () => migrateSupersededRoutingChains());
  } catch (err) {
    log.warn(`[model-routing] superseded-model migration failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Every background job below is started through `bootJobs`, the booting
 * gateway's owner of the work it does not await (`gateway/boot-jobs.ts`), and
 * honours its signal between steps: close stops them, or waits for the step in
 * hand, before the next boot can start its own.
 */
export function runPlayerOneBootSequence({
  cfg,
  log,
  bootJobs,
}: {
  cfg: PlayerOneConfig;
  log: PluginLogger;
  bootJobs: BootJobs;
}): void {
  setBootLogger(log);

  // ── Model catalogue: confirm the cache once, before anything serves a model.
  // Synchronous and never fatal: a missing or bad cache is re-seeded from this
  // build's catalogue (src/catalog/catalogue-cache.ts).
  // Dead owner-candidate files beside the config's write lock, from a pod or a
  // process killed mid-acquire: removed when provably dead, named when not.
  // Background, and never fatal (#879).
  bootJobs.start("config-lock:sweep-candidates", (signal) =>
    bootTime("config-lock:sweep-candidates", () => sweepDeadConfigLockCandidates(resolvePlayerOneConfigPath(), signal)),
  );
  bootTimeSync("model-catalogue:confirm", () => confirmCatalogueCacheOnce(log));
  // The trial's plan accounts become Player One Trial's (D-1207, two extensions), once: first on the plan lane, so a
  // plan check, a claim or an own-account removal only ever sees the moved accounts. Background and never fatal; a
  // run cut short finishes on the next boot.
  void startPlayerOneTrialMove();
  // A Player One AI plan's model, when a plan check stored one: the provider's one row from the first read, and a
  // later check that changes it reloads what reads the catalogue, as a refresh's change does (A-1201-11).
  bootTimeSync("player-one-plans:model", () =>
    installPlayerOnePlanModels(() => reloadAfterPlayerOnePlanModelChange(log)),
  );
  // Signed update checks (`updates.1p.dev/latest.json`) are owned by the
  // gateway's policy-aware updates coordinator started in `server.impl.ts`
  // (model lists update automatically by default; Arc versions and notices wait).

  startVaultBrokerControl({
    logger: log,
    projectMaterial: projectConnectionBrokerMaterial,
  });
  registerVaultExecUseBridge();

  bootJobs.start("vault:fold-credentials", async (signal) => {
    try {
      const report = await bootRun("vault:fold-credentials", () => {
        signal.throwIfAborted();
        return initialiseFoldEndpointCredentials();
      });
      if (report.imported > 0 || report.rotated > 0) {
        log.info(`[vault] Fold credential migration imported=${report.imported} rotated=${report.rotated}`);
      }
    } catch (error: unknown) {
      if (signal.aborted) {
        throw error;
      }
      log.warn(`[vault] Fold credential migration deferred: ${String(error)}`);
    }
  });

  // ── Event loop lag monitor ────────────────────────────────────────────
  // Idempotent by its own guard: a SIGUSR1 reload re-enters this whole
  // function, and the interval used to be created inline with nothing to stop
  // the second one (#685).
  startEventLoopMonitor(log);
  // Wake open `report:steady-block` waits (or fall back to `diagnostics.reportOwner`) when a steady-block report lands.
  // Idempotent across SIGUSR1 reloads; lazy `.runtime.ts` keeps boot's static graph unchanged.
  registerSteadyReportListener(async (notice) => {
    const { notifySteadyBlockReport } = await import("./steady-block-report-notify.runtime.js");
    await notifySteadyBlockReport(notice);
  });

  bootTimeSync("plugin-events:init", () =>
    initializePluginEvents({ logger: log, watchIgnore: cfg.workspaces?.watchIgnore }),
  );

  // Component-versions cache (Runtime / Orchestrator / Fold / Voice /
  // Search). Module-scoped, no disk persistence -- cleared automatically
  // on every runtime restart. The async sources (Fold + Search) refresh
  // every 5 min in the background; sync sources are read on demand by
  // the prompt builder. The `platform.versions` RPC (registered by the flip
  // recorder, installPlayerOneRegistrations -> registerComponentVersionsRpc)
  // exposes the same cache to the Settings UI so both surfaces share one
  // source of truth.
  bootTimeSync("component-versions:start", () => {
    startComponentVersionRefresh();
  });

  // ── Boot-time config reconcilers (once per process, serial) ─────────
  // One chain, so the 1p.json read-modify-write passes never race each
  // other and clobber each other's keys.
  //
  // The two scrubs that used to lead this chain are GONE: the curated-model
  // scrub (which removed the old injector's `models[]` rows and mirrored the
  // cloud-ollama key into a credentials file) and the provider-connection
  // scrub with its credential migration. The runtime does not rewrite an
  // operator's config to retire a key any more -- it reads the config value
  // and leaves the file alone. Curated ids dispatch via the per-run ModelRegistry
  // (register-curated-providers) with no config row at all; cloud-ollama's
  // registration reads the config key directly as its last source.
  bootJobs.start("config-reconcilers", async (signal) => {
    // Dev fake-provider (env-gated test fixture). No-op unless
    // PLAYER_ONE_DEV_FAKE_PROVIDER=1 (then it also starts a loopback echo server).
    try {
      const { reconcileDevFakeProvider } = await import("../dev-fake/index.js");
      await reconcileDevFakeProvider(log, signal);
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
      log.warn(`[dev-fake] reconcile failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    signal.throwIfAborted();

    // Model Router migration cleanup: once the runtime has migrated the
    // legacy model keys into the routing store (routing.db migratedFrom),
    // remove the dead keys from 1p.json. Sequenced with the writer
    // above so config read-modify-writes never race. Fail-open: any doubt
    // leaves the config untouched (the keys are schema-accepted, unread).
    try {
      const { cleanupLegacyModelKeys } = await import("../catalog/cleanup-legacy-model-keys.js");
      const result = await bootTime("cleanup-legacy-model-keys", () => cleanupLegacyModelKeys({ logger: log, signal }));
      if (!result.changed && result.reason !== "no legacy model keys") {
        log.info(`[model-router] legacy key cleanup skipped (${result.reason})`);
      }
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
      log.warn(`[model-router] legacy key cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // The model-routing freshness check (config pins, then the routing store's
  // chains) runs before this sequence: `bringModelRoutingCurrent` above.

  // Ensure orchestration skills are deployed and enabled. The synced skill
  // files on disk and the in-memory search index are process-global, so the
  // one run this function gets is exactly right (the old per-register world
  // once re-ran the full ~234-skill tree scan from each of ~7 contexts: a #89
  // boot trace hit wall=95s cpu=104s rssΔ=+798MB, event loop blocked 1171ms).
  bootJobs.start("skills-sync", (signal) =>
    bootTime("skills-sync", () => ensureOrchestrationSkills(log, bundledRoots(), { signal })),
  );

  // Keep /usr/local/bin/sandbox-agent in step with the CLI this build ships
  // (dist/sandbox-agent.sh). sha256-gated no-op when already current; installs
  // via `sudo -n` when missing/stale (bare-metal hosts have no other delivery
  // path -- containers arrive baked and no-op). Best-effort, never blocks boot.
  bootJobs.start("sandbox-cli", () => bootTime("sandbox-cli", () => ensureSandboxCliCurrent(log)));

  // ── Boot-time enforcement: every active agent's prompt-config.json must
  // have basePrompt.mode = "custom" (or "none" for passthrough). The prompt
  // hook owns the system prompt; Player One's built-in base prompt is bypassed
  // wholesale via custom mode. Core agent provisioning below does it, in its
  // one pass over every agent's prompt-config.json
  // (`reconcilePromptConfigsAtBoot`), and logs the `[prompt-mode]` line. It
  // was a boot step of its own, `prompt-mode:enforce`, which read every file
  // once more in a boot-task slot that provisioning then queued behind.

  // Gate: RPCs that depend on agent profiles await this promise
  // (`agents.profiles` via `profilesReadyGate()` in src/infra/boot-state.ts).
  // The gate survives from the bridge era for its ORDERING, not its
  // re-entrancy: hydration below seeds profiles to disk, and a roster read
  // that lands before the seed finishes would answer short.
  armProfilesReady();

  // ── Agent profile hydration (independent -- no config writes) ───────
  // agent.json registration, composed into agents.list, is the existence
  // authority. profile.json only enriches those registered agents.
  bootJobs.start("agent-profile-hydration", (signal) =>
    bootRun("agent-profile-hydration", async () => {
      try {
        // The signal after every await, not only before each write: a close
        // that lands during the imports or the reads ends the pass there,
        // rather than after it has read and listed everything for nothing.
        signal.throwIfAborted();
        const { genericProfileStrengths, listPersistedAgentProfiles, writeAgentProfile } =
          await import("../agents/agent-registry.js");
        const { BUILTIN_PROFILES } = await import("../agents/registry/builtin-profiles.js");
        signal.throwIfAborted();

        const raw = await fs.readFile(resolvePlayerOneConfigPath(), { encoding: "utf-8", signal });
        const config = composeAgentsIntoConfig(JSON.parse(raw));
        const registeredAgentIds = new Set<string>([
          resolveDefaultAgentId(config),
          ...listAgentIds((config ?? {}) as PlayerOneConfig),
        ]);
        const configAgents = (config?.agents?.list ?? []).filter(
          (entry: { id?: string }) => typeof entry?.id === "string" && registeredAgentIds.has(entry.id),
        );

        // Legacy preloadSkills from plugin-state.json (used for seeding only)
        const pluginState = await readPluginStateFile();
        signal.throwIfAborted();
        const preloadMap: Record<string, string[]> = (pluginState?.preloadSkills ?? {}) as Record<string, string[]>;

        // 1. Load existing profiles from disk
        const persistedProfiles = await listPersistedAgentProfiles();
        signal.throwIfAborted();
        const persistedIds = new Set(persistedProfiles.map((p: any) => p.agentId));

        // 2. Seed builtins that have no profile.json yet
        let seeded = 0;
        for (const builtin of BUILTIN_PROFILES) {
          if (persistedIds.has(builtin.agentId)) {
            continue;
          }
          // No name goes into the profile: the agent's name is its card's.
          const profile = {
            ...builtin,
            preloadSkills: preloadMap[builtin.agentId] ?? builtin.preloadSkills ?? [],
          };
          signal.throwIfAborted();
          await writeAgentProfile(profile);
          persistedProfiles.push(profile);
          persistedIds.add(builtin.agentId);
          seeded++;
        }

        // 3. Seed config-only agents that have no profile.json yet
        for (const entry of configAgents) {
          if (!entry?.id || persistedIds.has(entry.id)) {
            continue;
          }
          const domainSkill = (entry.skills ?? []).find((s: string) => s.startsWith("job-worker-"));
          const domain = domainSkill ? domainSkill.replace("job-worker-", "") : "general";
          const profile = {
            agentId: entry.id,
            domain,
            role: "worker" as const,
            capabilities: [`${domain}-specialist`],
            strengths: genericProfileStrengths(domain),
            antiPatterns: [] as string[],
            preloadSkills: preloadMap[entry.id] ?? [],
          };
          signal.throwIfAborted();
          await writeAgentProfile(profile);
          persistedProfiles.push(profile);
          persistedIds.add(entry.id);
          seeded++;
        }

        if (seeded > 0) {
          log.info(`[startup] seeded ${seeded} agent profile(s) to disk`);
        }

        // Seeding is all this step does now. Profiles are READ from disk per
        // call by the runtime registry, so there is nothing to hydrate into
        // memory -- and nothing that can go stale when an agent is created out
        // of process. The 1p.json model.primary override is applied at
        // read time from the agent's registration entry, not pinned here.
        const registeredProfiles = profilesForRegisteredAgents(persistedProfiles as AgentProfile[], registeredAgentIds);
        log.info(`[startup] ${registeredProfiles.length} registered agent profile(s) on disk`);
      } catch (err) {
        if (signal.aborted) {
          throw err;
        }
        log.warn(`[startup] profile hydration failed: ${textFromUnknown(err)}`);
      } finally {
        markProfilesReady();
      }
    }),
  );

  // Ensure core agents are provisioned (coordinator + planners),
  // then register their workspaces as named workspaces in the DB.
  // One caller per process now; the old __aaStartupGate race (concurrent
  // ensureCoreAgents + ensureAgentWorkspaces creating duplicate workspace
  // rows per agent, 2026-04-20) cannot recur.
  // The fold-heal block's agent-workspace attach reads the workspace rows this
  // job registers, so it waits for this job to settle (either way) first.
  let markAgentWorkspacesSettled: () => void = () => undefined;
  const agentWorkspacesSettled = new Promise<void>((resolve) => {
    markAgentWorkspacesSettled = resolve;
  });
  const provisionCoreAgents = async (signal: AbortSignal): Promise<void> => {
    await bootRun("core-agents:provision", () => {
      signal.throwIfAborted();
      return ensureCoreAgents(log, { signal });
    });
    warmAgentToolAllowlistCache();
    try {
      signal.throwIfAborted();
      const raw = await fs.readFile(resolvePlayerOneConfigPath(), "utf-8");
      const config = composeAgentsIntoConfig(JSON.parse(raw));
      const agents: Array<{ id: string; name: string; workspace: string; agentDir?: string }> = [];
      for (const entry of config?.agents?.list ?? []) {
        if (entry?.id && entry?.workspace) {
          agents.push({
            id: entry.id,
            name: entry.name || entry.id,
            workspace: entry.workspace,
            agentDir: entry.agentDir,
          });
        }
      }

      // Migrate pluginData from a fresh config held under the shared write
      // transaction. The initially loaded config above is only a runtime
      // projection and must never be written back after the boot prompts.
      let pluginDataMigration: boolean | typeof SKIP_WRITE;
      try {
        pluginDataMigration = await mutateConfigFile(
          async (freshConfig) => {
            if (!freshConfig.pluginData) {
              return SKIP_WRITE;
            }
            const legacyMap = (freshConfig.pluginData.preloadSkills ?? {}) as Record<string, string[]>;
            if (Object.keys(legacyMap).length > 0) {
              // One update of the file through its owner, which replaces it
              // whole or not at all: a restart can land between this and the
              // config write. A file that cannot be parsed refuses the write,
              // and so does one that cannot be written. Either way the lists
              // stay in the config for the next boot, and this boot goes on:
              // a throw from here would skip the provisioning below it.
              let merged: Record<string, string[]>;
              try {
                merged = await updatePluginStateFile((pluginState) => {
                  const preloadMap = (pluginState.preloadSkills ?? {}) as Record<string, string[]>;
                  const next = { ...preloadMap, ...legacyMap };
                  pluginState.preloadSkills = next;
                  return next;
                });
              } catch (error) {
                log.warn(
                  `[startup] pluginData kept in 1p.json: its preload lists could not be moved into the plugin state file: ${textFromUnknown(error)}`,
                );
                return SKIP_WRITE;
              }
              await loadPreloadSkillsFromConfig(
                Object.entries(merged).map(([id, skills]) => ({ id, preloadSkills: skills })),
              );
            }
            delete freshConfig.pluginData;
            return true;
          },
          { label: "plugin-data-migration", signal },
        );
      } catch (error) {
        if ((error as { persisted?: unknown } | null)?.persisted !== true) {
          throw error;
        }
        pluginDataMigration = true;
        log.warn(`[startup] pluginData removal persisted but runtime refresh failed: ${textFromUnknown(error)}`);
      }
      if (pluginDataMigration !== SKIP_WRITE) {
        log.info("[startup] removed pluginData from 1p.json");
      }
      if (agents.length > 0) {
        signal.throwIfAborted();
        const result = await bootTime("agent-workspaces:register", () => ensureAgentWorkspaces(agents));
        if (result.registered > 0) {
          log.info(`[workspace] registered ${result.registered} agent workspace(s)`);
        }
        if (result.cleanedUp > 0) {
          log.info(`[workspace] cleaned up ${result.cleanedUp} duplicate agent workspace row(s)`);
        }
        await workspaceAutoPinMain(resolveDefaultAgentId(config));
        // The Fold auto-attach of agent workspaces runs in the fold-heal block
        // below, once Fold answers: here it ran before the fold container was
        // up (compose starts Fold after the gateway is healthy) and failed.
      }

      signal.throwIfAborted();
      const allAgentIds = (config?.agents?.list ?? []).filter((a: any) => a.id).map((a: any) => a.id as string);
      const projectLinksAdded = bootTimeSync("projects:reconcile-agents", () =>
        reconcileAgentProjectLinks(allAgentIds),
      );
      if (projectLinksAdded > 0) {
        log.info(`[projects] linked ${projectLinksAdded} orphan agent(s) to Default Project`);
      }
      // An agent's row in agent_profiles is its profile, and the fill writes
      // one for a registered agent that has none (agents/agent-profiles/fill.ts).
      // After provisioning, whose tool sweep settles what the guess reads; a
      // failure here leaves such an agent answered by the guess until the next
      // boot. Every boot it runs, it says how many agents' guessed rows decide
      // another profile than their facts alone, zero included, and names each.
      signal.throwIfAborted();
      try {
        const profileFill = await bootTime("agent-profiles:fill", () => fillGuessedAgentProfiles());
        if (!profileFill.registryUnreadable) {
          log.info(
            `[agent-profiles] evt=agent-profile-rows agents=${profileFill.agents} differ=${profileFill.rowsDiffer.length}`,
          );
        }
        for (const difference of profileFill.rowsDiffer) {
          log.info(
            `[agent-profiles] evt=agent-profile-row-differs agent=${difference.agentId} row=${difference.row} facts=${difference.facts}`,
          );
        }
        if (profileFill.changed > 0) {
          log.info(`[agent-profiles] changed ${profileFill.changed} guessed agent profile row(s)`);
        }
        if (profileFill.debuggerSkillsRemoved.length > 0) {
          log.info(
            `[agent-profiles] the debugger's skills left the force-loaded list of ${profileFill.debuggerSkillsRemoved.join(", ")}: creation gave them by the words on the card`,
          );
        }
        for (const failure of profileFill.failed) {
          log.warn(`[agent-profiles] no profile could be guessed for ${failure.agentId}: ${failure.reason}`);
        }
        if (profileFill.registryUnreadable) {
          log.warn("[agent-profiles] fill skipped: the agent registrations could not be read");
        }
      } catch (err) {
        if (signal.aborted) {
          throw err;
        }
        log.warn(`[agent-profiles] fill failed: ${textFromUnknown(err)}`);
      }
      // Teams (teams/boot.ts): the memberships of agents no longer registered
      // go, and a team in no project lands in the Default Project. After
      // provisioning and the agents' project links, so the registry it reads
      // is settled; a failure costs a stale membership until the next boot.
      signal.throwIfAborted();
      try {
        const teams = await bootTime("teams:reconcile", () => reconcileTeamsAtBoot());
        if (teams.registryUnreadable) {
          log.warn("[teams] membership sweep skipped: the agent registrations could not be read");
        }
      } catch (err) {
        if (signal.aborted) {
          throw err;
        }
        log.warn(`[teams] boot reconcile failed: ${textFromUnknown(err)}`);
      }
      signal.throwIfAborted();
      await bootTime("updates:init", () => initUpdates(allAgentIds, log));
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
      log.warn(`[workspace] agent workspace registration failed: ${textFromUnknown(err)}`);
    }
  };
  bootJobs.start("core-agents:provision", (signal) => provisionCoreAgents(signal).finally(markAgentWorkspacesSettled));

  // Bootstrap: ensure default workspace exists and migrate legacy job dirs.
  // Routed through the boot limiter to de-contend with the other boot tasks.
  bootJobs.start("default-workspace:ensure+projects+migrate", async (signal) => {
    try {
      await bootRun("default-workspace:ensure+projects+migrate", async () => {
        signal.throwIfAborted();
        await ensureDefaultWorkspace();
        signal.throwIfAborted();
        const projectDefaults = await ensureProjectDefaults();
        if (projectDefaults.failures.length > 0) {
          log.warn(`[projects] ${projectDefaults.failures.length} default Workspace repair(s) failed`);
        }
      });
    } catch (err: unknown) {
      if (signal.aborted) {
        throw err;
      }
      console.error("[workspace] startup migration failed:", err);
    }
  });

  // One live listener per process. `registerProjectDefaultWorkspaceReconciler`
  // adds a subscriber to a Set and hands back the disposer; boot used to drop
  // it, so a SIGUSR1 reload left the previous pass's listener subscribed and
  // every later project creation provisioned its default Workspace once per
  // reload the process had lived through (#685). The disposer is kept on a
  // process-wide slot and fired before the new registration, so the listener
  // that answers is always the current boot's.
  bootOnce.disposeProjectWorkspaceReconciler?.();
  bootOnce.disposeProjectWorkspaceReconciler = registerProjectDefaultWorkspaceReconciler({
    onFailure(projectId, error) {
      log.warn(
        `[projects] failed to provision default Workspace for ${projectId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    },
  });

  bootJobs.start("projects:reconcile-session-index", async (signal) => {
    try {
      const result = await bootRun("projects:reconcile-session-index", async () => {
        signal.throwIfAborted();
        return sessionIndexReconcileProjectMirror();
      });
      log.info(`[projects] reconciled session Project mirror (${result.updated}/${result.scanned} repaired)`);
    } catch (error: unknown) {
      if (signal.aborted) {
        throw error;
      }
      log.warn(
        `[projects] session Project mirror reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  // Ensure the shared "Memory systems" workspace exists + is pinned — the home
  // for new operator-created memory systems. Idempotent; safe to run each boot.
  bootJobs.start("memory-systems-workspace:ensure", async (signal) => {
    try {
      await bootRun("memory-systems-workspace:ensure", async () => {
        signal.throwIfAborted();
        return ensureMemorySystemsWorkspace();
      });
    } catch (err: unknown) {
      if (signal.aborted) {
        throw err;
      }
      console.error("[workspace] memory-systems workspace ensure failed:", err);
    }
  });

  // Auth-profiles centralisation. The single canonical store is the DEFAULT, so
  // old (symlink-centralised) installs fold every per-agent store into the
  // canonical and record initial completion. Later boots still verify newly
  // discovered per-agent paths. Only when single-store is opted OUT do we fall
  // back to the legacy every-boot symlink sweep.
  bootJobs.start("auth-profile:prepare", async (signal) => {
    try {
      await bootRun("auth-profile:prepare", async () => {
        signal.throwIfAborted();
        const prepared = await prepareAuthProfilesForBoot({
          logger: log,
          afterPreparation: () => startAuthHealthCheck(log),
        });
        // A credential whose registration the config lost is put back, so the
        // router sees the provider as connected (see registration-reconcile.ts).
        const { flushRouterCaches } = await import("../agents/routing/router.js");
        await reconcileAuthProfileRegistrations(log, flushRouterCaches);
        return prepared;
      });
    } catch (err: unknown) {
      if (signal.aborted) {
        throw err;
      }
      log.warn(`[auth-profiles] locked boot migration failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // Hard-remove stale passthrough sessions -- store row + transcript + index
  // (72h retention, hourly sweep). Scoped to the `passthrough` agent only.
  startPassthroughReaper(log);

  // Provision default memory systems for the core team (main, coordinator,
  // general). Idempotent — skips agents whose memory is already registered
  // (canonical slug or legacy `engram` for upgraded mains). Runs once per
  // boot, after ensureCoreAgents has had a chance to register the agents.
  bootJobs.start("memory-systems:provision-core", async (signal) => {
    await sleepWithAbort(500, signal);

    try {
      const { provisionCoreAgentMemory } = await import("../agents/memory/core-provision.js");
      signal.throwIfAborted();
      await bootTime("memory-systems:provision-core", () => provisionCoreAgentMemory(log));
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
      log.warn(`[memory-systems] core-memory provisioning failed: ${String(err)}`);
    }

    signal.throwIfAborted();
    try {
      const { backfillMemoryRecallContracts, backfillPrimaryAgentMemoryMetadata } =
        await import("../knowledge/memory-systems.js");
      signal.throwIfAborted();
      const primaryBackfill = bootTimeSync("memory-systems:primary-agent-backfill", () =>
        backfillPrimaryAgentMemoryMetadata(),
      );
      if (primaryBackfill.length > 0) {
        log.info(
          `[memory-systems] backfilled primary-agent metadata for ${primaryBackfill.length} system(s): ` +
            primaryBackfill.map((entry) => `${entry.slug}=${entry.owner_agent_id}`).join(", "),
        );
      }
      const recallBackfill = bootTimeSync("memory-systems:recall-contract-backfill", () =>
        backfillMemoryRecallContracts(),
      );
      if (recallBackfill.updated.length > 0) {
        log.info(`[memory-systems] backfilled RECALL.md for ${recallBackfill.updated.length} system(s)`);
      }
      // A Space it skipped is logged by the backfill itself, once (`evt=memory-recall-backfill-skipped`).
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
      log.warn(`[memory-systems] boot contract backfill failed: ${String(err)}`);
    }
  });

  // One-shot backfill of the robust Fold binding (project_id / endpoint_url /
  // token_var). Idempotent — picks up any memory_systems rows that have
  // only the legacy slug-based fold_project set and copies in the UUID +
  // endpoint identity from the runtime-owned Fold source store. Runs after a
  // short delay so the initial source sync has a chance to land first.
  bootJobs.start("memory-systems:fold-backfill", async (signal) => {
    await sleepWithAbort(3000, signal);
    try {
      const { ensureContextSourceStoreReady, repairOrphanedLegacyContextSourceImports } =
        await import("../context-sources/service.js");
      signal.throwIfAborted();
      bootTimeSync("context-sources:legacy-import", () => ensureContextSourceStoreReady());
      const orphanRepair = bootTimeSync("context-sources:legacy-orphan-repair", () =>
        repairOrphanedLegacyContextSourceImports(),
      );
      if (orphanRepair.repairedSourceCount > 0 || orphanRepair.removedProjectSourceCount > 0) {
        log.info(
          `[context-sources] repaired ${orphanRepair.repairedSourceCount} orphaned legacy source(s) ` +
            `and removed ${orphanRepair.removedProjectSourceCount} stale project link(s)`,
        );
      }
      const { backfillFoldBinding } = await import("../knowledge/memory-systems.js");
      signal.throwIfAborted();
      const updated = bootTimeSync("memory-systems:fold-backfill", () => backfillFoldBinding());
      if (updated.length > 0) {
        log.info(`[memory-systems] backfilled Fold binding for ${updated.length} system(s): ${updated.join(", ")}`);
      }
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
      log.warn(`[memory-systems] fold-binding backfill failed: ${String(err)}`);
    }
  });

  // Fold binding heal (roll-to-fix for the k8s memory-systems-never-index
  // gap): runFoldBindingHealSweep, ONE-TIME per instance (persisted
  // heal-version marker next to update-db.json) — verify-and-heal every
  // memory-system binding + orphan-project sweep. Durable PVC corruption:
  // heal once.
  // There is no index report here any more (operator, 2026-09-04). It read
  // every fold-bound project's status and stats on EVERY boot to log one
  // line, and since #681 removed its reindex that line was all it produced —
  // 54.4s of wall in the first minute after a roll on tenant-1a2b3c4e 0.3.188,
  // read by nobody. The index state is answered on demand instead: the
  // Memories page's Rescan and the Fold health surfaces.
  // Delayed 10s so core-agent memory provisioning (500ms) and the fold
  // backfill (3s) land first; never blocks boot.
  // Timed with bootTimeLate rather than bootTime: this block starts 10s after
  // boot plus however long the fold container takes, which is routinely past
  // the profiler's wind-down, and a plain bootTime there records nothing --
  // no start line, no done line, no span in the timing JSON (F4, 0.3.187).
  bootJobs.start("fold-heal", async (signal) => {
    await sleepWithAbort(10_000, signal);
    try {
      const mainWs = resolveDefaultAgentWorkspaceDirSync(cfg);
      const { runFoldBindingHealSweep, runFoldNoChunksHeal, waitForFold } = await import("../knowledge/fold-heal.js");
      // The fold container boots in parallel and is routinely ~20-30s behind
      // the runtime; sweeping before it answers turns the whole roll-to-fix
      // pass into a no-op until the NEXT roll. Bounded wait; on timeout the
      // marker stays unwritten so the next boot retries.
      if (!(await waitForFold({ logger: log, signal }))) {
        return;
      }
      signal.throwIfAborted();
      // On a restart Fold may answer at once, before core-agents:provision has
      // registered the agent workspaces: wait for it, or the attach misses
      // the new ones until the next boot.
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        void agentWorkspacesSettled.then(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      signal.throwIfAborted();
      // Attach Fold to every agent workspace's `fold/` subdir that has no
      // project yet, now that Fold answers. A new project queues its first
      // index (foldAttach's initialIndex). Best effort, every boot; an
      // attached workspace is skipped.
      try {
        const { ensureFoldAttachedForAgentWorkspaces } = await import("../knowledge/fold-manager.js");
        const fa = await bootTimeLate("fold-heal:auto-attach", () => ensureFoldAttachedForAgentWorkspaces(log));
        if (fa.attached > 0) {
          log.info(`[workspace] auto-attached Fold to ${fa.attached} agent workspace(s)`);
        }
        if (fa.failed > 0) {
          log.warn(`[workspace] Fold auto-attach failed for ${fa.failed} workspace(s)`);
        }
      } catch (err) {
        log.warn(`[workspace] Fold auto-attach pass failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      signal.throwIfAborted();
      const sweep = await bootTimeLate("fold-heal:binding-sweep", () =>
        runFoldBindingHealSweep({ mainWorkspace: mainWs, logger: log }),
      );
      if (!sweep.ran && sweep.reason && sweep.reason !== "already_done") {
        log.info(`[fold-heal] binding sweep skipped (${sweep.reason})`);
      }
      // Context-source availability (#700, T-1210): reconcile every stored
      // fold_source against its endpoint's live project list, and remove the
      // rows that have been missing past the window. Rides this block's
      // cadence -- one paged GET /projects per endpoint, nothing at search
      // time. When an endpoint does not answer (e.g. Fold busy with boot
      // reindex), rows keep their last state until repeated misses and a
      // bounded short-backoff retry job checks again within minutes instead of
      // waiting for the next boot.
      signal.throwIfAborted();
      let initialAvailabilitySweep: Awaited<
        ReturnType<(typeof import("../context-sources/service.js"))["reconcileFoldSourceAvailability"]>
      > | null = null;
      let initialAvailabilityFailed = false;
      try {
        const { reconcileFoldSourceAvailability } = await import("../context-sources/service.js");
        const sweep = await bootTimeLate("fold-heal:source-availability", () =>
          reconcileFoldSourceAvailability({ signal }),
        );
        initialAvailabilitySweep = sweep;
        // Unconditional: a quiet run that logs nothing is indistinguishable
        // from a sweep that stopped running (F4, 0.3.187).
        log.info(sweep.line);
      } catch (err) {
        if (signal.aborted) {
          throw err;
        }
        initialAvailabilityFailed = true;
        log.warn(`[fold-sources] availability sweep failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (
        initialAvailabilityFailed ||
        (initialAvailabilitySweep &&
          initialAvailabilitySweep.endpoints.answered < initialAvailabilitySweep.endpoints.total)
      ) {
        const [{ retryFoldSourceAvailability }, { reconcileFoldSourceAvailability }] = await Promise.all([
          import("../context-sources/availability.js"),
          import("../context-sources/service.js"),
        ]);
        signal.throwIfAborted();
        bootJobs.start("fold-sources:availability-retry", (retrySignal) =>
          retryFoldSourceAvailability({
            run: () => reconcileFoldSourceAvailability({ signal: retrySignal }),
            initialSweep: initialAvailabilitySweep ?? undefined,
            signal: retrySignal,
            logger: log,
          }),
        );
      }
      // Retry failed initial-index files at gateway start ONLY when a usable
      // chat model is connected and the project's `/projects/:id/health` report
      // shows failed files. A normal restart with nothing failed queues zero
      // reindexes. Push-route failures carry no `index_failed` marker in Fold
      // today, so this boot check covers walk-path failures only; the
      // first-model watcher is the main cover.
      signal.throwIfAborted();
      try {
        await bootTimeLate("fold-heal:failed-files-reindex", () =>
          reindexFailedFoldProjectsOnStartup({ logger: log, signal }),
        );
      } catch (err) {
        if (signal.aborted) {
          throw err;
        }
        log.warn(
          `[fold-startup-reindex] failed-files reindex check failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // One-time no-chunks marker heal (pre-fold-0.5.50 backlog). Waits out
      // the first minute after boot — an unattended background pass, never
      // part of startup — then paces itself project by project. Detached
      // promise, so nothing here blocks and a failure only logs.
      await sleepWithAbort(45_000, signal);
      const heal = await runFoldNoChunksHeal({ mainWorkspace: mainWs, logger: log });
      if (!heal.ran && heal.reason && heal.reason !== "already_done") {
        log.info(`[fold-heal] no-chunks heal skipped (${heal.reason})`);
      }
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
      log.warn(`[fold-heal] boot sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // Prompt captures out of Fold (#730). Legacy attachments index a workspace
  // ROOT with an empty exclude list, so every session's 150-200 KB prompt dump
  // is chunked by byte cuts and summarised through the gateway -- on one
  // tenant, 589 captures across four projects. New attachments carry the
  // excludes from birth (`foldAttach`); this is the one-time pass for the ones
  // that predate them. It CHANGES each project's exclude list, which is a
  // source change Fold acts on as it sees fit, and reads no status, stats or
  // health of its own (#681). Own marker, own block: nothing here alters what
  // the fold-heal sweep above does or when.
  // Already-indexed captures stay until an operator rebuilds the project.
  bootJobs.start("fold-captures:exclude-sweep", async (signal) => {
    await sleepWithAbort(30_000, signal);
    try {
      const mainWs = resolveDefaultAgentWorkspaceDirSync(cfg);
      const { waitForFold } = await import("../knowledge/fold-heal.js");
      if (!(await waitForFold({ logger: log, signal }))) {
        return;
      }
      signal.throwIfAborted();
      const { runFoldCaptureExcludeSweep } = await import("../knowledge/fold-workspace-excludes.js");
      const sweep = await bootTimeLate("fold-captures:exclude-sweep", () =>
        runFoldCaptureExcludeSweep({ mainWorkspace: mainWs, logger: log }),
      );
      if (sweep.ran && (sweep.updated > 0 || sweep.failed > 0)) {
        log.info(
          `[fold-captures] exclude sweep: ${sweep.updated} updated, ${sweep.unchanged} already set, ${sweep.missing} missing, ${sweep.failed} failed`,
        );
      }
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
      log.warn(`[fold-captures] exclude sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // Old prompt captures out of the customers' workspaces (#730). Until this
  // release every model call wrote a 150 to 200 KB prompt dump to
  // `<workspace>/captures/` and `<workspace>/.prompt-capture.json`, and nothing
  // deleted one: 16,141 files (~1.9 GB) on 2026-09-14. The
  // writer no longer targets a workspace at all -- captures go under the
  // agent's state directory now, and only with `diagnostics.promptCapture` on
  // -- so nothing recreates these behind the sweep, whatever order boot runs
  // in. It counts before it deletes: an instance-wide total it cannot explain
  // refuses the whole run, a single workspace over its ceiling is skipped by
  // name while the rest are swept; own marker, own block.
  bootJobs.start("prompt-captures:cleanup", async (signal) => {
    await sleepWithAbort(45_000, signal);
    try {
      const mainWs = resolveDefaultAgentWorkspaceDirSync(cfg);
      const { runPromptCaptureCleanup } = await import("../workspaces/prompt-capture-cleanup.js");
      signal.throwIfAborted();
      const cleanup = await bootTimeLate("prompt-captures:cleanup", () =>
        runPromptCaptureCleanup({ mainWorkspace: mainWs, logger: log }),
      );
      if (cleanup.ran && cleanup.files > 0) {
        log.info(
          `[prompt-capture-cleanup] removed ${cleanup.files} old capture files from ${cleanup.workspaces} workspaces`,
        );
      }
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
      log.warn(`[prompt-capture-cleanup] sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // ── Onboarding status cache ─────────────────────────────────────────
  // Check once at startup, cache the result. The onboarding.status RPC
  // re-reads the state file when the cached value is false so completion
  // mid-pod-life is observed without a runtime restart.
  // Two signals: workspace-state.json has setupCompletedAt, OR
  // BOOTSTRAP.md doesn't exist (legacy installs that completed before
  // the marker was introduced).
  {
    const wsDir = resolveDefaultAgentWorkspaceDirSync(cfg);
    const statePath = playerOneWorkspaceStatePath(wsDir);
    const bootstrapPath = nodePath.join(wsDir, "BOOTSTRAP.md");
    const done = bootTimeSync("onboarding:cache-check", () => {
      let d = false;
      try {
        const raw = fsSync.readFileSync(statePath, "utf-8");
        d = raw.includes('"setupCompletedAt"');
      } catch {
        /* no state file */
      }
      if (!d) {
        try {
          fsSync.accessSync(bootstrapPath);
        } catch {
          d = true;
        }
      }
      return d;
    });
    setOnboardingDone(done);
  }

  // ── Update gate (boot-time, once per runtime process) ────────────────
  // Reads update-db.json next to main's workspace-state.json, compares to
  // the current build version, and drops UPDATE.md into main's workspace
  // if the version moved forward. Cleared permanently via site_admin
  // (clear_update) or the update.clear RPC. Escape hatch:
  // PLAYER_ONE_UPDATE_GATE=off|skip|disabled.
  //
  // Before onboarding completes, only seed a missing update-db.json at the
  // current version. After onboarding, run the full pending-update check.
  {
    const mainWs = resolveDefaultAgentWorkspaceDirSync(cfg);
    const currentVersion = getPlayerOneBuildInfo().version;
    if (!isOnboardingDone()) {
      bootJobs.start("update-gate:seed", async (signal) => {
        try {
          const result = await bootRun("update-gate:seed", async () => {
            signal.throwIfAborted();
            return seedUpdateDbIfMissing({ mainWorkspace: mainWs, currentVersion, logger: log });
          });
          if (!result) {
            log.info(`[update-gate] onboarding not complete -- update db already seeded`);
          }
        } catch (err) {
          if (signal.aborted) {
            throw err;
          }
          log.warn(`[update-gate] install seed failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
    } else {
      bootJobs.start("update-gate:check", async (signal) => {
        try {
          await bootRun("update-gate:check", async () => {
            signal.throwIfAborted();
            return checkUpdateGate({
              mainWorkspace: mainWs,
              currentVersion,
              shippedUpdatesDir: resolvePlayerOneShippedUpdatesDir(),
              logger: log,
            });
          });
        } catch (err) {
          if (signal.aborted) {
            throw err;
          }
          log.warn(`[update-gate] check failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
    }
    setUpdateGateTarget(mainWs, currentVersion);
  }

  // ── Jiti warm-up + readiness gate ───────────────────────────────────
  // Warm-up always runs in the background and drives an explicit state file.
  // Health checks stay fast because they read the state, but readiness only
  // flips once the model-catalog compile path has completed successfully.
  // Not one of `bootJobs`: the warm-up belongs to the process, not to this
  // boot. One promise serves every boot an in-process restart makes, and its
  // two readiness files are replaced whole (gateway-warmup.ts).
  void ensureGatewayWarmup({ logger: log, runtime: { process: { isGateway: true } } });

  // ── Diagnostics heap snapshot retention + headless boot capture ──────
  // Wire the boot profiler's peak heap capture onto the protected pipeline,
  // prune any expired (>1 hour), excess (>2), or orphaned temporary snapshots
  // on every boot, and run the periodic retention timer so snapshots do not
  // linger on disk past 1 hour even without another capture.
  setBootPeakHeapSnapshotCapture(async (filename) => await captureHeapSnapshot({ filename }));
  void pruneHeapSnapshots()
    .then((res) => {
      if (res.prunedCount > 0) {
        log.info(
          `[heap] boot retention pruned ${res.prunedCount} snapshot file(s) (${Math.round(res.prunedBytes / 1048576)}MB)`,
        );
      }
    })
    .catch((err) => {
      log.warn(`[heap] boot retention prune failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  startHeapSnapshotRetentionTimer({
    onPruned: (res) => {
      log.info(
        `[heap] timer retention pruned ${res.prunedCount} snapshot file(s) (${Math.round(res.prunedBytes / 1048576)}MB)`,
      );
    },
    onError: (err) => {
      log.warn(`[heap] timer retention prune failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  // PLAYER_ONE_BOOT_HEAPSNAPSHOT=1 logs the memoryUsage breakdown and writes a heap
  // snapshot into <stateDir>/diagnostics/heapsnapshots ~60s after boot (steady state),
  // so the resident base can be attributed by constructor offline. Gated; no-op unless set.
  if (process.env.PLAYER_ONE_BOOT_HEAPSNAPSHOT === "1") {
    const t = setTimeout(() => {
      void (async () => {
        try {
          const mu = process.memoryUsage();
          const mb = (n: number) => Math.round(n / 1048576);
          log.info(
            `[heap] rss=${mb(mu.rss)}MB heapUsed=${mb(mu.heapUsed)}MB heapTotal=${mb(mu.heapTotal)}MB ` +
              `external=${mb(mu.external)}MB arrayBuffers=${mb(mu.arrayBuffers)}MB`,
          );
          const result = await captureHeapSnapshot({
            filenamePrefix: `heap-boot-${Math.round(process.uptime())}s`,
          });
          if (result.ok) {
            log.info(`[heap] snapshot written: ${result.path} (${result.sizeMB}MB, ${result.elapsedMs}ms)`);
          } else {
            log.warn(`[heap] capture skipped/failed (${result.code}): ${result.message}`);
          }
        } catch (err) {
          log.warn(`[heap] capture failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      })();
    }, 60_000);
    t.unref?.();
  }

  // Suppress base prompt sections handled by skills or channel injection.
  // Set at boot so it's available when buildAgentSystemPrompt runs
  // (which happens before the before_prompt_build hook).
  setPromptSuppressSections(new Set(["replyTags", "messaging", "heartbeats"]));
}
