import { createPinsHandlers } from "../agents/pins/pins-rpc.js";
import { promptConfigHandlers } from "../agents/prompt-config/rpc.js";
import { agentManagementHandlers } from "../agents/registry/management-rpc.js";
import { skillsRpcHandlers } from "../agents/skills/rpc.js";
import { hostedSiteFolder } from "../agents/tools/host-site.js";
import { agentUsageHandlers } from "../agents/usage/rpc.js";
import { getAppCredentialStore } from "../apps/app-credential.js";
import { createAppSessionHandlers } from "../apps/app-session-rpc.js";
import {
  appCallProject,
  appConnectionOf,
  appMethodRefusal,
  appParamsRefusal,
  appProjectScope,
} from "../apps/permissions/index.js";
import { createAppsHandlers } from "../apps/rpc.js";
import { getAppsService } from "../apps/service.js";
import { createAppSiteWideHandlers } from "../apps/site-wide-rpc.js";
import { createArcLiveHandlers } from "../arc-live/rpc.js";
import { loadConfig } from "../config/config.js";
import { createJournalHandlers } from "../journal/rpc.js";
import { createPanelsHandlers } from "../panels/rpc.js";
import { getPanelsService } from "../panels/service.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { getProject } from "../projects/store.js";
import { createArcApprovalHandlers } from "../sessions/arc-approval-rpc.js";
import { createArcMoveHandlers } from "../sessions/arc-move-rpc.js";
import { CHAT_SETTINGS_DAMAGED_REASON } from "../sessions/damaged-chat.js";
import { shortenOwnerFailureIn } from "../sessions/owner-failure-text.js";
import { isUnkeptPickRefusal } from "../sessions/picked-model-refused.js";
import { createSharesHandlers } from "../sharing/rpc.js";
import { sidebarChatPictureHandlers } from "../sidebar/chat-picture-rpc.js";
import { sidebarChatRowHandlers } from "../sidebar/chat-row-rpc.js";
import { sidebarUnreadHandlers } from "../sidebar/unread-summary-rpc.js";
import { createTeamsHandlers } from "../teams/rpc.js";
import { uiCardsHandlers } from "../ui-cards/index.js";
import { isChatUiClient } from "../utils/message-channel.js";
import { answerFailedHandlers } from "./answer-failed/press.js";
import { appProjectLookup } from "./app-project-lookup.js";
import { filteringRespond } from "./app-result-filters.js";
import { buildChatRequestFailureMessage, persistChatRequestFailureInSessionLane } from "./chat-request-failure.js";
import { isChatStartRefused } from "./chat-start-refusal.js";
import { formatControlPlaneActor, resolveControlPlaneActor } from "./control-plane-audit.js";
import { consumeControlPlaneWriteBudget, CONTROL_PLANE_WRITE_RATE_LIMIT } from "./control-plane-rate-limit.js";
import { CHAT_NOT_READ_REASON, damagedRowErrorRefusal } from "./damaged-chat-refusal.js";
import { getInlineUserTurnRejection } from "./inline-user-turn-limit.js";
import { authorizeLocalRuntimeGatewayCapabilityMethod } from "./local-runtime-capability.js";
import { projectScopeOf } from "./method-project-scope.js";
import { ADMIN_SCOPE, authorizeOperatorScopesForMethod, formatMissingScopeError } from "./method-scopes.js";
import { isOwnerVisibilityClient } from "./owner-failure-visibility.js";
import { platformCallerReadRefusal } from "./platform-caller-session.js";
import { platformCallerParamsRefusal } from "./platform-caller.js";
import { ErrorCodes, errorShape } from "./protocol/index.js";
import { isRoleAuthorizedForMethod, parseGatewayRole } from "./role-policy.js";
import { createRouterPanelRpcHandlers } from "./router-panel/rpc.js";
import { a2aHandlers } from "./server-methods/a2a.js";
import { accountTestHandlers } from "./server-methods/account-test.js";
import { agentInstructionsHandlers } from "./server-methods/agent-instructions.js";
import { agentTagsHandlers } from "./server-methods/agent-tags.js";
import { agentHandlers } from "./server-methods/agent.js";
import { agentsHandlers } from "./server-methods/agents.js";
import { apiKeysHandlers } from "./server-methods/api-keys.js";
import { authRenewHandlers } from "./server-methods/auth-renew.js";
import { browserHandlers } from "./server-methods/browser.js";
import { channelAllowHandlers } from "./server-methods/channel-allow.js";
import { channelPairingHandlers } from "./server-methods/channel-pairing.js";
import { channelsHandlers } from "./server-methods/channels.js";
import { chatAppendHandlers } from "./server-methods/chat-append.js";
import { chatCompactHandlers } from "./server-methods/chat-compact.js";
import { chatHistoryPageHandlers } from "./server-methods/chat-history-page.js";
import { chatMeaningHandlers } from "./server-methods/chat-meaning.js";
import { chatMutationHandlers } from "./server-methods/chat-mutations.js";
import { chatQueueHandlers } from "./server-methods/chat-queue.js";
import { chatReportsHandlers } from "./server-methods/chat-reports.js";
import { chatHandlers } from "./server-methods/chat.js";
import { configHandlers } from "./server-methods/config.js";
import { connectHandlers } from "./server-methods/connect.js";
import { connectionsHandlers } from "./server-methods/connections.js";
import { contactModesHandlers } from "./server-methods/contact-modes.js";
import { contextConnectionsHandlers } from "./server-methods/context-connections.js";
import { cooldownsHandlers } from "./server-methods/cooldowns.js";
import { cronCallbacksHandlers } from "./server-methods/cron-callbacks.js";
import { cronHandlers } from "./server-methods/cron.js";
import { debugHandlers } from "./server-methods/debug.js";
import { deliveryLinkHandlers } from "./server-methods/delivery-links.js";
import { deviceHandlers } from "./server-methods/devices.js";
import { embeddingProbeHandlers } from "./server-methods/embedding-probe.js";
import { engramHandlers } from "./server-methods/engram.js";
import { examplePromptsHandlers } from "./server-methods/example-prompts.js";
import { execApprovalsHandlers } from "./server-methods/exec-approvals.js";
import { faultsHandlers } from "./server-methods/faults.js";
import { foldSourcesHandlers } from "./server-methods/fold-sources.js";
import { foldHandlers } from "./server-methods/fold.js";
import { harnessesHandlers } from "./server-methods/harnesses.js";
import { healthHandlers } from "./server-methods/health.js";
import { inboxHandlers } from "./server-methods/inbox.js";
import { instanceOverviewHandlers } from "./server-methods/instance-overview.js";
import { judgeProbeHandlers } from "./server-methods/judge-probe.js";
import { locksHandlers } from "./server-methods/locks.js";
import { logsHandlers } from "./server-methods/logs.js";
import { machineSeatLimitHandlers } from "./server-methods/machines-seat-limit.js";
import { machinesHandlers } from "./server-methods/machines.js";
import { maintenanceTasksHandlers } from "./server-methods/maintenance-tasks.js";
import { memoryAccountsHandlers } from "./server-methods/memory-accounts.js";
import { memorySearchHandlers } from "./server-methods/memory-search.js";
import { memorySpaceTitleHandlers } from "./server-methods/memory-space-title.js";
import { memorySystemsHandlers } from "./server-methods/memory-systems.js";
import { modelPurposesHandlers } from "./server-methods/model-purposes.js";
import { modelsHandlers } from "./server-methods/models.js";
import { nodePendingHandlers } from "./server-methods/nodes-pending.js";
import { nodeUnpairHandlers } from "./server-methods/nodes-unpair.js";
import { nodeHandlers } from "./server-methods/nodes.js";
import { notificationsHandlers } from "./server-methods/notifications.js";
import { observeHandlers } from "./server-methods/observe.js";
import { onboardHandlers } from "./server-methods/onboard.js";
import { operatorHandlers } from "./server-methods/operator.js";
import { platformStatusHandlers } from "./server-methods/platform-status.js";
import { platformUpgradeHandlers } from "./server-methods/platform-upgrade.js";
import { poolsHandlers } from "./server-methods/pools.js";
import { projectAvatarHandlers } from "./server-methods/project-avatars.js";
import { projectSetupHandlers } from "./server-methods/project-setup.js";
import { projectsHandlers } from "./server-methods/projects.js";
import { providerHealthHandlers } from "./server-methods/provider-health.js";
import { providerAccountUseHandlers } from "./server-methods/providers-account-use.js";
import { providerAgentUseHandlers } from "./server-methods/providers-agent-use.js";
import { providerBillingHandlers } from "./server-methods/providers-billing.js";
import { providerLimitResetHandlers } from "./server-methods/providers-limit-reset.js";
import { providerPlacesHandlers } from "./server-methods/providers-places.js";
import { providersRetargetHandlers } from "./server-methods/providers-retarget.js";
import { providersHandlers } from "./server-methods/providers.js";
import { pushRegistrationHandlers } from "./server-methods/push-registrations.js";
import { pushHandlers } from "./server-methods/push.js";
import {
  rejectReservedEngramGatewayMutation,
  rejectUnregisteredPluginChatAppend,
} from "./server-methods/reserved-engram-session.js";
import { routingKindListsHandlers } from "./server-methods/routing-kind-lists.js";
import { routingProfilesHandlers } from "./server-methods/routing-profiles.js";
import { routingHandlers } from "./server-methods/routing.js";
import { searchEventsHandlers } from "./server-methods/search-events.js";
import { sendHandlers } from "./server-methods/send.js";
import { sessionIndexHandlers } from "./server-methods/session-index.js";
import { sessionMessagesOpenHandlers } from "./server-methods/session-messages-open.js";
import { sessionsCompactionHandlers } from "./server-methods/sessions-compaction.js";
import { sessionsHandlers } from "./server-methods/sessions.js";
import { sidebarHandlers } from "./server-methods/sidebar.js";
import { signedRequestsHandlers } from "./server-methods/signed-requests.js";
import { siteSettingsHandlers } from "./server-methods/site-settings.js";
import { skillsHandlers } from "./server-methods/skills.js";
import { surfaceHandlers } from "./server-methods/surface.js";
import { systemQueuesHandlers } from "./server-methods/system-queues.js";
import { systemResourcesHandlers } from "./server-methods/system-resources.js";
import { systemHandlers } from "./server-methods/system.js";
import { talkHandlers } from "./server-methods/talk.js";
import { todoHandlers } from "./server-methods/todo.js";
import { toolsCatalogHandlers } from "./server-methods/tools-catalog.js";
import { trashHandlers } from "./server-methods/trash.js";
import { ttsHandlers } from "./server-methods/tts.js";
import type { GatewayRequestHandlers, GatewayRequestOptions } from "./server-methods/types.js";
import { uiPrefsHandlers } from "./server-methods/ui-prefs.js";
import { updateHandlers } from "./server-methods/update.js";
import { updatesHandlers } from "./server-methods/updates.js";
import { usageHandlers } from "./server-methods/usage.js";
import { voiceDictationHandlers } from "./server-methods/voice-dictation.js";
import { voiceHandlers } from "./server-methods/voice.js";
import { voicewakeHandlers } from "./server-methods/voicewake.js";
import { webHandlers } from "./server-methods/web.js";
import { webhookHandlers } from "./server-methods/webhooks.js";
import { wizardHandlers } from "./server-methods/wizard.js";
import { workspaceMountActionHandlers } from "./server-methods/workspace-mount-actions.js";
import { workspaceHandlers } from "./server-methods/workspace.js";

const CONTROL_PLANE_WRITE_METHODS = new Set(["config.apply", "config.patch", "config.delivery.unpin", "update.run"]);
const UNSHADOWABLE_CORE_METHODS = new Set([
  "chat.answerFailed",
  "chat.deleteMessage",
  "chat.fork",
  "chat.history.page",
  "chat.reports.list",
  "chat.rewind",
  "sessions.messages.open",
]);
function authorizeGatewayMethod(method: string, client: GatewayRequestOptions["client"]) {
  // A coding harness's key (`/mcp`) reaches exactly the methods its tools
  // call, before any other rule: its synthetic client holds `operator.write`,
  // which alone would also open deletes and configuration.
  const apiKeyCaller = client?.internal?.apiKeyCaller;
  if (apiKeyCaller && !apiKeyCaller.allowedMethods.has(method)) {
    return errorShape(ErrorCodes.INVALID_REQUEST, `method not permitted for this API key: ${method}`);
  }
  const localRuntimeCapability = client?.internal?.localRuntimeCapability;
  if (localRuntimeCapability) {
    if (authorizeLocalRuntimeGatewayCapabilityMethod(localRuntimeCapability.capabilityId, method)) {
      return null;
    }
    return errorShape(ErrorCodes.INVALID_REQUEST, "method not permitted by local runtime capability");
  }
  // An Arc app's own connection: its credential still live, and for a downloaded app no consent of the person's
  // (`apps/permissions/`). Then the role and scope checks below, with the scopes its credential carries: its minting
  // device's, for this installation's apps.
  const app = appConnectionOf(client);
  if (app) {
    const refusal = appMethodRefusal(method, app, getAppCredentialStore());
    if (refusal) {
      return refusal;
    }
  }
  if (!client?.connect) {
    return null;
  }
  if (method === "health") {
    return null;
  }
  const roleRaw = client.connect.role ?? "operator";
  const role = parseGatewayRole(roleRaw);
  if (!role) {
    return errorShape(ErrorCodes.INVALID_REQUEST, `unauthorized role: ${roleRaw}`);
  }
  const scopes = client.connect.scopes ?? [];
  if (!isRoleAuthorizedForMethod(role, method)) {
    return errorShape(ErrorCodes.INVALID_REQUEST, `unauthorized role: ${role}`);
  }
  if (role === "node") {
    return null;
  }
  if (scopes.includes(ADMIN_SCOPE)) {
    return null;
  }
  const scopeAuth = authorizeOperatorScopesForMethod(method, scopes);
  if (!scopeAuth.allowed) {
    return errorShape(ErrorCodes.INVALID_REQUEST, formatMissingScopeError(method, scopeAuth.missingScope));
  }
  return null;
}

/**
 * Register a core runtime method AFTER the static map above was composed --
 * the flip's path (plugin-migration chunk 23): `installPlayerOneRegistrations`
 * records the old plugin's methods here during startup, before
 * `listGatewayMethods()` snapshots the advertised list and before the plugin
 * loader takes its collision snapshot. Same map, same dispatch, refuse-by-name
 * on collision like the loader's own rule.
 */
export function registerCoreGatewayHandler(method: string, handler: GatewayRequestHandlers[string]): void {
  if (Object.prototype.hasOwnProperty.call(coreGatewayHandlers, method)) {
    throw new Error(`core gateway method already registered: ${method}`);
  }
  (coreGatewayHandlers as Record<string, unknown>)[method] = handler;
}

export const coreGatewayHandlers: GatewayRequestHandlers = {
  ...connectHandlers,
  ...logsHandlers,
  ...voiceHandlers,
  ...voiceDictationHandlers,
  ...workspaceHandlers,
  ...workspaceMountActionHandlers,
  ...projectSetupHandlers,
  ...voicewakeHandlers,
  ...healthHandlers,
  ...instanceOverviewHandlers,
  ...channelsHandlers,
  ...connectionsHandlers,
  ...channelPairingHandlers,
  ...channelAllowHandlers,
  ...chatAppendHandlers,
  ...chatQueueHandlers,
  ...chatHandlers,
  // UI cards (private-repo/1p/plans/ui-cards/, seam S6): the two read RPCs.
  ...uiCardsHandlers,
  // Panels (private-repo/1p/plans/panels/): a chat's tabs, read and changed by the person.
  ...createPanelsHandlers({
    service: getPanelsService,
    siteFolder: (address, workspace) => hostedSiteFolder(address, workspace),
    appWorkspace: (projectId) => getProject(projectId)?.defaultWorkspaceId ?? undefined,
  }),
  // Arc apps (private-repo/1p/plans/panels/ phase 4): the registry, project apps and the operator's placements.
  ...createAppsHandlers({ service: getAppsService }),
  // An Arc app opened as its own client (apps/app-session-rpc.ts): the operator's page mints and renews its credential.
  ...createAppSessionHandlers({ getApp: (ref) => getAppsService().get(ref) }),
  // One-time whole-site app confirmation (apps/site-wide-rpc.ts): direct operator paired-device call only.
  ...createAppSiteWideHandlers({ getApp: (ref) => getAppsService().get(ref) }),
  // Sharing (private-repo/1p/plans/shared-documents/ D12): shares, their requests and sends.
  ...createSharesHandlers(),
  // Teams (private-repo/1p/plans/teams/PLAN.md): teams of agents and their members.
  ...createTeamsHandlers(),
  // The arc journal (private-repo/1p/plans/arc/PLAN.md, "The journal"): append and query.
  ...createJournalHandlers(),
  // Pins on a session, for the operator's own surfaces: list, add, remove (agents/pins/pins-service.ts).
  ...createPinsHandlers(),
  // The operator's go-ahead for an arc (sessions/arc-approval.ts): given only from their own connection.
  ...createArcApprovalHandlers(),
  ...createArcMoveHandlers(),
  // A live arc for the operator's pages (arc-live/rpc.ts): its tree and what waits in it, read only.
  ...createArcLiveHandlers(),
  ...chatHistoryPageHandlers,
  ...inboxHandlers,
  ...chatMutationHandlers,
  ...answerFailedHandlers,
  ...chatReportsHandlers,
  ...chatCompactHandlers,
  ...sessionsCompactionHandlers,
  ...memorySystemsHandlers,
  ...memorySearchHandlers,
  ...memorySpaceTitleHandlers,
  ...contextConnectionsHandlers,
  ...foldHandlers,
  ...foldSourcesHandlers,
  ...memoryAccountsHandlers,
  ...searchEventsHandlers,
  ...sessionIndexHandlers,
  ...trashHandlers,
  ...cronHandlers,
  ...cronCallbacksHandlers,
  ...webhookHandlers,
  ...debugHandlers,
  ...deviceHandlers,
  ...engramHandlers,
  ...execApprovalsHandlers,
  ...webHandlers,
  ...modelsHandlers,
  ...modelPurposesHandlers,
  ...judgeProbeHandlers,
  ...embeddingProbeHandlers,
  ...chatMeaningHandlers,
  ...routingHandlers,
  ...routingProfilesHandlers,
  ...routingKindListsHandlers,
  ...onboardHandlers,
  ...platformStatusHandlers,
  // The platform link (private-repo/1p/plans/platform-sign-in/): the control plane's upgrade
  // status for this instance, and the operator's button to start one.
  ...platformUpgradeHandlers,
  ...providersHandlers,
  ...createRouterPanelRpcHandlers(),
  ...providerPlacesHandlers,
  ...providerAgentUseHandlers,
  ...providerAccountUseHandlers,
  ...providerLimitResetHandlers,
  ...providersRetargetHandlers,
  ...providerBillingHandlers,
  ...providerHealthHandlers,
  ...accountTestHandlers,
  ...observeHandlers,
  ...operatorHandlers,
  ...contactModesHandlers,
  ...notificationsHandlers,
  ...projectsHandlers,
  ...projectAvatarHandlers,
  ...promptConfigHandlers,
  ...agentInstructionsHandlers,
  ...agentUsageHandlers,
  ...agentManagementHandlers,
  ...skillsRpcHandlers,
  ...cooldownsHandlers,
  ...harnessesHandlers,
  ...poolsHandlers,
  ...faultsHandlers,
  ...configHandlers,
  ...wizardHandlers,
  ...talkHandlers,
  ...todoHandlers,
  ...toolsCatalogHandlers,
  ...ttsHandlers,
  ...uiPrefsHandlers,
  ...deliveryLinkHandlers,
  ...siteSettingsHandlers,
  ...skillsHandlers,
  ...sessionMessagesOpenHandlers,
  ...sessionsHandlers,
  ...surfaceHandlers,
  ...systemHandlers,
  ...systemResourcesHandlers,
  ...systemQueuesHandlers,
  ...maintenanceTasksHandlers,
  ...locksHandlers,
  ...machinesHandlers,
  ...machineSeatLimitHandlers,
  ...updateHandlers,
  ...updatesHandlers,
  ...nodeHandlers,
  ...nodePendingHandlers,
  ...nodeUnpairHandlers,
  ...pushHandlers,
  ...pushRegistrationHandlers,
  ...authRenewHandlers,
  ...sendHandlers,
  ...sidebarHandlers,
  ...sidebarChatRowHandlers,
  ...sidebarChatPictureHandlers,
  ...sidebarUnreadHandlers,
  ...usageHandlers,
  ...agentHandlers,
  ...a2aHandlers,
  ...signedRequestsHandlers,
  ...agentsHandlers,
  ...agentTagsHandlers,
  ...apiKeysHandlers,
  ...examplePromptsHandlers,
  ...browserHandlers,
};

export async function handleGatewayRequest(
  opts: GatewayRequestOptions & { extraHandlers?: GatewayRequestHandlers },
): Promise<void> {
  const { client, isWebchatConnect, context } = opts;
  // A model failure's full reason, wherever it was kept as text, is answered to the owner alone.
  const respondRaw: typeof opts.respond = isOwnerVisibilityClient(client)
    ? opts.respond
    : (...answer) => opts.respond(...shortenOwnerFailureIn(answer));
  const auditRevealRefusalIfNeeded = async (code: string): Promise<void> => {
    if (opts.req.method !== "backup.export.revealCode") {
      return;
    }
    const rawItemId =
      opts.req.params && typeof opts.req.params === "object"
        ? (opts.req.params as Record<string, unknown>).itemId
        : undefined;
    try {
      const { recordBackupCodeRevealRefusal } = await import("../backup/reveal-audit.js");
      await recordBackupCodeRevealRefusal({ client, code, rawItemId });
    } catch {
      // Never let an audit write failure alter the refusal or throw out of dispatch.
    }
  };
  // Software authenticated with an exchanged platform token (`gateway/platform-caller.ts`): re-check every
  // method frame at its tier, refusing Manage (admin, approvals, pairing) and unclassified methods before the
  // registered checker is ever called.
  const platformCaller = client?.internal?.platformCaller;
  if (platformCaller) {
    const callerCheck = await platformCaller.checkMethod(opts.req.method);
    if (!callerCheck.ok) {
      await auditRevealRefusalIfNeeded(callerCheck.error.code);
      respondRaw(false, undefined, callerCheck.error);
      return;
    }
  }
  const authError = authorizeGatewayMethod(opts.req.method, client);
  if (authError) {
    await auditRevealRefusalIfNeeded(authError.code);
    respondRaw(false, undefined, authError);
    return;
  }
  // What an Arc app may not send to a method it may call, by parameter, asked once here so that no handler carries
  // its own app check (`apps/permissions/`). Each method keeps the answer it gave: a payload or a request error.
  const appRefusal = appParamsRefusal(opts.req.method, opts.req.params, client);
  if (appRefusal) {
    await auditRevealRefusalIfNeeded(appRefusal.error?.code ?? "APP_PARAMS_REFUSED");
    respondRaw(false, appRefusal.payload, appRefusal.error);
    return;
  }
  // Parameter gate for software platform callers (`gateway/platform-caller.ts`): applies APP_STAMPED_PARAMS and
  // APP_REFUSED_PARAMS, refuses non-user chat.appendMessage roles, and refuses outbound delivery/target params.
  const platformCallerParamRefusal = platformCallerParamsRefusal(opts.req.method, opts.req.params, client);
  if (platformCallerParamRefusal) {
    await auditRevealRefusalIfNeeded(platformCallerParamRefusal.error?.code ?? "INVALID_REQUEST");
    respondRaw(false, platformCallerParamRefusal.payload, platformCallerParamRefusal.error);
    return;
  }
  // Read-tier session isolation for software platform callers (D-1126): own conversations only on every READ path.
  const platformCallerReadError = platformCallerReadRefusal(opts.req.method, opts.req.params, client);
  if (platformCallerReadError) {
    await auditRevealRefusalIfNeeded(platformCallerReadError.code);
    respondRaw(false, undefined, platformCallerReadError);
    return;
  }
  // Project scope: an app reaches its own project only, and a read that would cover every project is pinned to it,
  // so from here on the request is the one with the project put in (`apps/permissions/project-fence.ts`).
  const call = { project: opts.req.project };
  // The run table is the gateway's own, so the lookup that places a run is built per call (`apps/permissions/`).
  const appLookup = {
    ...appProjectLookup,
    sessionOfRun: (runId: string) => context.chatAbortControllers.get(runId)?.sessionKey,
  };
  const appScope = appProjectScope(opts.req.method, opts.req.params, client, appLookup, call);
  if (!appScope.ok) {
    await auditRevealRefusalIfNeeded(appScope.error.code);
    respondRaw(false, undefined, appScope.error);
    return;
  }
  // The call held, the connection's current project follows it (events follow that), and a method that returns the
  // rows of a team or an arc is answered with the call's project's rows only (`app-result-filters.ts`).
  const appMark = appConnectionOf(client);
  // The project the fence held the call to: the one the call named, or the host's stamp, or the connection's last.
  const callProject = appMark
    ? (appScope.project ?? appCallProject(appMark, call, { siteWide: appScope.siteWide === true }))
    : undefined;
  if (appMark && callProject) {
    appMark.currentProjectId = callProject;
  }
  const declared = appMark ? projectScopeOf(opts.req.method) : undefined;
  const rowsFilter = declared?.scope === "project" ? declared.rows : undefined;
  const respond =
    rowsFilter && callProject && !appScope.siteWide
      ? filteringRespond(rowsFilter, respondRaw, callProject, appProjectLookup)
      : respondRaw;
  const req = appScope.params ? { ...opts.req, params: appScope.params } : opts.req;
  if (CONTROL_PLANE_WRITE_METHODS.has(req.method)) {
    const budget = consumeControlPlaneWriteBudget({ client });
    if (!budget.allowed) {
      const actor = resolveControlPlaneActor(client);
      context.logGateway.warn(
        `control-plane write rate-limited method=${req.method} ${formatControlPlaneActor(actor)} retryAfterMs=${budget.retryAfterMs} key=${budget.key}`,
      );
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          `rate limit exceeded for ${req.method}; retry after ${Math.ceil(budget.retryAfterMs / 1000)}s`,
          {
            retryable: true,
            retryAfterMs: budget.retryAfterMs,
            details: {
              method: req.method,
              limit: `${CONTROL_PLANE_WRITE_RATE_LIMIT.maxRequests} per ${
                CONTROL_PLANE_WRITE_RATE_LIMIT.windowMs / 1000
              }s`,
            },
          },
        ),
      );
      return;
    }
  }
  const handler = UNSHADOWABLE_CORE_METHODS.has(req.method)
    ? coreGatewayHandlers[req.method]
    : (opts.extraHandlers?.[req.method] ?? coreGatewayHandlers[req.method]);
  if (!handler) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown method: ${req.method}`));
    return;
  }
  const requestParams = (req.params ?? {}) as Record<string, unknown>;
  if (
    rejectReservedEngramGatewayMutation({
      method: req.method,
      requestParams,
      loadConfig,
      respond,
    })
  ) {
    return;
  }
  if (
    rejectUnregisteredPluginChatAppend({
      method: req.method,
      requestParams,
      loadConfig,
      respond,
    })
  ) {
    return;
  }
  let requestAccepted = false;
  let deferredInitialFailure: Promise<void> | undefined;
  const createDurableChatFailureResponse = (
    payload: unknown,
    error: Parameters<typeof respond>[2],
    meta: Parameters<typeof respond>[3],
  ): Promise<void> | undefined => {
    if (!error || (req.method !== "agent" && req.method !== "chat.send") || !isChatUiClient(client?.connect?.client)) {
      return undefined;
    }
    const refusalDetails =
      error.details && typeof error.details === "object" && !Array.isArray(error.details)
        ? (error.details as Record<string, unknown>)
        : undefined;
    // The inline-turn guard already queued its dedicated passive warning. Never
    // route the rejected user text through generic failure persistence.
    if (refusalDetails?.inlineUserTurnRejected === true) {
      return undefined;
    }
    // NOR A MESSAGE REFUSED AT A HOSTED CHAT'S DOOR. Persisting it left a
    // person's row in a chat another instance writes in, answered by nobody:
    // the next turn there read it as a run that had died ("Response
    // interrupted", with nothing having restarted), and the agent took it for
    // the OTHER instance's words and answered them to it. A person writes to
    // their agent in that chat through `chat.appendMessage`, which is answered;
    // what is refused here is given back to the composer, unwritten.
    if (refusalDetails?.reason === "no_return_channel") {
      return undefined;
    }
    // Nor one refused because the chat's stored settings are damaged: a record of it would need a row of its own there.
    // Nor one whose chat could not be read: it goes back to the composer, to be sent again.
    if (refusalDetails?.reason === CHAT_SETTINGS_DAMAGED_REASON || refusalDetails?.reason === CHAT_NOT_READ_REASON) {
      return undefined;
    }
    // Nor a press its card refused: the card says why, and a row of it would read to the agent as the answer.
    if (requestParams.uiResponse !== undefined && typeof refusalDetails?.uiId === "string") {
      return undefined;
    }
    // Nor one refused for what was picked with it: it goes back to the composer with the reason
    // (`sessions/picked-model-refused.ts`).
    if (isUnkeptPickRefusal(refusalDetails?.reason)) {
      return undefined;
    }
    const sessionKey = requestParams.sessionKey;
    const message = requestParams.message;
    const idempotencyKey = requestParams.idempotencyKey;
    const rawError = error.message;
    if (typeof message === "string" && getInlineUserTurnRejection(message)) {
      return undefined;
    }
    if (
      typeof sessionKey !== "string" ||
      typeof message !== "string" ||
      typeof idempotencyKey !== "string" ||
      idempotencyKey.length === 0 ||
      typeof rawError !== "string" ||
      rawError.trim().length === 0
    ) {
      return undefined;
    }
    return (async () => {
      let persisted = false;
      try {
        const result = await persistChatRequestFailureInSessionLane({
          sessionKey,
          message: buildChatRequestFailureMessage(message, requestParams.attachments),
          idempotencyKey,
          clientMessageId: idempotencyKey,
          provenance: { kind: "external_user", sourceChannel: "webchat" },
          rawError,
          ...(isChatStartRefused(refusalDetails) ? { startRefused: true as const } : {}),
        });
        persisted = result.ok;
        if (!result.ok) {
          context.logGateway.warn(`chat request rejection persistence failed: ${result.error ?? "unknown error"}`);
        }
      } catch (persistError) {
        context.logGateway.warn(
          `chat request rejection persistence failed: ${
            persistError instanceof Error ? persistError.message : String(persistError)
          }`,
        );
      }
      const existingDetails =
        error.details && typeof error.details === "object" && !Array.isArray(error.details)
          ? (error.details as Record<string, unknown>)
          : {};
      respond(
        false,
        payload,
        {
          ...error,
          details: { ...existingDetails, chatFailurePersisted: persisted },
        },
        meta,
      );
    })();
  };
  const respondWithDurableChatFailure: typeof respond = (ok, payload, error, meta) => {
    if (ok) {
      requestAccepted = true;
      respond(ok, payload, error, meta);
      return;
    }
    if (!requestAccepted) {
      const durableFailure = createDurableChatFailureResponse(payload, error, meta);
      if (durableFailure) {
        deferredInitialFailure = durableFailure;
        return;
      }
    }
    respond(ok, payload, error, meta);
  };
  const invokeHandler = () =>
    handler({
      req,
      params: requestParams,
      client,
      isWebchatConnect,
      respond: respondWithDurableChatFailure,
      context,
    });
  // All handlers run inside a request scope so that plugin runtime
  // subagent methods (e.g. context engine tools spawning sub-agents
  // during tool execution) can dispatch back into the runtime.
  try {
    await withPluginRuntimeGatewayRequestScope({ context, client, isWebchatConnect }, invokeHandler);
  } catch (handlerError) {
    if (deferredInitialFailure) {
      await deferredInitialFailure;
      return;
    }
    const damagedRowRefusal = requestAccepted ? undefined : damagedRowErrorRefusal(handlerError);
    if (damagedRowRefusal) {
      respond(false, undefined, damagedRowRefusal);
      return;
    }
    if (!requestAccepted) {
      const message = handlerError instanceof Error ? handlerError.message : String(handlerError);
      const durableFailure = createDurableChatFailureResponse(
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, message),
        undefined,
      );
      if (durableFailure) {
        await durableFailure;
        return;
      }
    }
    throw handlerError;
  }
  if (deferredInitialFailure) {
    await deferredInitialFailure;
  }
}
