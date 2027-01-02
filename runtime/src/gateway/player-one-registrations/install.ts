/**
 * THE FLIP (plugin-migration chunk 23): the team-orchestration plugin's
 * `register()` body, verbatim, run by the runtime itself.
 *
 * `server.impl.ts` calls `installPlayerOneRegistrations` once per process, at the
 * exact position the plugin loader used to run `register()` -- after
 * `runPlayerOneBootSequence`, inside the before-plugins mark, ahead of
 * `loadGatewayPlugins` -- so every registration lands before the advertised
 * method list is snapshotted, before the loader's core-collision snapshot,
 * and before anything can dispatch.
 *
 * The recording api maps each registration onto the core path that already
 * carried its family:
 *   - registerGatewayMethod  -> registerCoreGatewayHandler (same map core
 *     methods dispatch from; names returned for the advertised list)
 *   - registerTool           -> registerCoreToolFactory (ruling R1; the
 *     tool-registry probe wrap in the body layers on top, verbatim)
 *   - on                     -> recorded, then replayed as ONE core hook
 *     installer PREPENDED to the installer list -- plugin typed hooks always
 *     ran before the core trio, and prepending keeps that order whichever
 *     side-effect import evaluates first
 *   - registerService        -> registerCoreService (started by
 *     startPluginServices after the registry's entries)
 *   - registerHttpRoute      -> registerCoreHttpRoute
 *   - runtime                -> createPluginRuntime(), the same factory the
 *     loader handed plugins
 *   - logger                 -> the "plugins" subsystem logger the loader
 *     used, so log output is unchanged
 *   - config                 -> the startup config, as the loader passed it
 *
 * The ownership gate ("process owns no runtime lifecycle") retired with the
 * loader path: this module only runs inside the runtime process, by
 * construction. Everything else in the body is VERBATIM from
 * plugin/index.ts, comments included -- where a comment says "plugin", read
 * it as this flipped registration surface.
 */
import { withFailureTextForChat } from "../../agents/run-failure-for-chat.js";
import { loadAgentOwnershipCache } from "../../agents/sandbox/ownership.js";
import { syncSystemAgentProjectPolicy } from "../../agents/tags/store.js";
import { createActiveRunsTool } from "../../agents/tools/active-runs.js";
import { registerAllOnBoot as registerDynamicToolsOnBoot } from "../../agents/tools/dynamic/registrar.js";
import { loadSecretStoreCache } from "../../agents/tools/dynamic/secret-store.js";
import { createFlowStepTool } from "../../agents/tools/flowdown/flow-step.js";
import { handleFlowdownCheckCapabilities } from "../../agents/tools/flowdown/flowdown-check-capabilities.js";
// Flowdown linting RPC handlers (one-line stubs registered here so the
// pair stays close to the other flowdown.* glue below).
import { handleFlowdownLint } from "../../agents/tools/flowdown/flowdown-lint.js";
import { createHarnessSetupTool } from "../../agents/tools/harness-setup.js";
import { createFlushModelCachesTool, registerModelCacheFlushMethod } from "../../agents/tools/model-cache-flush.js";
// Misc glue (cache primers + dynamic tools + site settings)
import { loadToolConfigCache } from "../../agents/tools/registry/agent-tool-config.js";
import { recordPluginTool } from "../../agents/tools/registry/catalog.js";
import { registryProbeContext } from "../../agents/tools/registry/probe-context.js";
// The sessions domain is runtime-owned (runtime src/sessions, src/chat-catalog,
// src/agents/tools/sessions); the plugin still registers its hooks and tools
// and starts its reaper, through the migration seam, until chunks 22 and 23
// take those registrations too.
import { createContextUsageTool } from "../../agents/tools/sessions/context-usage.js";
import { createSessionIndexRepairTool } from "../../agents/tools/sessions/session-index-repair.js";
import {
  createSessionsAdoptTool,
  createSessionsBatchTool,
  createSessionsCacheStatusTool,
  createSessionsDeleteTool,
  createSessionsFindResetStubsTool,
  createSessionsRecoverAllTool,
  createSessionsReloadTool,
  createSessionsRepointTool,
  createSessionsRestoreFromArchiveTool,
  createSessionsRestoreFromTrashTool,
} from "../../agents/tools/sessions/session-recovery.js";
import { createSubagentRunsTool } from "../../agents/tools/subagent-runs.js";
import { startAppliedStagingSweep } from "../../backup/applied-staging-sweep.js";
// Backup / Restore — selective export/import. Static imports so the runtime
// methods register SYNCHRONOUSLY inside register() (see the registration block
// below). Registering them via a deferred bootRun lost the race against the
// runtime's one-time handler-map snapshot, which is why backup.* surfaced as
// "unknown method". Keep these eager.
import { registerBackupGatewayMethods } from "../../backup/gateway.js";
import { scheduleRestoreReconcile } from "../../backup/restore-reconcile-gate.js";
import { startBackupTtlCleaner } from "../../backup/ttl-cleaner.js";
// Flow runtime v3 + v4 wiring (each is a small registerXxx(api) call;
// keeping them inline keeps the boot order obvious to a reader).
import { setupOperatorChannel } from "../../channels/operator/setup.js";
import { sessionIndexReassignProject } from "../../chat-catalog/session-index.js";
import { createEngramCoordinatorClientService } from "../../engram/coordinator-bridge.js";
import { lookupFlowWebhookFacts } from "../../flowdown/ingress/flow-webhook-facts.js";
import { registerFlowdownUiRpcs } from "../../flowdown/rpc.js";
import { registerFlowRuntimeAskReplyHost } from "../../flowdown/runtime/ask-reply-host.js";
import {
  getRuntimeCapabilities as getRuntimeCapabilitiesV4,
  listFeatureStatuses as listFeatureStatusesV4,
} from "../../flowdown/runtime/capabilities.js";
import { bindEventBus as bindEventBusV4 } from "../../flowdown/runtime/event-bus.js";
import { lookupFlowConnectionFacts } from "../../flowdown/runtime/flow-connection-facts.js";
import { registerFlowRuntimeHealingHost } from "../../flowdown/runtime/healing-host.js";
import { createPluginSubagentBackend } from "../../gateway/loopback/subagent-backend.js";
import { installPassthroughHook } from "../../gateway/passthrough-hooks.js";
import { setBootLogger } from "../../infra/boot-profiler.js";
import { bootTime, bootTimeSync, bootRun } from "../../infra/boot-profiler.js";
import { createOrchestrationService } from "../../jobs/orchestrator/orchestrator.js";
import { installWorkerLedgerHooks } from "../../jobs/orchestrator/worker-ledger-hooks.js";
import { startResourcePressureWatcher } from "../../jobs/resource/pressure-watcher.js";
// RPC groups (one module per `<namespace>.*`)
import { registerJobRpcs } from "../../jobs/rpc-job.js";
import { startJournalPrune } from "../../journal/prune.js";
import { createMemorySpaceProviderService } from "../../knowledge/memory-space-provider.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
// Glue: each helper owns its block end-to-end. The slim register() below is
// just a top-to-bottom orchestration of these calls. The one-shot boot
// sequence is the gateway's own now (runtime/src/gateway/player-one-boot.ts,
// chunk 23) -- what remains here is REGISTRY work: the pieces that must be
// recorded on every plugin registry generation.
import { setGlobalPluginLogger } from "../../logging/tagged-log.js";
import { getPlayerOneBuildInfo as getBuildInfo } from "../../platform/build-info.js";
import { registerComponentVersionsRpc } from "../../platform/component-versions.js";
import {
  registerCoreHookInstallersBefore,
  registerCoreHttpRoute,
  registerCoreService,
  registerCoreToolFactory,
  type CoreService,
  type CoreToolFactory,
} from "../../plugins/core-registrations.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import type { PlayerOnePluginApi, PluginLogger } from "../../plugins/types.js";
import { removeProjectAvatarImage } from "../../projects/avatars.js";
import { reconcileOrphanProjectLinks, registerOrchestrationEntityPresenceChecks } from "../../projects/entity-links.js";
import { onProjectsChanged } from "../../projects/events.js";
import { installLlmCaptureHooks } from "../../sessions/llm-capture-hooks.js";
import { installPublicChatMarkHooks } from "../../sessions/public-chat-mark-hooks.js";
import { installSessionIndexHooks } from "../../sessions/session-index-hooks.js";
import { hasSessionBelow } from "../../sessions/session-subtree.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { installUiCardsAtBoot } from "../../ui-cards/boot.js";
import { startVaultAuditTrimSweep } from "../../vault/audit-trim-sweep.js";
import { registerVaultFlowConnectionLookup } from "../../vault/flow-connection-grant.js";
import { registerVaultFlowWebhookLookup } from "../../vault/flow-webhook-grant.js";
import { registerPlayerOneVaultReferenceSources } from "../../vault/reference-sources.js";
import { registerPhoneLineAdminMethods } from "../../voice/telephony/admin-methods.js";
import { installTelephonyAtBoot } from "../../voice/telephony/boot.js";
import { workspaceCallerContext } from "../../workspaces/access.js";
import type { BootJobs } from "../boot-jobs.js";
import { registerCoreGatewayHandler } from "../server-methods.js";
import { registerCoordinatorSpawnGuard } from "./coordinator-spawn-guard.js";
import { startCredentialDegradationWatcher } from "./credential-degradation-watcher.js";
import { installFlowRuntimeCredentialExecutor } from "./flow-runtime-credential-executor.js";
import { startFlowCronScheduler } from "./flowCronScheduler.js";
import { registerFlowProviderGateway } from "./flowProviderRuntime.js";
import { registerFlowRuntimeGateway } from "./flowRuntimeGateway.js";
import { registerFlowTriggerGateway } from "./flowTriggerRuntime.js";
import { registerMediaWorkspaceReferenceHooks } from "./media-workspace-references.js";
import { notifyOperator } from "./runtime/askHuman.js";
import { registerAskHumanVerbs as registerAskHumanVerbsV4 } from "./runtime/askHuman.js";
import { registerAskVerbs as registerAskVerbsV4 } from "./runtime/asks.js";
import {
  createContactsManageTool as createContactsManageToolV4,
  createContactListsManageTool as createContactListsManageToolV4,
} from "./runtime/contactsAgentTools.js";
import { registerContactsGateway as registerContactsGatewayV4 } from "./runtime/contactsGateway.js";
import { registerContactsVerbs as registerContactsVerbsV4 } from "./runtime/contactsVerbs.js";
import { parseReplyAgainstSchema } from "./runtime/dispatcher.js";
import { startDispatcher as startDispatcherV4 } from "./runtime/dispatcher.js";
// The mediator scaffolding (ensureMediatorAgent / complete_ask / fail_ask /
// touch / extend tools / spawnFreshMediator / the flow-ask-mediator skill /
// the auto-provisioned `mediator` system agent) is gone — see
// private-repo/1p/plans/flowdown-v5/ § 10. ask_human now sends the question
// on the resolved channel and the dispatcher matches the next inbound on
// that conversation to the pending ask. There is no LLM-in-the-middle that
// can self-answer from context, so the verbs that existed to let it do
// that aren't needed.
import { createFlowBuildTool as createFlowBuildToolV4 } from "./runtime/flowBuildTool.js";
import { createFlowInstantiateTool } from "./runtime/flowInstantiateTool.js";
import { createFlowPatchTool } from "./runtime/flowPatchTool.js";
import { createFlowResponseTool } from "./runtime/flowResponseTool.js";
import {
  createFlowRunsStartTool as createFlowRunsStartToolV4,
  createFlowRunsGetTool as createFlowRunsGetToolV4,
  createFlowRunsListTool as createFlowRunsListToolV4,
  createFlowDescribeTool as createFlowDescribeToolV4,
  createFlowRunsEventsTool as createFlowRunsEventsToolV4,
  createFlowRunsTreeTool as createFlowRunsTreeToolV4,
  createFlowRunsClearTool as createFlowRunsClearToolV4,
} from "./runtime/flowRunsTool.js";
import { registerSessionParticipantsGateway } from "./runtime/sessionParticipantsGateway.js";
import { registerCoreVerbs as registerCoreVerbsV4 } from "./runtime/verbs.js";
// Hooks
import { installSilentExitReminderHook } from "./silent-exit-reminder.js";
import { registerSpawnNoopGuard } from "./spawn-noop-guard.js";
import { ensureToolsDenied, registerToolDenyHook } from "./tool-deny.js";
import { installUnattendedPromiseGuard } from "./unattended-promise-guard.js";
import { registerWebhookIngressRoute } from "./webhooks/webhookIngress.js";
import { registerWebhookVerbs } from "./webhooks/webhookVerbs.js";

type PlayerOneRegistrationsInput = {
  cfg: PlayerOnePluginApi["config"];
  log?: PluginLogger;
  /** The booting gateway's owner of the jobs it does not await (`gateway/boot-jobs.ts`). */
  bootJobs: BootJobs;
};

/**
 * The register-once guard (deploy 63's rule: a repeat is a no-op, never a
 * throw; refusal is for cross-owner collisions). `runGatewayLoop`'s
 * in-process restart arm -- the fallback when a full process respawn fails
 * or is disabled, reachable live from config.patch/apply, the runtime tool,
 * site-admin and /restart -- calls `startGatewayServer` again in the SAME
 * module graph, and a second pass here would hit
 * `registerCoreGatewayHandler`'s cross-owner refusal on its own names
 * ("core runtime method already registered: platform.versions") and crash
 * the restarted boot. install.test.ts carries the register-twice case.
 *
 * ON A PROCESS-WIDE SLOT, not in this module. Most of what the body writes
 * lives on process-wide slots too (`plugins/core-registrations.ts`: tool
 * factories, services, hook installers, routes), so a second module graph
 * that reached this function with a guard of its own would have found it
 * clear and recorded every one of them again: each core tool twice, each
 * service started twice. Avoiding plugin double-evaluation forbids exactly
 * that module-local memo. The one per-graph registry here is
 * the core gateway handler map, and a graph that is not serving has no use
 * for it.
 */
const installState = resolveGlobalSingleton<{ result: { methodNames: string[] } | null }>(
  Symbol.for("player-one.gateway.player-one-registrations.installed"),
  () => ({ result: null }),
);

/** Test-only: forget the once-guard, for suites that also reset the core registries. */
export function resetPlayerOneRegistrationsInstallForTests(): void {
  installState.result = null;
}

export function installPlayerOneRegistrations({ cfg, log, bootJobs }: PlayerOneRegistrationsInput): {
  methodNames: string[];
} {
  if (installState.result) {
    (log ?? createSubsystemLogger("plugins")).info(
      "[player-one-registrations] already installed in this process; repeat pass is a no-op",
    );
    return installState.result;
  }
  const methodNames: string[] = [];
  const hookRecords: Array<{ event: string; handler: unknown; opts?: unknown }> = [];
  const logger = log ?? createSubsystemLogger("plugins");
  const api = {
    id: "team-orchestration",
    name: "Job Orchestration",
    source: "core",
    registrationMode: "full",
    config: cfg,
    pluginConfig: {},
    logger,
    runtime: createPluginRuntime(),
    registerTool(factory: CoreToolFactory, key?: string) {
      registerCoreToolFactory(factory, key);
    },
    registerGatewayMethod(name: string, handler: unknown) {
      registerCoreGatewayHandler(name, handler as never);
      methodNames.push(name);
    },
    registerHttpRoute(params: unknown) {
      registerCoreHttpRoute(params as never);
    },
    on(event: string, handler: unknown, opts?: unknown) {
      hookRecords.push({ event, handler, opts });
    },
    registerService(service: CoreService) {
      registerCoreService(service);
    },
  } as any; // the verbatim body treats this as the plugin api; the parity suite pins the surface

  // ── Registry-facing remnants of the old runBootSequence ─────────────
  // The one-shot boot side effects run from the runtime now
  // (runtime/src/gateway/player-one-boot.ts, before loadGatewayPlugins), so this
  // block keeps ONLY what must be recorded on every registry generation, in
  // the same relative order the boot sequence registered it.
  setBootLogger(api.logger);
  const buildInfo = getBuildInfo();
  api.logger.info(`[plugin] build: ${buildInfo.commit} @ ${buildInfo.builtAt}`);
  const stateDir = api.runtime.state.resolveStateDir();

  // The `platform.versions` RPC over the runtime's component-versions cache
  // (the cache itself starts in runtime boot).
  registerComponentVersionsRpc(api);

  // Ensure denied tools are in the config (persisted). The one-shot guard is
  // gone with the boot move: register() runs once per registry generation
  // (register-once loader), the writer is lock-serialised and SKIP_WRITE
  // idempotent, so the at-most-three sequential generation passes are safe.
  // The whole tool-deny module moves to the runtime with the hook remnants.
  // Deliberately NOT routed through the boot limiter (bootRun): its runtime
  // is dominated by waiting its turn on the shared config lock (near-zero
  // CPU), and a lock waiter camping one of the two boot-gate slots stalls
  // unrelated boot tasks -- the 0.3.120 trace showed an 18.8s slot hold for
  // a SKIP_WRITE no-op.
  // Owned by the gateway's boot jobs, so its close waits for it or stops it
  // before the write: it once outlived a closed test gateway and created the
  // next test's config (v4.0.9 battery). Registration runs once per process,
  // so a write cancelled by an in-process restart waits for the next process.
  bootJobs.start("tools-denied", (signal) => bootTime("tools-denied", () => ensureToolsDenied(api.logger, signal)));
  bootTimeSync("guards:register", () => {
    registerToolDenyHook(api);
    registerCoordinatorSpawnGuard(api);
    registerSpawnNoopGuard(api);
    registerMediaWorkspaceReferenceHooks(api);
  });

  // Do not process-global guard this registration. Under the old loader the
  // first evaluation could belong to a short-lived registry the runtime never
  // starts; under the generation loader (chunk 23, 2026-08-30) every register()
  // pass extends its generation's ONE shared registry, so a service recorded by
  // an earlier scoped pass IS in the registry the runtime serves and starts --
  // pinned by "starts a service registered by an earlier scoped pass exactly
  // once" in runtime/src/plugins/loader.register-once.test.ts. The rule stands
  // either way: register() runs once per generation, and a NEW generation
  // (fresh discovery after an install) must record the service again, which a
  // process-global guard would prevent.
  api.registerService(
    createOrchestrationService({
      subagentRun: (params) => api.runtime.subagent.run(params),
      sessionInputDeliver: (params) => api.runtime.sessionInput.deliver(params),
    }),
  );
  api.registerService(createMemorySpaceProviderService(api));
  api.registerService(createEngramCoordinatorClientService(api));
  // Resource pressure alerts (#138): operator notifications by tier + the
  // critical "resource guard" chat. Internally globalThis-guarded, so the
  // multi-callsite plugin loading cannot double-subscribe.
  startResourcePressureWatcher(api);
  startCredentialDegradationWatcher(api);

  // --- Wrap api.registerTool so every plugin tool definition lands in
  // the tool-registry (used by tools_search and context_search "tool"
  // source). The wrapper invokes the factory with a stub ctx to extract
  // name/description/parameters; if the factory needs real ctx and throws,
  // we silently skip registry insertion (the tool still registers normally).
  // MUST run before any registerTool call below.
  // The probed name is also the factory's registration key, so a repeat of the
  // same tool is one registration (core-registrations.ts).
  {
    const origRegisterTool = api.registerTool.bind(api) as (factory: CoreToolFactory, key?: string) => void;
    const stubCtx = registryProbeContext();
    api.registerTool = (factory: CoreToolFactory) => {
      let key: string | undefined;
      try {
        const def = factory(stubCtx);
        if (def && typeof def === "object" && !Array.isArray(def)) {
          recordPluginTool(def);
          key = def.name;
        }
      } catch {
        /* factory needs real ctx -- skip registry capture */
      }
      return origRegisterTool(factory, key);
    };
  }
  // Every registration below goes through this view of the recorder, TYPED:
  // `api` is `any` for the verbatim body's helpers, and `any` is what let a tool
  // whose `execute` took `(params)` alone compile and then read the call id as
  // its params in a real run (the connections tool, 2026-09-21). The same
  // object, so the wrap above still applies, and still a `.registerTool(` call,
  // which is what the static tool inventory reads
  // (platform-tests/unit/agent-tool-reachability-inventory.test.ts).
  const tools: { registerTool: (factory: CoreToolFactory) => void } = api;

  bootTimeSync("vault:reference-sources", () => registerPlayerOneVaultReferenceSources());
  // Wire the global tagged-logger sink so tools executed via the tool
  // registry (which don't receive `api` per call) can emit structured
  // [orch]/[task-claim]/etc. log lines without threading the logger
  // through every helper. See plugin/src/log.ts.
  setGlobalPluginLogger(api.logger);

  // The 163 agent tools are CORE tool factories now
  // (runtime/src/agents/tools/core-tools-install.ts, chunk 23, ruling R1):
  // resolvePluginTools appends them after the registry's entries, and the
  // installer records each definition into the tool registry itself.

  // The /trace command is the runtime's own core command
  // (runtime/src/agents/registry/trace-command-install.ts, chunk 23).

  // Player One's HTTP surface is registered by the runtime itself as CORE routes
  // (runtime/src/gateway/player-one-http/, chunk 23, ruling R1).

  // Keep user-facing background-work claims tied to a coordinator or helper
  // turn that the runtime durably accepted during this conversation turn, or
  // to a timer the chat set that has a callback still to come. A
  // sentence that only reports a start is held against the sessions the
  // runtime holds below the speaker, so a report about an earlier turn's
  // worker is not struck.
  installUnattendedPromiseGuard(api, { hasSessionBelow });

  // subagent_ended hook: nudge a worker that ended its run without
  // closing a claimed task (silent-exit recovery). Reuses the
  // auto-bump marker to suppress the false completion announce.
  installSilentExitReminderHook(api);
  installWorkerLedgerHooks(api);

  // after_tool_call + llm_input + llm_output (prompt capture): a runtime
  // module since chunk 09 series B, installed from here because core has no
  // typed-hook registration yet (chunk 22). Same line, same order.
  installLlmCaptureHooks(api);

  // --- Flowdown linting (UI) ---
  registerModelCacheFlushMethod(api);
  api.registerGatewayMethod("flowdown.lint", handleFlowdownLint);
  api.registerGatewayMethod("flowdown.checkCapabilities", handleFlowdownCheckCapabilities);

  // --- Flowdown engine (UI + tools) ---
  // The healing host goes on its slot before anything that can fail a run is
  // registered: a run that fails between boot and registration would find no
  // host and record `healing_unavailable` instead of being healed.
  // Completing a human ask needs one plugin capability: turning a prose reply
  // into the ask's schema. Registered here rather than threaded, which is what
  // retired the module-level `_gatewayApi` handle in flowRuntimeGateway.ts.
  registerFlowRuntimeAskReplyHost({
    parseReplyAgainstSchema: (params) =>
      parseReplyAgainstSchema(
        api,
        params.ownerRunId,
        params.schema,
        params.replyText,
        params.ownerStep,
        params.channel,
      ),
    info: (message: string) => api.logger?.info?.(message),
    warn: (message: string) => api.logger?.warn?.(message),
  });
  registerFlowRuntimeHealingHost({
    createSubagentBackend: () => createPluginSubagentBackend(api),
    notifyOperator: (message: string) => notifyOperator(api, message),
    warn: (message: string) => api.logger?.warn?.(message),
  });
  installFlowRuntimeCredentialExecutor();
  // UI cards (private-repo/1p/plans/ui-cards/): the store over 1p.db, the acceptor the
  // doors call, the per-run tool factories and the answer watcher, wired to
  // the catalogue, the expander and the vendored schemas. After the
  // migrations (the table is in place) and before the first run.
  bootTimeSync("ui-cards:install", () => installUiCardsAtBoot());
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
      api.logger?.warn?.(`[runtime] feature "${name}" is unavailable: ${status.reason ?? "(no reason)"}`);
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
  // UI-facing CRUD methods for the /manage/contacts page (runtime
  // namespace `contacts.*` and `contacts.lists.*`). Mirrors the
  // agent-tool surface so the UI and the LLM stay in lockstep.
  registerContactsGatewayV4(api);
  // A shared chat's participants joined with their contacts' current names
  // (`session.participants.get`), read once when the chat opens.
  registerSessionParticipantsGateway(api);
  registerWebhookVerbs(api);
  registerWebhookIngressRoute(api);
  // The Vault checks a request for a webhook's grant against the flow it names,
  // and cannot import the flow catalogue itself (it sits under provider-auth).
  registerVaultFlowWebhookLookup(lookupFlowWebhookFacts);
  registerVaultFlowConnectionLookup(lookupFlowConnectionFacts);
  // Phone lines: the rows persist, the process state does not. Re-arm each
  // line's webhook callback, the exit listener and the hang-up method, and
  // bring the calls table and the registry back into agreement.
  bootTimeSync("phone-lines:boot", () => installTelephonyAtBoot(api));
  // The Admin > Communications page's phone-line methods (list, calls, update,
  // test, remove), owner-only like phoneLine.end and thin over the same code.
  registerPhoneLineAdminMethods(api);
  startDispatcherV4(api);

  // §15 lifecycle: rehydrate the runs a restart interrupted (operator ruling,
  // 2026-09-02 -- flow runs must survive a platform restart). Suspended runs
  // holding a persisted continuation come back; only a run with nothing
  // outstanding is settled, and loudly.
  //
  // SCHEDULED, not raced. It used to run here, inside the boot window,
  // through `bootRun` -- nine lines after `startDispatcherV4` had already
  // started the 10s sweep, so the two competed over the same rows. It waits
  // for ready and then for a quiet loop now, both capped, on the same
  // `waitForBootWindowToClear` the sandbox jail sweep uses (#669). Its own
  // process-global gate handles the ~7 register contexts, and it degrades
  // loudly rather than throwing: a runtime that cannot rehydrate flow runs
  // must still serve chat.
  //
  // No `bootTime`/`bootRun` wrapper: those print `[boot] start` at CALL time
  // and pass through once boot winds down, so wrapping deferred work
  // announces a span that has not begun and then never records it. The sweep
  // logs its own elapsed time and how long it waited.
  void (async () => {
    try {
      const { scheduleFlowRunRehydrationAfterBoot } = await import("../../flowdown/runtime/run-rehydration.js");
      const { hasActiveArtifact } = await import("../../flowdown/runtime/artifact-runner.js");
      await scheduleFlowRunRehydrationAfterBoot(
        {
          info: (m: string) => api.logger?.info?.(m),
          warn: (m: string) => api.logger?.warn?.(m),
        },
        { hasActiveArtifact },
      );
    } catch (err) {
      api.logger?.warn?.(`[flow-rehydrate] ${err instanceof Error ? err.message : String(err)}`);
    }
  })();

  // Contacts directory mutation tool. The agent runs all CRUD over
  // contacts + their channel rows through this single tool; reads
  // go through rt.contacts.* runtime methods (callable from flows
  // too). Workspace scoping: until multi-workspace tenancy lands,
  // we anchor everything under a stable "default" workspaceId. The
  // schema and CRUD already index on workspaceId, so swapping to a
  // real per-tenant id later is a search-and-replace, not a rewrite.
  // The agent id comes from the trusted tool context and is what an agent's
  // change to a channel's `verified` is recorded under (`agent:<id>`).
  // `sandboxed` refuses a merge even if a jailed agent's config ever named the tool.
  tools.registerTool((ctx) =>
    createContactsManageToolV4("default", ctx?.agentId, ctx?.sandboxed === true, {
      sessionKey: ctx?.sessionKey,
      runId: ctx?.runId,
      spawnedBy: ctx?.operatorDeviceTurn?.spawnedBy ?? undefined,
    }),
  );
  // contact_lists_manage: top-level CRUD for the named directories
  // (main, guest lists, team rosters, etc.) that own contacts. Lives
  // alongside contacts_manage so the LLM can create a list and then
  // populate it in two tool calls.
  tools.registerTool((ctx) =>
    createContactListsManageToolV4("default", ctx?.sessionKey, {
      agentId: ctx?.agentId,
      sandboxed: ctx?.sandboxed === true,
      runId: ctx?.runId,
      spawnedBy: ctx?.operatorDeviceTurn?.spawnedBy ?? undefined,
    }),
  );

  // TEMPORARY-#74-RECOVERY-TOOLS -- session-recovery tools wrapping the
  // new sessions.repoint / sessions.reload / sessions.cache_status
  // runtime RPCs. Toolset id `temp-session-recovery-74` for visual
  // grouping. Remove once the runtime tool's enum is extended (g1 fork)
  // or a plugin RPC namespace replaces them. See runtime
  // src/agents/tools/sessions/session-recovery.ts for full context.
  tools.registerTool(() => createFlushModelCachesTool());
  tools.registerTool((ctx) => createSessionsRepointTool(ctx ?? {}));
  tools.registerTool(() => createSessionsReloadTool());
  tools.registerTool(() => createSessionsCacheStatusTool());
  // The six that trash, restore, delete or rewire chats are owner-only and judge the turn at call, as `trash` does
  // (`trash-turn-gate.ts`), so they are built with the turn's context.
  tools.registerTool((ctx) => createSessionsDeleteTool(ctx ?? {}));
  tools.registerTool((ctx) => createSessionsRestoreFromTrashTool(ctx ?? {}));
  tools.registerTool((ctx) => createSessionsAdoptTool(ctx ?? {}));
  tools.registerTool((ctx) => createSessionsBatchTool(ctx ?? {}));
  tools.registerTool((ctx) => createSessionsRecoverAllTool(ctx ?? {}));
  tools.registerTool(() => createSessionsRestoreFromArchiveTool());
  tools.registerTool(() => createSessionsFindResetStubsTool());
  // Read-only view of the runtime's in-flight run set (gateway-restart
  // detection). See runtime/assets/skills/troubleshooting + skill-data/active-runs.
  tools.registerTool(() => createActiveRunsTool());
  // Read-only view of the subagent run registry -- surfaces never-ended
  // descendant orphans that wedge cron/announce finalisers (see the
  // self-heal sweeper in runtime subagent-registry).
  tools.registerTool(() => createSubagentRunsTool());
  // Permanent in-process repair -- runs alongside the temp WS tools.
  tools.registerTool(() => createSessionIndexRepairTool());
  // Zero-param context-usage self-check, force-loaded for every
  // non-passthrough role via prompt-config TOOLS_DISCOVERY_KERNEL.
  tools.registerTool((ctx) => createContextUsageTool(ctx));
  // Generic "ready a coding harness" -- safe idempotent config enable
  // (sanctioned writer) + status; loaded by the harness setup skill. The operator's alone: it refuses any other turn.
  tools.registerTool((ctx) => createHarnessSetupTool({ senderIsOwner: ctx?.senderIsOwner === true }));

  // Flow run management — exposes flow.runs.start / get as agent
  // tools so an operator can fire a v4 flow from chat and watch it.
  // Without these, an LLM trying to "run my flow" falls back to ad-hoc
  // shell or misuses Player One's `runtime` built-in (which is for
  // process management, not RPC calls).
  tools.registerTool((ctx) => createFlowRunsStartToolV4(ctx?.sessionKey, ctx?.runId));
  tools.registerTool(() => createFlowRunsGetToolV4());
  tools.registerTool(() => createFlowDescribeToolV4());
  // flow_step — the llm-stepped shape: walk a flow step by step inline, the
  // harness keeping the LLM on rails (the `scope` anti-drift). v6 Slice 4.
  // No workspace, no tool: the step resolves the flow's workspace from it. The
  // agent id feeds only the caller context's default, and that is passed.
  tools.registerTool((ctx) =>
    ctx.workspaceDir === undefined
      ? null
      : createFlowStepTool(ctx.workspaceDir, ctx.agentId ?? "", ctx.sessionKey, workspaceCallerContext(ctx)),
  );
  // flow_response — Layer-0 common: report a result back into a run of any
  // shape, authenticated with the run key + quoting the run code (run
  // identity). v6 Slice 5.
  tools.registerTool(() => createFlowResponseTool());
  // Read-side: list / events / tree -- agent-debug surface so the LLM
  // can answer "why did run X fail" without falling back to raw SQLite.
  // Bundled into the `flow-runs` toolset alongside flow_runs_start/get.
  tools.registerTool(() => createFlowRunsListToolV4());
  tools.registerTool((ctx) => withFailureTextForChat(createFlowRunsEventsToolV4(), ctx));
  tools.registerTool((ctx) => withFailureTextForChat(createFlowRunsTreeToolV4(), ctx));
  tools.registerTool(() => createFlowRunsClearToolV4());
  // flow_build is the v4 build acceptance gate — workers used to hand-roll
  // a WebSocket runtime client to reach flow.build (an anti-pattern lifted
  // into flowdown-compiler-node/SKILL.md the hard way after several worker
  // sessions reinvented it). Exposing it as a plugin tool here means the
  // worker just calls it like flow_runs_start. See flowBuildTool.ts.
  tools.registerTool((ctx) =>
    createFlowBuildToolV4(ctx?.sessionKey, ctx?.agentId, undefined, ctx?.runId, { sandboxed: ctx?.sandboxed }),
  );

  // flow_patch: the cheap-patch path for the review loop — edit bindings + re-
  // accept the existing artifact in seconds instead of a full recompile. See
  // flowPatchTool.ts + runFlowPatchConfig.
  tools.registerTool((ctx) => createFlowPatchTool(ctx?.runId));

  // flow_instantiate: fork a built flow to a new name with binding overrides
  // (the variant is its own first-class flow; source untouched, immutable).
  // Reuses the source artifact + the same re-accept smoke as flow_patch; no
  // compile LLM. See flowInstantiateTool.ts + runFlowInstantiate.
  tools.registerTool((ctx) =>
    createFlowInstantiateTool(ctx?.runId, ctx?.sessionKey, ctx?.agentId, { sandboxed: ctx?.sandboxed }),
  );

  // complete_ask / fail_ask / touch / extend used to be mediator-LLM
  // verbs. Now that ask resolution doesn't route through an LLM
  // mediator (see private-repo/1p/plans/flowdown-v5/ § 10), these tools
  // are gone — completion happens in the dispatcher on inbound match,
  // touch happens on inbound activity. If a future flow needs an
  // operator-cancel verb, it should be a workspace-action tool, not a
  // mediator-LLM action.

  // Flow conversation lock — note: the actual muzzle happens in the
  // existing inbound_claim handler in the runtime's channels/operator/setup.ts.
  // When a flow's artifact calls channel_send, flowRuntimeGateway
  // both acquires the lock AND binds the conversation to our plugin
  // session via createConversationBindingRecord. Player One then fires
  // inbound_claim for every subsequent inbound on that chat (it
  // only fires for plugin-bound conversations) — the handler checks
  // the lock and returns { handled: true } to swallow. The agent
  // never sees the inbound, so it never replies. No outbound
  // intercept is needed.

  // flowdown.* + provider.test UI runtime methods moved to src/rpc/flowdown-ui.ts.
  registerFlowdownUiRpcs(api);

  // ── Operator channel ────────────────────────────────────────────────
  setupOperatorChannel(api);

  // before_model_resolve passthrough + voice routing moved to the runtime's
  // src/gateway/passthrough-hooks.ts (plugin-migration chunk 16).
  installPassthroughHook(api);

  // Passthrough session cleanup is handled by the periodic reaper the
  // runtime boot starts (startPassthroughReaper, player-one-boot.ts) -- 72h
  // retention, hourly sweep. The previous
  // agent_end hook was unreliable and left thousands of orphan transcripts.

  // session_start/end + session_index before_message_write + llm_output token
  // tracking: the gateway's installer (runtime src/sessions/session-index-hooks.ts),
  // registered here through the seam. The prompt builder, the agent:bootstrap
  // filter and the assistant-image hooks register from core since chunk 22
  // (runtime src/plugins/core-registrations.ts), appended after these in the
  // runner, so this line keeps its place in the order.
  installSessionIndexHooks(api);
  // Beside them: a chat is marked public for good the moment its agent is
  // seen jailed (review of audit item A3, S5).
  installPublicChatMarkHooks(api);

  // Prime the per-agent tool-config cache so the provisioning sweep
  // (ensureCoreAgents) sees operator overrides on startup.
  try {
    bootTimeSync("cache:tool-config", () => loadToolConfigCache());
  } catch (err) {
    api.logger.warn(`[agent-tool-config] failed to prime cache: ${String(err)}`);
  }

  // Prime ownership cache (ownerAgentId per agent). Used by owner-only
  // RPCs (sandbox_agent_edit, sandbox_workspace_share, tool_create, ...).
  try {
    bootTimeSync("cache:agent-ownership", () => loadAgentOwnershipCache());
  } catch (err) {
    api.logger.warn(`[agent-ownership] failed to prime cache: ${String(err)}`);
  }

  // Prime the dynamic-tool secret store (names + values in memory for fast
  // resolution on every invocation).
  try {
    bootTimeSync("cache:secret-store", () => loadSecretStoreCache());
  } catch (err) {
    api.logger.warn(`[dynamic-tools] failed to prime secret store: ${String(err)}`);
  }

  // Scan dynamic-tools/ and register each non-retired definition. Must
  // happen before the provisioning sweep so the group resolver sees them.
  try {
    bootTimeSync("dynamic-tools:register", () =>
      registerDynamicToolsOnBoot(
        api as unknown as {
          registerTool: (f: (ctx: unknown) => unknown) => void;
          logger: { info: (m: string) => void; warn: (m: string) => void };
        },
      ),
    );
  } catch (err) {
    api.logger.warn(`[dynamic-tools] registrar boot failed: ${String(err)}`);
  }

  // Re-provision sandbox (jail) Linux users from agents.list. On k8s the
  // container overlay wipes oc-users/homes/sshd drop-ins on every pod roll
  // while the config (PVC) keeps the agents -- without this every sandboxed
  // agent's SSH jail is dead after a roll. Idempotent + cheap no-op on bare
  // metal. (Workspace shares need NO boot reconcile any more: they are pure
  // DB grants served by sandbox_search_get_file -- the bind-mount transport
  // is retired, see src/sandbox-workspaces.ts.)
  // IIFE because register() is sync; we fire and forget.
  //
  // It is scheduled, not raced (#669). The sweep shells out once per
  // sandboxed agent and awaits each call on this event loop, so run inside
  // the boot window it both competed with boot and had its own wall time
  // inflated by it -- which is why the span grew build over build at a
  // constant agent count. `scheduleSandboxUsersReconcileAfterBoot` waits for
  // ready and then for a quiet loop, both capped, before it starts.
  //
  // No `bootTime` wrapper any more: it prints `[boot] start` at CALL time and
  // is a pass-through once boot winds down, so wrapping deferred work would
  // announce a span that had not begun and then never record it. The sweep
  // logs its own elapsed time and how long it waited.
  void (async () => {
    try {
      const { scheduleSandboxUsersReconcileAfterBoot } = await import("../../agents/sandbox/users-reconcile.js");
      await scheduleSandboxUsersReconcileAfterBoot({
        info: (m) => api.logger.info(m),
        warn: (m) => api.logger.warn(m),
      });
    } catch (err) {
      api.logger.warn(`[sandbox-users] reconcile failed: ${String(err)}`);
    }
  })();

  // The voice prime runner and tunnel are the runtime's
  // (runtime/src/voice/gateway-install.ts via startGatewaySidecars, chunk 23);
  // every voice.* runtime method has been core since chunk 12.

  // agent-usage.* are core runtime handlers
  // (runtime/src/agents/usage/rpc.ts via server-methods.ts, chunk 23).

  // Self-heal the hosted branding assets on boot: regenerate the resized
  // logo/favicon/icon set + manifest from the current site settings if the
  // branding dir is missing or stale (fresh pod, volume reset, or a logo that
  // predates the hosted-asset pipeline). Best-effort and non-blocking — a
  // transcode failure must never hold up runtime startup.
  //
  // Guarded so it runs ONCE per process. register() fires from ~6 plugin
  // contexts; unguarded, this re-ran the sharp transcode pipeline concurrently
  // (the live #89 boot trace showed branding:reconcile firing ~5x, ~10-14s and
  // +110-210MB each, all contending). The asset output is process-global, so a
  // single reconcile serves every context.
  if (!(globalThis as any).__brandingReconciled) {
    (globalThis as any).__brandingReconciled = true;
    // Owned, not cancelled: close waits for a reconcile in flight (it writes
    // each asset whole), and the next boot only runs it in a new process.
    bootJobs.start("branding:reconcile", async () => {
      try {
        const { reconcileBranding, brandSourceFromSettings } = await import("../../branding/index.js");
        const { readSiteSettings } = await import("../../platform/site-settings.js");
        const result = await bootRun("branding:reconcile", async () =>
          reconcileBranding(stateDir, brandSourceFromSettings(await readSiteSettings(stateDir))),
        );
        if (result.regenerated) {
          console.log("[branding] reconciled hosted assets on boot");
        }
      } catch (err) {
        console.error("[branding] boot reconcile failed:", err);
      }
    });
  }

  // onboard.* runtime methods are the runtime's own as of plugin-migration
  // chunk 11 unit 6; nothing to register here.

  // --- Backup / Restore ---
  // Runtime methods register SYNCHRONOUSLY in the rpc-registration block below
  // (next to registerJobRpcs) so they land in the shared handler map BEFORE the
  // runtime snapshots it. Registering them via a deferred bootRun is what caused
  // backup.* to surface as "unknown method": the snapshot was taken first.
  // Only the process-global TTL reaper timer is deferred here — it is not a
  // runtime handler, so it has no ordering constraint against that snapshot.
  // No `__backupTtlStarted` flag any more: the reaper's timer lives on a
  // process-wide slot inside the module, so a second start is a no-op from
  // either module graph and the guard belongs where the timer is.
  void bootRun("backup:ttl", async () => {
    try {
      startBackupTtlCleaner();
      // Only a timer: its first pass is at least 20 minutes after the gateway is ready.
      startAppliedStagingSweep();
    } catch (err) {
      api.logger?.error?.(
        `[backup] TTL cleaner start failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
    }
  });
  // Only a timer, like the sweep above: read and resolve audit rows older than
  // 72 hours leave the vault about every 6 hours, the first pass at least 30
  // minutes after the gateway is ready (vault/audit-trim-sweep.ts).
  void bootRun("vault:audit-trim", async () => {
    try {
      startVaultAuditTrimSweep();
    } catch (err) {
      api.logger?.error?.(
        `[vault] audit trim start failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
    }
  });
  // Only a timer: the arc journal's prune, every 10 minutes on the maintenance
  // scheduler, its first pass 10 minutes after the scheduler starts (journal/prune.ts).
  void bootRun("journal:prune", async () => {
    try {
      startJournalPrune();
    } catch (err) {
      api.logger?.error?.(
        `[journal] prune start failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
    }
  });
  // A full restore finished by this boot's first step (backup/boot-restore.ts)
  // is recorded on its import here, and its Fold and chat search rebuilds
  // start; imports a restart cut short are settled. Deferred and best-effort.
  // Owned, not cancelled: registration runs once per process, so a reconcile
  // skipped at close would wait for the next process; close waits for it.
  bootJobs.start("backup:restore-reconcile", () =>
    scheduleRestoreReconcile(() =>
      bootRun("backup:restore-reconcile", async () => {
        try {
          const { reconcileRestoreAfterBoot } = await import("../../backup/restore-reconcile.js");
          await reconcileRestoreAfterBoot();
        } catch (err) {
          api.logger?.error?.(
            `[backup] restore reconcile failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
          );
        }
      }),
    ),
  );

  // --- Runtime methods ---
  // All job.* runtime methods + agent.tasks live in src/rpc/job.ts.
  // All workspace.* runtime methods live in src/rpc/workspace.ts. Both
  // register in-place via api.registerGatewayMethod -- ordering relative
  // to other RPC groups does not matter (each method is independent).
  // Whole RPC-group block timed as one span: each registerXxxRpcs runs its
  // gateway-method registrations synchronously, and the registerTool factory
  // probes fire here too, so this captures the real registration cost.
  bootTimeSync("rpc-registration", () => {
    registerJobRpcs(api);
    syncSystemAgentProjectPolicy();
    registerOrchestrationEntityPresenceChecks();
    reconcileOrphanProjectLinks();
    if (!(globalThis as any).__playerOneProjectSessionMirrorInstalled) {
      (globalThis as any).__playerOneProjectSessionMirrorInstalled = true;
      onProjectsChanged((event) => {
        if (event.action === "delete" && event.projectId) {
          sessionIndexReassignProject(event.projectId);
          void removeProjectAvatarImage(event.projectId).catch((error) => {
            api.logger.warn(`[project-avatar] delete cleanup failed: ${String(error)}`);
          });
        }
      });
    }
    // workspace.cloudDrive.connect is a core runtime handler
    // (runtime/src/gateway/server-methods/workspace.ts, chunk 23); the
    // other 38 workspace methods have been core since chunk 08.
    // project.avatar.* are core runtime handlers
    // (runtime/src/gateway/server-methods/project-avatars.ts, chunk 23).

    // skills.* and project.skills.* are core runtime handlers
    // (runtime/src/agents/skills/rpc.ts via server-methods.ts, chunk 23).

    // Agent lifecycle, profiles, forge.commit, agent.delete, forge/flowEditor
    // session activation -- all moved to src/rpc/agent-management.ts.
    // agents.profiles, agent.*, forge.session.*, flowEditor.session.activate
    // and agent.tools.* are core runtime handlers
    // (runtime/src/agents/registry/management-rpc.ts via server-methods.ts,
    // chunk 23; the roots step retired the skill-content fact this binding
    // used to carry).

    // prompt-config.* (+ system-prompt) are core runtime handlers
    // (runtime/src/agents/prompt-config/rpc.ts via server-methods.ts, chunk 23).

    // orchestration.events.* + search.* are CORE handlers now
    // (runtime/src/gateway/server-methods/search-events.ts, chunk 20).

    // fold.*, fold_sources.* and context_connections.* are core runtime
    // handlers (runtime/src/gateway/server-methods/{fold,fold-sources,
    // context-connections}.ts, chunk 23).

    // onboarding.*, update.* and health.ready are core runtime handlers
    // (runtime/src/gateway/server-methods/platform-status.ts, chunk 23).

    // backup.* — selective export/import. MUST be synchronous (here, not in a
    // deferred bootRun) so the handlers land in the registry before the runtime
    // takes its one-time handler-map snapshot. registerGatewayMethod dedups a
    // re-register, so running this on every register() pass is safe.
    // The backup layer resolves its own skill roots from the canon, so
    // PLAYER_ONE_HOME is honoured. Shared-skill export/import targets custom-skills ONLY — bundled
    // system skills are never exported. System notes (NOTES.md): harvested
    // from the bundled dirs on legacy (pre two-home migration) instances, but
    // always RESTORED into custom-skills (the shared notes home) — see
    // runtime/src/backup/apply.ts systemNoteApplier.
    try {
      registerBackupGatewayMethods(api, { platformVersion: getBuildInfo().commit });
      api.logger?.info?.("[backup] gateway methods registered");
    } catch (err) {
      api.logger?.error?.(
        `[backup] gateway method registration failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
    }
  });

  // Replay the recorded typed hooks as ONE core installer, PREPENDED: the
  // plugin's hooks always ran before the core trio (prompt builder,
  // bootstrap filter, assistant-image pair), and the session-index comment
  // above pins that order explicitly.
  // Named, because the installer list is on a process-wide slot and keys
  // installers by name: an anonymous one is kept by identity, and a second
  // copy of it would run every hook here twice.
  registerCoreHookInstallersBefore([
    function replayPlayerOneRegistrationsHooks(hookApi) {
      for (const record of hookRecords) {
        (hookApi as { on: (e: string, h: unknown, o?: unknown) => void }).on(
          record.event,
          record.handler,
          record.opts as never,
        );
      }
    },
  ]);

  installState.result = { methodNames };
  return installState.result;
}
