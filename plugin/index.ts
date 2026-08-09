import * as nodePath from "path";
import * as os from "os";

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { backfillChatCatalogueTranscriptMetadataOnce } from "openclaw/plugin-sdk/chat-catalog";

// Boot + glue: each helper owns its block end-to-end. The slim register()
// below is just a top-to-bottom orchestration of these calls.
import { runBootSequence } from "./src/boot/init.js";
import { setGlobalPluginLogger } from "./src/log.js";
import { registerAgentTools } from "./src/register-agent-tools.js";
import { registerTraceCommand } from "./src/register/trace-command.js";
import { registerHttpRoutes } from "./src/register/http-routes.js";

// Hooks
import { installAgentBootstrapHook } from "./src/hooks/agent-bootstrap.js";
import { installSilentExitReminderHook } from "./src/silent-exit-reminder.js";
import { installUnattendedPromiseGuard } from "./src/unattended-promise-guard.js";
import { installLlmCaptureHooks } from "./src/hooks/llm-capture.js";
import { installPassthroughHook } from "./src/hooks/passthrough.js";
import { installSessionIndexHooks } from "./src/hooks/session-index-hooks.js";
import { installAssistantImagesHook } from "./src/hooks/assistant-images.js";
import { installPromptBuilderHook } from "./src/hooks/prompt-builder.js";
import { installWorkerLedgerHooks } from "./src/hooks/worker-ledger.js";

// RPC groups (one module per `<namespace>.*`)
import { registerWorkspaceRpcs } from "./src/rpc/workspace.js";
import { registerWorkspaceMountActionRpcs } from "./src/rpc/workspace-mount-actions.js";
import { registerJobRpcs } from "./src/rpc/job.js";
import { registerAgentManagementRpcs } from "./src/rpc/agent-management.js";
import { installVoiceTunnelAndRpcs } from "./src/rpc/voice.js";
import { installSurfaceRpcs } from "./src/rpc/surface.js";
import { installConversationModeRpcs } from "./src/rpc/conversation-mode.js";
import { registerOnboardRpcs } from "./src/rpc/onboard.js";
import { registerChatRpcs } from "./src/rpc/chat.js";
import { registerSessionIndexRpcs } from "./src/rpc/session-index.js";
import { sessionIndexReassignProject } from "./src/session-index.js";
import {
  CHAT_CATALOGUE_TRASH_MIGRATION_REPORT_PATH,
  runLegacyChatCatalogueMigrationOnce,
} from "./src/chat-trash-migration.js";
import { emitSessionIndexUpdated } from "./src/events/publishers.js";
import { registerMemorySystemsRpcs } from "./src/rpc/memory-systems.js";
import { registerContextConnectionsRpcs } from "./src/rpc/context-connections.js";
import { registerFoldSourcesRpcs } from "./src/rpc/fold-sources.js";
import { registerPromptConfigRpcs } from "./src/rpc/prompt-config.js";
import { registerDebugRpcs } from "./src/rpc/debug.js";
import { registerFoldRpcs } from "./src/rpc/fold.js";
import { registerFlowdownUiRpcs } from "./src/rpc/flowdown-ui.js";
import { registerAdminRpcs } from "./src/rpc/admin.js";
import { registerSkillsRpcs } from "./src/rpc/skills.js";
import { registerSearchAndEventsRpcs } from "./src/rpc/search-events.js";
import { registerStatusRpcs } from "./src/rpc/status.js";
import { registerObserveRpcs } from "./src/rpc/observe.js";
import { registerTodoRpcs } from "./src/rpc/todo.js";
import {
  registerProjectAvatarRpcs,
  removeProjectAvatarImage,
} from "./src/project-avatars.js";
import { registerProjectSetupRpcs } from "./src/project-setup.js";

// Flowdown linting RPC handlers (one-line stubs registered here so the
// pair stays close to the other flowdown.* glue below).
import { handleFlowdownLint } from "./src/tools/flowdown-lint.js";
import { handleFlowdownCheckCapabilities } from "./src/tools/flowdown-check-capabilities.js";

// Flow runtime v3 + v4 wiring (each is a small registerXxx(api) call;
// keeping them inline keeps the boot order obvious to a reader).
import { setupOperatorChannel } from "./src/setup-operator-channel.js";
import { registerFlowRuntimeGateway } from "./src/flowRuntimeGateway.js";
import { installFlowRuntimeCredentialExecutor } from "./src/flow-runtime-credential-executor.js";
import { registerFlowTriggerGateway } from "./src/flowTriggerRuntime.js";
import { registerFlowProviderGateway } from "./src/flowProviderRuntime.js";
import { startFlowCronScheduler } from "./src/flowCronScheduler.js";
import { bindEventBus as bindEventBusV4 } from "./src/runtime/eventBus.js";
import {
  getRuntimeCapabilities as getRuntimeCapabilitiesV4,
  listFeatureStatuses as listFeatureStatusesV4,
} from "./src/runtime/capabilities.js";
import { registerWebhookVerbs } from "./src/webhooks/webhookVerbs.js";
import { registerWebhookIngressRoute } from "./src/webhooks/webhookIngress.js";
import { startDispatcher as startDispatcherV4 } from "./src/runtime/dispatcher.js";
import { reconcileOrphanedRunsOnBoot } from "./src/flowArtifactRunner.js";
import { registerCoreVerbs as registerCoreVerbsV4 } from "./src/runtime/verbs.js";
import { registerAskVerbs as registerAskVerbsV4 } from "./src/runtime/asks.js";
import { registerAskHumanVerbs as registerAskHumanVerbsV4 } from "./src/runtime/askHuman.js";
import { registerContactsVerbs as registerContactsVerbsV4 } from "./src/runtime/contactsVerbs.js";
import { registerContactsGateway as registerContactsGatewayV4 } from "./src/runtime/contactsGateway.js";
import {
  createContactsManageTool as createContactsManageToolV4,
  createContactListsManageTool as createContactListsManageToolV4,
} from "./src/runtime/contactsAgentTools.js";
import {
  createFlowRunsStartTool as createFlowRunsStartToolV4,
  createFlowRunsGetTool as createFlowRunsGetToolV4,
  createFlowRunsListTool as createFlowRunsListToolV4,
  createFlowDescribeTool as createFlowDescribeToolV4,
  createFlowRunsEventsTool as createFlowRunsEventsToolV4,
  createFlowRunsTreeTool as createFlowRunsTreeToolV4,
  createFlowRunsClearTool as createFlowRunsClearToolV4,
} from "./src/runtime/flowRunsTool.js";
import { createFlowBuildTool as createFlowBuildToolV4 } from "./src/runtime/flowBuildTool.js";
import { createFlowPatchTool } from "./src/runtime/flowPatchTool.js";
import { createFlowInstantiateTool } from "./src/runtime/flowInstantiateTool.js";
import { createFlowStepTool } from "./src/tools/flow-step.js";
import { createFlowResponseTool } from "./src/runtime/flowResponseTool.js";
// TEMPORARY-#74-RECOVERY-TOOLS -- see plugin/src/tools/session-recovery.ts.
import {
  createSessionsRepointTool,
  createSessionsReloadTool,
  createSessionsCacheStatusTool,
  createSessionsDeleteTool,
  createSessionsRestoreFromTrashTool,
  createSessionsAdoptTool,
  createSessionsBatchTool,
  createSessionsRecoverAllTool,
  createSessionsRestoreFromArchiveTool,
  createSessionsFindResetStubsTool,
} from "./src/tools/session-recovery.js";
import { createActiveRunsTool } from "./src/tools/active-runs.js";
import { createSubagentRunsTool } from "./src/tools/subagent-runs.js";
import {
  registerModelCacheFlushMethod,
  createFlushModelCachesTool,
} from "./src/tools/model-cache-flush.js";
// Permanent, in-process Class-3 session_index drift repair (no WebSocket).
// Designed to replace the WS-based recovery tools' Class-3 path on k8s
// tenants where OPENCLAW_GATEWAY_URL is the public ingress URL.
import { createSessionIndexRepairTool } from "./src/tools/session-index-repair.js";
// Force-loaded for every non-passthrough agent: zero-param self-check that
// returns the current prompt size + the active model's window so the LLM
// can decide whether to compact / hand off / switch model BEFORE hitting
// the wall. Body throttled to 60s per session.
import { createContextUsageTool } from "./src/tools/context-usage.js";
// Generic ACP harness smoke test (oc_acp_test) -- surfaces the real ACP error
// (e.g. "Authentication required") instead of an opaque acpx exit code.
import { createAcpTestTool } from "./src/tools/acp-test.js";
// Generic "enable the ACP runtime for a harness" tool (oc_acpx_setup) -- safe,
// idempotent config enable via the sanctioned writer + status.
import { createAcpxSetupTool } from "./src/tools/acpx-setup.js";
// The mediator scaffolding (ensureMediatorAgent / complete_ask / fail_ask /
// touch / extend tools / spawnFreshMediator / the flow-ask-mediator skill /
// the auto-provisioned `mediator` system agent) is gone — see
// planning/flowdown-v5/SKELETON.md § 10. ask_human now sends the question
// on the resolved channel and the dispatcher matches the next inbound on
// that conversation to the pending ask. There is no LLM-in-the-middle that
// can self-answer from context, so the verbs that existed to let it do
// that aren't needed.

// Misc glue (cache primers + dynamic tools + site settings)
import { loadToolConfigCache } from "./src/agent-tool-config.js";
import { loadAgentOwnershipCache } from "./src/agent-ownership.js";
import { loadSecretStoreCache } from "./src/dynamic-tools/secret-store.js";
import { registerEasyVaultReferenceSources } from "./src/vault-reference-sources.js";
import { registerAllOnBoot as registerDynamicToolsOnBoot } from "./src/dynamic-tools/registrar.js";
import { registerSiteSettingsRpc } from "./src/site-settings.js";
import { registerAgentUsageRpc } from "./src/rpc/agent-usage.js";
import { onProjectsChanged, reconcileOrphanProjectLinks } from "./src/projects.js";
import { syncSystemAgentProjectPolicy } from "./src/agent-tags.js";
import { getBuildInfo } from "./src/build-info.js";
import { bootTime, bootTimeSync, bootRun } from "./src/boot/boot-profiler.js";
// Backup / Restore — selective export/import. Static imports so the gateway
// methods register SYNCHRONOUSLY inside register() (see the registration block
// below). Registering them via a deferred bootRun lost the race against the
// gateway's one-time handler-map snapshot, which is why backup.* surfaced as
// "unknown method". Keep these eager.
import { configureSkillRoots, configureSystemSkillRoots } from "./src/backup/pack.js";
import { configureSkillApplyRoot, configureSystemNoteApplyRoots } from "./src/backup/apply.js";
import { registerBackupGatewayMethods } from "./src/backup/gateway.js";
import { startBackupTtlCleaner } from "./src/backup/ttl-cleaner.js";
const teamOrchestration = {
  id: "team-orchestration",
  name: "Job Orchestration",
  description: "First-class job coordination with task lists, runs, and messaging",
  version: "0.1.0",
  configSchema: emptyPluginConfigSchema(),

  register(api: OpenClawPluginApi) {
    // Registration still combines declarations with activation. Moving
    // runBootSequence behind a service start would register handlers, tool
    // wrappers and services after the gateway's one-time registry snapshots.
    // Until that deeper split happens at source, utility-process loads must
    // stop before any register-time work.
    if (api.runtime.process?.isGateway !== true) {
      // Skip loudly, never silently. If gateway ownership ordering ever
      // regresses, this line is the only evidence in a gateway that boots
      // with zero team-orchestration RPCs (site up, protocol dead).
      api.logger.info(
        "team-orchestration: process owns no gateway lifecycle; skipping registration (expected for utility CLI runs)",
      );
      return;
    }

    const { stateDir } = bootTimeSync("runBootSequence", () => runBootSequence(api));
    bootTimeSync("vault:reference-sources", () => registerEasyVaultReferenceSources(stateDir));
    // Wire the global tagged-logger sink so tools executed via the tool
    // registry (which don't receive `api` per call) can emit structured
    // [orch]/[task-claim]/etc. log lines without threading the logger
    // through every helper. See plugin/src/log.ts.
    setGlobalPluginLogger(api.logger);

    // register() and bootTimeSync() run synchronously on the gateway's single
    // JavaScript thread. Keep this migration above every hook, RPC and tool
    // registration, and never move it into bootRun, a Promise or another
    // deferred path. That ordering is the migration's TOCTOU exclusion: no
    // SessionStore writer can become observable until the attempt finishes.
    // The migration reads the legacy database only, revalidates every
    // authority, then commits catalogue, Trash and its v2 marker in one target
    // transaction. Every finished attempt writes an atomic state-directory
    // report, so unresolved historical rows remain available to admins but
    // never force the full scan to run on every later boot.
    if (!(globalThis as any).__chatCatalogueTrashMigrationV2Started) {
      (globalThis as any).__chatCatalogueTrashMigrationV2Started = true;
      try {
        const result = bootTimeSync("chat-catalogue:migrate-v2", () =>
          runLegacyChatCatalogueMigrationOnce(stateDir),
        );
        const reasonSummary =
          result.reasons
            .slice(0, 8)
            .map((reason) => reason.replace(/\s+/g, " ").slice(0, 200))
            .join(",") || "none";
        const reportPath = nodePath.join(stateDir, CHAT_CATALOGUE_TRASH_MIGRATION_REPORT_PATH);
        if (result.alreadyAttempted) {
          api.logger?.info?.(
            `[chat-catalogue] migration v2 previous-attempt report present; full scan skipped: completed=${result.completed} recoverable=${result.classifications.recoverable_orphan} conflicts=${result.classifications.conflict} probeErrors=${result.classifications.probe_error} reasons=${reasonSummary} report=${reportPath}`,
          );
        } else if (result.quarantineCheckpointWritten) {
          api.logger?.warn?.(
            `[chat-catalogue] migration v2 made its one-time best-effort pass and quarantined unresolved historical rows after importing the safe catalogue: active=${result.classifications.active} trash=${result.classifications.safe_trash} stale=${result.classifications.stale_absent} recoverable=${result.classifications.recoverable_orphan} conflicts=${result.classifications.conflict} reasons=${reasonSummary} report=${reportPath}`,
          );
        } else if (result.alreadyQuarantined) {
          api.logger?.info?.(
            `[chat-catalogue] migration v2 quarantine checkpoint present; full scan skipped: recoverable=${result.classifications.recoverable_orphan} conflicts=${result.classifications.conflict}`,
          );
        } else if (!result.completed) {
          api.logger?.warn?.(
            `[chat-catalogue] migration v2 made its one-time best-effort pass but could not complete every row: active=${result.classifications.active} trash=${result.classifications.safe_trash} stale=${result.classifications.stale_absent} recoverable=${result.classifications.recoverable_orphan} conflicts=${result.classifications.conflict} probeErrors=${result.classifications.probe_error} reasons=${reasonSummary} report=${reportPath}`,
          );
        } else if (!result.alreadyCompleted) {
          api.logger?.info?.(
            `[chat-catalogue] migration v2 complete: active=${result.importedActive} trash=${result.importedTrash} stale=${result.classifications.stale_absent} unchanged=${result.unchanged} report=${reportPath}`,
          );
        }
        if (result.affectedSessionKeys.length > 0) {
          emitSessionIndexUpdated("*", {
            action: "trash_bulk",
            trashType: "chat",
            sessionKeys: result.trashSessionKeys,
            searchDeleteSessionKeys: result.trashSessionKeys,
            searchReindexSessionKeys: result.activeSessionKeys,
          });
        }
      } catch (error) {
        api.logger?.warn?.(
          `[chat-catalogue] migration v2 failed without changing legacy data: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (!(globalThis as any).__chatCatalogueTranscriptMetadataBackfillV1Started) {
      (globalThis as any).__chatCatalogueTranscriptMetadataBackfillV1Started = true;
      try {
        const result = bootTimeSync("chat-catalogue:backfill-transcript-metadata-v1", () =>
          backfillChatCatalogueTranscriptMetadataOnce(stateDir),
        );
        const reasonSummary = result.reasons.slice(0, 8).join(",") || "none";
        if (result.alreadyAttempted) {
          api.logger?.info?.(
            `[chat-catalogue] transcript metadata backfill v1 previous attempt present: completed=${result.completed} repaired=${result.repaired} titlesRestored=${result.titlesRestored} skipped=${result.skipped} reasons=${reasonSummary}`,
          );
        } else if (!result.completed) {
          api.logger?.warn?.(
            `[chat-catalogue] transcript metadata backfill v1 completed a bounded partial pass: candidates=${result.candidates} scanned=${result.scanned} repaired=${result.repaired} titlesRestored=${result.titlesRestored} unchanged=${result.unchanged} skipped=${result.skipped} reasons=${reasonSummary}`,
          );
        } else {
          api.logger?.info?.(
            `[chat-catalogue] transcript metadata backfill v1 complete: candidates=${result.candidates} scanned=${result.scanned} repaired=${result.repaired} titlesRestored=${result.titlesRestored} unchanged=${result.unchanged}`,
          );
        }
        if (result.affectedSessionKeys.length > 0) {
          emitSessionIndexUpdated("*", {
            action: "reindex",
            sessionKeys: result.affectedSessionKeys,
            updated: result.repaired,
          });
        }
      } catch (error) {
        api.logger?.warn?.(
          `[chat-catalogue] transcript metadata backfill v1 failed without changing transcripts or runtime state: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    bootTimeSync("register:agent-tools", () => registerAgentTools(api));

    // --- /trace hidden command ---
    // Creates the debugger agent on demand and tells the user how to use it.
    // Note: "debug" is a reserved EasyClaw built-in command, so we use "trace".
    // /trace command moved to src/register/trace-command.ts.
    registerTraceCommand(api);

    // HTTP routes moved to src/register/http-routes.ts.
    bootTimeSync("register:http-routes", () => registerHttpRoutes(api, stateDir));

    // agent:bootstrap hook moved to src/hooks/agent-bootstrap.ts.
    installAgentBootstrapHook(api);

    // Keep user-facing background-work claims tied to a coordinator or helper
    // turn that the gateway durably accepted during this conversation turn.
    installUnattendedPromiseGuard(api);

    // subagent_ended hook: nudge a worker that ended its run without
    // closing a claimed task (silent-exit recovery). Reuses the
    // auto-bump marker to suppress the false completion announce.
    installSilentExitReminderHook(api);
    installWorkerLedgerHooks(api);

    // after_tool_call + llm_input + llm_output (prompt capture) moved to src/hooks/llm-capture.ts.
    installLlmCaptureHooks(api);

    // --- Flowdown linting (UI) ---
    registerModelCacheFlushMethod(api);
    api.registerGatewayMethod("flowdown.lint", handleFlowdownLint);
    api.registerGatewayMethod("flowdown.checkCapabilities", handleFlowdownCheckCapabilities);

    // --- Flowdown engine (UI + tools) ---
    installFlowRuntimeCredentialExecutor();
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
          `[runtime] feature "${name}" is unavailable: ${status.reason ?? "(no reason)"}`,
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

    // §15 lifecycle: recover runs orphaned by a restart (left `running` with no
    // live process). Best-effort, fire-and-forget so boot is never blocked.
    // Guarded once-per-process + routed through the boot limiter: recovering
    // orphaned runs from ~7 concurrent register contexts races on the same runs,
    // and unbounded it piled onto the boot-contention wave (#89, ~38s in trace).
    if (!(globalThis as any).__orphanRunsReconciled) {
      (globalThis as any).__orphanRunsReconciled = true;
      void bootRun("flow:reconcile-orphans", () => reconcileOrphanedRunsOnBoot())
        .then((r) => {
          if (r.suspended.length || r.failed.length) {
            api.logger?.info?.(
              `[flow-boot-reconcile] recovered orphaned runs: suspended=${r.suspended.length} failed=${r.failed.length}`,
            );
          }
        })
        .catch((err) => api.logger?.warn?.(`[flow-boot-reconcile] ${err instanceof Error ? err.message : String(err)}`));
    }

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
    api.registerTool((ctx: any) => createContactListsManageToolV4("default", ctx?.sessionKey));

    // TEMPORARY-#74-RECOVERY-TOOLS -- session-recovery tools wrapping the
    // new sessions.repoint / sessions.reload / sessions.cache_status
    // gateway RPCs. Toolset id `temp-session-recovery-74` for visual
    // grouping. Remove once the gateway tool's enum is extended (g1 fork)
    // or a plugin RPC namespace replaces them. See
    // plugin/src/tools/session-recovery.ts for full context.
    api.registerTool((_ctx: any) => createFlushModelCachesTool());
    api.registerTool((_ctx: any) => createSessionsRepointTool());
    api.registerTool((_ctx: any) => createSessionsReloadTool());
    api.registerTool((_ctx: any) => createSessionsCacheStatusTool());
    api.registerTool((_ctx: any) => createSessionsDeleteTool());
    api.registerTool((_ctx: any) => createSessionsRestoreFromTrashTool());
    api.registerTool((_ctx: any) => createSessionsAdoptTool());
    api.registerTool((_ctx: any) => createSessionsBatchTool());
    api.registerTool((_ctx: any) => createSessionsRecoverAllTool());
    api.registerTool((_ctx: any) => createSessionsRestoreFromArchiveTool());
    api.registerTool((_ctx: any) => createSessionsFindResetStubsTool());
    // Read-only view of the gateway's in-flight run set (gateway-restart
    // detection). See plugin/skills/troubleshooting + skill-data/active-runs.
    api.registerTool((_ctx: any) => createActiveRunsTool());
    // Read-only view of the subagent run registry -- surfaces never-ended
    // descendant orphans that wedge cron/announce finalisers (see the
    // self-heal sweeper in easyclaw subagent-registry).
    api.registerTool((_ctx: any) => createSubagentRunsTool());
    // Permanent in-process repair -- runs alongside the temp WS tools.
    api.registerTool((_ctx: any) => createSessionIndexRepairTool());
    // Zero-param context-usage self-check, force-loaded for every
    // non-passthrough role via prompt-config TOOLS_DISCOVERY_KERNEL.
    api.registerTool((ctx: any) => createContextUsageTool(ctx));
    // Generic ACP harness smoke test -- loaded by name from the coding-harness
    // setup skill; surfaces the real ACP error (auth, spawn) not just exit code.
    api.registerTool((ctx: any) => createAcpTestTool(ctx));
    // Generic "enable the ACP runtime for a harness" -- safe idempotent config
    // enable (sanctioned writer) + status; loaded by the harness setup skill.
    api.registerTool((_ctx: any) => createAcpxSetupTool());

    // Flow run management — exposes flow.runs.start / get as agent
    // tools so an operator can fire a v4 flow from chat and watch it.
    // Without these, an LLM trying to "run my flow" falls back to ad-hoc
    // shell or misuses EasyClaw's `gateway` built-in (which is for
    // process management, not RPC calls).
    api.registerTool((ctx: any) => createFlowRunsStartToolV4(ctx?.sessionKey));
    api.registerTool((_ctx: any) => createFlowRunsGetToolV4());
    api.registerTool((_ctx: any) => createFlowDescribeToolV4());
    // flow_step — the llm-stepped shape: walk a flow step by step inline, the
    // harness keeping the LLM on rails (the `scope` anti-drift). v6 Slice 4.
    api.registerTool((ctx: any) => createFlowStepTool(
      ctx.workspaceDir,
      ctx.agentId,
      ctx.sessionKey,
      {
        agentId: ctx?.agentId,
        sessionKey: ctx?.sessionKey,
        projectId: ctx?.projectId,
        inheritedProjectIds: Array.isArray(ctx?.inheritedProjectIds)
          ? ctx.inheritedProjectIds
          : undefined,
      },
    ));
    // flow_response — Layer-0 common: report a result back into a run of any
    // shape, authenticated with the run key + quoting the run code (run
    // identity). v6 Slice 5.
    api.registerTool((_ctx: any) => createFlowResponseTool());
    // Read-side: list / events / tree -- agent-debug surface so the LLM
    // can answer "why did run X fail" without falling back to raw SQLite.
    // Bundled into the `flow-runs` toolset alongside flow_runs_start/get.
    api.registerTool((_ctx: any) => createFlowRunsListToolV4());
    api.registerTool((_ctx: any) => createFlowRunsEventsToolV4());
    api.registerTool((_ctx: any) => createFlowRunsTreeToolV4());
    api.registerTool((_ctx: any) => createFlowRunsClearToolV4());
    // flow_build is the v4 build acceptance gate — workers used to hand-roll
    // a WebSocket gateway client to reach flow.build (an anti-pattern lifted
    // into flowdown-compiler-node/SKILL.md the hard way after several worker
    // sessions reinvented it). Exposing it as a plugin tool here means the
    // worker just calls it like flow_runs_start. See flowBuildTool.ts.
    api.registerTool((ctx: any) => createFlowBuildToolV4(ctx?.sessionKey, ctx?.agentId));

    // flow_patch: the cheap-patch path for the review loop — edit bindings + re-
    // accept the existing artifact in seconds instead of a full recompile. See
    // flowPatchTool.ts + runFlowPatchConfig.
    api.registerTool((_ctx: any) => createFlowPatchTool());

    // flow_instantiate: fork a built flow to a new name with binding overrides
    // (the variant is its own first-class flow; source untouched, immutable).
    // Reuses the source artifact + the same re-accept smoke as flow_patch; no
    // compile LLM. See flowInstantiateTool.ts + runFlowInstantiate.
    api.registerTool((_ctx: any) => createFlowInstantiateTool());

    // complete_ask / fail_ask / touch / extend used to be mediator-LLM
    // verbs. Now that ask resolution doesn't route through an LLM
    // mediator (see planning/flowdown-v5/SKELETON.md § 10), these tools
    // are gone — completion happens in the dispatcher on inbound match,
    // touch happens on inbound activity. If a future flow needs an
    // operator-cancel verb, it should be a workspace-action tool, not a
    // mediator-LLM action.

    // Flow conversation lock — note: the actual muzzle happens in the
    // existing inbound_claim handler in setup-operator-channel.ts.
    // When a flow's artifact calls channel_send, flowRuntimeGateway
    // both acquires the lock AND binds the conversation to our plugin
    // session via createConversationBindingRecord. EasyClaw then fires
    // inbound_claim for every subsequent inbound on that chat (it
    // only fires for plugin-bound conversations) — the handler checks
    // the lock and returns { handled: true } to swallow. The agent
    // never sees the inbound, so it never replies. No outbound
    // intercept is needed.

    // flowdown.* + provider.test UI gateway methods moved to src/rpc/flowdown-ui.ts.
    registerFlowdownUiRpcs(api);

    // ── Operator channel ────────────────────────────────────────────────
    setupOperatorChannel(api);


    // before_model_resolve passthrough + voice routing moved to src/hooks/passthrough.ts.
    installPassthroughHook(api);

    // Passthrough session cleanup is handled by the periodic reaper
    // (startPassthroughReaper) -- 72h retention, hourly sweep. The previous
    // agent_end hook was unreliable and left thousands of orphan transcripts.

    // session_start/end + session_index before_message_write + llm_output token tracking
    // moved to src/hooks/session-index-hooks.ts.
    installSessionIndexHooks(api);

    // Assistant image extraction (llm_output saver + before_message_write manifest)
    // moved to src/hooks/assistant-images.ts.
    installAssistantImagesHook(api);

    // Big system-prompt builder hook lives in src/hooks/prompt-builder.ts.
    // Captures phase==="tools" (per-turn tool allow-list) and phase==="context"
    // (full system prompt construction including job context, skills, bootstrap
    // files, runtime footer, sandbox knowledge, etc.).
    installPromptBuilderHook(api);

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
      bootTimeSync("dynamic-tools:register", () => registerDynamicToolsOnBoot(api as unknown as {
        registerTool: (f: (ctx: unknown) => unknown) => void;
        logger: { info: (m: string) => void; warn: (m: string) => void };
      }));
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
    (async () => {
      try {
        const { reconcileSandboxUsersOnStartup } = await import("./src/sandbox-users.js");
        await bootTime("sandbox:reconcile-users", () => reconcileSandboxUsersOnStartup({
          info: (m) => api.logger.info(m),
          warn: (m) => api.logger.warn(m),
        }));
      } catch (err) {
        api.logger.warn(`[sandbox-users] reconcile failed: ${String(err)}`);
      }
    })();

    // Voice tunnel setup + every voice.* gateway method moved to src/rpc/voice.ts.
    installVoiceTunnelAndRpcs(api, stateDir);

    // Dynamic surface viewers (web UI chat view, site-assist panel) report
    // attach/refresh/detach here; feeds the standing [Active surfaces: ...]
    // prompt line. See src/surface-presence.ts + planning/surface-presence.md.
    installSurfaceRpcs(api);

    // Session-scoped interaction modes such as webchat speak-back.
    installConversationModeRpcs(api);

    registerSiteSettingsRpc(api, stateDir);

    // Cross-device agent usage tracking (ranks the agent selector + quick-switch
    // row). Recorded from the UI's chat-start path. See src/rpc/agent-usage.ts.
    registerAgentUsageRpc(api);

    // Self-heal the hosted branding assets on boot: regenerate the resized
    // logo/favicon/icon set + manifest from the current site settings if the
    // branding dir is missing or stale (fresh pod, volume reset, or a logo that
    // predates the hosted-asset pipeline). Best-effort and non-blocking — a
    // transcode failure must never hold up gateway startup.
    //
    // Guarded so it runs ONCE per process. register() fires from ~6 plugin
    // contexts; unguarded, this re-ran the sharp transcode pipeline concurrently
    // (the live #89 boot trace showed branding:reconcile firing ~5x, ~10-14s and
    // +110-210MB each, all contending). The asset output is process-global, so a
    // single reconcile serves every context.
    if (!(globalThis as any).__brandingReconciled) {
      (globalThis as any).__brandingReconciled = true;
      void (async () => {
        try {
          const { reconcileBranding, brandSourceFromSettings } = await import("./src/branding/index.js");
          const { readSiteSettings } = await import("./src/site-settings.js");
          const result = await bootRun("branding:reconcile", async () => reconcileBranding(stateDir, brandSourceFromSettings(await readSiteSettings(stateDir))));
          if (result.regenerated) console.log("[branding] reconciled hosted assets on boot");
        } catch (err) {
          console.error("[branding] boot reconcile failed:", err);
        }
      })();
    }

    // onboard.* gateway methods moved to src/rpc/onboard.ts.
    registerOnboardRpcs(api, stateDir);

    // --- Backup / Restore ---
    // Gateway methods register SYNCHRONOUSLY in the rpc-registration block below
    // (next to registerJobRpcs) so they land in the shared handler map BEFORE the
    // gateway snapshots it. Registering them via a deferred bootRun is what caused
    // backup.* to surface as "unknown method": the snapshot was taken first.
    // Only the process-global TTL reaper timer is deferred here — it is not a
    // gateway handler, so it has no ordering constraint against that snapshot.
    if (!(globalThis as any).__backupTtlStarted) {
      (globalThis as any).__backupTtlStarted = true;
      void bootRun("backup:ttl", async () => {
        try {
          startBackupTtlCleaner();
        } catch (err) {
          api.logger?.error?.(
            `[backup] TTL cleaner start failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
          );
        }
      });
    }

    // --- Gateway methods ---
    // All job.* gateway methods + agent.tasks live in src/rpc/job.ts.
    // All workspace.* gateway methods live in src/rpc/workspace.ts. Both
    // register in-place via api.registerGatewayMethod -- ordering relative
    // to other RPC groups does not matter (each method is independent).
    // Whole RPC-group block timed as one span: each registerXxxRpcs runs its
    // gateway-method registrations synchronously, and the registerTool factory
    // probes fire here too, so this captures the real registration cost.
    bootTimeSync("rpc-registration", () => {
    registerJobRpcs(api);
    syncSystemAgentProjectPolicy();
    reconcileOrphanProjectLinks();
    if (!(globalThis as any).__easyProjectSessionMirrorInstalled) {
      (globalThis as any).__easyProjectSessionMirrorInstalled = true;
      onProjectsChanged((event) => {
        if (event.action === "delete" && event.projectId) {
          sessionIndexReassignProject(event.projectId);
          void removeProjectAvatarImage(event.projectId).catch((error) => {
            api.logger.warn(`[project-avatar] delete cleanup failed: ${String(error)}`);
          });
        }
      });
    }
    registerWorkspaceRpcs(api);
    registerWorkspaceMountActionRpcs(api);
    registerProjectAvatarRpcs(api, stateDir);
    registerProjectSetupRpcs(api);

    // skills.content / skills.search / skills.refresh moved to src/rpc/skills.ts.
    registerSkillsRpcs(api);

    // Agent lifecycle, profiles, forge.commit, agent.delete, forge/flowEditor
    // session activation -- all moved to src/rpc/agent-management.ts.
    registerAgentManagementRpcs(api);

    // gateway.restart + agent-tags.* moved to src/rpc/admin.ts.
    registerAdminRpcs(api);

    // -----------------------------------------------------------------------
    // Prompt config RPC methods (+ system-prompt) moved to src/rpc/prompt-config.ts
    // -----------------------------------------------------------------------
    registerPromptConfigRpcs(api);

    // orchestration.events.* + search.* moved to src/rpc/search-events.ts.
    registerSearchAndEventsRpcs(api);

    // todo.get exposes conversation-scoped TODO state to the read-only web card.
    registerTodoRpcs(api);

    // fold.* gateway methods moved to src/rpc/fold.ts.
    registerFoldRpcs(api);

    // onboarding.status + update.status/clear + health.ready moved to src/rpc/status.ts.
    registerStatusRpcs(api);

    // debug.* gateway methods (eventloop / forge_search / profile.start|stop /
    // session.list|read) moved to src/rpc/debug.ts.
    registerDebugRpcs(api);

    // session_index.* gateway methods moved to src/rpc/session-index.ts.
    registerSessionIndexRpcs(api);

    // memory_systems.* gateway methods (Memories UI + v0.2.2 upgrade hook).
    registerMemorySystemsRpcs(api);
    registerContextConnectionsRpcs(api);
    registerFoldSourcesRpcs(api);

    // chat.* gateway methods (appendMessage / fork / deleteMessage / rewind)
    // moved to src/rpc/chat.ts.
    registerChatRpcs(api);

    // observe.* — trace viewer surface over the prompt-capture data already
    // written to disk by hooks/llm-capture.ts. Powers the /observe UI page.
    registerObserveRpcs(api);

    // backup.* — selective export/import. MUST be synchronous (here, not in a
    // deferred bootRun) so the handlers land in the registry before the gateway
    // takes its one-time handler-map snapshot. registerGatewayMethod dedups a
    // re-register, so running this on every register() pass is safe.
    try {
      const ocDir = nodePath.join(os.homedir(), ".openclaw");
      const customSkillsDir = nodePath.join(ocDir, "custom-skills");
      const systemSkillDirs = [
        nodePath.join(ocDir, "skills"),
        nodePath.join(ocDir, "skill-data"),
      ];
      // Shared-skill export/import targets custom-skills ONLY — bundled system
      // skills are never exported. System notes (NOTES.md): harvested from the
      // bundled dirs on legacy (pre two-home migration) instances, but always
      // RESTORED into custom-skills (the shared notes home) — see
      // src/backup/apply.ts systemNoteApplier.
      configureSkillRoots([customSkillsDir]);
      configureSkillApplyRoot(customSkillsDir);
      configureSystemSkillRoots(systemSkillDirs);
      configureSystemNoteApplyRoots(systemSkillDirs);
      registerBackupGatewayMethods(api, { platformVersion: getBuildInfo().commit });
      api.logger?.info?.("[backup] gateway methods registered");
    } catch (err) {
      api.logger?.error?.(
        `[backup] gateway method registration failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
    }
    });
  },
};

export default teamOrchestration;
