import { randomUUID } from "node:crypto";
import path from "node:path";
import { scheduleA2aPendingExchangeSweep } from "../a2a/conversation/boot-sweep.js";
import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import { resolveDoneProcessIdleMs, resolveOwnProcessIdleMs } from "../acp/control-plane/manager.utils.js";
import { checkOwnSignInRestart } from "../acp/control-plane/own-sign-in-restart.js";
import { startArcHarnessBackend } from "../acp/harness-client/backend.js";
import { ArcHarnessRuntime } from "../acp/harness-client/runtime.js";
import { deliverHarnessNudge } from "../acp/harness-nudge/deliver.js";
import { createCachedConnectedReposReader } from "../acp/harness-nudge/engine.js";
import { reconcileStaleHarnessSeatsOnBoot, registerHarnessDoneIdleMarker } from "../acp/harness-seat.js";
import { holdAcpBackendsForStartup } from "../acp/runtime/backend-startup.js";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../agents/agent-scope.js";
import type { StoreHealPathOutcome } from "../agents/auth-profiles/store-heal.js";
import { registerExecWakeHandler } from "../agents/bash-tools.exec-wake.js";
import { setCooldownEventSink } from "../agents/cooldown/events.js";
import { scheduleDurableWakeReload } from "../agents/durable-wake-ledger.js";
import { haltedInputsOf, type QueuedRowTaken } from "../agents/halted-inputs.js";
import { getActiveEmbeddedRunCount } from "../agents/pi-embedded-runner/runs.js";
import { isOperatorPassthroughSessionKey } from "../agents/policy/system-agents.js";
import { refreshDiscoveryForVaultItem } from "../agents/providers/discovery-cache.js";
import { setCatalogChangedSink } from "../agents/providers/events.js";
import { migrateProvidersStore } from "../agents/providers/migrate.js";
import { setRouteEventSink } from "../agents/routing/events.js";
import { scheduleRouterCatalogReprime } from "../agents/routing/router.js";
import { wireComposerQueueEvents } from "../agents/session-input/composer-queue-events.js";
import { createGatewaySessionInputDeliveryService, resolveTranscriptPath } from "../agents/session-input/gateway.js";
import { setResumedInputDelivery } from "../agents/session-input/resumed-inputs.js";
import { dropQueuedSessionInputsForSession } from "../agents/session-input/store.js";
import { deliverSystemSessionInput } from "../agents/session-input/system-delivery.js";
import { sessionWakeIds } from "../agents/session-wakes.js";
import { registerSkillsChangeListener } from "../agents/skills/refresh.js";
import { initSubagentRegistry } from "../agents/subagent-registry.js";
import { stopRegisteredHostAppsForGatewayShutdown } from "../agents/tools/host-app/shutdown-state.js";
import { startHostAppsAutostartOnce } from "../agents/tools/host-site.js";
import { registerChannelChatOwnerCheck } from "../agents/tools/policy/operator-devices.js";
import {
  seedTakeOnCardsDroppedOnRestart,
  tellTakeOnCardsDroppedOnRestart,
  type WaitingTakeOnCard,
} from "../agents/tools/policy/take-on-card-restart.js";
import { runtimeNoticeOriginForSession } from "../agents/turn-origin.js";
import { getAppCredentialStore } from "../apps/app-credential.js";
import { migrateDashboardBoardPageAtStartup } from "../apps/placements.js";
import { isArcConfigPath } from "../arc-live/pretend.js";
import { getTotalPendingReplies } from "../auto-reply/reply/dispatcher-registry.js";
import {
  deliverPendingBackupEndNotices,
  installBackupJobNoticeAppend,
  installBackupJobNoticeDeliver,
} from "../backup/job-notice.js";
import { isMinimalTestGateway, isVitestRun } from "../canon/test-gateway-mode.js";
import type { CanvasHostServer } from "../canvas-host/server.js";
import {
  noteOperatorInboxRowHeld,
  noteOperatorInboxRowSettled,
  noteOperatorInboxRowWaiting,
  observeOperatorReplyAssistantOutput,
  observeOperatorReplyRunProgress,
  syncOperatorReplyTurnDispatch,
} from "../channels/operator/conversation-state.js";
import {
  noteOperatorBodyCardUpdated,
  reconcileHeldInboxRepliesOnBoot,
  settleHeldInboxRepliesOnBoot,
} from "../channels/operator/registry.js";
import {
  installOperatorChatBridge,
  isSameAgentSessionKey,
  OPERATOR_REQUEST_ENTRY_TYPE,
  operatorRequestTurnInput,
} from "../channels/operator/request-entries.js";
import {
  closeVaultInboxEntry,
  reconcileVaultInboxRequests,
  registerVaultRequestStatusLookup,
} from "../channels/operator/vault-request-sync.js";
import { type ChannelId, getChannelPlugin, listChannelPlugins } from "../channels/plugins/index.js";
import {
  listChannelMessageCapabilitiesForChannel,
  resolveMessageActionDiscoveryForPlugin,
} from "../channels/plugins/message-action-discovery.js";
import { dispatchChannelMessageAction } from "../channels/plugins/message-action-dispatch.js";
import { resolveChannelTypingPulse } from "../channels/typing-pulse.js";
import { formatCliCommand } from "../cli/command-format.js";
import { createDefaultDeps } from "../cli/deps.js";
import { migrateAgentsListToFiles } from "../config/agent-files-migrate.js";
import { isRestartEnabled } from "../config/commands.js";
import {
  type ConfigFileSnapshot,
  type PlayerOneConfig,
  applyConfigOverrides,
  isNixMode,
  loadConfig,
  migrateLegacyConfig,
  readConfigFileSnapshot,
  type ConfigWriteOptions,
  readConfigFileSnapshotForWrite,
  readGatewayBootConfigSnapshot,
  setRuntimeConfigSnapshot,
  writeConfigFile,
} from "../config/config.js";
import { reconcileContainerConfigBeforePluginDiscovery } from "../config/container-bootstrap.js";
import { enableConfigRecoveryForThisProcess } from "../config/io-recovery.js";
import { formatConfigIssueLines } from "../config/issue-format.js";
import { resolveConfigPath } from "../config/paths.js";
import { applyPluginAutoEnable } from "../config/plugin-auto-enable.js";
import { resolveMainSessionKey } from "../config/sessions.js";
import { createConnectionOAuthHttpHandler } from "../connections/http.js";
import { clearGatewayConnectionRuntime, initializeGatewayConnectionService } from "../connections/runtime.js";
import { isCronCreatorChannelOwner } from "../cron/creator-owner.js";
import { recheckEngramModelAdmission, startEngramCoordinator, stopEngramCoordinator } from "../engram/coordinator.js";
import { engramOperatorBellNotice, formatEngramOperatorFaultNotice } from "../engram/operator-notices.js";
import { createGatewayEngramRuntimeAdapter } from "../engram/runtime-adapter.js";
import { clearAgentRunContext, onAgentEvent } from "../infra/agent-events.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { startBootCpuProfiler } from "../infra/boot-cpu-profiler.js";
import { bootTimeSync } from "../infra/boot-profiler.js";
import { ensureCanonicalGatewayDevicePairing } from "../infra/canonical-gateway-device.js";
import { resolveControlUiRootOverrideSync } from "../infra/control-ui-assets.js";
import { ensureUniquePairedDeviceNames } from "../infra/device-pairing.js";
import { logAcceptedEnvOption } from "../infra/env.js";
import { stopEventLoopMonitor } from "../infra/event-loop-monitor.js";
import { isExecApprovalChatOperatorSender } from "../infra/exec-approval-chat-approver.js";
import { configureExecApprovalChat } from "../infra/exec-approval-chat.js";
import { createExecApprovalForwarder } from "../infra/exec-approval-forwarder.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { recordLoopHolderAround } from "../infra/loop-holders.js";
import { getMachineDisplayName } from "../infra/machine-name.js";
import { sendConversationMessage } from "../infra/outbound/conversation-message.js";
import { removeOldPairingCopies, removeOldStateCopies } from "../infra/pairing-files.js";
import { ensurePlayerOneCliOnPath } from "../infra/path-env.js";
import { detectPluginInstallPathIssue, formatPluginInstallPathIssue } from "../infra/plugin-install-path-warnings.js";
import { onGovernorPostureChange, startResourceGovernor, type ResourceGovernor } from "../infra/resource-governor.js";
import { getResourceMonitorSnapshot, startResourceMonitor, type ResourceMonitor } from "../infra/resource-monitor.js";
import { evaluateBootSafeMode, writeCleanShutdownSentinelSync } from "../infra/resource-safe-mode.js";
import { setGatewaySigusr1RestartPolicy, setPreRestartDeferralCheck } from "../infra/restart.js";
import { onSentryEvent } from "../infra/sentry-events.js";
import { startSentryRunner, type SentryRunner } from "../infra/sentry-runner.js";
import { setSidekickPromptNodeSource } from "../infra/sidekick-node-prompt.js";
import {
  primeRemoteSkillsCache,
  refreshRemoteBinsForConnectedNodes,
  setSkillsRemoteRegistry,
} from "../infra/skills-remote.js";
import { clearStartupDegraded, markStartupDegraded } from "../infra/startup-degraded.js";
import { enqueueSystemEvent } from "../infra/system-events.js";
import {
  notifyFoldFirstModelWatcher,
  startFoldFirstModelReindexWatcher,
} from "../knowledge/fold-first-model-reindex.js";
import { startFoldUnindexedSweep } from "../knowledge/fold-unindexed-sweep.js";
import { startLockService, stopLockService } from "../locks/sweeper.js";
import { readChatTraceClientId, traceChat } from "../logging/chat-trace.js";
import { startDiagnosticHeartbeat, stopDiagnosticHeartbeat } from "../logging/diagnostic.js";
import { createSubsystemLogger, runtimeForLogger } from "../logging/subsystem.js";
import { COPY_INTERRUPTED_REPORT_DELAY_MS, installCopyReports } from "../memory-providers/copy-report.js";
import { reportInterruptedCopies } from "../memory-providers/copy.js";
import { repositoryName } from "../memory-providers/repository-facts.js";
import { listConnectedMemorySpaces } from "../memory-space-registry/registry.js";
import { notifyOperatorOfMemorySpace } from "../memory-spaces/operator-notice.js";
import { clearXaiSetupDefaultApiFromConfig } from "../migrations/2026-09-25-xai-setup-default-api.js";
import { rewriteLegacyAgentConfigHomePaths } from "../migrations/2026-10-15-agent-config-home-paths.js";
import { PLAYER_ONE_MIGRATIONS, preparePlayerOneMigrations, runPlayerOneMigrations } from "../migrations/index.js";
import { registerMessagingNotificationChannels } from "../notifications/index.js";
import { startContactModeExpiryScheduler, stopContactModeExpiryScheduler } from "../notifications/modes-store.js";
import { createFilePermissionRequestPendingStore, createPermissionRequestHost } from "../permission-requests/host.js";
import {
  configurePermissionRequests,
  PERMISSION_REQUEST_CHANGED_EVENT,
  restorePendingPermissionRequests,
  settleExpiredRestoredPermissionRequests,
  subscribePermissionRequestEvents,
} from "../permission-requests/registry.js";
import { startPlatformLink } from "../platform/platform-link.js";
import { startSignUpWelcome } from "../platform/sign-up-welcome.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { removeLeftoverPartFiles } from "../player-one-db/pre-migration-part-files.js";
import { resolveConfiguredDeferredChannelPluginIds } from "../plugins/channel-plugin-ids.js";
import { getGlobalHookRunner, runGlobalGatewayStopSafely } from "../plugins/hook-runner-global.js";
import {
  enforceRequiredOperatorExtensions,
  enforceRequiredOperatorPluginLoads,
} from "../plugins/operator-extensions/required.js";
import { runPreListenTasks } from "../plugins/pre-listen.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { pinGatewayPluginToolRegistry } from "../plugins/runtime.js";
import {
  clearGatewayConnectionsRuntime,
  clearGatewaySessionInputRuntime,
  createPluginRuntime,
  setGatewayConnectionsRuntime,
  setGatewaySessionInputRuntime,
} from "../plugins/runtime/index.js";
import type { PluginServicesHandle } from "../plugins/services.js";
import { getTotalQueueSize } from "../process/command-queue.js";
import { registerAgentProjectEntityPresenceCheck } from "../projects/agent-presence.js";
import { onProjectsChanged } from "../projects/events.js";
import { registerScheduledTaskProjectEntityPresenceCheck } from "../projects/scheduled-task-presence.js";
import { installLegacyDirectResumeProbe } from "../routing/legacy-dm-resume.js";
import { registerRunNoticeExpirySweep } from "../run-notice/expiry-job.js";
import type { RuntimeEnv } from "../runtime.js";
import { startSeatKeys } from "../seat-keys/boot.js";
import type { CommandSecretAssignment } from "../secrets/command-config.js";
import {
  collectCredentialDegradation,
  emitCredentialDegradation,
  isCredentialDegradationWarning,
} from "../secrets/degradation-events.js";
import {
  GATEWAY_AUTH_SURFACE_PATHS,
  evaluateGatewayAuthSurfaceStates,
} from "../secrets/runtime-gateway-auth-surfaces.js";
import {
  activateSecretsRuntimeSnapshot,
  clearSecretsRuntimeSnapshot,
  getActiveSecretsRuntimeSnapshot,
  prepareSecretsRuntimeSnapshot,
  resolveCommandSecretsFromActiveRuntimeSnapshot,
  setSecretsRuntimeConfigRefreshHandler,
} from "../secrets/runtime.js";
import { recordInboundMediaNoteCutover } from "../sessions/inbound-media-note-cutover.js";
import { onSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { isSessionAncestor } from "../sessions/session-subtree.js";
import { onSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { registerTeamProjectEntityPresenceCheck } from "../teams/project-links.js";
import { configureCardChannelHost } from "../ui-cards/channels/channels.js";
import { onUiCardsChanged } from "../ui-cards/events.js";
import { onUiPrefsUpdated } from "../ui-prefs/events.js";
import { createInboxNoticesDelivery, createUpdateInboxEntriesSync } from "../updates/inbox-entries.js";
import { startGatewayUpdatesCoordinator } from "../updates/update-coordinator.js";
import { registerVaultApprovalEmitters, VAULT_APPROVAL_ENTRY_TYPE } from "../vault/approval-entries.js";
import { reconcileConfigVaultGrants } from "../vault/config-grants.js";
import { getVaultInstallationProfile, initializeVaultInstallationProfile } from "../vault/installation-profile.js";
import { syncManagedGroqCredential } from "../vault/managed-infrastructure-credentials.js";
import { registerVaultMigrationEntryPointsFromBoot } from "../vault/migration/register.js";
import { syncManagedOidcClientSecret } from "../vault/platform-sign-in-custody.js";
import { registerVaultRequestLifecycleHandler } from "../vault/request-lifecycle.js";
import { getOpenVaultStoreForMaintenance, getVaultService } from "../vault/runtime.js";
import { registerVaultUnlockedHook } from "../vault/unlock-hooks.js";
import { registerVaultUnlockListener } from "../vault/unlock-listeners.js";
import { runSetupWizard } from "../wizard/setup.js";
import { beginGatewayInstance, recoverInterruptedRuns, registerGatewayRestartRecoveryRun } from "./active-runs.js";
import { listActiveSessionRuns } from "./active-session-runs.js";
import { createAgentTextCoalescer } from "./agent-text-coalescer.js";
import { createAuthRateLimiter, type AuthRateLimiter } from "./auth-rate-limit.js";
import { type BootJobs, createBootJobs } from "./boot-jobs.js";
import { startChannelHealthMonitor } from "./channel-health-monitor.js";
import { abortChatRunById, abortChatRunsForSessionKey } from "./chat-abort.js";
import { stripEnvelopeFromMessage } from "./chat-sanitize.js";
import { resolveCliGatewayCredentialPath, syncCliGatewayCredential } from "./cli-credential-file.js";
import {
  clearGatewayComposerQueueService,
  listHeldFailedComposerQueuesForGateway,
  setGatewayComposerQueueService,
} from "./composer-queue-runtime.js";
import { startGatewayConfigReloader, type GatewayConfigReloader } from "./config-reload.js";
import { attachUiAssetOrigin } from "./control-ui-asset-origin-check.js";
import type { ControlUiRootState } from "./control-ui.js";
import { coreBootMark, printCoreBootWindow } from "./core-boot-trace.js";
import { installCredentialDegradationNotices } from "./credential-degradation-notices.js";
import { registerDefaultModelMoveAnswer } from "./default-model-move.js";
import { recordDeviceAccessEnded } from "./device-access-endings.js";
import { installDiskHoldNotices } from "./disk-hold-notices.js";
import { createDiskSafeguardCoordinator, type DiskSafeguardCoordinator } from "./disk-safeguard.js";
import { ExecApprovalManager } from "./exec-approval-manager.js";
import { harnessComputerDeps } from "./harness-computer-deps.js";
import { recordHarnessOwnTurn } from "./harness-own-turn.js";
import { startMachineQuotaMonitor } from "./harness-pool/machine-quota.js";
import { bindSignInProbeNodeRegistry } from "./harness-pool/machine-sign-in-probe.js";
import { recordHarnessSubagentSession } from "./harness-subagent-session.js";
import { tellHarnessesOfLostWork } from "./harness-work-lost.js";
import { FALLBACK_AGENT_ID } from "./http-utils.js";
import { startIdleCompaction } from "./idle-compaction-live.js";
import { clearInProcessGatewayCredential, publishInProcessGatewayCredential } from "./in-process-credential.js";
import { createInboxReplyBridge } from "./inbox-reply-bridge.js";
import { refreshInboxReplyThread } from "./inbox-reply-thread-refresh.js";
import { registerInheritedOperatorPoolProver } from "./inherited-operator-pool-proof.js";
import { registerJournalWaitWakeHandler } from "./journal-wait-wake.js";
import { retiredPicksAwaitingCarry, seedKindListsFromConfig } from "./kind-lists-seed.js";
import type { MaintenanceScheduler } from "./maintenance-scheduler.js";
import { writeManagerStopNotice } from "./manager-stop-notice.js";
import { startGatewayModelPricingRefresh } from "./model-pricing-cache.js";
import { NEW_MODELS_CHECK_DELAY_MS, runNewModelsCheck } from "./new-models-notice.js";
import { NodeRegistry } from "./node-registry.js";
import { isCardOnlyBroadcastEvent, redactBroadcastEventForNonOwner } from "./owner-failure-visibility.js";
import { startPayerUpgradeNotice } from "./payer-upgrade-notice/start.js";
import { peekProcessPlayerOneAuthService } from "./player-one-auth-process.js";
import { bringModelRoutingCurrent, runPlayerOneBootSequence } from "./player-one-boot.js";
import { installPlayerOneRegistrations } from "./player-one-registrations/install.js";
import { reportProviderConfigNotices } from "./provider-config-notices.js";
import { installProviderDiscoveryNotices } from "./provider-discovery-notices.js";
import { PROVIDER_READD_CHECK_DELAY_MS, runProviderReaddCheck } from "./provider-readd-notice.js";
import { captureRetiredProviderSettings } from "./provider-readd-record.js";
import { installProviderTerminalNotices } from "./provider-terminal-notices.js";
import {
  installResourceDiskNotices,
  installResourceGovernorNotices,
  installResourcePressureNotices,
  writeSafeModeCommandNotices,
} from "./resource-pressure-notices.js";
import { announceKeptOutKeys, placeExistingKeys, ROUTABLE_KEYS_CHECK_DELAY_MS } from "./routable-keys-notice.js";
import { createGatewaySecretsConfigRefreshCoordinator } from "./secrets-config-refresh.js";
import type { startBrowserControlServerIfEnabled } from "./server-browser.js";
import { createChannelManager } from "./server-channels.js";
import {
  createAgentEventHandler,
  createSessionEventSubscriberRegistry,
  createSessionMessageSubscriberRegistry,
} from "./server-chat.js";
import { createGatewayCloseHandler } from "./server-close.js";
import { buildGatewayCronService, oneTimeCronJobOwnsSession } from "./server-cron.js";
import { startGatewayDiscovery } from "./server-discovery-runtime.js";
import { applyGatewayLaneConcurrency, readTurnLimitMachine } from "./server-lanes.js";
import { startGatewayMaintenanceTimers } from "./server-maintenance.js";
import { GATEWAY_EVENTS, listGatewayMethods } from "./server-methods-list.js";
import { coreGatewayHandlers, handleGatewayRequest } from "./server-methods.js";
import { logoutChannelAccount } from "./server-methods/channels.js";
import {
  createComposerCommandRunner,
  createComposerSessionSettingsApplier,
  isSessionBusyForComposerSettings,
} from "./server-methods/chat-queue-executors.js";
import { createExecApprovalHandlers } from "./server-methods/exec-approval.js";
import { safeParseJson } from "./server-methods/nodes.helpers.js";
import { createPermissionRequestHandlers } from "./server-methods/permission-requests.js";
import { isOnboardingCompleted } from "./server-methods/platform-status.js";
import { createSecretsHandlers } from "./server-methods/secrets.js";
import { hasConnectedMobileNode } from "./server-mobile-nodes.js";
import { loadGatewayModelCatalog } from "./server-model-catalog.js";
import { createNodeSubscriptionManager } from "./server-node-subscriptions.js";
import {
  loadGatewayPlugins,
  resolveExecApprovalAsChatButton,
  runGatewaySubagentFromSessionInput,
  setFallbackGatewayContextResolver,
} from "./server-plugins.js";
import { startGatewayPush } from "./server-push.js";
import { createGatewayReloadHandlers } from "./server-reload-handlers.js";
import { startGatewayReplyAlerts } from "./server-reply-alerts.js";
import { resolveGatewayRuntimeConfig } from "./server-runtime-config.js";
import { createGatewayRuntimeState } from "./server-runtime-state.js";
import { resolveSessionKeyForRun } from "./server-session-key.js";
import { logGatewayStartup } from "./server-startup-log.js";
import { runStartupMatrixMigration } from "./server-startup-matrix-migration.js";
import { startGatewaySidecars } from "./server-startup.js";
import { startGatewayTailscaleExposure } from "./server-tailscale.js";
import { startGatewayWebUiNotifications } from "./server-web-notifications.js";
import { createWizardSessionTracker } from "./server-wizard-sessions.js";
import { attachGatewayWsHandlers } from "./server-ws-runtime.js";
import { wireAppsChangedEvents } from "./server/apps-events.js";
import { wireArcChangedEvents } from "./server/arc-events.js";
import { wireContactModesChangedEvents } from "./server/contact-modes-events.js";
import { wireContactsChangedEvents } from "./server/contacts-events.js";
import {
  getHealthCache,
  getHealthVersion,
  getPresenceVersion,
  incrementPresenceVersion,
  refreshGatewayHealthSnapshot,
} from "./server/health-state.js";
import { resolveHookClientIpConfig } from "./server/hooks.js";
// Side-effect import: registers the core /trace command (chunk 23, ruling R1).
import "../agents/registry/trace-command-install.js";
// Side-effect import: registers Player One's HTTP surface as core routes (chunk 23, R1).
import "./player-one-http/install.js";
// Side-effect import: registers the 163 agent tools as core factories (chunk 23, R1).
import "../agents/tools/core-tools-install.js";
// Side-effect import: registers the loopback runtime as the healing pass's
// last-resort subagent backend (chunk 17, the loopback tighten).
import "./loopback/healing-fallback-install.js";
import { wirePanelsChangedEvents } from "./server/panels-events.js";
import { createReadinessChecker } from "./server/readiness.js";
import { wireSessionParticipantsEvents } from "./server/session-participants-events.js";
import { wireSharesChangedEvents } from "./server/shares-events.js";
import { wireTeamsChangedEvents } from "./server/teams-events.js";
import { loadGatewayTlsRuntime } from "./server/tls.js";
import { createCardChannelGatewayHost } from "./server/ui-cards-channels.js";
import { wireUiCardsChangedEvents } from "./server/ui-cards-events.js";
import { wireVoiceConfigChangedEvents } from "./server/voice-config-events.js";
import { registerSessionCooldownWakeHandler, removeSessionCooldownWakeForHalt } from "./session-cooldown-wake.js";
import { noticeRecoveryGaveUp } from "./session-end-notices.js";
import { createGatewayBoundSessionInputRuntime } from "./session-input-runtime.js";
import { LiveSessionUsageTracker } from "./session-live-usage.js";
import { startSessionLocatorRuntime, stopSessionLocatorRuntime } from "./session-locator-runtime.js";
import { registerSessionStopper } from "./session-run-stop.js";
import { resolveSessionKeyForTranscriptFile } from "./session-transcript-key.js";
import { attachPlayerOneTranscriptMeta, loadGatewaySessionRow } from "./session-utils.js";
import { loadSessionEntry } from "./session-utils.lookup.js";
import { removeSessionWakes, takeOverSessionWakes } from "./session-wake-jobs.js";
import { runSettingsSwapCheck, SETTINGS_SWAP_CHECK_DELAY_MS } from "./settings-swap-notice.js";
import { registerStaleWaitSweep } from "./stale-wait-sweep.js";
import { recordStarRequestAnswer } from "./star-request.js";
import { ensureGatewayStartupAuth, mergeGatewayAuthConfig, mergeGatewayTailscaleConfig } from "./startup-auth.js";
import { maybeSeedControlUiAllowedOriginsAtStartup } from "./startup-control-ui-origins.js";
import { installStoreFailureNotices } from "./store-failure-notices.js";
import { startStuckReplyEvents } from "./stuck-reply-events.js";
import { appendSystemEntryInSessionLane } from "./system-entry.js";
import { buildToolCallRecoveryDelivery } from "./tool-call-recovery.js";
import { seedTurnLimitOnFirstStart } from "./turn-limit-seed.js";
import { startUpdateNotice } from "./update-notice/start.js";
import { recordSessionTurn } from "./usage-db/session-turns.js";
import { installSystemUsageRecording } from "./usage-db/system-usage.js";
import { reportWatchdogRestart } from "./watchdog-restart-notices.js";

export { __resetModelCatalogCacheForTest } from "./server-model-catalog.js";

ensurePlayerOneCliOnPath();

const MAX_MEDIA_TTL_HOURS = 24 * 7;

function resolveMediaCleanupTtlMs(ttlHoursRaw: number): number {
  const ttlHours = Math.min(Math.max(ttlHoursRaw, 1), MAX_MEDIA_TTL_HOURS);
  const ttlMs = ttlHours * 60 * 60_000;
  if (!Number.isFinite(ttlMs) || !Number.isSafeInteger(ttlMs)) {
    throw new Error(`Invalid media.ttlHours: ${String(ttlHoursRaw)}`);
  }
  return ttlMs;
}

const log = createSubsystemLogger("gateway");
const logCanvas = log.child("canvas");
const logDiscovery = log.child("discovery");
const logTailscale = log.child("tailscale");
const logChannels = log.child("channels");
const logBrowser = log.child("browser");

let cachedChannelRuntime: ReturnType<typeof createPluginRuntime>["channel"] | null = null;

function getChannelRuntime() {
  cachedChannelRuntime ??= createPluginRuntime().channel;
  return cachedChannelRuntime;
}
const logHealth = log.child("health");
const logCron = log.child("cron");
const logReload = log.child("reload");
const logHooks = log.child("hooks");
const logPlugins = log.child("plugins");
const logWsControl = log.child("ws");
const logSecrets = log.child("secrets");
const logSessionInput = log.child("session-input");
const logConnections = log.child("connections");
const canvasRuntime = runtimeForLogger(logCanvas);

type AuthRateLimitConfig = Parameters<typeof createAuthRateLimiter>[0];

function createGatewayAuthRateLimiters(rateLimitConfig: AuthRateLimitConfig | undefined): {
  rateLimiter?: AuthRateLimiter;
  browserRateLimiter: AuthRateLimiter;
} {
  const rateLimiter = rateLimitConfig ? createAuthRateLimiter(rateLimitConfig) : undefined;
  // Browser-origin WS auth attempts always use loopback-non-exempt throttling.
  const browserRateLimiter = createAuthRateLimiter({
    ...rateLimitConfig,
    exemptLoopback: false,
  });
  return { rateLimiter, browserRateLimiter };
}

function logGatewayAuthSurfaceDiagnostics(prepared: {
  sourceConfig: PlayerOneConfig;
  warnings: Array<{ code: string; path: string; message: string }>;
}): void {
  const states = evaluateGatewayAuthSurfaceStates({
    config: prepared.sourceConfig,
    defaults: prepared.sourceConfig.secrets?.defaults,
    env: process.env,
  });
  const inactiveWarnings = new Map<string, string>();
  for (const warning of prepared.warnings) {
    if (warning.code !== "SECRETS_REF_IGNORED_INACTIVE_SURFACE") {
      continue;
    }
    inactiveWarnings.set(warning.path, warning.message);
  }
  for (const path of GATEWAY_AUTH_SURFACE_PATHS) {
    const state = states[path];
    if (!state.hasSecretRef) {
      continue;
    }
    const stateLabel = state.active ? "active" : "inactive";
    const inactiveDetails = !state.active && inactiveWarnings.get(path) ? inactiveWarnings.get(path) : undefined;
    const details = inactiveDetails ?? state.reason;
    logSecrets.info(`[SECRETS_GATEWAY_AUTH_SURFACE] ${path} is ${stateLabel}. ${details}`);
  }
}

function applyGatewayAuthOverridesForStartupPreflight(
  config: PlayerOneConfig,
  overrides: Pick<GatewayServerOptions, "auth" | "tailscale">,
): PlayerOneConfig {
  if (!overrides.auth && !overrides.tailscale) {
    return config;
  }
  return {
    ...config,
    gateway: {
      ...config.gateway,
      auth: mergeGatewayAuthConfig(config.gateway?.auth, overrides.auth),
      tailscale: mergeGatewayTailscaleConfig(config.gateway?.tailscale, overrides.tailscale),
    },
  };
}

function assertValidGatewayStartupConfigSnapshot(
  snapshot: ConfigFileSnapshot,
  options: { includeDoctorHint?: boolean } = {},
): void {
  if (snapshot.valid) {
    return;
  }
  const issues =
    snapshot.issues.length > 0
      ? formatConfigIssueLines(snapshot.issues, "", { normalizeRoot: true }).join("\n")
      : "Unknown validation issue.";
  const doctorHint = options.includeDoctorHint ? `\nFix the reported config issue, then retry.` : "";
  throw new Error(`Invalid config at ${snapshot.path}.\n${issues}${doctorHint}`);
}

async function prepareGatewayStartupConfig(params: {
  bootJobs: BootJobs;
  configSnapshot: ConfigFileSnapshot;
  configWriteOptions?: ConfigWriteOptions;
  // Keep startup auth/runtime behavior aligned with loadConfig(), which applies
  // runtime overrides beyond the raw on-disk snapshot.
  runtimeConfig: PlayerOneConfig;
  authOverride?: GatewayServerOptions["auth"];
  tailscaleOverride?: GatewayServerOptions["tailscale"];
  activateRuntimeSecrets: (
    config: PlayerOneConfig,
    options: { reason: "startup"; activate: boolean },
  ) => Promise<{ config: PlayerOneConfig }>;
}): Promise<Awaited<ReturnType<typeof ensureGatewayStartupAuth>>> {
  assertValidGatewayStartupConfigSnapshot(params.configSnapshot);

  // Preflight every active ref before startup auth persists any recovery change.
  const startupPreflightConfig = applyGatewayAuthOverridesForStartupPreflight(params.runtimeConfig, {
    auth: params.authOverride,
    tailscale: params.tailscaleOverride,
  });
  await params.activateRuntimeSecrets(startupPreflightConfig, {
    reason: "startup",
    activate: false,
  });

  const authBootstrap = await ensureGatewayStartupAuth({
    cfg: params.runtimeConfig,
    env: process.env,
    // The boot read's baseline: the runtime config has been rebuilt on its way
    // here and carries no provenance of its own (#439).
    writeOptions: params.configWriteOptions,
    authOverride: params.authOverride,
    tailscaleOverride: params.tailscaleOverride,
    persist: true,
    bootJobs: params.bootJobs,
  });
  const runtimeStartupConfig = applyGatewayAuthOverridesForStartupPreflight(authBootstrap.cfg, {
    auth: params.authOverride,
    tailscale: authBootstrap.tailscaleOverride,
  });
  const activatedConfig = (
    await params.activateRuntimeSecrets(runtimeStartupConfig, {
      reason: "startup",
      activate: true,
    })
  ).config;
  return {
    ...authBootstrap,
    cfg: activatedConfig,
  };
}

export type GatewayServer = {
  close: (opts?: { reason?: string; restartExpectedMs?: number | null }) => Promise<void>;
};

export type GatewayServerOptions = {
  /**
   * Bind address policy for the Runtime WebSocket/HTTP server.
   * - loopback: 127.0.0.1
   * - lan: 0.0.0.0
   * - tailnet: bind only to the Tailscale IPv4 address (100.64.0.0/10)
   * - auto: prefer loopback, else LAN
   */
  bind?: import("../config/config.js").GatewayBindMode;
  /**
   * Advanced override for the bind host, bypassing bind resolution.
   * Prefer `bind` unless you really need a specific address.
   */
  host?: string;
  /**
   * If false, do not serve the browser Control UI.
   * Default: config `gateway.controlUi.enabled` (or true when absent).
   */
  controlUiEnabled?: boolean;
  /**
   * If false, do not serve `POST /v1/chat/completions`.
   * Default: config `gateway.http.endpoints.chatCompletions.enabled` (or false when absent).
   */
  openAiChatCompletionsEnabled?: boolean;
  /**
   * If false, do not serve `POST /v1/responses` (OpenResponses API).
   * Default: config `gateway.http.endpoints.responses.enabled` (or false when absent).
   */
  openResponsesEnabled?: boolean;
  /**
   * Override runtime auth configuration (merges with config).
   */
  auth?: import("../config/config.js").GatewayAuthConfig;
  /**
   * Override runtime Tailscale exposure configuration (merges with config).
   */
  tailscale?: import("../config/config.js").GatewayTailscaleConfig;
  /**
   * Test-only: allow canvas host startup even when NODE_ENV/VITEST would disable it.
   */
  allowCanvasHostInTests?: boolean;
  /**
   * Test-only: override the setup wizard runner.
   */
  wizardRunner?: (
    opts: import("../commands/onboard-types.js").OnboardOptions,
    runtime: import("../runtime.js").RuntimeEnv,
    prompter: import("../wizard/prompts.js").WizardPrompter,
  ) => Promise<void>;
};

const VAULT_SIGN_IN_UNLOCK_REGISTERED_KEY = Symbol.for("player-one.gateway.vaultSignInUnlockRegistered");

function registerPlatformSignInVaultUnlockRecovery(log: ReturnType<typeof createSubsystemLogger>): void {
  const host = globalThis as Record<PropertyKey, unknown>;
  if (host[VAULT_SIGN_IN_UNLOCK_REGISTERED_KEY] === true) {
    return;
  }
  host[VAULT_SIGN_IN_UNLOCK_REGISTERED_KEY] = true;
  registerVaultUnlockListener(async () => {
    try {
      const managedOidc = await syncManagedOidcClientSecret({ env: process.env });
      if (managedOidc.status === "synced") {
        log.info(
          `gateway: managed OIDC client secret synchronized into vault after unlock (created=${managedOidc.created} rotated=${managedOidc.rotated})`,
        );
      } else if (managedOidc.status === "vault-held") {
        log.info("gateway: managed OIDC client secret verified in vault after unlock");
      }
    } catch (err) {
      log.warn(`gateway: managed OIDC client secret synchronization after vault unlock deferred: ${String(err)}`);
    }
    try {
      await peekProcessPlayerOneAuthService()?.retryPlatformSessionCustodyOnVaultUnlock();
    } catch (err) {
      log.warn(`gateway: platform session custody recovery after vault unlock deferred: ${String(err)}`);
    }
  });
}

export async function startGatewayServer(port = 18789, opts: GatewayServerOptions = {}): Promise<GatewayServer> {
  const ownership = claimGatewayProcessOwnership();
  // The inside rule's owner check for a channel's direct chat, which needs the channel plugins this process loads.
  registerChannelChatOwnerCheck((chat) =>
    isCronCreatorChannelOwner(loadConfig(), {
      provider: chat.channel,
      senderId: chat.peerId,
      ...(chat.accountId ? { accountId: chat.accountId } : {}),
    }),
  );
  try {
    const server = await startOwnedGatewayServer(port, opts);
    return {
      close: async (closeOpts) => {
        await server.close(closeOpts);
        clearInProcessGatewayCredential();
        configureExecApprovalChat(null);
        ownership.release();
      },
    };
    // oxlint-disable-next-line no-useless-catch -- kept as the anchor for the crash-only note below (#416).
  } catch (error) {
    // Startup can fail after plugins, timers or listeners are live. There is
    // deliberately no rollback handle (crash-only policy, #416): degradable
    // subsystem failures are caught inside startup and continue, so an error
    // escaping here is severe by definition — the run loop terminates a
    // supervised process for a clean relaunch, and only unsupervised installs
    // stay alive with the partial state. Retain ownership; release would
    // advertise a healthy runtime this process cannot provide.
    throw error;
  }
}

async function startOwnedGatewayServer(port: number, opts: GatewayServerOptions): Promise<GatewayServer> {
  // A test run that asked for the smallest usable runtime gets one: the ~40
  // side systems below are skipped, and the suite boots in seconds rather than
  // half a minute. The decision is `canon/test-gateway-mode.ts` and nowhere
  // else -- this line spelled the vitest marker `=== "1"` while vitest writes
  // "true", so from June to 2026-09-04 the minimal boot never once fired
  // in-process and all 47 opted-in suites paid for a full one.
  const minimalTestGateway = isMinimalTestGateway();

  // 1p.db is open before the boot does anything else. Its first open copies a
  // database whose schema is behind this build's and only then migrates it, and
  // a copy that cannot be made throws there, the database unchanged (operator
  // ruling 2026-11-11: no release is rolled back, so a migration without a copy
  // has no way back; `player-one-db/pre-migration-copy.ts`). Asked for here and
  // not caught, so that failure stops the boot with its one error whichever
  // caller met it first: on a real start the first open is at module load, and
  // a caller there may have swallowed it.
  getPlayerOneDb();

  // One-time non-destructive Dashboard upgrade: prepend the Board tab on customized
  // Dashboard pages at startup (never inside readAppPages).
  try {
    migrateDashboardBoardPageAtStartup();
  } catch (error) {
    log.warn(`dashboard board page migration skipped: ${String(error)}`);
  }

  // Recompute degraded-boot state fresh for this boot (covers in-process restarts).
  clearStartupDegraded();

  // The one owner of the background jobs this boot starts and does not await.
  // Close stops it first, so no job of this boot writes after close returns,
  // into the next boot's config or state (gateway/boot-jobs.ts).
  const bootJobs = createBootJobs();

  // Every start is a new runtime instance for restart recovery, an in-process
  // restart included, so the boot sweep below resumes the turns the restart cut
  // short (#813). First, before anything can start a run.
  beginGatewayInstance();

  // Once per instance, before any channel can deliver a message: from here on
  // no row carries the inbound media note, nor a document's text, a voice
  // note's envelope or a channel placeholder among the sender's words, nor
  // the queued system events, so only older rows are read back
  // (`sessions/inbound-media-note-cutover.ts`).
  recordInboundMediaNoteCutover();
  recordInboundMediaNoteCutover(Date.now(), "context");
  recordInboundMediaNoteCutover(Date.now(), "voice");
  recordInboundMediaNoteCutover(Date.now(), "system-events");

  // Inbound direct routing gains legacy DM continuity only inside the runtime:
  // the probe reads the session store, which unit tests and CLI paths must not.
  installLegacyDirectResumeProbe();

  // Record those inferred links as real bindings, once, in the background. The probe
  // above already makes the conversations work, so this is durability rather than
  // correctness: it must never delay a boot and never fail one. Detached and
  // self-contained on purpose -- the sweep swallows its own errors, and this catch is
  // the second net behind that. The operator's explicit unlinks are applied first.
  bootJobs.start("legacy-link-sweep", async (signal) => {
    try {
      const { reconcileMainChatLinksAtBoot } = await import("../routing/legacy-dm-resume.js");
      const { runLegacyDeliveryLinkSweep } = await import("../routing/legacy-dm-link-sweep.js");
      signal.throwIfAborted();
      await reconcileMainChatLinksAtBoot({ log: (message) => log.info(message) });
      signal.throwIfAborted();
      const summary = await runLegacyDeliveryLinkSweep({
        cfg: loadConfig(),
        log: (message) => log.info(message),
        signal,
      });
      if (summary.written > 0) {
        log.info(`[legacy-link-sweep] recorded ${summary.written} legacy channel link(s)`);
      }
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      log.warn(`[legacy-link-sweep] skipped: ${String(error)}`);
    }
  });

  // The runtime is the one process allowed to run destructive config recovery
  // (backup-ring restore). The CLI entry arms this before its own loadConfig;
  // arming here as well covers programmatic embedders and in-process restarts.
  enableConfigRecoveryForThisProcess();

  // Ensure all default port derivations (browser/canvas) see the actual runtime port.
  process.env.PLAYER_ONE_GATEWAY_PORT = String(port);
  logAcceptedEnvOption({
    key: "PLAYER_ONE_RAW_STREAM",
    description: "raw stream logging enabled",
  });
  logAcceptedEnvOption({
    key: "PLAYER_ONE_RAW_STREAM_PATH",
    description: "raw stream log path override",
  });

  let vaultInstallation = getVaultInstallationProfile();
  try {
    if (process.env.VITEST !== "1") {
      vaultInstallation = initializeVaultInstallationProfile();
    }
  } catch (error) {
    log.warn(
      `gateway: vault installation profile could not be persisted; using legacy compatibility (${String(error)})`,
    );
    vaultInstallation = getVaultInstallationProfile();
  }
  log.info(`gateway: vault installation profile ${vaultInstallation.profile} (${vaultInstallation.source})`);
  coreBootMark("vault-profile");

  // Recovery is the first config writer at boot. The agent-file structural
  // migration must then run before any ordinary writer can project a
  // files-only root or reconcile paths used during plugin discovery.
  let configSnapshot = await readGatewayBootConfigSnapshot();
  // The provider settings retired for the provider's connection that this
  // load still finds, by name only, recorded before the first writer below:
  // the legacy migration removes them from 1p.json and any config write
  // rewrites an agent's file without them. The re-add check further down
  // tells the operator what they served (one-provider-connection, phase 2).
  // The one-pick settings are read into the kinds' lists first (routable model
  // lists, phases 4 to 7): a carried pick is no loss, so the check never names
  // it, and names its row when its provider cannot serve. The ones the sweep
  // retired (phase 8) are read from the config as stored, since the legacy
  // migration below removes them and the boot read already left them out.
  if (!minimalTestGateway) {
    await seedKindListsFromConfig(configSnapshot.config, configSnapshot.resolved);
  }
  // A retired setting the seed could not carry stays in 1p.json until a boot
  // carries it: the legacy migration's write below is held, and this boot runs
  // on the config as loaded, which already leaves the setting out.
  const holdLegacyWrite =
    !minimalTestGateway && retiredPicksAwaitingCarry(configSnapshot.config, configSnapshot.resolved);
  const retiredSettingsAtLoad = minimalTestGateway ? [] : await captureRetiredProviderSettings(configSnapshot.parsed);
  try {
    await migrateAgentsListToFiles({
      config: configSnapshot.config,
      configPath: resolveConfigPath(),
      logger: log,
    });
  } catch (err) {
    log.warn(`gateway: agent-files migration failed: ${String(err)}`);
  }
  coreBootMark("agent-files-migration");
  // The config half of the xAI setup-default migration (#867): an explicit
  // "openai-completions" that setup wrote under models.providers.xai is
  // cleared here, before the config is loaded and only while the migration
  // has no marker, because every config writer is asynchronous and a
  // migration's `run` is not. The registered migration clears the providers
  // store's copy and marks both halves done. Fail-open.
  await clearXaiSetupDefaultApiFromConfig({
    configPath: resolveConfigPath(),
    bootRoot: configSnapshot.parsed,
    logger: log,
  });
  // The rewrite half of the agent config-home paths migration: agent files
  // and the config's agents block that still store a path under an old
  // config home (~/.openclaw, ~/.easy) get this build's spelling, once, with
  // the old entries copied to config-backups/ first. Same slot and the same
  // reason as the xAI step above. Fail-open.
  await rewriteLegacyAgentConfigHomePaths({
    configPath: resolveConfigPath(),
    bootRoot: configSnapshot.parsed,
    logger: log,
  });

  const initialConfigRead = await readConfigFileSnapshotForWrite();
  configSnapshot = initialConfigRead.snapshot;
  if (configSnapshot.legacyIssues.length > 0) {
    if (isNixMode) {
      throw new Error(
        "Legacy config entries detected while running in Nix mode. Update your Nix config to the latest schema and restart.",
      );
    }
    const { config: migrated, changes, unsetPaths } = migrateLegacyConfig(configSnapshot.parsed);
    if (!migrated) {
      log.warn(
        "gateway: legacy config entries detected but no auto-migration changes were produced; continuing with validation.",
      );
    } else if (holdLegacyWrite) {
      log.warn("evt=legacy_config_write_held reason=retired_pick_not_carried");
    } else {
      // The keys this build retired and accepts on load are unset by name: the write merges onto the file as stored.
      await writeConfigFile(migrated, {
        ...initialConfigRead.writeOptions,
        unsetPaths: [...(initialConfigRead.writeOptions.unsetPaths ?? []), ...unsetPaths],
        writerLabel: "gateway/legacy-config-migration",
      });
      if (changes.length > 0) {
        log.info(`gateway: migrated legacy config entries:\n${changes.map((entry) => `- ${entry}`).join("\n")}`);
      }
    }
  }

  // Container setup owns files and directories; the runtime owns its config.
  // Reconcile exact image-owned paths and container defaults under the shared
  // CAS boundary before plugin discovery, so an old PVC copy cannot shadow the
  // plugin version shipped in this image.
  if (!isNixMode) {
    coreBootMark("config-migrations");
    await reconcileContainerConfigBeforePluginDiscovery({ env: process.env, logger: log });
    coreBootMark("container-config");
  }

  configSnapshot = await readGatewayBootConfigSnapshot();
  if (configSnapshot.exists) {
    if (configSnapshot.sanitized) {
      // Boot-resilience: the on-disk config was schema-invalid but salvageable.
      // We dropped only the offending paths and continue on the valid remainder
      // so the runtime comes up degraded rather than crash-looping. Pin the
      // sanitized config as the runtime snapshot so every loadConfig() during
      // boot returns it -- loadConfig() itself fails closed on the raw invalid
      // file. Security/network invariants stay enforced by their own fatal
      // guards, so a dropped key can only revert to a fail-closed default.
      setRuntimeConfigSnapshot(configSnapshot.config, configSnapshot.config);
      const dropped = configSnapshot.droppedPaths ?? [];
      markStartupDegraded({
        code: "CONFIG_SANITIZED",
        message: `Config at ${configSnapshot.path} was invalid; dropped ${dropped.length} offending path(s) and booted on the valid remainder. Fix and re-save the config to clear this.`,
        detail: dropped,
      });
      // Live arc's pretend projects are the `arc` section (D-1127): a malformed one dropped here leaves the list empty,
      // so the fence is off until it is fixed. Say so by name, apart from the general line above.
      if (dropped.some(isArcConfigPath)) {
        log.warn(
          "gateway: the arc section of the config (the projects whose Live arc is a pretend one) was invalid and was dropped at boot: no project is held as pretend, and a bare Live arc opens nothing, until it is fixed and saved again",
        );
      }
    }
    assertValidGatewayStartupConfigSnapshot(configSnapshot, { includeDoctorHint: true });
  }

  // Before anything can write a membership: the plugin registers the presence
  // checks for the entities it owns, and agents and teams are ours.
  registerAgentProjectEntityPresenceCheck();
  registerTeamProjectEntityPresenceCheck();

  const autoEnable = applyPluginAutoEnable({ config: configSnapshot.config, env: process.env });
  if (autoEnable.changes.length > 0) {
    try {
      await writeConfigFile(autoEnable.config, { writerLabel: "gateway/plugin-auto-enable" });
      configSnapshot = await readConfigFileSnapshot();
      assertValidGatewayStartupConfigSnapshot(configSnapshot);
      log.info(`gateway: auto-enabled plugins:\n${autoEnable.changes.map((entry) => `- ${entry}`).join("\n")}`);
    } catch (err) {
      log.warn(`gateway: failed to persist plugin auto-enable changes: ${String(err)}`);
    }
  }

  // Keep the managed infrastructure credential in step with its ENV source on
  // every boot: it is a reconciler, not a migration, so it takes no claim and
  // re-reads each time. The one-time legacy credential mirror that used to run
  // beside it was deleted on 2026-08-29. The environment name below is kept as
  // it is because it is an existing test contract.
  const runVaultBootCredentialSync =
    process.env.VITEST !== "1" || process.env.PLAYER_ONE_TEST_VAULT_BOOT_MIGRATION === "1";
  if (runVaultBootCredentialSync) {
    try {
      const managedGroq = await syncManagedGroqCredential({ env: process.env });
      if (managedGroq.status === "synced") {
        log.info(
          `gateway: managed Groq credential synchronized (created=${managedGroq.created} rotated=${managedGroq.rotated} adoptedLegacy=${managedGroq.adoptedLegacy})`,
        );
      } else if (managedGroq.status === "proxy-configured") {
        log.info(
          `gateway: Player One Voice configured via platform proxy; managed Groq key sync skipped (removedProfiles=${managedGroq.removedProfileIds.length} removedVaultItems=${managedGroq.removedVaultItemIds.length})`,
        );
      }
    } catch (err) {
      // Credential synchronization must never turn a recoverable vault or auth
      // problem into a runtime crash loop. The managed ENV source remains intact
      // and synchronization retries on the next boot.
      log.warn(`gateway: managed Groq credential synchronization deferred: ${String(err)}`);
    }
    registerPlatformSignInVaultUnlockRecovery(log);
    try {
      const managedOidc = await syncManagedOidcClientSecret({ env: process.env });
      if (managedOidc.status === "synced") {
        log.info(
          `gateway: managed OIDC client secret synchronized into vault (created=${managedOidc.created} rotated=${managedOidc.rotated})`,
        );
      } else if (managedOidc.status === "vault-held") {
        log.info("gateway: managed OIDC client secret resolved from vault");
      }
    } catch (err) {
      // Keep the process booting if Vault is unavailable; any environment value
      // remains intact and Vault synchronization retries once Vault unlocks.
      log.warn(`gateway: managed OIDC client secret synchronization deferred: ${String(err)}`);
      markStartupDegraded({
        code: "CREDENTIAL_UNRESOLVED",
        message: "Managed OIDC client secret Vault sync deferred while Vault is unavailable",
      });
    }
  }
  coreBootMark("credentials-synced");

  let secretsDegradedMode: "last-known-good" | "disabled-consumers" | null = null;
  const emitSecretsStateEvent = (
    code: "SECRETS_RELOADER_DEGRADED" | "SECRETS_RELOADER_RECOVERED",
    message: string,
    cfg: PlayerOneConfig,
  ) => {
    enqueueSystemEvent(`[${code}] ${message}`, {
      sessionKey: resolveMainSessionKey(cfg),
      contextKey: code,
    });
  };
  let secretsActivationTail: Promise<void> = Promise.resolve();
  const runWithSecretsActivationLock = async <T>(operation: () => Promise<T>): Promise<T> => {
    const run = secretsActivationTail.then(operation, operation);
    secretsActivationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  };
  const activateRuntimeSecrets = async (
    config: PlayerOneConfig,
    params: { reason: "startup" | "reload" | "restart-check"; activate: boolean },
  ) =>
    await runWithSecretsActivationLock(async () => {
      try {
        // Reconcile before resolution, at the one boundary shared by initial
        // startup, config refreshes and SIGUSR1 restart preflight. This must
        // not be once-per-process: an in-process restart can load new refs.
        try {
          await reconcileConfigVaultGrants({
            getService: getVaultService,
            context: {
              principalType: "operator",
              principalId: "system:runtime-secrets",
              operator: true,
              consumer: "vault-config-grants",
              purpose: "grant configured runtime consumers use of their own secrets",
            },
            config,
            logger: logSecrets,
          });
        } catch (error) {
          // Resolution below remains the authority for degrading individual
          // consumers. A Vault outage must not turn this repair into a crash loop.
          logSecrets.warn(`[VAULT_CONFIG_GRANTS_DEFERRED] ${String(error)}`);
        }
        if (params.reason === "startup") {
          coreBootMark("vault-grants-reconciled");
        }
        const prepared = await prepareSecretsRuntimeSnapshot({ config });
        if (params.reason === "startup") {
          coreBootMark("secrets-resolved");
        }
        if (params.activate) {
          activateSecretsRuntimeSnapshot(prepared);
          logGatewayAuthSurfaceDiagnostics(prepared);
        }
        // Startup runs a non-active preflight before it activates the final
        // snapshot. Report warnings from the final snapshot only, otherwise a
        // single unavailable ref produces duplicate startup logs.
        if (params.reason === "startup" && !params.activate) {
          return prepared;
        }
        for (const warning of prepared.warnings) {
          logSecrets.warn(`[${warning.code}] ${warning.message}`);
          if (params.reason === "startup") {
            if (warning.code === "CHANNEL_SECRET_UNRESOLVED_DISABLED") {
              markStartupDegraded({ code: "CHANNEL_SECRET_UNRESOLVED", message: warning.message });
            } else if (warning.code === "MODEL_PROVIDER_SECRET_UNRESOLVED_DISABLED") {
              markStartupDegraded({
                code: "MODEL_PROVIDER_SECRET_UNRESOLVED",
                message: warning.message,
              });
            } else if (warning.code === "NATIVE_VAULT_REF_UNRESOLVED_DISABLED") {
              markStartupDegraded({
                code: "NATIVE_VAULT_REF_UNRESOLVED",
                message: warning.message,
              });
            } else if (warning.code === "SECRET_UNRESOLVED_DISABLED") {
              markStartupDegraded({
                code: "CREDENTIAL_UNRESOLVED",
                message: warning.message,
              });
            }
          }
        }
        const credentialWarnings = prepared.warnings.filter(isCredentialDegradationWarning);
        // #442: a configured consumer that cannot start is announced once per
        // activation (startup: all of them; reload: only newly degraded ones).
        // The runtime writes a durable main-session card and the plugin pages
        // the operator, both off this one event. Never lets a delivery fault
        // reach activation.
        if (params.reason === "startup" || params.reason === "reload") {
          try {
            const degradation = collectCredentialDegradation({
              warnings: prepared.warnings,
              reason: params.reason,
              atMs: Date.now(),
            });
            if (degradation) {
              emitCredentialDegradation(degradation);
            }
          } catch (error) {
            logSecrets.warn(`credential degradation announcement failed: ${String(error)}`);
          }
        }
        if (credentialWarnings.length > 0) {
          if (secretsDegradedMode === null && params.reason !== "startup") {
            emitSecretsStateEvent(
              "SECRETS_RELOADER_DEGRADED",
              `Credential resolution failed; affected consumers were disabled. ${credentialWarnings
                .map((warning) => warning.message)
                .join(" ")}`,
              prepared.config,
            );
          }
          secretsDegradedMode = "disabled-consumers";
        } else if (secretsDegradedMode !== null) {
          const recoveredMessage =
            secretsDegradedMode === "disabled-consumers"
              ? "Credential resolution recovered; affected consumers were restored."
              : "Secret resolution recovered; runtime remained on last-known-good during the outage.";
          logSecrets.info(`[SECRETS_RELOADER_RECOVERED] ${recoveredMessage}`);
          emitSecretsStateEvent("SECRETS_RELOADER_RECOVERED", recoveredMessage, prepared.config);
          secretsDegradedMode = null;
        }
        return prepared;
      } catch (err) {
        const details = String(err);
        if (secretsDegradedMode === null) {
          logSecrets.error(`[SECRETS_RELOADER_DEGRADED] ${details}`);
          if (params.reason !== "startup") {
            emitSecretsStateEvent(
              "SECRETS_RELOADER_DEGRADED",
              `Secret resolution failed; runtime remains on last-known-good snapshot. ${details}`,
              config,
            );
          }
        } else {
          logSecrets.warn(`[SECRETS_RELOADER_DEGRADED] ${details}`);
        }
        secretsDegradedMode = "last-known-good";
        if (params.reason === "startup") {
          throw new Error(`Startup failed while preparing the secrets runtime. ${details}`, {
            cause: err,
          });
        }
        throw err;
      }
    });

  const configRefreshCoordinator = createGatewaySecretsConfigRefreshCoordinator({
    activateSourceConfig: async (sourceConfig) => {
      await activateRuntimeSecrets(sourceConfig, { reason: "reload", activate: true });
    },
    getActiveSourceConfig: () => getActiveSecretsRuntimeSnapshot()?.sourceConfig,
  });
  setSecretsRuntimeConfigRefreshHandler(configRefreshCoordinator.handleConfigRefresh);

  let cfgAtStart: PlayerOneConfig;
  const startupRuntimeConfig = applyConfigOverrides(configSnapshot.config);
  // A writer derives its CAS baseline from a read taken AFTER the last writer
  // before it, never carried across one (#664). The initial for-write read
  // above predates the legacy migration, the container reconcile and plugin
  // auto-enable, each of which may have rewritten the config; handing its
  // baseline to the startup-auth persist made every token-less boot whose
  // reconcile wrote die once with ConfigWriteConflictError (the 1.1 matrix's
  // F2: "Runtime failed to start" on the first boot of every token-less jump).
  coreBootMark("secrets-wiring");
  if (!minimalTestGateway) {
    const { checkAndDisarmOldClisAtBoot } = await import("./old-cli-disarm.js");
    checkAndDisarmOldClisAtBoot({ log: log.child("old-cli-disarm") });
  }
  const startupAuthConfigRead = await readConfigFileSnapshotForWrite({
    writerLabel: "gateway-startup-auth",
  });
  // What the store heal found this start: the one-time clean-up of removed providers' entries needs a clean one.
  let storeHealOutcomes: StoreHealPathOutcome[] | undefined;
  if (!minimalTestGateway) {
    const { healAuthProfileStoresAtBoot } = await import("../agents/auth-profiles/store-heal.js");
    storeHealOutcomes = await healAuthProfileStoresAtBoot({ log: log.child("auth-store-heal") });
  }
  const authBootstrap = await prepareGatewayStartupConfig({
    bootJobs,
    configSnapshot,
    configWriteOptions: startupAuthConfigRead.writeOptions,
    runtimeConfig: startupRuntimeConfig,
    authOverride: opts.auth,
    tailscaleOverride: opts.tailscale,
    activateRuntimeSecrets,
  });
  cfgAtStart = authBootstrap.cfg;
  coreBootMark("startup-auth");
  if (authBootstrap.generatedToken) {
    if (authBootstrap.persistedGeneratedToken) {
      log.info("Gateway auth token was missing. Generated a new token and saved it to config (gateway.auth.token).");
    } else if (!authBootstrap.deferredAuthPersist) {
      // A deferred persist has already warned with the reason its write lost,
      // and it will save this token after boot, so neither half of this line
      // holds there (#698).
      log.warn(
        "Gateway auth token was missing. Generated a runtime token for this startup without changing config; restart will generate a different token. Persist one with `1p config set gateway.auth.mode token` and `1p config set gateway.auth.token <token>`.",
      );
    }
  }
  // Always on, whatever `diagnostics.enabled` says (#778): the heartbeat is
  // what notices a turn that has stopped making progress and tells its chat,
  // and a hung chat that leaves no trace is the failure it exists to prevent.
  // It never stops a turn. `diagnostics.enabled` still gates telemetry.
  const stopStuckReplyEvents = startStuckReplyEvents();
  startDiagnosticHeartbeat();
  setGatewaySigusr1RestartPolicy({ allowExternal: isRestartEnabled(cfgAtStart) });
  setPreRestartDeferralCheck(() => getTotalQueueSize() + getTotalPendingReplies() + getActiveEmbeddedRunCount());
  // Unconditional startup migration: seed gateway.controlUi.allowedOrigins for existing
  // non-loopback installs that upgraded to v2026.2.26+ without required origins.
  cfgAtStart = await maybeSeedControlUiAllowedOriginsAtStartup({
    config: cfgAtStart,
    writeConfig: async (nextCfg) =>
      await writeConfigFile(nextCfg, { writerLabel: "gateway/startup-control-ui-origins" }),
    log,
  });
  // Keep the source snapshot that matches cfgAtStart. Later startup work can
  // write channel config before the reloader exists; the coordinator flushes
  // that delta after channels have started.
  coreBootMark("control-ui-origins");
  const channelStartupSourceConfig = getActiveSecretsRuntimeSnapshot()?.sourceConfig ?? configSnapshot.config;
  await runStartupMatrixMigration({
    cfg: cfgAtStart,
    env: process.env,
    log,
  });
  const matrixInstallPathIssue = await detectPluginInstallPathIssue({
    pluginId: "matrix",
    install: cfgAtStart.plugins?.installs?.matrix,
  });
  if (matrixInstallPathIssue) {
    const lines = formatPluginInstallPathIssue({
      issue: matrixInstallPathIssue,
      pluginLabel: "Matrix",
      defaultInstallCommand: "1p plugins install @1p-dev/matrix",
      repoInstallCommand: "1p plugins install ./extensions/matrix",
      formatCommand: formatCliCommand,
    });
    log.warn(`gateway: matrix install path warning:\n${lines.map((entry) => `- ${entry}`).join("\n")}`);
  }

  // The canonical key is the reserved "Player One Internal Network" device shown
  // in Settings. Reconcile it on every boot so fresh and upgraded tenants are
  // ready before plugin registration can start coordinator work.
  coreBootMark("matrix-migration");
  const reportPairingBootReadError = (err: unknown) => {
    const file = (err as NodeJS.ErrnoException | null)?.path;
    const name = typeof file === "string" && file ? `devices/${path.basename(file)}` : "devices/paired.json";
    log.warn(`gateway: could not read ${name} at startup: ${String(err)}`);
    markStartupDegraded({ code: "CREDENTIAL_UNRESOLVED", message: `Could not read ${name} at startup` });
    return null;
  };
  const canonicalGatewayPairing = await ensureCanonicalGatewayDevicePairing().catch(reportPairingBootReadError);
  if (canonicalGatewayPairing?.changed) {
    log.info(
      `gateway: reconciled Player One Internal Network pairing (created=${canonicalGatewayPairing.created} revocationCleared=${canonicalGatewayPairing.revocationCleared} pendingCleared=${canonicalGatewayPairing.pendingRequestsCleared})`,
    );
  }
  // Two paired devices never show one name, so the name on the standing line is
  // always enough to name a browser; an older build paired some under the same
  // name, and here, before any connects, the device in use keeps it and the
  // others are numbered (`infra/paired-device-names.ts`).
  const uniqueDeviceNames = canonicalGatewayPairing
    ? await ensureUniquePairedDeviceNames({
        protectedDeviceIds: [canonicalGatewayPairing.device.deviceId],
      }).catch(reportPairingBootReadError)
    : null;
  if (uniqueDeviceNames && uniqueDeviceNames.renamed.length > 0) {
    log.info(`evt=paired-device-names-numbered count=${uniqueDeviceNames.renamed.length}`);
  }
  // Housekeeping: the start does not wait for it, and nothing in it may end the process.
  for (const store of ["devices", "nodes"]) {
    void removeOldPairingCopies(store)
      .then((removed) => {
        if (removed > 0) {
          log.info(`evt=pairing-store-copies-removed store=${store} count=${removed}`);
        }
      })
      .catch(() => undefined);
  }
  void removeOldStateCopies()
    .then((removed) => {
      if (removed > 0) {
        log.info(`evt=state-copies-removed count=${removed}`);
      }
    })
    .catch(() => undefined);

  // OOM-aware boot classification (#138 Phase 4). MUST run (a) before
  // initSubagentRegistry — the earliest auto-resume producer — so the
  // safe-mode latch is already answering when restore/orphan-recovery ask,
  // and (b) before startResourceMonitor below, whose first tick overwrites
  // the last-pressure.json evidence within milliseconds. Fail-open: any
  // error inside resolves to a normal boot.
  if (!minimalTestGateway) {
    evaluateBootSafeMode({ cfg: cfgAtStart });
  }

  coreBootMark("gateway-pairing");
  initSubagentRegistry();
  const defaultAgentId = resolveDefaultAgentId(cfgAtStart);
  const defaultWorkspaceDir = resolveAgentWorkspaceDir(cfgAtStart, defaultAgentId);
  const deferredConfiguredChannelPluginIds = minimalTestGateway
    ? []
    : resolveConfiguredDeferredChannelPluginIds({
        config: cfgAtStart,
        workspaceDir: defaultWorkspaceDir,
        env: process.env,
      });
  // Construct the durable queue before exposing connection callback listeners.
  // Delivery can enqueue safely before start(); the late-bound subagent facade
  // resolves only when the existing post-context startup phase begins draining.
  //
  // Do NOT clear the process-global session-input/connections bindings here.
  // A boot attempt that fails before rebinding them (at the port bind when a
  // previous instance still holds the socket, #393/#394) must leave the
  // still-serving instance's runtimes attached. Orderly teardown already
  // clears them in close(), and a successful boot overwrites them below.
  let liveGatewayRequestContext: import("./server-methods/types.js").GatewayRequestContext | null = null;
  const sessionInputService = minimalTestGateway
    ? null
    : createGatewaySessionInputDeliveryService({
        subagent: createPluginRuntime({ allowGatewaySubagentBinding: true }).subagent,
        runFromStoredAuthority: runGatewaySubagentFromSessionInput,
        logger: logSessionInput,
        beforeRunTurn: registerGatewayRestartRecoveryRun,
        isComposerSessionBusy: (sessionKey) =>
          isSessionBusyForComposerSettings(sessionKey, () => liveGatewayRequestContext),
        applyComposerSessionSettings: createComposerSessionSettingsApplier({
          getGatewayContext: () => liveGatewayRequestContext,
          loadGatewayModelCatalog,
        }),
        runComposerCommand: createComposerCommandRunner({ loadGatewayModelCatalog }),
        refreshInboxThread: refreshInboxReplyThread,
        onInboxRowHeld: (_item, info) => noteOperatorInboxRowHeld(info),
        onInboxRowWaiting: (_item, info) => {
          noteOperatorInboxRowWaiting(info);
        },
        onInboxRowSettled: (_item, info) => {
          noteOperatorInboxRowSettled(info);
        },
        onInboxReplyDispatching: (_item, info) => {
          syncOperatorReplyTurnDispatch(info);
        },
        streamGate: getAcpSessionManager().createSessionInputStreamGate(),
      });
  const connectionService = minimalTestGateway
    ? null
    : initializeGatewayConnectionService({
        dependencies: {
          deliver: async (params) => {
            if (!sessionInputService) {
              throw new Error("gateway session input is not ready");
            }
            return sessionInputService.deliverWithRunAuthority(params, "owner");
          },
          logger: logConnections,
        },
        logger: logConnections,
      });
  if (connectionService) {
    setGatewayConnectionsRuntime(connectionService.runtime);
  }
  const createConnectionRequestHandler = connectionService
    ? (authorizeOperatorSession: (req: import("node:http").IncomingMessage) => Promise<boolean>) =>
        createConnectionOAuthHttpHandler({
          service: connectionService,
          authorizeOperatorSession,
          logger: logConnections,
        })
    : undefined;
  // Providers store: seed provider CONNECTION into providers.db + stamp the
  // marker BEFORE plugins boot, so a plugin that reads providers on register
  // sees the seeded store rather than an empty one. One-shot, fail-open,
  // behaviour-neutral (the overlay does config-wins, and nothing removes the
  // config copy).
  coreBootMark("session-input-wiring");
  migrateProvidersStore(cfgAtStart);
  // Every registered one-time migration, here and nowhere else, before hooks,
  // RPCs and tools exist. This is the slot the chat-catalogue v2 migration
  // already relied on: the runner finishes while the single JavaScript thread
  // still holds it, so nothing the plugins register can observe half-converted
  // state. Runtime process only and fail-closed; a no-op while the registry is
  // empty. See src/migrations/README.md. The asynchronous half (a
  // migration's `prepare`, such as an image re-encode) is awaited first, still
  // before anything below is registered.
  const migrationSummary = runPlayerOneMigrations({ prepared: await preparePlayerOneMigrations() });
  const deferredMigrationIds = new Set(
    migrationSummary.results.filter((entry) => entry.outcome === "deferred").map((entry) => entry.id),
  );
  if (deferredMigrationIds.size > 0) {
    let runningDeferred = false;
    const unsubscribe = registerVaultUnlockedHook(async () => {
      if (runningDeferred || deferredMigrationIds.size === 0) {
        return;
      }
      runningDeferred = true;
      try {
        const pending = PLAYER_ONE_MIGRATIONS.filter((entry) => deferredMigrationIds.has(entry.id));
        if (pending.length === 0) {
          unsubscribe();
          return;
        }
        const prepared = await preparePlayerOneMigrations({ migrations: pending });
        const retry = runPlayerOneMigrations({ migrations: pending, prepared });
        for (const result of retry.results) {
          if (result.outcome !== "deferred") {
            deferredMigrationIds.delete(result.id);
          }
        }
        if (deferredMigrationIds.size === 0) {
          unsubscribe();
        }
      } finally {
        runningDeferred = false;
      }
    });
  }
  if (!minimalTestGateway) {
    // Before scheduled jobs and connections: a router addressed by the config alone asks the operator again when that
    // address is another one. Never throws.
    const { holdRoutersMovedByConfig } = await import("../agents/auth-profiles/router-moved.js");
    await holdRoutersMovedByConfig(cfgAtStart);
  }
  coreBootMark("migrations");
  // The four vault migration entry points, registered by NAME before anything
  // can ask for them. `oc_vault_manage` reaches them through
  // `vault/migration/registry.ts` rather than importing them, which is what
  // keeps `secrets/apply.ts` and the bundled extensions out of the import graph
  // of every seam that reaches the tool. The handlers are lazy, so this costs
  // one tiny module at boot and loads the migrations on first use, exactly as
  // before. It sits here, above `before-plugins`, because a plugin-registered
  // tool must never be able to run a migration action before the wiring exists.
  registerVaultMigrationEntryPointsFromBoot();
  const emptyPluginRegistry = createEmptyPluginRegistry();
  let pluginRegistry = emptyPluginRegistry;
  // Snapshot the advertised method list AFTER the flip's registrations (the
  // list reads coreGatewayHandlers live, and installPlayerOneRegistrations runs
  // just below, before this is consumed) -- but the flip runs inside the
  // !minimalTestGateway block, so take the snapshot after it.
  let baseMethods: string[] = [];
  let baseGatewayMethods: string[] = [];
  coreBootMark("before-plugins"); // plugin bundles load + register() (our profiler anchor) happen next
  printCoreBootWindow("before-plugins"); // the `[core-boot] core` window line, every boot
  if (!minimalTestGateway) {
    // The boot CPU window opens HERE, where core-before-plugin ends and the
    // boot spans begin -- not at the CLI entry, where it used to. At 0.3.205 on
    // tenant-1a2b3c4e the entry-armed profiler put 17 s onto core-before-plugin
    // (22.5 s -> 39.2 s) for 2.8 s of extra CPU: the cost is compiling
    // thousands of ESM modules with a sampler attached, and every block it
    // named was in this phase anyway. It also arms its profile only after a
    // boot that blocked badly with nothing named. See infra/boot-cpu-profiler.
    startBootCpuProfiler(log);
    // Superseded and withdrawn models out of the config's pins and the routing
    // store's chains before anything can resolve a route: the boot sequence,
    // the plugins and the listener all come after (the 0.3.274 shakedown, ten
    // seconds of route.quarantine_fail_open on an upgraded tenant).
    await bringModelRoutingCurrent({ log });
    // The host's required operator extensions (private-repo/1p/plans/install-extensions/):
    // a policy the host ships as a package must be loaded before any agent
    // can run, so a missing or refused one stops the boot here.
    enforceRequiredOperatorExtensions();
    // The Player One boot sequence -- the one-shot process side effects that used to
    // run from the plugin's register() (chunk 23). Before loadGatewayPlugins so
    // every step keeps its old position ahead of the registration work;
    // inside the before-plugins mark so the profiler's attribution of this
    // work is unchanged.
    runPlayerOneBootSequence({ cfg: cfgAtStart, log, bootJobs });
    // Before the flow code below registers: until then an open offer has no guard against being cancelled by it.
    registerDefaultModelMoveAnswer();
    // THE FLIP (chunk 23): the team-orchestration plugin's register() body,
    // run by the runtime itself at the exact position the loader used to run
    // it -- after boot, before the other plugins load. Its runtime methods
    // land in coreGatewayHandlers ahead of the advertised-list snapshot
    // below and ahead of the loader's core-collision snapshot.
    bootTimeSync("player-one-registrations", () => installPlayerOneRegistrations({ cfg: cfgAtStart, bootJobs }));
    baseMethods = listGatewayMethods();
    baseGatewayMethods = baseMethods;
    ({ pluginRegistry, gatewayMethods: baseGatewayMethods } = loadGatewayPlugins({
      cfg: cfgAtStart,
      workspaceDir: defaultWorkspaceDir,
      log,
      coreGatewayHandlers,
      baseMethods,
      preferSetupRuntimeForChannelPlugins: deferredConfiguredChannelPluginIds.length > 0,
    }));
    enforceRequiredOperatorPluginLoads(pluginRegistry.plugins);
    const preListenResult = await runPreListenTasks({
      registry: pluginRegistry,
      config: cfgAtStart,
      workspaceDir: defaultWorkspaceDir,
      logger: log,
    });
    // Default boot autostart for permanent host-apps. Skipped when a trusted
    // operator extension claimed host-app orchestration in its pre-listen task
    // (for example hosted router-first boot in `player-one-cloud`). Guarded so
    // an in-process SIGUSR1 restart does not double-run.
    if (!preListenResult.claimedHostAppReconcile) {
      startHostAppsAutostartOnce(log);
    }
  } else {
    baseMethods = listGatewayMethods();
    baseGatewayMethods = baseMethods;
  }
  coreBootMark("after-plugins");
  if (!minimalTestGateway) {
    startSessionLocatorRuntime({
      onCredentialError: (error) => {
        log.warn(`history reader credential provisioning failed: ${String(error)}`);
      },
    });
  }
  const channelLogs = Object.fromEntries(
    listChannelPlugins().map((plugin) => [plugin.id, logChannels.child(plugin.id)]),
  ) as Record<ChannelId, ReturnType<typeof createSubsystemLogger>>;
  const channelRuntimeEnvs = Object.fromEntries(
    Object.entries(channelLogs).map(([id, logger]) => [id, runtimeForLogger(logger)]),
  ) as unknown as Record<ChannelId, RuntimeEnv>;
  const channelMethods = listChannelPlugins().flatMap((plugin) => plugin.gatewayMethods ?? []);
  const gatewayMethods = Array.from(new Set([...baseGatewayMethods, ...channelMethods]));
  let pluginServices: PluginServicesHandle | null = null;
  const runtimeConfig = await resolveGatewayRuntimeConfig({
    cfg: cfgAtStart,
    port,
    bind: opts.bind,
    host: opts.host,
    controlUiEnabled: opts.controlUiEnabled,
    openAiChatCompletionsEnabled: opts.openAiChatCompletionsEnabled,
    openResponsesEnabled: opts.openResponsesEnabled,
    auth: opts.auth,
    tailscale: authBootstrap.tailscaleOverride,
  });
  const {
    bindHost,
    controlUiEnabled,
    openAiChatCompletionsEnabled,
    openAiChatCompletionsConfig,
    openResponsesEnabled,
    openResponsesConfig,
    protocolProxyEnabled,
    protocolProxyConfig,
    strictTransportSecurityHeader,
    controlUiBasePath,
    controlUiRoot: controlUiRootOverride,
    resolvedAuth,
    tailscaleConfig,
    tailscaleMode,
  } = runtimeConfig;
  let hooksConfig = runtimeConfig.hooksConfig;
  let hookClientIpConfig = resolveHookClientIpConfig(cfgAtStart);
  const canvasHostEnabled = runtimeConfig.canvasHostEnabled;

  // Clients inside this process (a channel's exec-approval client) connect
  // back with exactly this credential rather than resolving the config again.
  publishInProcessGatewayCredential(resolvedAuth, port);

  // A bare-metal host shell's CLI cannot resolve a vault-held token (#786), so
  // under systemd the gateway leaves it a copy only the service user can read.
  // Anywhere else (Kubernetes, a foreground run) this does nothing.
  try {
    if ((await syncCliGatewayCredential({ auth: resolvedAuth })) === "written") {
      log.info(`gateway: CLI credential refreshed at ${resolveCliGatewayCredentialPath()}`);
    }
  } catch (err) {
    log.warn(`gateway: could not write the CLI credential: ${String(err)}`); // secret-scan-ok: an error message
  }

  // Create auth rate limiters used by connect/auth flows.
  const rateLimitConfig = cfgAtStart.gateway?.auth?.rateLimit;
  const { rateLimiter: authRateLimiter, browserRateLimiter: browserAuthRateLimiter } =
    createGatewayAuthRateLimiters(rateLimitConfig);

  let controlUiRootState: ControlUiRootState | undefined;
  if (controlUiRootOverride) {
    const resolvedOverride = resolveControlUiRootOverrideSync(controlUiRootOverride);
    const resolvedOverridePath = path.resolve(controlUiRootOverride);
    controlUiRootState = resolvedOverride
      ? { kind: "resolved", path: resolvedOverride }
      : { kind: "invalid", path: resolvedOverridePath };
    if (!resolvedOverride) {
      log.warn(`gateway: controlUi.root not found at ${resolvedOverridePath}`);
    }
  } else if (controlUiEnabled) {
    // The dashboard ships as its own bundle and every host tells the gateway where
    // it is. There is nothing to hunt for on disk and nothing to build on demand,
    // so an unset root is a configuration gap, said once and plainly.
    controlUiRootState = { kind: "missing" };
    log.warn("gateway: no dashboard root configured; set gateway.controlUi.root");
  }
  // The UI's /assets/* from a shared origin, once it answers for this build (control-ui-asset-origin-check.ts).
  controlUiRootState = attachUiAssetOrigin({
    root: controlUiRootState,
    env: process.env,
    configValue: cfgAtStart.gateway?.controlUi?.assetOrigin,
    bootJobs,
  });

  const wizardRunner = opts.wizardRunner ?? runSetupWizard;
  const { wizardSessions, findRunningWizard, purgeWizardSession } = createWizardSessionTracker();

  const deps = createDefaultDeps();
  let canvasHostServer: CanvasHostServer | null = null;
  const gatewayTls = await loadGatewayTlsRuntime(cfgAtStart.gateway?.tls, log.child("tls"));
  if (cfgAtStart.gateway?.tls?.enabled && !gatewayTls.enabled) {
    throw new Error(gatewayTls.error ?? "gateway tls: failed to enable");
  }
  const serverStartedAt = Date.now();
  const channelManager = createChannelManager({
    loadConfig,
    channelLogs,
    channelRuntimeEnvs,
    resolveChannelRuntime: getChannelRuntime,
  });
  // In-process bridges so channel link/unlink paths work at runtime
  // without a runtime restart. Channel plugins and the orchestration plugin
  // live behind the extension boundary and cannot import this manager
  // directly, so expose these the same way as the other __g1_* signals.
  // - start: a channel's login-completion path brings the account online the
  //   moment pairing succeeds. Idempotent (dedupes via the manager's
  //   `starting` map), so a redundant call is a safe no-op.
  // - logout: the full unlink flow the channels.logout RPC uses (stop the
  //   live listener, run the plugin's logoutAccount to clear creds, mark
  //   logged-out so the auto-restart loop stays quiet).
  type G1ChannelBridges = {
    __g1_startChannelAccount?: (channel: string, accountId?: string) => Promise<void>;
    __g1_logoutChannelAccount?: (
      channel: string,
      accountId?: string,
    ) => Promise<{ cleared: boolean; loggedOut?: boolean }>;
  };
  (globalThis as G1ChannelBridges).__g1_startChannelAccount = (channel: string, accountId?: string) =>
    channelManager.startChannel(channel as ChannelId, accountId);
  (globalThis as G1ChannelBridges).__g1_logoutChannelAccount = async (channel: string, accountId?: string) => {
    const channelId = channel as ChannelId;
    const plugin = getChannelPlugin(channelId);
    if (!plugin?.gateway?.logoutAccount) {
      throw new Error(`channel ${channel} does not support logout`);
    }
    const { cleared, loggedOut } = await logoutChannelAccount({
      channelId,
      accountId: accountId ?? null,
      cfg: loadConfig(),
      context: {
        stopChannel: channelManager.stopChannel,
        markChannelLoggedOut: channelManager.markChannelLoggedOut,
      },
      plugin,
    });
    return { cleared, loggedOut: typeof loggedOut === "boolean" ? loggedOut : undefined };
  };
  const getReadiness = createReadinessChecker({
    channelManager,
    startedAt: serverStartedAt,
  });
  // Older child chats: prove an inherited pool the operator picked for their
  // parent on the turn path, from live rows (no store walk at start). Before the
  // HTTP server exists, so no turn can come first.
  registerInheritedOperatorPoolProver();
  const {
    canvasHost,
    releasePluginRouteRegistry,
    httpServer,
    httpServers,
    httpBindHosts,
    wss,
    clients,
    broadcast,
    broadcastToConnIds,
    agentRunSeq,
    dedupe,
    chatRunState,
    chatRunBuffers,
    chatDeltaSentAt,
    chatDeltaLastBroadcastLen,
    addChatRun,
    removeChatRun,
    chatAbortControllers,
    toolEventRecipients,
  } = await createGatewayRuntimeState({
    cfg: cfgAtStart,
    bindHost,
    port,
    controlUiEnabled,
    controlUiBasePath,
    controlUiRoot: controlUiRootState,
    openAiChatCompletionsEnabled,
    openAiChatCompletionsConfig,
    openResponsesEnabled,
    openResponsesConfig,
    protocolProxyEnabled,
    protocolProxyConfig,
    strictTransportSecurityHeader,
    resolvedAuth,
    rateLimiter: authRateLimiter,
    gatewayTls,
    createConnectionRequestHandler,
    hooksConfig: () => hooksConfig,
    getHookClientIpConfig: () => hookClientIpConfig,
    pluginRegistry,
    deps,
    canvasRuntime,
    canvasHostEnabled,
    allowCanvasHostInTests: opts.allowCanvasHostInTests,
    logCanvas,
    log,
    logHooks,
    logPlugins,
    getReadiness,
  });
  let bonjourStop: (() => Promise<void>) | null = null;
  const nodeRegistry = new NodeRegistry();
  // The prompt builder renders one standing line per reachable Sidekick
  // computer from this registry, synchronously, so a turn costs a map walk
  // rather than a `node.list` round trip (infra/sidekick-node-prompt.ts).
  setSidekickPromptNodeSource(nodeRegistry);
  const nodePresenceTimers = new Map<string, ReturnType<typeof setInterval>>();
  const nodeSubscriptions = createNodeSubscriptionManager();
  const sessionEventSubscribers = createSessionEventSubscriberRegistry();
  // Internal passthrough runs (Fold's file summaries via /v1/chat/completions)
  // write transcript messages like any other session, so they reach the
  // broadcasts below. Nobody can open one, and the sidebar hides them from every
  // list, so the frames are pure noise: a Fold reindex burst sent four
  // sessions.changed per call to every connected socket. Suppress at the fan-out
  // rather than the emitter, so in-process consumers keep their events.
  //
  // The `aa` scope is the exception, and the reason this is not a bare prefix
  // test. That is a chat the operator started from the chat UI, it IS listed and
  // opened, and its lifecycle belongs on the socket like any other chat's.
  // Only the two session-EVENT fan-outs read this. The per-session message
  // subscribers below are deliberately not gated, which is why an open
  // passthrough chat has always rendered its own turns.
  const isInternalPassthroughSessionKey = (sessionKey: string): boolean =>
    sessionKey.startsWith(`agent:${FALLBACK_AGENT_ID}:`) && !isOperatorPassthroughSessionKey(sessionKey);
  const sessionMessageSubscribers = createSessionMessageSubscriberRegistry();
  const nodeSendEvent = (opts: { nodeId: string; event: string; payloadJSON?: string | null }) => {
    const payload = safeParseJson(opts.payloadJSON ?? null);
    nodeRegistry.sendEvent(opts.nodeId, opts.event, payload);
  };
  const nodeSendToSession = (sessionKey: string, event: string, payload: unknown) => {
    if (isCardOnlyBroadcastEvent(event, payload)) {
      return;
    }
    const nodePayload = redactBroadcastEventForNonOwner(event, payload).payload;
    nodeSubscriptions.sendToSession(sessionKey, event, nodePayload, nodeSendEvent);
  };
  const nodeSendToAllSubscribed = (event: string, payload: unknown) => {
    if (isCardOnlyBroadcastEvent(event, payload)) {
      return;
    }
    const nodePayload = redactBroadcastEventForNonOwner(event, payload).payload;
    nodeSubscriptions.sendToAllSubscribed(event, nodePayload, nodeSendEvent);
  };
  const nodeSubscribe = nodeSubscriptions.subscribe;
  const nodeUnsubscribe = nodeSubscriptions.unsubscribe;
  const nodeUnsubscribeAll = nodeSubscriptions.unsubscribeAll;
  const broadcastVoiceWakeChanged = (triggers: string[]) => {
    broadcast("voicewake.changed", { triggers }, { dropIfSlow: true });
  };
  const hasMobileNodeConnected = () => hasConnectedMobileNode(nodeRegistry);
  applyGatewayLaneConcurrency(cfgAtStart);
  // The one turn limit's first start writes the limit to config, once
  // (turn-limit-seed.ts); it already applies in memory from the line above.
  if (!minimalTestGateway) {
    bootJobs.start("turn-limit-seed", (signal) =>
      seedTurnLimitOnFirstStart({ machine: readTurnLimitMachine(), log, signal }),
    );
  }

  let cronState = buildGatewayCronService({
    cfg: cfgAtStart,
    deps,
    broadcast,
  });
  let { cron, storePath: cronStorePath } = cronState;
  // Read through the binding, not the instance: a config reload rebuilds the
  // service and rebinds `cron` below.
  registerScheduledTaskProjectEntityPresenceCheck(() => cron);

  const { getRuntimeSnapshot, startChannels, startChannel, stopChannel, markChannelLoggedOut } = channelManager;

  if (!minimalTestGateway) {
    // Discovery is a connectivity convenience: a failure here degrades LAN
    // discovery, it must not abort the boot (an escaped startup failure
    // terminates a supervised instance, #416).
    try {
      const machineDisplayName = await getMachineDisplayName();
      const discovery = await startGatewayDiscovery({
        machineDisplayName,
        port,
        gatewayTls: gatewayTls.enabled ? { enabled: true, fingerprintSha256: gatewayTls.fingerprintSha256 } : undefined,
        wideAreaDiscoveryEnabled: cfgAtStart.discovery?.wideArea?.enabled === true,
        wideAreaDiscoveryDomain: cfgAtStart.discovery?.wideArea?.domain,
        tailscaleMode,
        mdnsMode: cfgAtStart.discovery?.mdns?.mode,
        logDiscovery,
      });
      bonjourStop = discovery.bonjourStop;
    } catch (err) {
      logDiscovery.warn(`discovery startup failed; continuing without it: ${String(err)}`);
    }
  }

  if (!minimalTestGateway) {
    setSkillsRemoteRegistry(nodeRegistry);
    void primeRemoteSkillsCache();
  }
  // Debounce skills-triggered node probes to avoid feedback loops and rapid-fire invokes.
  // Skills changes can happen in bursts (e.g., file watcher events), and each probe
  // takes time to complete. A 30-second delay ensures we batch changes together.
  let skillsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  const skillsRefreshDelayMs = 30_000;
  const skillsChangeUnsub = minimalTestGateway
    ? () => {}
    : registerSkillsChangeListener((event) => {
        if (event.reason === "remote-node") {
          return;
        }
        if (skillsRefreshTimer) {
          clearTimeout(skillsRefreshTimer);
        }
        skillsRefreshTimer = setTimeout(() => {
          skillsRefreshTimer = null;
          const latest = loadConfig();
          void refreshRemoteBinsForConnectedNodes(latest);
        }, skillsRefreshDelayMs);
      });

  // Model Router events (activations, capability warnings, pruned rules,
  // unavailable models) stream to clients as one event channel; the UI's
  // Routing tab and debug surfaces subscribe to it.
  setRouteEventSink((event) => {
    if (
      event.type === "route.table_updated" ||
      event.type === "route.rule_pruned" ||
      event.type === "route.model_unavailable"
    ) {
      recheckEngramModelAdmission({ refreshUsage: event.type === "route.table_updated" });
    }
    // route.resolved fires on every message and has no socket consumer: every
    // UI listener already skips it by name as per-message noise, and the
    // emitter itself declines to log it for the same reason. Broadcasting it
    // put a dozen frames per 3 s on every operator socket during a passthrough
    // loop, most of them keyless (source: "default"), so a passthrough
    // predicate cannot classify them -- the honest fix is to not send the
    // type at all. Every other route event still goes.
    if (event.type === "route.resolved") {
      return;
    }
    broadcast("routing.event", event, { dropIfSlow: true });
  });

  // Per-account cooldown transitions (an account went over its usage limit / was
  // rate-limited too often, or was cleared). Advisory: the header chip greys /
  // un-greys and a toast fires; authoritative state is cooldowns.list. dropIfSlow
  // so it can never back up the runtime; the payload is one account's transition.
  setCooldownEventSink((event) => {
    broadcast("cooldowns.changed", event, { dropIfSlow: true });
  });

  // Model/provider catalogue changes (a providers-store write, a discovery
  // provider's live list landing, a cache flush) have no config.changed of their
  // own -- bridge them to one so connected pickers refetch without a page reload.
  // config.changed is exactly the "model/provider lists may have changed" signal
  // the UI's connected-models store already listens for.
  setCatalogChangedSink((reason) => {
    recheckEngramModelAdmission({ refreshUsage: true });
    scheduleRouterCatalogReprime({ cfg: loadConfig, reason });
    notifyFoldFirstModelWatcher(reason);
    broadcast("config.changed", { reasons: [`catalog:${reason}`] });
  });

  const projectsChangeUnsub = onProjectsChanged((event) => {
    broadcast("projects.updated", event, { dropIfSlow: true });
  });
  const uiPrefsChangeUnsub = onUiPrefsUpdated((event) => {
    broadcast("ui.prefs.updated", event, { dropIfSlow: true });
  });

  const noopInterval = () => setInterval(() => {}, 1 << 30);
  let tickInterval = noopInterval();
  let maintenanceScheduler: MaintenanceScheduler | null = null;
  if (!minimalTestGateway) {
    ({ tickInterval, maintenance: maintenanceScheduler } = startGatewayMaintenanceTimers({
      broadcast,
      nodeSendToAllSubscribed,
      nodeSendEvent,
      getPresenceVersion,
      getHealthVersion,
      refreshGatewayHealthSnapshot,
      logHealth,
      dedupe,
      chatAbortControllers,
      chatRunState,
      chatRunBuffers,
      chatDeltaSentAt,
      chatDeltaLastBroadcastLen,
      removeChatRun,
      agentRunSeq,
      nodeSendToSession,
      ...(typeof cfgAtStart.media?.ttlHours === "number"
        ? { mediaCleanupTtlMs: resolveMediaCleanupTtlMs(cfgAtStart.media.ttlHours) }
        : {}),
      ...(connectionService
        ? { sweepExpiredPendingConnections: () => connectionService.sweepExpiredPendingBrokered() }
        : {}),
    }));
  }

  // Shared by the agent frames and the transcript listener below: a durable
  // row flushes its session's held text so the text reaches the wire first.
  const agentTextCoalescer = createAgentTextCoalescer();
  // The Sidekick phone apps' notification channel and run status (`server-push.ts`, N-04):
  // registers the `push` channel in the unified notification registry and drives Live Activities / Android run status.
  const push = minimalTestGateway
    ? null
    : startGatewayPush({
        connections: () => clients,
        messageSubscribersOf: (sessionKey) => sessionMessageSubscribers.get(sessionKey),
        itemWindowsOf: (sessionKey) => sessionMessageSubscribers.getItemWindows(sessionKey),
      });
  // The web UI bell as a notification channel (`notifications/web-ui.ts`, N-03):
  // live browser presence + targeted alert fan-out separate from the inbox record.
  const webUiNotificationsUnsub = minimalTestGateway
    ? null
    : startGatewayWebUiNotifications({
        connections: () => clients,
        broadcastToConnIds,
      });
  // Routed reply alerts (`server-reply-alerts.ts`, D6, A2, N-10): finished
  // replies in chats nobody is reading route at Normal through the active mode.
  const replyAlertService = minimalTestGateway
    ? null
    : startGatewayReplyAlerts({
        connections: () => clients,
        messageSubscribersOf: (sessionKey) => sessionMessageSubscribers.get(sessionKey),
        itemWindowsOf: (sessionKey) => sessionMessageSubscribers.getItemWindows(sessionKey),
      });
  const agentUnsub = minimalTestGateway
    ? null
    : onAgentEvent(
        createAgentEventHandler({
          onChatReplyFinal: (reply) => {
            replyAlertService?.replyFinished(reply);
            observeOperatorReplyAssistantOutput(reply);
            void recordStarRequestAnswer(reply, clients).catch(() => undefined);
          },
          onRunProgress: (event) => {
            push?.runs.progress(event);
            observeOperatorReplyRunProgress(event);
          },
          broadcast,
          broadcastToConnIds,
          nodeSendToSession,
          agentRunSeq,
          chatRunState,
          resolveSessionKeyForRun,
          clearAgentRunContext,
          toolEventRecipients,
          sessionEventSubscribers,
          agentTextCoalescer,
          onMalformedToolCallFailure: ({ runId, sessionKey, malformedToolCall, runContext }) => {
            const delivery = buildToolCallRecoveryDelivery({
              runId,
              sessionKey,
              failure: malformedToolCall,
              runContext,
            });
            if (!delivery || !sessionInputService) {
              return false;
            }
            const result = sessionInputService.deliver(delivery);
            if (result instanceof Promise) {
              void result.catch((error) => {
                logSessionInput.warn(
                  `tool-call recovery queue failed: runId=${runId} sessionKey=${sessionKey} error=${error instanceof Error ? error.message : String(error)}`,
                );
              });
              return false;
            }
            const accepted = result.status !== "dropped";
            if (accepted) {
              logSessionInput.info(
                `tool-call recovery queued: runId=${runId} sessionKey=${sessionKey} status=${result.status}`,
              );
            }
            return accepted;
          },
        }),
      );

  const heartbeatUnsub = minimalTestGateway
    ? null
    : onSentryEvent((evt) => {
        broadcast("sentry", evt, { dropIfSlow: true });
      });

  const resourcePressureUnsub = minimalTestGateway ? null : installResourcePressureNotices();
  const resourceDiskUnsub = minimalTestGateway ? null : installResourceDiskNotices();
  const diskHoldNoticesUnsub = minimalTestGateway ? null : installDiskHoldNotices();
  const credentialDegradationUnsub = minimalTestGateway ? null : installCredentialDegradationNotices();
  const providerTerminalUnsub = minimalTestGateway ? null : installProviderTerminalNotices();
  const providerDiscoveryUnsub = minimalTestGateway ? null : installProviderDiscoveryNotices();
  // Subscribed before the first store read, so a store that fails to open on
  // this boot has somewhere to say so (#558).
  const storeFailureUnsub = minimalTestGateway ? null : installStoreFailureNotices();
  // What 1p.json still says about providers, once per boot. Not a
  // subscription and nothing to dispose: it reads the config file, appends a
  // notice per finding and finishes. Fire-and-forget because a diagnostic must
  // never sit in front of the listener, and it swallows its own failures.
  if (!minimalTestGateway) {
    bootJobs.start("provider-config-notices", () => reportProviderConfigNotices());
  }
  // The re-add notice: one bell notice, once, when a feature lost its provider
  // as its own settings were retired for the provider's connection. After a
  // settle, so the providers store and the plugins' search providers are in
  // place; it swallows its own failures (provider-readd-notice.ts).
  if (!minimalTestGateway) {
    bootJobs.start("provider-readd-check", async (signal) => {
      await sleepWithAbort(PROVIDER_READD_CHECK_DELAY_MS, signal);
      await runProviderReaddCheck({ retiredAtLoad: retiredSettingsAtLoad });
    });
  }
  // The settings-swap notice: one bell notice, once, when a 4.0.25 boot swapped
  // the config for an older backup over a retired key and the original is still
  // kept beside it (settings-swap-notice.ts). Never restores by itself.
  if (!minimalTestGateway) {
    bootJobs.start("settings-swap-check", async (signal) => {
      await sleepWithAbort(SETTINGS_SWAP_CHECK_DELAY_MS, signal);
      await runSettingsSwapCheck();
    });
  }
  // The routable-keys upgrade: each API key with no place is placed once, and
  // one bell notice names the keys placed out of chat's automatic use
  // (routable model lists plan, phase 1). It swallows its own failures.
  if (!minimalTestGateway) {
    bootJobs.start("routable-keys-check", async (signal) => {
      // The placement is at once, so no turn routes on a key before it has its
      // place; the notice waits for the bell.
      const { chatStaysOff } = await placeExistingKeys();
      // Then the operator's yes is kept: once, every use automatic now is recorded as the upgrade's, so nothing
      // changes, and from then on a use that bills is automatic only with a recorded yes (account-yes-upgrade.ts).
      const { recordYesForAutomaticUses } = await import("../agents/auth-profiles/account-yes-upgrade.js");
      await recordYesForAutomaticUses({ chatStaysOff, log: log.child("account-yes") });
      // Then the account-use switches start (Use in Arc, T-1206): once, accounts whose provider says off are recorded
      // off in Arc, and every account keeps unattended work and others' use; and, every boot, routing entries naming an
      // account no longer in the store are cleaned. One bell notice says both (account-use-notice.ts).
      const {
        runAccountUseUpgrade,
        announceAccountUse,
        announceRoutingCleanups,
        noteRemovedProviderRowsSweep,
        upgradeAgentStoresOnRead,
      } = await import("./account-use-notice.js");
      await runAccountUseUpgrade(undefined, { signal });
      // Once, after the store heal and the removed-account pass: routing entries without effect whose provider the
      // operator removed (removed-provider-rows-sweep.ts). Never throws.
      const { sweepRemovedProviderRowsAtBoot } = await import("../agents/routing/removed-provider-rows-sweep.js");
      const sweepOutcome = await sweepRemovedProviderRowsAtBoot({ storeHeal: storeHealOutcomes });
      await noteRemovedProviderRowsSweep(sweepOutcome);
      announceRoutingCleanups();
      upgradeAgentStoresOnRead();
      await sleepWithAbort(ROUTABLE_KEYS_CHECK_DELAY_MS, signal);
      await announceKeptOutKeys();
      await announceAccountUse();
      await (await import("./router-switch-off-notice.js")).startRouterSwitchOffNotices();
      const { startStoreStripNoticeWatcher } = await import("./store-strip-notice.js");
      await startStoreStripNoticeWatcher();
    });
  }
  // Each coding harness's own list of accounts, once: its pool as it stood before lists, so what served a harness
  // still serves it (harness-pool/seed.ts). At once, before a harness's first request; it swallows its own failures.
  if (!minimalTestGateway) {
    bootJobs.start("harness-pools:seed", async () => {
      const { seedHarnessPoolsAtBoot } = await import("./harness-pool/seed.js");
      seedHarnessPoolsAtBoot();
    });
    // Tells the operator of a command-line model refused in a turn nobody watches.
    bootJobs.start("cli-backend-refusal-notices", async () => {
      const { installCliBackendRefusalNotices } = await import("./cli-backend-refusal-notice.js");
      installCliBackendRefusalNotices();
    });
  }
  // The upgrade that keeps every call's answer (voice routing phase 3): once, at once, before a call starts on the new
  // lists, then one bell notice once the bell is up (call-answers-notice.ts). It swallows its own failures.
  if (!minimalTestGateway) {
    bootJobs.start("voice:call-answers", async (signal) => {
      const { runCallAnswersUpgrade, announceCallAnswers, CALL_ANSWERS_NOTICE_DELAY_MS } =
        await import("./call-answers-notice.js");
      await runCallAnswersUpgrade();
      await sleepWithAbort(CALL_ANSWERS_NOTICE_DELAY_MS, signal);
      await announceCallAnswers();
    });
    bootJobs.start("migrations:automation-owner-upgrade-notice", async (signal) => {
      const { CALL_ANSWERS_NOTICE_DELAY_MS } = await import("./call-answers-notice.js");
      const { announceAutomationOwnerUpgrade } = await import("../migrations/2026-12-07-automation-owner-origin.js");
      await sleepWithAbort(CALL_ANSWERS_NOTICE_DELAY_MS, signal);
      await announceAutomationOwnerUpgrade();
    });
  }
  // The new-models notice: one bell notice for each catalogue change that
  // brings models to an account used automatically (new-models-notice.ts).
  // At boot it sees a new image's catalogue; a refresh's change runs it too
  // (catalog/catalogue-gateway.ts). It swallows its own failures.
  if (!minimalTestGateway) {
    bootJobs.start("new-models-check", async (signal) => {
      await sleepWithAbort(NEW_MODELS_CHECK_DELAY_MS, signal);
      await runNewModelsCheck();
    });
  }
  // A model the operator allowed on an account that bills and was never allowed for that kind waits for the
  // operator's OK (canon `needsOk`, Frank 2026-11-16). It writes nothing: it asks every kind's list once, here, after
  // the plugins that fill the lists have loaded (a timer could run before a slow boot loaded them and log held=0), so
  // each held row is logged once with a summary. It swallows its own failures (needs-ok-boot-check.ts).
  if (!minimalTestGateway) {
    bootJobs.start("routing:needs-ok-check", async () => {
      const { checkNeedsOkAtBoot } = await import("./needs-ok-boot-check.js");
      checkNeedsOkAtBoot();
    });
  }
  if (!minimalTestGateway) {
    // Eager skill-catalog init: validates every source signature against the
    // persisted snapshot at BOOT, so a deploy-changed tree bumps the session
    // snapshot version before any turn runs (first-turn freshness, the
    // guarantee the retired boot-time snapshot sweep used to provide) and the
    // catalog's cold build cost never lands inside a user turn.
    void import("../agents/skills/catalog/wiring.js")
      .then((mod) => mod.ensureSkillCatalog())
      .catch((error) => {
        console.warn(`[skill-catalog] eager init failed (lazy init remains): ${String(error)}`);
      });
  }
  if (!minimalTestGateway) {
    writeSafeModeCommandNotices();
    // #468: the previous instance was killed by the systemd watchdog (event
    // loop blocked past the window); make that unmissable in the journal.
    reportWatchdogRestart();
  }

  // Compaction and its like bill a provider without writing a transcript
  // message; this is what makes that spend visible.
  installSystemUsageRecording();

  const liveSessionUsage = new LiveSessionUsageTracker();
  // Accounting subscribes separately from the UI broadcast below, because that
  // one returns early when nobody is watching the session. Spend must be
  // recorded whether or not a browser happens to be open.
  const usageTurnsUnsub = minimalTestGateway
    ? null
    : onSessionTranscriptUpdate((update) => {
        const messageId = typeof update.messageId === "string" ? update.messageId.trim() : "";
        const sessionKey = update.sessionKey ?? resolveSessionKeyForTranscriptFile(update.sessionFile);
        if (!sessionKey || !messageId || update.message === undefined) {
          return;
        }
        try {
          recordSessionTurn({ sessionKey, messageId, message: update.message });
        } catch (err) {
          // Metering degrades the numbers, never the turn that produced them.
          log.warn(`usage turn accounting failed for ${sessionKey}: ${String(err)}`);
        }
      });

  const transcriptUnsub = minimalTestGateway
    ? null
    : onSessionTranscriptUpdate((update) => {
        const durableMessageId = typeof update.messageId === "string" ? update.messageId.trim() : "";
        const hasDurableMessage = update.message !== undefined && durableMessageId.length > 0;
        const sessionKey = update.sessionKey ?? resolveSessionKeyForTranscriptFile(update.sessionFile);
        if (!sessionKey || !hasDurableMessage) {
          return;
        }
        // A run's text is held for up to one coalescing window. Its own reply
        // row, or a mid-turn message's row, must not overtake that text, or the
        // chat shows the reply twice until the late frame lands. This reorders
        // delivery only: steering and queueing are decided elsewhere.
        agentTextCoalescer.flushSession(sessionKey);
        const traceMessage = update.message as {
          role?: unknown;
          timestamp?: unknown;
        };
        traceChat("transcript.update", {
          sessionKey,
          clientId: readChatTraceClientId(update.message),
          messageId: update.messageId,
          messageSeq: update.messageSeq,
          messageRole: typeof traceMessage.role === "string" ? traceMessage.role : undefined,
          messageTimestamp:
            typeof traceMessage.timestamp === "string" || typeof traceMessage.timestamp === "number"
              ? traceMessage.timestamp
              : undefined,
        });
        const messageConnIds = sessionMessageSubscribers.get(sessionKey);
        const sessionEventConnIds = isInternalPassthroughSessionKey(sessionKey)
          ? new Set<string>()
          : sessionEventSubscribers.getAll();
        if (messageConnIds.size === 0 && sessionEventConnIds.size === 0) {
          return;
        }
        const messageSeq = update.messageSeq;
        // Synchronous on every transcript append with a subscriber: a named holder.
        const sessionRow = recordLoopHolderAround(
          () => "session-row:transcript-append",
          () =>
            loadGatewaySessionRow(sessionKey, {
              includeRelationships: false,
              includeTranscriptUsageFallback: false,
            }),
        );
        const liveUsage = sessionRow
          ? liveSessionUsage.observe({
              sessionKey,
              messageId: durableMessageId,
              message: update.message,
              base: sessionRow,
            })
          : null;
        const inputTokens = liveUsage?.inputTokens ?? sessionRow?.inputTokens; // secret-scan-ok: usage count
        const outputTokens = liveUsage?.outputTokens ?? sessionRow?.outputTokens; // secret-scan-ok: usage count
        const totalTokens = liveUsage?.totalTokens ?? sessionRow?.totalTokens; // secret-scan-ok: usage count
        const totalTokensFresh = liveUsage?.totalTokensFresh ?? sessionRow?.totalTokensFresh;
        const estimatedCostUsd = liveUsage?.estimatedCostUsd ?? sessionRow?.estimatedCostUsd;
        const sessionSnapshot = sessionRow
          ? {
              session: {
                key: sessionRow.key,
                spawnedBy: sessionRow.spawnedBy,
                kind: sessionRow.kind,
                label: sessionRow.label,
                displayName: sessionRow.displayName,
                channel: sessionRow.channel,
                subject: sessionRow.subject,
                groupChannel: sessionRow.groupChannel,
                space: sessionRow.space,
                chatType: sessionRow.chatType,
                updatedAt: sessionRow.updatedAt,
                sessionId: sessionRow.sessionId,
                playerOneSessionVersion: sessionRow.playerOneSessionVersion,
                systemSent: sessionRow.systemSent,
                abortedLastRun: sessionRow.abortedLastRun,
                thinkingLevel: sessionRow.thinkingLevel,
                fastMode: sessionRow.fastMode,
                verboseLevel: sessionRow.verboseLevel,
                reasoningLevel: sessionRow.reasoningLevel,
                elevatedLevel: sessionRow.elevatedLevel,
                sendPolicy: sessionRow.sendPolicy,
                inputTokens, // secret-scan-ok: usage count
                outputTokens, // secret-scan-ok: usage count
                totalTokens, // secret-scan-ok: usage count
                totalTokensFresh,
                estimatedCostUsd,
                status: sessionRow.status,
                startedAt: sessionRow.startedAt,
                endedAt: sessionRow.endedAt,
                runtimeMs: sessionRow.runtimeMs,
                parentSessionKey: sessionRow.parentSessionKey,
                responseUsage: sessionRow.responseUsage,
                modelProvider: sessionRow.modelProvider,
                model: sessionRow.model,
                contextTokens: sessionRow.contextTokens, // secret-scan-ok: context size
                lastChannel: sessionRow.lastChannel,
                lastTo: sessionRow.lastTo,
                lastAccountId: sessionRow.lastAccountId,
              },
              updatedAt: sessionRow.updatedAt ?? undefined,
              sessionId: sessionRow.sessionId,
              playerOneSessionVersion: sessionRow.playerOneSessionVersion,
              kind: sessionRow.kind,
              channel: sessionRow.channel,
              label: sessionRow.label,
              displayName: sessionRow.displayName,
              deliveryContext: sessionRow.deliveryContext,
              parentSessionKey: sessionRow.parentSessionKey,
              childSessions: sessionRow.childSessions,
              thinkingLevel: sessionRow.thinkingLevel,
              systemSent: sessionRow.systemSent,
              abortedLastRun: sessionRow.abortedLastRun,
              lastChannel: sessionRow.lastChannel,
              lastTo: sessionRow.lastTo,
              lastAccountId: sessionRow.lastAccountId,
              totalTokens,
              totalTokensFresh,
              contextTokens: sessionRow.contextTokens,
              estimatedCostUsd,
              modelProvider: sessionRow.modelProvider,
              model: sessionRow.model,
              status: sessionRow.status,
              startedAt: sessionRow.startedAt,
              endedAt: sessionRow.endedAt,
              runtimeMs: sessionRow.runtimeMs,
            }
          : {};
        // Strip AI-facing inbound metadata (Conversation info / Sender blocks
        // injected by buildInboundUserContextPrefix, plus the envelope) before
        // the live broadcast, the same way chat.history and broadcastChatFinal
        // do. Without this, every inbound channel message (e.g. Telegram) leaks
        // its untrusted-metadata block into the chat bubble live, until a reload
        // re-fetches the stripped chat.history. See #128.
        if (messageConnIds.size > 0) {
          const message = attachPlayerOneTranscriptMeta(stripEnvelopeFromMessage(update.message), {
            ...(typeof update.messageId === "string" ? { id: update.messageId } : {}),
            ...(typeof messageSeq === "number" ? { seq: messageSeq } : {}),
          });
          traceChat("session.message.publish", {
            sessionKey,
            clientId: readChatTraceClientId(update.message),
            messageId: update.messageId,
            messageSeq,
            subscriberCount: messageConnIds.size,
            dropIfSlow: true,
          });
          broadcastToConnIds(
            "session.message",
            {
              sessionKey,
              message,
              ...(typeof update.messageId === "string" ? { messageId: update.messageId } : {}),
              ...(typeof messageSeq === "number" ? { messageSeq } : {}),
              ...sessionSnapshot,
            },
            messageConnIds,
            { dropIfSlow: true },
          );
        }

        if (sessionEventConnIds.size > 0) {
          broadcastToConnIds(
            "sessions.changed",
            {
              sessionKey,
              phase: "message",
              ts: Date.now(),
              ...(typeof update.messageId === "string" ? { messageId: update.messageId } : {}),
              ...(typeof messageSeq === "number" ? { messageSeq } : {}),
              ...sessionSnapshot,
            },
            sessionEventConnIds,
            { dropIfSlow: true },
          );
        }
      });

  // Who is in a chat changed: to that chat's own subscribers (see the module).
  const participantsUnsub = minimalTestGateway
    ? null
    : wireSessionParticipantsEvents({
        subscribersOf: (sessionKey) => sessionMessageSubscribers.get(sessionKey),
        broadcastToConnIds: (event, payload, connIds) => broadcastToConnIds(event, payload, connIds),
      });

  // Which contacts changed: ids only, to the operator's pages (see the module).
  const contactsUnsub = minimalTestGateway
    ? null
    : wireContactsChangedEvents({ broadcast: (event, payload) => broadcast(event, payload) });

  // Contact notification mode changes (metadata only) and timed mode expiry (N-06).
  const contactModesUnsub = minimalTestGateway
    ? null
    : wireContactModesChangedEvents({ broadcast: (event, payload) => broadcast(event, payload) });
  if (!minimalTestGateway) {
    startContactModeExpiryScheduler();
  }

  // A share changed: its ids and a revision, to every operator page (see the module).
  const sharesUnsub = minimalTestGateway
    ? null
    : wireSharesChangedEvents({ broadcast: (event, payload) => broadcast(event, payload) });

  // An agent's voice changed: its id, to the operator's pages (see the module).
  const voiceConfigUnsub = minimalTestGateway
    ? null
    : wireVoiceConfigChangedEvents({ broadcast: (event, payload) => broadcast(event, payload) });

  // Which teams changed: their ids, to every operator page that may read teams (see the module).
  const teamsUnsub = minimalTestGateway
    ? null
    : wireTeamsChangedEvents({ broadcast: (event, payload) => broadcast(event, payload) });

  // Arc apps or their placements changed: a revision, to every operator page that may read (see the module).
  const appsUnsub = minimalTestGateway
    ? null
    : wireAppsChangedEvents({ broadcast: (event, payload) => broadcast(event, payload) });

  // Something in an arc changed, and what: to every operator page that may read (see the module).
  const arcUnsub = minimalTestGateway
    ? null
    : wireArcChangedEvents({
        broadcast: (event, payload, opts) => broadcast(event, payload, opts),
      });

  // A card moved: its numbers, to the chat's own subscribers (see the module).
  const uiCardsUnsub = minimalTestGateway
    ? null
    : wireUiCardsChangedEvents({
        subscribersOf: (sessionKey) => sessionMessageSubscribers.get(sessionKey),
        broadcastToConnIds: (event, payload, connIds) => broadcastToConnIds(event, payload, connIds),
      });

  // A body card updated via ui_update marks referencing inbox entries as updated without bumping updatedAt.
  const inboxBodyCardsUnsub = minimalTestGateway
    ? null
    : onUiCardsChanged((change) => {
        if (change.revision > 1 && change.state === "open") {
          noteOperatorBodyCardUpdated(change.uiId);
        }
      });

  // A chat's tabs changed: its revision, to the chat's own subscribers (see the module).
  const panelsUnsub = minimalTestGateway
    ? null
    : wirePanelsChangedEvents({
        subscribersOf: (sessionKey) => sessionMessageSubscribers.get(sessionKey),
        broadcastToConnIds: (event, payload, connIds) => broadcastToConnIds(event, payload, connIds),
      });

  // Server-held composer queue snapshots to the chat's own subscribers, plus
  // read-scoped error-hold change notifications so the Inbox sees held items outside their chat.
  const composerQueueUnsub = minimalTestGateway
    ? null
    : wireComposerQueueEvents({
        subscribersOf: (sessionKey) => sessionMessageSubscribers.get(sessionKey),
        broadcastToConnIds: (event, payload, connIds) => broadcastToConnIds(event, payload, connIds),
        broadcastHeldChanged: (payload) => broadcast("chat.queue.held.changed", payload, { dropIfSlow: true }),
        initialHeldSessions: listHeldFailedComposerQueuesForGateway().map((row) => row.sessionKey),
      });

  const lifecycleUnsub = minimalTestGateway
    ? null
    : onSessionLifecycleEvent((event) => {
        sessionInputService?.notifySessionTurnEnded(event.sessionKey);
        const connIds = isInternalPassthroughSessionKey(event.sessionKey)
          ? new Set<string>()
          : sessionEventSubscribers.getAll();
        if (connIds.size === 0) {
          return;
        }
        const sessionRow = loadGatewaySessionRow(event.sessionKey, {
          includeRelationships: false,
          includeTranscriptUsageFallback: false,
        });
        broadcastToConnIds(
          "sessions.changed",
          {
            sessionKey: event.sessionKey,
            reason: event.reason,
            parentSessionKey: event.parentSessionKey,
            label: event.label,
            displayName: event.displayName,
            ts: Date.now(),
            ...(sessionRow
              ? {
                  updatedAt: sessionRow.updatedAt ?? undefined,
                  sessionId: sessionRow.sessionId,
                  kind: sessionRow.kind,
                  channel: sessionRow.channel,
                  label: event.label ?? sessionRow.label,
                  displayName: event.displayName ?? sessionRow.displayName,
                  deliveryContext: sessionRow.deliveryContext,
                  parentSessionKey: event.parentSessionKey ?? sessionRow.parentSessionKey,
                  childSessions: sessionRow.childSessions,
                  thinkingLevel: sessionRow.thinkingLevel,
                  systemSent: sessionRow.systemSent,
                  abortedLastRun: sessionRow.abortedLastRun,
                  lastChannel: sessionRow.lastChannel,
                  lastTo: sessionRow.lastTo,
                  lastAccountId: sessionRow.lastAccountId,
                  totalTokens: sessionRow.totalTokens,
                  totalTokensFresh: sessionRow.totalTokensFresh,
                  contextTokens: sessionRow.contextTokens,
                  estimatedCostUsd: sessionRow.estimatedCostUsd,
                  modelProvider: sessionRow.modelProvider,
                  model: sessionRow.model,
                  status: sessionRow.status,
                  startedAt: sessionRow.startedAt,
                  endedAt: sessionRow.endedAt,
                  runtimeMs: sessionRow.runtimeMs,
                }
              : {}),
          },
          connIds,
          { dropIfSlow: true },
        );
      });

  let sentryRunner: SentryRunner = minimalTestGateway
    ? {
        stop: () => {},
        updateConfig: () => {},
      }
    : startSentryRunner({ cfg: cfgAtStart });

  const diskSafeguardCoordinator: DiskSafeguardCoordinator = minimalTestGateway
    ? { handleChange: () => {}, stop: () => {} }
    : createDiskSafeguardCoordinator({
        getConfig: loadConfig,
        getDefaultAgentId: () => resolveDefaultAgentId(loadConfig()),
        listTrackedRuns: () => listActiveSessionRuns(chatAbortControllers),
        abortTrackedRun: (runId, sessionKey) => {
          abortChatRunById(
            {
              chatAbortControllers,
              chatRunBuffers,
              chatDeltaSentAt,
              chatDeltaLastBroadcastLen,
              chatAbortedRuns: chatRunState.abortedRuns,
              removeChatRun,
              agentRunSeq,
              broadcast,
              nodeSendToSession,
            },
            {
              runId,
              sessionKey,
              stopReason: "low disk safeguard",
              abortReason: "disk_safeguard",
            },
          );
        },
      });

  // A session above a stopped one stops its runs the way the operator's Stop
  // does, so the run is recorded as stopped and leaves "running" at once, and
  // keeps the branch stopped: the wakes each session set are removed and each
  // is told who stopped it (session-run-stop.ts, agents/session-branch-halt.ts).
  // One cron list per halt, not per session it quiets: a kill-all walks every
  // session below, and each list sorts every job (re-check 2 of the
  // background-command halt). The sessions of one halt share its time.
  let haltCronList: { haltedAtMs: number; jobs: ReturnType<typeof cron.list> } | undefined;
  const releaseSessionRunStop = registerSessionStopper({
    stopRuns: ({ sessionKey, stopReason, abortReason, skipQueuedRuns }) =>
      abortChatRunsForSessionKey(
        {
          chatAbortControllers,
          chatRunBuffers,
          chatDeltaSentAt,
          chatDeltaLastBroadcastLen,
          chatAbortedRuns: chatRunState.abortedRuns,
          removeChatRun,
          agentRunSeq,
          broadcast,
          nodeSendToSession,
        },
        { sessionKey, stopReason, abortReason, ...(skipQueuedRuns ? { skipQueuedRuns } : {}) },
      ).runIds,
    cancelHarnessTurn: (sessionKey) => getAcpSessionManager().cancelTurnForStop(sessionKey),
    endHarnessProcesses: (sessionKey) => getAcpSessionManager().endSessionProcesses(sessionKey, "halted"),
    quiet: async (sessionKey, haltedAtMs) => {
      // `cron` is replaced on a config reload; read it when the stop happens.
      if (haltCronList?.haltedAtMs !== haltedAtMs) {
        haltCronList = { haltedAtMs, jobs: cron.list({ includeDisabled: true }) };
      }
      // Each removed wake is kept, so a session that takes this one's position over has it again.
      const { wakes, removed } = await removeSessionWakes(cron, await haltCronList.jobs, sessionKey);
      // A session waiting for an account reset has a wake in the durable ledger, not in cron: removed too and counted,
      // so a manager's stop halts it and the reset never resumes it (#1211 review P1-1). Not kept for a take-over: the
      // session that takes the position over meets the limit itself, or not.
      wakes.push(...removeSessionCooldownWakeForHalt(sessionKey));
      // The messages it drops are kept the same way, for the position's next holder.
      const dropped: QueuedRowTaken[] = [];
      const queued = dropQueuedSessionInputsForSession(getPlayerOneDb(), sessionKey, {
        queuedBefore: haltedAtMs,
        onDropped: (row) => dropped.push(row),
      });
      const inputs = haltedInputsOf(dropped);
      return {
        wakes,
        removed,
        queuedInputs: queued.dropped,
        ...(inputs.length > 0 ? { inputs } : {}),
      };
    },
    // The same wakes, left in place. Read per call: no halt shares its list.
    wakesOf: async (sessionKey) => sessionWakeIds(await cron.list(), sessionKey),
    takeOverWakes: async ({ fromKey, toKey, halted }) =>
      await takeOverSessionWakes(cron, { fromKey, toKey, halted, nowMs: Date.now() }),
    recordStop: async (notice) => {
      // Queued on the session's lane, behind its stopped run, so it is in the
      // transcript before the session's next model call; written only when no
      // unread one is there. Not awaited: the manager's stop does not wait on a
      // run that is still letting go.
      void writeManagerStopNotice(notice)
        .then((written) => {
          if (!written.written && written.reason !== "unread-notice") {
            log.warn(
              `manager stop notice not written: session=${notice.sessionKey} error=${written.reason ?? "unknown"}`,
            );
          }
        })
        .catch((error: unknown) => {
          log.warn(`manager stop notice not written: session=${notice.sessionKey} error=${String(error)}`);
        });
    },
  });

  const resourceMonitor: ResourceMonitor = minimalTestGateway
    ? {
        stop: () => {},
        updateConfig: () => {},
      }
    : startResourceMonitor({
        cfg: cfgAtStart,
        onPressureChange: (snapshot, previous) => {
          broadcast("system.resources.pressure", { snapshot, previous }, { dropIfSlow: true });
        },
        // Disk transitions (#138 Phase 5) ride the same broadcast so the UI
        // updates without a poll; `previous` stays the memory state (which
        // did not change) — consumers replace the whole snapshot anyway.
        // Deliberately NOT wired into the governor's pressure-change
        // registry: posture stays memory-driven.
        onDiskStateChange: (snapshot) => {
          broadcast("system.resources.pressure", { snapshot, previous: snapshot.state }, { dropIfSlow: true });
        },
        onDiskSafeguardChange: (event) => {
          diskSafeguardCoordinator.handleChange(event);
          const snapshot = getResourceMonitorSnapshot();
          if (snapshot) {
            broadcast("system.resources.pressure", { snapshot, previous: snapshot.state }, { dropIfSlow: true });
          }
        },
      });

  // Load governor (#138 Phase 3): posture from the monitor's pressure state,
  // enforced at the queue/spawn/cron choke points. Visibility subscribers are
  // installed BEFORE the governor starts — its initial reconcile fires a
  // posture event when the runtime boots under pressure, and that first event
  // must not go to an empty registry. Started after the monitor so the
  // reconcile sees a snapshot when one already exists.
  const governorNoticesUnsub = minimalTestGateway ? null : installResourceGovernorNotices();
  const governorPostureUnsub = minimalTestGateway
    ? null
    : onGovernorPostureChange((event) => {
        broadcast(
          "system.resources.posture",
          {
            atMs: event.atMs,
            posture: event.posture,
            previous: event.previous,
            mode: event.mode,
            stale: event.stale,
            cause: event.cause,
            restrictions: event.restrictions,
            pressureState: event.pressureState,
          },
          { dropIfSlow: true },
        );
      });
  const resourceGovernor: ResourceGovernor = minimalTestGateway
    ? {
        stop: () => {},
        updateConfig: () => {},
      }
    : startResourceGovernor({ cfg: cfgAtStart });

  const healthCheckMinutes = cfgAtStart.gateway?.channelHealthCheckMinutes;
  const healthCheckDisabled = healthCheckMinutes === 0;
  const staleEventThresholdMinutes = cfgAtStart.gateway?.channelStaleEventThresholdMinutes;
  const maxRestartsPerHour = cfgAtStart.gateway?.channelMaxRestartsPerHour;
  let channelHealthMonitor = healthCheckDisabled
    ? null
    : startChannelHealthMonitor({
        channelManager,
        checkIntervalMs: (healthCheckMinutes ?? 5) * 60_000,
        ...(staleEventThresholdMinutes != null && {
          staleEventThresholdMs: staleEventThresholdMinutes * 60_000,
        }),
        ...(maxRestartsPerHour != null && { maxRestartsPerHour }),
      });

  // Never under the test runner, minimal boot or not: this bootstraps with a
  // real `fetch` and then schedules itself, and the full-boot lane wants the
  // side systems, not the network. The `!minimalTestGateway &&` that stood here
  // was redundant (minimal implies vitest) and the `VITEST !== "1"` half was the
  // same dead comparison as the gate above, so the refresh ran in every gateway
  // suite -- the exact opposite of what the line was written to do.
  const stopModelPricingRefresh = isVitestRun() ? () => {} : startGatewayModelPricingRefresh({ config: cfgAtStart });

  // Recover pending outbound deliveries from previous crash/restart.
  if (!minimalTestGateway) {
    bootJobs.start("delivery-recovery", async (signal) => {
      try {
        const { recoverPendingDeliveries } = await import("../infra/outbound/delivery-queue.js");
        const { deliverOutboundPayloads } = await import("../infra/outbound/deliver.js");
        const logRecovery = log.child("delivery-recovery");
        await recoverPendingDeliveries({
          deliver: deliverOutboundPayloads,
          log: logRecovery,
          cfg: cfgAtStart,
          signal,
        });
      } catch (err) {
        if (signal.aborted) {
          throw err;
        }
        log.error(`Delivery recovery failed: ${String(err)}`);
      }
    });
  }

  // The vault service cannot import these itself: it sits under
  // provider-auth in the module graph, so anything it imports lands in every
  // provider fork. It holds a function reference; the runtime supplies it.
  registerVaultApprovalEmitters({
    appendPassive: (params) =>
      appendSystemEntryInSessionLane({
        sessionKey: params.sessionKey,
        type: VAULT_APPROVAL_ENTRY_TYPE,
        text: params.text,
        severity: params.severity,
        rollupKey: params.rollupKey,
        modelContextLimit: params.modelContextLimit,
        data: params.data,
        idempotencyKey: params.idempotencyKey,
      }),
    deliverTurn: (params) =>
      deliverSystemSessionInput({
        sessionKey: params.sessionKey,
        idempotencyKey: params.idempotencyKey,
        steerMode: params.steerMode,
        input: {
          kind: "system",
          type: VAULT_APPROVAL_ENTRY_TYPE,
          text: params.input.text,
          severity: params.input.severity,
          rollupKey: params.input.rollupKey,
          modelContextLimit: params.input.modelContextLimit,
          data: params.input.data,
        },
      }),
  });

  // Close Vault Inbox entries when their underlying Vault request ends, and
  // reconcile expired or missing requests at boot and on the maintenance sweep.
  registerVaultRequestLifecycleHandler({
    onRequestEnded: async (event) => {
      await closeVaultInboxEntry(event);
    },
    onVaultOpened: () => {
      void reconcileVaultInboxRequests().catch((err) => {
        log.warn(`vault inbox reconcile after open failed: ${String(err)}`);
      });
    },
    onItemChanged: refreshDiscoveryForVaultItem,
  });
  registerVaultRequestStatusLookup((ref) => {
    const store = getOpenVaultStoreForMaintenance();
    if (!store) {
      return undefined;
    }
    const row = ref.kind === "access" ? store.getAccessRequest(ref.id) : store.getCapabilityRequest(ref.id);
    return row ? row.status : "missing";
  });
  void reconcileVaultInboxRequests().catch((err) => {
    log.warn(`vault inbox boot reconcile failed: ${String(err)}`);
  });

  // What the channel's message-tool discovery says it renders: a question's
  // choices, or an approval's Once/Always/No, go out as buttons only where it
  // offers them.
  const channelHasButtons = (channel: string, accountId?: string | null): boolean => {
    const capabilities = listChannelMessageCapabilitiesForChannel({
      cfg: loadConfig(),
      channel,
      accountId: accountId ?? null,
    });
    return capabilities.includes("buttons") || capabilities.includes("interactive");
  };
  // Through the channel's own `edit` message action, the one the message
  // tool uses, for any channel whose message-tool discovery offers it.
  const editChannelMessage = async (params: {
    channel: string;
    accountId?: string;
    conversationId: string;
    messageId: string;
    text: string;
  }): Promise<boolean> => {
    const plugin = getChannelPlugin(params.channel as ChannelId);
    const cfg = loadConfig();
    if (
      !plugin ||
      !resolveMessageActionDiscoveryForPlugin({
        pluginId: plugin.id,
        actions: plugin.actions,
        context: { cfg, accountId: params.accountId ?? null },
        includeActions: true,
      }).actions.includes("edit")
    ) {
      return false;
    }
    const result = await dispatchChannelMessageAction({
      channel: params.channel as ChannelId,
      action: "edit",
      cfg,
      accountId: params.accountId ?? null,
      params: { to: params.conversationId, messageId: params.messageId, message: params.text },
    });
    return result !== null;
  };

  // Operator requests: the answer goes back to the chat that asked, and the
  // channel conversation the question was copied into learns where it came
  // from. The registry is reached from the plugin graph, so it holds these
  // writers rather than importing the session stack.
  const inboxReplyBridge = createInboxReplyBridge({
    deliverSessionInput: (params) => {
      if (!sessionInputService) {
        throw new Error("session input service unavailable");
      }
      // Never grant owner run authority to inbox replies (P1-1/P1-2): deliver
      // through the plain queue path like step 1's operator-request turns, so
      // replies never mint a sticky owner stamp and user-attachment replies work.
      return sessionInputService.deliver(params);
    },
    readRunDispatchId: (deliveryId) => sessionInputService?.readRunDispatchIdForGateway(deliveryId),
    listHeldReplies: (options) => sessionInputService?.listHeldInboxItems(options) ?? [],
    retryHeldReply: (retryParams) => sessionInputService?.retryHeldInboxItem(retryParams) ?? { retried: false },
    discardHeldReply: async (discardParams) =>
      sessionInputService ? await sessionInputService.discardHeldInboxItem(discardParams) : { discarded: false },
    settleHeldRepliesForEntry: async (settleParams) =>
      sessionInputService ? await sessionInputService.settleHeldInboxItemsForEntry(settleParams) : 0,
    loadGatewayModelCatalog,
    emitSessionsChanged: (sessionKey) => {
      const connIds = sessionEventSubscribers.getAll();
      if (connIds.size > 0) {
        broadcastToConnIds("sessions.changed", { sessionKey, phase: "created", ts: Date.now() }, connIds, {
          dropIfSlow: true,
        });
      }
    },
    warn: (message) => log.warn(message),
  });

  installOperatorChatBridge({
    appendPassive: (params) =>
      appendSystemEntryInSessionLane({
        sessionKey: params.sessionKey,
        type: OPERATOR_REQUEST_ENTRY_TYPE,
        text: params.text,
        severity: params.severity,
        rollupKey: params.rollupKey,
        modelContextLimit: params.modelContextLimit,
        data: params.data,
        idempotencyKey: params.idempotencyKey,
      }),
    deliverTurn: (params) =>
      deliverSystemSessionInput({
        sessionKey: params.sessionKey,
        idempotencyKey: params.idempotencyKey,
        steerMode: params.steerMode,
        input: operatorRequestTurnInput(params.input),
      }),
    resolveNoticeOrigin: (params) => runtimeNoticeOriginForSession(params),
    deliverReplyTurn: inboxReplyBridge.deliverReplyTurn,
    resolveReplySession: inboxReplyBridge.resolveReplySession,
    inspectReplyTarget: inboxReplyBridge.inspectReplyTarget,
    readThreadTurn: inboxReplyBridge.readThreadTurn,
    listHeldReplies: inboxReplyBridge.listHeldReplies,
    retryHeldReply: inboxReplyBridge.retryHeldReply,
    discardHeldReply: inboxReplyBridge.discardHeldReply,
    settleHeldRepliesForEntry: inboxReplyBridge.settleHeldRepliesForEntry,
    getBodyCard: inboxReplyBridge.getBodyCard,
    recordCardResponse: inboxReplyBridge.recordCardResponse,
    chatTitle: (sessionKey) => {
      const { entry } = loadSessionEntry(sessionKey);
      return entry?.title?.trim() || entry?.displayName?.trim() || undefined;
    },
    canReplyToSession: (askingSessionKey, replyToSessionKey) =>
      isSameAgentSessionKey(askingSessionKey, replyToSessionKey) &&
      (isSessionAncestor({ ancestorKey: replyToSessionKey, sessionKey: askingSessionKey }) ||
        isSessionAncestor({ ancestorKey: askingSessionKey, sessionKey: replyToSessionKey })),
    // What the channel plugin declares: markdown where its outbound sends
    // markdown, the reply mark where a native reply reaches the message.
    channelFormatting: (channel) => {
      const plugin = getChannelPlugin(channel as ChannelId);
      if (!plugin) {
        return undefined;
      }
      return {
        markdown: plugin.outbound?.chunkerMode === "markdown",
        nativeReply: plugin.capabilities?.reply === true,
      };
    },
    channelHasButtons,
    editMessage: (params) => editChannelMessage(params),
    warn: (message) => log.warn(message),
  });

  // Expose every loaded outbound-capable messaging plugin as a notification
  // channel through one shared dynamic provider (D11, N-02).
  const messagingNotificationsUnsub = registerMessagingNotificationChannels({
    getConfig: loadConfig,
    getRuntimeSnapshot: () => channelManager.getRuntimeSnapshot(),
    send: async ({ channel, to, text, subject, accountId, interactive, idempotencyKey }) => {
      if (process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1" || process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1") {
        return { ok: true, ...(accountId ? { accountId } : {}), conversationId: to };
      }
      try {
        const outcome = await sendConversationMessage({
          channel,
          to,
          content: text,
          ...(subject ? { subject } : {}),
          ...(interactive ? { interactive } : {}),
          ...(accountId ? { accountId } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        const rawMessageId = outcome.result?.messageId;
        const messageId =
          typeof rawMessageId === "string" && rawMessageId.trim()
            ? rawMessageId.trim()
            : typeof rawMessageId === "number" && Number.isFinite(rawMessageId)
              ? String(rawMessageId)
              : undefined;
        return {
          ok: true,
          ...((outcome.accountId ?? accountId) ? { accountId: outcome.accountId ?? accountId } : {}),
          conversationId: to,
          ...(messageId ? { messageId } : {}),
          ...(outcome.sessionKey ? { sessionKey: outcome.sessionKey } : {}),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    editMessage: (params) => editChannelMessage(params),
  });

  // Permission requests (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md,
  // section 9): the agent tool raises them through the registry, which holds
  // this function set rather than importing the session stack itself.
  const permissionRequestLog = log.child("permission-requests");
  configurePermissionRequests(
    createPermissionRequestHost({
      appendSystemEntry: (params) => appendSystemEntryInSessionLane(params, { allowActiveRun: true }),
      deliverSystemSessionInput: (params) => deliverSystemSessionInput(params),
      store: createFilePermissionRequestPendingStore({ log: permissionRequestLog }),
      log: permissionRequestLog,
    }),
  );
  const permissionRequestsUnsub = subscribePermissionRequestEvents((event) => {
    broadcast(PERMISSION_REQUEST_CHANGED_EVENT, event);
  });
  let restoredPermissionRequests = { restored: 0, expired: 0 };
  try {
    restoredPermissionRequests = await restorePendingPermissionRequests();
  } catch (error) {
    permissionRequestLog.warn(`failed to restore pending permission requests: ${String(error)}`);
  }
  if (restoredPermissionRequests.restored > 0 || restoredPermissionRequests.expired > 0) {
    permissionRequestLog.info(
      `restored pending permission requests: live=${restoredPermissionRequests.restored} expired=${restoredPermissionRequests.expired}`,
    );
  }
  if (restoredPermissionRequests.expired > 0) {
    bootJobs.start("permission-requests:expire-missed", async (signal) => {
      await sleepWithAbort(2_000, signal);
      await settleExpiredRestoredPermissionRequests();
    });
  }
  // A Memory Space's copy started on a card tells that chat how it ended; the copy holds this function rather
  // than importing the session stack (memory-providers/copy-report.ts). A copy this boot's restart cut off is
  // told once, after the boot settles; that swallows its own failures.
  installCopyReports((params) => deliverSystemSessionInput(params));
  if (!minimalTestGateway) {
    bootJobs.start("memory:copy-interrupted", async (signal) => {
      await sleepWithAbort(COPY_INTERRUPTED_REPORT_DELAY_MS, signal);
      await reportInterruptedCopies();
    });
  }

  const execApprovalManager = new ExecApprovalManager();
  const takeOnRestartAtMs = Date.now();
  let droppedTakeOnCards: WaitingTakeOnCard[] = [];
  try {
    droppedTakeOnCards = await seedTakeOnCardsDroppedOnRestart({
      now: () => takeOnRestartAtMs,
      markExpired: (id, expiredAtMs) => execApprovalManager.rememberDroppedOnRestart(id, expiredAtMs),
    });
  } catch (error) {
    log.warn(`failed to seed take-on cards dropped on restart: ${String(error)}`);
  }
  if (droppedTakeOnCards.length > 0) {
    log.info(`take-on cards dropped on restart: count=${droppedTakeOnCards.length}`);
    bootJobs.start("take-on-cards:restart-sweep", async (signal) => {
      await sleepWithAbort(2_000, signal);
      await tellTakeOnCardsDroppedOnRestart(droppedTakeOnCards, {
        recordEntry: (entry) => appendSystemEntryInSessionLane(entry),
        deliverNote: (note) => deliverSystemSessionInput(note),
        recordNote: (note) => appendSystemEntryInSessionLane(note),
        expiredAtMs: takeOnRestartAtMs,
        signal,
      });
    });
  }
  const execApprovalForwarder = createExecApprovalForwarder();
  const execApprovalHandlers = createExecApprovalHandlers(execApprovalManager, {
    forwarder: execApprovalForwarder,
  });
  const secretsHandlers = createSecretsHandlers({
    reloadSecrets: async () => {
      const active = getActiveSecretsRuntimeSnapshot();
      if (!active) {
        throw new Error("Secrets runtime snapshot is not active.");
      }
      const prepared = await activateRuntimeSecrets(active.sourceConfig, {
        reason: "reload",
        activate: true,
      });
      return { warningCount: prepared.warnings.length };
    },
    resolveSecrets: async ({ commandName, targetIds }) => {
      const { assignments, diagnostics, inactiveRefPaths } = resolveCommandSecretsFromActiveRuntimeSnapshot({
        commandName,
        targetIds: new Set(targetIds),
      });
      if (assignments.length === 0) {
        return { assignments: [] as CommandSecretAssignment[], diagnostics, inactiveRefPaths };
      }
      return { assignments, diagnostics, inactiveRefPaths };
    },
  });

  const canvasHostServerPort = (canvasHostServer as CanvasHostServer | null)?.port;

  const gatewayRequestContext: import("./server-methods/types.js").GatewayRequestContext = {
    deps,
    cron,
    cronStorePath,
    execApprovalManager,
    loadGatewayModelCatalog,
    getHealthCache,
    refreshHealthSnapshot: refreshGatewayHealthSnapshot,
    logHealth,
    logGateway: log,
    incrementPresenceVersion,
    getHealthVersion,
    broadcast,
    broadcastToConnIds,
    nodeSendToSession,
    nodeSendToAllSubscribed,
    nodeSubscribe,
    nodeUnsubscribe,
    nodeUnsubscribeAll,
    hasConnectedMobileNode: hasMobileNodeConnected,
    hasExecApprovalClients: () => {
      for (const gatewayClient of clients) {
        const scopes = Array.isArray(gatewayClient.connect.scopes) ? gatewayClient.connect.scopes : [];
        if (scopes.includes("operator.admin") || scopes.includes("operator.approvals")) {
          return true;
        }
      }
      return false;
    },
    // [patch:g1] Immediately terminate any live socket authenticated as this
    // deviceId (mirrors the slow-consumer close in server-broadcast.ts). Called
    // on device revoke/remove so a revoked browser loses access at once rather
    // than keeping its open connection until it next reconnects.
    closeDeviceConnections: (deviceId: string, code: number, reason: string) => {
      if (!deviceId) {
        return;
      }
      recordDeviceAccessEnded(deviceId);
      // An app the device opened ends with it: its credential goes, and that closes the app's own sockets
      // (`app-connections.ts`), which carry no device of their own.
      getAppCredentialStore().revokeForDevice(deviceId);
      for (const gatewayClient of clients) {
        if (gatewayClient.connect.device?.id === deviceId) {
          try {
            gatewayClient.socket.close(code, reason);
          } catch {
            /* ignore */
          }
        }
      }
    },
    listConnectedDeviceIds: () => {
      const deviceIds = new Set<string>();
      for (const gatewayClient of clients) {
        const deviceId = gatewayClient.connect.device?.id;
        if (deviceId) {
          deviceIds.add(deviceId);
        }
      }
      return deviceIds;
    },
    nodeRegistry,
    agentRunSeq,
    chatAbortControllers,
    chatAbortedRuns: chatRunState.abortedRuns,
    chatRunBuffers: chatRunState.buffers,
    chatDeltaSentAt: chatRunState.deltaSentAt,
    chatDeltaLastBroadcastLen: chatRunState.deltaLastBroadcastLen,
    addChatRun,
    removeChatRun,
    subscribeSessionEvents: sessionEventSubscribers.subscribe,
    unsubscribeSessionEvents: sessionEventSubscribers.unsubscribe,
    subscribeSessionMessageEvents: sessionMessageSubscribers.subscribe,
    unsubscribeSessionMessageEvents: sessionMessageSubscribers.unsubscribe,
    unsubscribeAllSessionEvents: (connId: string) => {
      sessionEventSubscribers.unsubscribe(connId);
      sessionMessageSubscribers.unsubscribeAll(connId);
    },
    getSessionEventSubscriberConnIds: sessionEventSubscribers.getAll,
    registerToolEventRecipient: toolEventRecipients.add,
    dedupe,
    wizardSessions,
    findRunningWizard,
    purgeWizardSession,
    getRuntimeSnapshot,
    startChannel,
    stopChannel,
    markChannelLoggedOut,
    wizardRunner,
    broadcastVoiceWakeChanged,
    // Admin > Background Tasks (#69): this gateway's scheduler only. A minimal
    // test gateway runs none, and the methods then say tasks are not available.
    ...(maintenanceScheduler ? { maintenanceTasks: maintenanceScheduler.tasks } : {}),
  };

  liveGatewayRequestContext = gatewayRequestContext;

  // Register a lazy fallback for plugin subagent dispatch in non-WS paths
  // (Telegram polling, WhatsApp, etc.) so later runtime swaps can expose the
  // current runtime context without relying on a startup snapshot.
  setFallbackGatewayContextResolver(() => gatewayRequestContext);

  // Seat keys: wired with the lock pool below, so a non-minimal boot refuses no
  // live seat key it can check and a minimal one refuses every seat key.
  let stopSeatKeys: (() => void) | undefined;
  let stopRunNoticeExpirySweep: (() => void) | undefined;
  let stopStaleWaitSweep: (() => void) | undefined;
  let stopIdleCompaction: (() => void) | undefined;
  // The recovery and the queue below start before plugin services: an ACP turn
  // that meets a backend a plugin has not registered yet waits for it instead
  // of failing (roll 55 on mai, when acpx registered late). Said started after
  // the sidecars, below.
  const acpBackendsStarted = minimalTestGateway ? undefined : holdAcpBackendsForStartup();
  // Arc's own ACP client is core: registered here, before the recovery, so a harness turn a restart cut short finds it.
  const stopArcHarnessBackend = minimalTestGateway
    ? undefined
    : startArcHarnessBackend(
        new ArcHarnessRuntime({
          computer: harnessComputerDeps(nodeRegistry),
          ownProcessIdleMs: resolveOwnProcessIdleMs(cfgAtStart),
          doneProcessIdleMs: resolveDoneProcessIdleMs(cfgAtStart),
          // A turn a harness starts on its own is written in its chat (`harness-own-turn.ts`).
          ownTurns: (params) => recordHarnessOwnTurn(params),
          // Its own subagents are helper sessions of its chat (`harness-subagent-session.ts`).
          subagents: (params) => recordHarnessSubagentSession(params),
          // Arc's memory nudges and arc-worker drift reminders are steered into running turns (`acp/harness-nudge/`).
          nudge: (nudge) => deliverHarnessNudge(nudge),
          checkOwnSignIn: checkOwnSignInRestart,
          isInArc: async (sessionKey) =>
            (await import("../acp/control-plane/arc-tree.runtime.js")).isHarnessInArc(sessionKey),
          readConnectedRepos: createCachedConnectedReposReader(() =>
            listConnectedMemorySpaces()
              .filter((space) => space.kind === "repository")
              .map((space) => repositoryName(space.repository)),
          ),
        }),
      );
  if (!minimalTestGateway) {
    registerHarnessDoneIdleMarker((sessionKey) => getAcpSessionManager().markSessionDoneIdle(sessionKey));
    await reconcileStaleHarnessSeatsOnBoot();
  }
  const stopMachineQuotaMonitor = minimalTestGateway ? undefined : startMachineQuotaMonitor({ nodeRegistry });
  // harness_setup probes an agent's sign-in home through the live registry, so its account exists before a first chat.
  const unbindSignInProbe = minimalTestGateway ? undefined : bindSignInProbeNodeRegistry(nodeRegistry);
  // Bind and start the already-constructed durable queue only after the runtime
  // request context exists. Its per-chat queue survives restarts; the late-bound
  // subagent runtime supplies the ordinary queued-turn fallback.
  let clearResumedInputDelivery: (() => void) | undefined;
  const resumedCronJobIds = new Set<string>();
  if (sessionInputService) {
    setGatewaySessionInputRuntime(createGatewayBoundSessionInputRuntime(sessionInputService));
    setGatewayComposerQueueService(sessionInputService);
    // A lifted halt queues what others wrote meanwhile through this door (`agents/session-input/resumed-inputs.ts`).
    clearResumedInputDelivery = setResumedInputDelivery(async (params) => await sessionInputService.deliver(params));
    const restartRecovery = await recoverInterruptedRuns({
      deliver: (params) => sessionInputService.deliver(params),
      deliverWithRunAuthority: (params, runAuthority) =>
        sessionInputService.deliverWithRunAuthority(params, runAuthority),
      gaveUp: (run) => void noticeRecoveryGaveUp(run),
      scheduledJobDecides: (sessionKey) => oneTimeCronJobOwnsSession(cfgAtStart, sessionKey),
      onResumed: (run) => {
        if (run.cronJobId) {
          resumedCronJobIds.add(run.cronJobId);
        }
      },
    });
    if (restartRecovery.found > 0) {
      logSessionInput.info(
        `gateway restart recovery: found=${restartRecovery.found} queued=${restartRecovery.queued} alreadyOwned=${restartRecovery.alreadyOwned} suppressed=${restartRecovery.suppressed} failed=${restartRecovery.failed}`,
      );
    }
    try {
      reconcileHeldInboxRepliesOnBoot();
    } catch (error: unknown) {
      logSessionInput.warn(
        `inbox held reply boot reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    sessionInputService.start();
    // Agent-started backups and imports deliver their one end-of-job notice
    // through this door (`backup/job-notice.ts`); installed after the queue is
    // bound so early boot never races an unbound delivery runtime.
    installBackupJobNoticeDeliver((params) => deliverSystemSessionInput(params));
    installBackupJobNoticeAppend((params) => appendSystemEntryInSessionLane(params));
    if (!minimalTestGateway) {
      bootJobs.start("inbox:settle-held-replies", (signal) => settleHeldInboxRepliesOnBoot(signal));
      bootJobs.start("backup:end-notices", async () => {
        await deliverPendingBackupEndNotices();
      });
      // A coding harness the restart caught between turns lost the background work it had started: it is told which,
      // once (`gateway/harness-work-lost.ts`). After the queue started, so the notice is delivered at once.
      void tellHarnessesOfLostWork({
        deliver: (params) => deliverSystemSessionInput(params),
        transcriptOf: resolveTranscriptPath,
        log: logSessionInput,
      }).catch(() => undefined);
      // Wakes this gateway still owes from before the restart -- today only a
      // background exec's exit (#742). The producer is registered HERE rather
      // than relied on to have been imported: a handler the reload cannot find
      // makes every record unactionable, silently.
      registerExecWakeHandler();
      registerJournalWaitWakeHandler();
      registerSessionCooldownWakeHandler();
      // Open journal waits on a session that ended while nothing could wake them: one bounded pass, a minute after
      // the gateway is ready and quiet, never on the boot path (`gateway/session-wait-boot-check.ts`).
      bootJobs.start("journal:session-wait-boot-check", async (signal) => {
        const { runSessionWaitBootCheck } = await import("./session-wait-boot-check.js");
        await runSessionWaitBootCheck(signal);
      });
      // Scheduled, not run: the ledger waits for the readiness marker and a
      // quiet event loop before it opens a turn, and then paces what it sends.
      // Nothing here blocks boot.
      scheduleDurableWakeReload();
      // The same discipline, for the A2A exchanges this instance was waiting on
      // when it stopped. Their recovery used to live only in a promise the send
      // abandons, so a restart left a chat saying "not confirmed yet" for ever,
      // or -- during the host's turn, which is the commoner window -- saying
      // nothing at all. Scheduled here rather than where the route is
      // registered because THIS is the hook that knows a boot is a boot and
      // that a minimal test gateway is not one; the sweep reads
      // `getA2aTransport()` itself and reports honestly when nothing is bound.
      scheduleA2aPendingExchangeSweep();
      // The installation's locks: settle the time-outs that fell due while the
      // gateway was down, send the wakes a restart cut off, and arm for the next
      // deadline. After the queue is bound, since every wake goes through it.
      // The seat keys' per-request check and sweep: the harness sessions' endpoint
      // keys, and the machine seat keys an older build left, which it ends.
      stopSeatKeys = startSeatKeys();
      // A run-notice URL that expired with no result tells its chat (`run-notice/expiry-job.ts`).
      stopRunNoticeExpirySweep = registerRunNoticeExpirySweep();
      // Open session/task journal waits older than 4 hours with no time set flag their lead and operator chat (`gateway/stale-wait-sweep.ts`).
      stopStaleWaitSweep = registerStaleWaitSweep();
      bootJobs.start("lock-service:start", async (signal) => {
        const onAbort = () => stopLockService();
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          await startLockService();
        } catch (err) {
          if (signal.aborted) {
            throw err;
          }
          logSessionInput.warn(`evt=lock-service-start-failed error=${String(err)}`);
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      });
    }
  }
  if (!minimalTestGateway) {
    // Cron catch-up may immediately emit a durable session callback, so start
    // it only after the session-input runtime is bound and draining. Register
    // on bootJobs so gateway close cancels an in-flight start and waits for it
    // before tearing down session-input.
    const bootCron = cron;
    bootJobs.start("cron:start", async (signal) => {
      const onAbort = () => bootCron.stop();
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        await bootCron.start(resumedCronJobIds.size > 0 ? { resumedJobIds: resumedCronJobIds } : undefined);
      } catch (err) {
        if (signal.aborted) {
          throw err;
        }
        logCron.error(`failed to start: ${String(err)}`);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    });
    // Idle compaction's timer: armed at each turn's end, and again from the
    // rows of the sessions active within the longest cache lifetime, since the
    // timers were in the process that stopped (gateway/idle-compaction.ts).
    stopIdleCompaction = startIdleCompaction({ bootJobs });
  }

  // What a WebSocket connection reaches beyond the core methods. One map, so
  // anything answering in-process as a connection would (an approval button
  // pressed in a channel chat) reaches exactly the same handlers.
  const gatewayExtraHandlers = {
    ...pluginRegistry.gatewayHandlers,
    ...execApprovalHandlers,
    ...createPermissionRequestHandlers(),
    ...secretsHandlers,
  };

  // An exec approval raised by the operator's own turn on a channel: the
  // question goes into that chat with Once, Always and No, and its message is
  // edited however it is answered (infra/exec-approval-chat.ts).
  configureExecApprovalChat({
    getConfig: () => loadConfig(),
    channelHasButtons,
    deliver: async ({ channel, to, accountId, threadId, text, interactive }) => {
      const { deliverOutboundPayloads } = await import("../infra/outbound/deliver.js");
      const results = await deliverOutboundPayloads({
        cfg: loadConfig(),
        channel: channel as Parameters<typeof deliverOutboundPayloads>[0]["channel"],
        to,
        ...(accountId ? { accountId } : {}),
        ...(threadId !== undefined ? { threadId } : {}),
        payloads: [{ text, interactive }],
        // A question replayed after a restart would be one nobody can answer.
        skipQueue: true,
      });
      return results
        .filter((result) => Boolean(result.messageId))
        .map((result) => ({
          messageId: result.messageId,
          conversationId: result.chatId ?? result.channelId ?? result.roomId ?? result.conversationId ?? to,
        }));
    },
    editMessage: (params) => editChannelMessage(params),
    // Through the same dispatch and handler map as the web UI's connection:
    // `exec.approval.resolve` is one of those extra handlers, not a core one.
    resolve: (params) =>
      resolveExecApprovalAsChatButton({
        ...params,
        context: gatewayRequestContext,
        extraHandlers: gatewayExtraHandlers,
      }),
    isOperatorSender: (params) => isExecApprovalChatOperatorSender(params),
    // Typing after an accepted Once or Always, with the call the channel's
    // inbound turns make (channels/typing-pulse.ts).
    typingPulse: (target) => resolveChannelTypingPulse({ ...target, runtime: getChannelRuntime(), cfg: loadConfig() }),
    warn: (message) => log.warn(message),
  });

  // Cards shown in a channel turn are sent there too, with buttons, and a
  // press answers through the `agent` door as the web card's press does
  // (ui-cards/channels, private-repo/1p/plans/ui-cards/ slice 6).
  configureCardChannelHost(
    createCardChannelGatewayHost({
      getConfig: () => loadConfig(),
      channelHasButtons,
      dispatch: async (method, params, client) => {
        let first: { ok: boolean; error?: { message?: string; details?: unknown } } | undefined;
        await handleGatewayRequest({
          req: { type: "req", id: `card-press-${randomUUID()}`, method, params },
          client,
          isWebchatConnect: () => false,
          respond: (ok, _payload, error) => {
            first ??= { ok, ...(error ? { error } : {}) };
          },
          context: gatewayRequestContext,
          extraHandlers: gatewayExtraHandlers,
        });
        return first ?? { ok: false, error: { message: `${method} completed without a response` } };
      },
      warn: (message) => log.warn(message),
      info: (message) => log.info(message),
    }),
  );

  attachGatewayWsHandlers({
    wss,
    clients,
    port,
    gatewayHost: bindHost ?? undefined,
    canvasHostEnabled: Boolean(canvasHost),
    canvasHostServerPort,
    resolvedAuth,
    rateLimiter: authRateLimiter,
    browserRateLimiter: browserAuthRateLimiter,
    gatewayMethods,
    events: GATEWAY_EVENTS,
    logGateway: log,
    logHealth,
    logWsControl,
    extraHandlers: gatewayExtraHandlers,
    broadcast,
    context: gatewayRequestContext,
  });
  logGatewayStartup({
    cfg: cfgAtStart,
    bindHost,
    bindHosts: httpBindHosts,
    port,
    tlsEnabled: gatewayTls.enabled,
    log,
    isNixMode,
  });
  // Signed updates.1p.dev/latest.json coordinator: updates model lists
  // automatically by default on self-hosted installations while Arc versions
  // and notices wait for the owner's choice; hosted keeps models automatic.
  const stopUpdatesCoordinator = minimalTestGateway
    ? null
    : startGatewayUpdatesCoordinator({
        broadcast,
        log,
        onStatusUpdated: createUpdateInboxEntriesSync({ log }),
        onNotices: createInboxNoticesDelivery({ log }),
      });
  // The platform link (private-repo/1p/plans/platform-sign-in/): asks the control plane with
  // the instance credential whether an upgrade is waiting, thirty seconds after
  // boot and every five minutes with jitter, and broadcasts
  // `platform.upgrade.changed` to operators when the answer moves. Null, and
  // silent, on a self-hosted install: there is no control plane to ask.
  const stopPlatformLink = minimalTestGateway ? null : startPlatformLink({ broadcast, logger: log });
  // The sign-up welcome (`platform/sign-up-welcome.ts`): what the owner told the
  // platform while this instance was built goes on the operator's card, once.
  // Null, and silent, on a self-hosted install, once onboarding is complete, and
  // after it was applied.
  const stopSignUpWelcome = minimalTestGateway ? null : startSignUpWelcome({ logger: log, isOnboardingCompleted });
  // Who pays from another account pool since an update: one look and at most one Inbox entry per install.
  const stopPayerUpgradeNotice = minimalTestGateway ? null : startPayerUpgradeNotice();
  // One-time owner Inbox notice on an install updated from an earlier release.
  const stopUpdateNotice = minimalTestGateway ? null : startUpdateNotice();
  // The gateway's ONE Fold unindexed sweep (task #86): every fifteen minutes
  // with jitter, first pass two minutes after boot, `fold.healthSweepMinutes`
  // to lengthen or disable it. Off the turn path, one pass at a time, and the
  // only thing in the runtime allowed to call Fold for this -- every consumer
  // reads its cache. A tenant with no Fold sources never makes a call.
  const stopFoldUnindexedSweep = minimalTestGateway ? null : startFoldUnindexedSweep();
  let stopFoldFirstModelWatcher: (() => void) | null = null;
  // Tailscale exposure is a connectivity convenience like discovery: degrade
  // with a warning rather than abort the boot (#416).
  let tailscaleCleanup: (() => Promise<void>) | null = null;
  if (!minimalTestGateway) {
    try {
      tailscaleCleanup = await startGatewayTailscaleExposure({
        tailscaleMode,
        resetOnExit: tailscaleConfig.resetOnExit,
        port,
        controlUiBasePath,
        logTailscale,
      });
    } catch (err) {
      logTailscale.warn(`tailscale exposure failed; continuing without it: ${String(err)}`);
    }
  }

  let browserControl: Awaited<ReturnType<typeof startBrowserControlServerIfEnabled>> = null;
  if (!minimalTestGateway) {
    if (deferredConfiguredChannelPluginIds.length > 0) {
      ({ pluginRegistry } = loadGatewayPlugins({
        cfg: cfgAtStart,
        workspaceDir: defaultWorkspaceDir,
        log,
        coreGatewayHandlers,
        baseMethods,
        logDiagnostics: false,
      }));
      pinGatewayPluginToolRegistry(pluginRegistry);
    }
    coreBootMark("before-sidecars"); // session-lock cleanup, channels, model prewarm, plugin services
    try {
      ({ browserControl, pluginServices } = await startGatewaySidecars({
        cfg: cfgAtStart,
        pluginRegistry,
        defaultWorkspaceDir,
        deps,
        startChannels,
        log,
        logHooks,
        logChannels,
        logBrowser,
        bootJobs,
      }));
    } finally {
      acpBackendsStarted?.();
    }
    // Watch for the first usable chat model connecting (`none -> one`) so any
    // Fold projects whose initial indexing failed before an account was
    // connected get one bounded non-force reindex pass. Started after sidecars
    // (model router init, pool membership reconcile, and boot discovery start)
    // so the startup baseline reflects already-connected providers.
    stopFoldFirstModelWatcher = startFoldFirstModelReindexWatcher();
    // An unfinished database copy an interrupted start left goes, once it is sure to be nobody's.
    bootJobs.start("db:leftover-part-files", (signal) => removeLeftoverPartFiles(signal));
    // After sidecars are up, release any cleanly restored agent full-restore
    // hold through the same `goLive` + `startChannels` path the Backups page uses.
    bootJobs.start("backup:auto-golive", async () => {
      try {
        const { runBootAutoGoLive } = await import("../backup/restore-reconcile.js");
        await runBootAutoGoLive({ startChannels });
      } catch (err) {
        log.warn(`[backup] auto go-live failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  if (!minimalTestGateway) {
    try {
      const engramRuntime = createPluginRuntime({
        allowGatewaySubagentBinding: true,
        allowGatewaySessionInputBinding: true,
      });
      const engramRuntimeAdapter = createGatewayEngramRuntimeAdapter({
        runtime: {
          subagent: engramRuntime.subagent,
          sessionInput: engramRuntime.sessionInput,
        },
      });
      await startEngramCoordinator({
        broadcast,
        getRuntimeAdapter: () => engramRuntimeAdapter,
        notifyOperator: (notice) => {
          enqueueSystemEvent(formatEngramOperatorFaultNotice(notice), {
            sessionKey: resolveMainSessionKey(cfgAtStart),
            contextKey: `engram:${notice.kind}`,
          });
          // A Space turned off for good, or an advisory that needs a person,
          // also goes to the operator directly (old tracker #900, #901).
          const bell = engramOperatorBellNotice(notice);
          if (bell) {
            void notifyOperatorOfMemorySpace(bell);
          }
        },
        abortAllEngramSessions: (reason, sessionKeys) => {
          const abortOps = {
            chatAbortControllers,
            chatRunBuffers,
            chatDeltaSentAt,
            chatDeltaLastBroadcastLen,
            chatAbortedRuns: chatRunState.abortedRuns,
            removeChatRun,
            agentRunSeq,
            broadcast,
            nodeSendToSession,
          };
          for (const run of listActiveSessionRuns(chatAbortControllers)) {
            if (run.agentId !== "engram") {
              continue;
            }
            if (sessionKeys && !sessionKeys.has(run.sessionKey)) {
              continue;
            }
            abortChatRunById(abortOps, {
              runId: run.runId,
              sessionKey: run.sessionKey,
              stopReason: reason,
              abortReason: "engram_safety",
            });
          }
        },
      });
    } catch (error) {
      log.warn(`Engram coordinator failed to start: ${String(error)}`);
    }
  }

  // Run gateway_start plugin hook (fire-and-forget)
  if (!minimalTestGateway) {
    const hookRunner = getGlobalHookRunner();
    if (hookRunner?.hasHooks("gateway_start")) {
      void hookRunner.runGatewayStart({ port }, { port }).catch((err) => {
        log.warn(`gateway_start hook failed: ${String(err)}`);
      });
    }
  }

  const configReloader: GatewayConfigReloader = minimalTestGateway
    ? {
        applyChannelSourceConfig: async () => false,
        stop: async () => {},
      }
    : (() => {
        const { applyHotReload, requestGatewayRestart } = createGatewayReloadHandlers({
          deps,
          broadcast,
          getState: () => ({
            hooksConfig,
            hookClientIpConfig,
            sentryRunner,
            resourceMonitor,
            resourceGovernor,
            cronState,
            browserControl,
            channelHealthMonitor,
          }),
          setState: (nextState) => {
            hooksConfig = nextState.hooksConfig;
            hookClientIpConfig = nextState.hookClientIpConfig;
            sentryRunner = nextState.sentryRunner;
            cronState = nextState.cronState;
            cron = cronState.cron;
            cronStorePath = cronState.storePath;
            browserControl = nextState.browserControl;
            channelHealthMonitor = nextState.channelHealthMonitor;
          },
          startChannel,
          stopChannel,
          logHooks,
          logBrowser,
          logChannels,
          logCron,
          logReload,
          createHealthMonitor: (opts: {
            checkIntervalMs: number;
            staleEventThresholdMs?: number;
            maxRestartsPerHour?: number;
          }) =>
            startChannelHealthMonitor({
              channelManager,
              checkIntervalMs: opts.checkIntervalMs,
              ...(opts.staleEventThresholdMs != null && {
                staleEventThresholdMs: opts.staleEventThresholdMs,
              }),
              ...(opts.maxRestartsPerHour != null && {
                maxRestartsPerHour: opts.maxRestartsPerHour,
              }),
            }),
        });

        return startGatewayConfigReloader({
          // File snapshots retain SecretRefs and omit read-time composition such
          // as agents.list. Seed the diff from the matching source snapshot, not
          // the resolved runtime config, or every watcher event sees phantom
          // secret/default changes and can schedule a restart forever.
          initialSourceConfig: channelStartupSourceConfig,
          readSnapshot: readConfigFileSnapshot,
          onHotReload: async (plan, nextConfig) => {
            const previousSnapshot = getActiveSecretsRuntimeSnapshot();
            const prepared = await activateRuntimeSecrets(nextConfig, {
              reason: "reload",
              activate: true,
            });
            try {
              await applyHotReload(plan, prepared.config);
            } catch (err) {
              if (previousSnapshot) {
                activateSecretsRuntimeSnapshot(previousSnapshot);
              } else {
                clearSecretsRuntimeSnapshot();
              }
              throw err;
            }
          },
          onRestart: async (plan, nextConfig) => {
            await activateRuntimeSecrets(nextConfig, { reason: "restart-check", activate: false });
            requestGatewayRestart(plan, nextConfig);
          },
          log: {
            info: (msg) => logReload.info(msg),
            warn: (msg) => logReload.warn(msg),
            error: (msg) => logReload.error(msg),
          },
          watchPath: configSnapshot.path,
        });
      })();

  if (!minimalTestGateway) {
    await configRefreshCoordinator.attachChannelReloader({
      applyChannelSourceConfig: configReloader.applyChannelSourceConfig,
      channelStartupSourceConfig,
    });
  }

  const close = createGatewayCloseHandler({
    bootJobs,
    bonjourStop,
    tailscaleCleanup,
    canvasHost,
    canvasHostServer,
    releasePluginRouteRegistry,
    stopChannel,
    pluginServices,
    // Delegate through the mutable binding so a hot-reloaded cron instance is stopped too.
    cron: { stop: () => cron.stop() },
    sentryRunner,
    resourceMonitor,
    diskSafeguardCoordinator,
    resourceGovernor,
    engramCoordinatorStop: minimalTestGateway ? undefined : stopEngramCoordinator,
    noteCleanShutdown: () => writeCleanShutdownSentinelSync("gateway-close"),
    // The platform link stops with the updates coordinator it was started beside:
    // both are the gateway's own pollers of "is a newer version waiting".
    updateCheckStop: () => {
      stopUpdatesCoordinator?.();
      stopPlatformLink?.();
      stopSignUpWelcome?.();
      stopPayerUpgradeNotice?.();
      stopUpdateNotice?.();
    },
    foldUnindexedSweepStop: () => {
      stopFoldUnindexedSweep?.();
      stopFoldFirstModelWatcher?.();
    },
    sessionInputStop: () => {
      stopMachineQuotaMonitor?.();
      unbindSignInProbe?.();
      // Close waits for what is left of this (each harness's own graceful
      // `session/close`) before it kills the paired computers' streams.
      const harnessBackendStopped = stopArcHarnessBackend?.();
      stopIdleCompaction?.();
      stopRunNoticeExpirySweep?.();
      stopStaleWaitSweep?.();
      stopLockService();
      stopSeatKeys?.();
      sessionInputService?.stop();
      clearResumedInputDelivery?.();
      clearGatewayComposerQueueService();
      clearGatewaySessionInputRuntime();
      clearGatewayConnectionRuntime(connectionService?.runtime);
      clearGatewayConnectionsRuntime();
      return harnessBackendStopped;
    },
    nodePresenceTimers,
    broadcast,
    tickInterval,
    maintenanceScheduler,
    agentUnsub,
    heartbeatUnsub,
    resourcePressureUnsub,
    resourceDiskUnsub,
    diskHoldNoticesUnsub,
    credentialDegradationUnsub,
    providerTerminalUnsub,
    providerDiscoveryUnsub,
    storeFailureUnsub,
    governorNoticesUnsub,
    governorPostureUnsub,
    transcriptUnsub,
    usageTurnsUnsub,
    lifecycleUnsub,
    chatRunState,
    clients,
    configReloader,
    browserControl,
    hostAppsStop: () => stopRegisteredHostAppsForGatewayShutdown(),
    wss,
    httpServer,
    httpServers,
  });

  return {
    close: async (opts) => {
      // First: no boot job starts from here and the running ones are
      // signalled, while the stop hooks run. The close handler waits for them.
      void bootJobs.stop();
      releaseSessionRunStop();
      if (!minimalTestGateway) {
        stopSessionLocatorRuntime();
      }
      // Run gateway_stop plugin hook before shutdown
      await runGlobalGatewayStopSafely({
        event: { reason: opts?.reason ?? "gateway stopping" },
        ctx: { port },
        onError: (err) => log.warn(`gateway_stop hook failed: ${String(err)}`),
      });
      stopDiagnosticHeartbeat();
      stopStuckReplyEvents();
      if (skillsRefreshTimer) {
        clearTimeout(skillsRefreshTimer);
        skillsRefreshTimer = null;
      }
      skillsChangeUnsub();
      participantsUnsub?.();
      webUiNotificationsUnsub?.();
      messagingNotificationsUnsub();
      contactsUnsub?.();
      contactModesUnsub?.();
      if (!minimalTestGateway) {
        stopContactModeExpiryScheduler();
      }
      sharesUnsub?.();
      teamsUnsub?.();
      appsUnsub?.();
      arcUnsub?.();
      voiceConfigUnsub?.();
      uiCardsUnsub?.();
      inboxBodyCardsUnsub?.();
      panelsUnsub?.();
      composerQueueUnsub?.();
      permissionRequestsUnsub();
      projectsChangeUnsub();
      uiPrefsChangeUnsub();
      authRateLimiter?.dispose();
      browserAuthRateLimiter.dispose();
      stopModelPricingRefresh();
      channelHealthMonitor?.stop();
      clearSecretsRuntimeSnapshot();
      try {
        await close(opts);
      } finally {
        // After close() so noteCleanShutdown() can still read recentEventLoopBlocks().
        if (!minimalTestGateway) {
          stopEventLoopMonitor();
        }
      }
    },
  };
}
