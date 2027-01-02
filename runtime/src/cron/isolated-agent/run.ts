import { isHarnessSessionRow } from "../../acp/runtime/session-meta.js";
import { type AbortReason, isStopAbortReason } from "../../agents/abort-reason.js";
import {
  isRegisteredAgentId,
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../../agents/agent-scope.js";
import { agentNamedAccountOfRow } from "../../agents/auth-profiles/agent-named-account.js";
import { dropAgentNamedAccount } from "../../agents/auth-profiles/drop-agent-named-account.js";
import {
  isCredentialExtensionNotConfirmedInstalled,
  mayCredentialExtensionServe,
  pinnedAccountMissingExtension,
} from "../../agents/auth-profiles/extension-ready.js";
import { parsePinnedModelOverride, resolvePayerAffinityProfiles } from "../../agents/auth-profiles/payer-affinity.js";
import { pickedAccountOffAlone } from "../../agents/auth-profiles/picked-account-hold.js";
import { sessionAccountSource } from "../../agents/auth-profiles/place-session-account.js";
import { resolveProviderScopedAuthProfile } from "../../agents/auth-profiles/provider-scope.js";
import { resolveSessionAuthProfileOverride } from "../../agents/auth-profiles/session-override.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { resolveBootstrapWarningSignaturesSeen } from "../../agents/bootstrap-budget.js";
import { cliSessionIsMarked, getCliSessionId, setCliSessionId } from "../../agents/cli-session.js";
import { runCliTurnWithLifecycle } from "../../agents/cli-turn-lifecycle.js";
import { resolveContextTokensForModel } from "../../agents/context.js";
import { resolveCronStyleNow } from "../../agents/current-time.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";
import { isFailoverError } from "../../agents/failover-error.js";
import { fastModeOfAttempt, resolveFastModeState } from "../../agents/fast-mode.js";
import {
  arcRefusalOf,
  assertAgentMayRunOnArc,
  readOnlyHarnessArcCheckAsync,
} from "../../agents/harness-permissions/index.js";
import { resolveNestedAgentLane } from "../../agents/lanes.js";
import { pinnedChoiceNeedsSignIn } from "../../agents/model-auth.js";
import { loadModelCatalog } from "../../agents/model-catalog.js";
import { cliBackendRefusalNote } from "../../agents/model-fallback-cli-pools.js";
import {
  createModelFallbackCompactionController,
  withFallbackCompactions,
  estimateModelFallbackPendingInputTokens,
  resolveModelFallbackInitialInputTokens,
} from "../../agents/model-fallback-compaction.js";
import {
  formatTerminalModelFailureForUser,
  isModelFallbackFailureError,
  resolveCooldownWaitResetAt,
  serializeTerminalModelFailure,
} from "../../agents/model-fallback-failure.js";
import {
  combineModelFallbackAbortSignals,
  resolveSessionActiveModelCandidate,
  runWithModelFallback,
} from "../../agents/model-fallback.js";
import {
  buildModelAliasIndex,
  isCliProvider,
  normalizeModelSelection,
  resolveConfiguredModelRef,
  resolveModelRefFromString,
} from "../../agents/model-selection.js";
import { didAgentRunAnswerSuccessfully } from "../../agents/pi-embedded-helpers.js";
import { compactEmbeddedPiSession } from "../../agents/pi-embedded-runner/compact.js";
import { isEmbeddedPiRunActive } from "../../agents/pi-embedded-runner/runs.js";
import { runEmbeddedPiAgent } from "../../agents/pi-embedded.js";
import { isImportedAgentId } from "../../agents/policy/imported-agents.js";
import { operatorTimeZoneForTurn } from "../../agents/prompt/operator-section.js";
import { waitForProviderList } from "../../agents/providers/discovery-cache.js";
import {
  notePayingTurnPool,
  resolveActivePoolForContext,
  sessionRowPoolInput,
  sessionRowRoutingPoolInput,
} from "../../agents/routing/active-pool.js";
import { sessionRowAccountInput } from "../../agents/routing/chat-context.js";
import { logJobIgnoresSubagentsModel, logModelRouteDecision } from "../../agents/routing/decision-log.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../../agents/routing/pool-fence-seen.js";
import { resolvePoolAllowedHarnessesPolicy, UNREADABLE_ACCOUNT_POOL_ID } from "../../agents/routing/pools-store.js";
import {
  isNamedAccountPinSource,
  isProfileIdForProvider,
  namedUserAccountPinOf,
  removedDirectAccountRecordIfSingleStore,
  removedDirectSessionPin,
} from "../../agents/routing/removed-account-refusal.js";
import { wasRemovedInArc } from "../../agents/routing/removed-accounts.js";
import { routeAccounts } from "../../agents/routing/route-accounts.js";
import { recommendedModelAfterRefusal } from "../../agents/routing/router.js";
import { holdRunOperatorText, RUN_OPERATOR_WORDS_WHERE } from "../../agents/run-operator-text.js";
import { sessionSandboxedOrUnknown } from "../../agents/sandbox/runtime-status.js";
import { countActiveDescendantRunsSince, listDescendantRunsForRequester } from "../../agents/subagent-registry.js";
import { resolveAttemptThinking } from "../../agents/thinking-resolution.js";
import { resolveAgentTimeoutMs } from "../../agents/timeout.js";
import { withSessionPassOnMark } from "../../agents/tools/policy/inside-session.js";
import { holdRunTurnOrigin } from "../../agents/turn-origin.js";
import {
  deriveLastCallOutputTokens,
  deriveSessionTotalTokens,
  deriveSessionTokenUsageSnapshot,
  hasNonzeroUsage,
} from "../../agents/usage.js";
import { ensureAgentWorkspace } from "../../agents/workspace.js";
import { resolveStoredModelOverride } from "../../auto-reply/reply/model-selection.js";
import { normalizeVerboseLevel } from "../../auto-reply/thinking.js";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import { POOL_HARNESS_NOT_ALLOWED_FIX, poolHarnessNotAllowed } from "../../canon/harnesses/pool-not-allowed.js";
import type { CliDeps } from "../../cli/outbound-send-deps.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  resolveSessionTranscriptPath,
  setSessionRuntimeModel,
  upsertSessionStoreEntry,
  type SessionEntry,
} from "../../config/sessions.js";
import { fellOver } from "../../config/sessions/account-move.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { FALLBACK_AGENT_ID } from "../../gateway/http-utils.js";
import {
  clearAgentRunContext,
  deferAgentTerminalError,
  emitAgentEvent,
  getAgentRunContext,
  registerAgentRunContext,
} from "../../infra/agent-events.js";
import { logInfo, logWarn } from "../../logger.js";
import {
  CANCELLED_TURN_MESSAGE,
  CommandLaneWithdrawnError,
  isCommandLaneCancelled,
} from "../../process/command-queue.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { isValidAgentId, normalizeAgentId } from "../../routing/session-key.js";
import {
  buildSafeExternalPrompt,
  detectSuspiciousPatterns,
  mapHookExternalContentSource,
  isExternalHookSession,
  resolveHookExternalContentSource,
} from "../../security/external-content.js";
import { readDamagedChat } from "../../sessions/damaged-chat.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { readModelInitiatedBy } from "../../sessions/model-initiated-by.js";
import { normalizeSessionKey, parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { turnUseContext } from "../../sessions/turn-use-context.js";
import { estimateUsageCost, resolveModelCostConfig } from "../../utils/usage-format.js";
import { refusedByArcCheck } from "../arc-refusal.js";
import { effectiveCronJobOrigin, isCronTargetOwner } from "../creator-owner.js";
import { resolveCronDeliveryPlan } from "../delivery.js";
import { scheduledJobsOfRun } from "../scheduled-lineage.js";
import type { CronJob, CronRunDeliveryOutcome, CronRunOutcome, CronRunTelemetry } from "../types.js";
import { operatorWordsOfJob } from "../written-by.js";
import {
  type IsolatedDeliveryContract,
  dispatchCronDelivery,
  matchesMessagingToolDeliveryTarget,
  resolveCronDeliverWhenQuiet,
  resolveCronDeliveryBestEffort,
} from "./delivery-dispatch.js";
import { resolveDeliveryTarget } from "./delivery-target.js";
import { type CronRunElevation, resolveCronRunElevation } from "./elevation.js";
import {
  CRON_TASK_FAILURE_PREFIX,
  buildCronJobLabel,
  buildQuietCronDeliveryText,
  isSentryOnlyResponse,
  resolveDeclaredCronTaskFailure,
  resolveCronPayloadOutcome,
  resolveSentryAckMaxChars,
} from "./helpers.js";
import { cronFallbacks, cronRoutingContext, resolveCronModelSelection } from "./model-selection.js";
import { keptAccountNamedByPerson, personNamedAuthFor } from "./person-named-account.js";
import { buildCronAgentDefaultsConfig } from "./run-config.js";
import { recordCronRunGeneration } from "./run-generation.js";
import { fileCronRunSessionsInJobProject, fileHookSessionInProject } from "./run-project.js";
import { resolveCronAgentSessionKey } from "./session-key.js";
import { resolveCronSession } from "./session.js";
import { resolveCronSkillsSnapshot } from "./skills-snapshot.js";
import { isLikelyInterimCronMessage } from "./subagent-followup.js";

const activeCronSessionRuns = new Map<string, number>();

function resolveNonNegativeNumber(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Was this run stopped on purpose (superseded by an operator message, Stop,
 * `/stop`, or a manager stop) rather than by a timeout or fault?
 */
function isDeliberatelyStoppedRun(result: { meta?: { aborted?: boolean; abortReason?: AbortReason } }): boolean {
  if (result.meta?.aborted !== true) {
    return false;
  }
  const reason = result.meta.abortReason;
  return reason === "superseded" || (reason !== undefined && isStopAbortReason(reason));
}

/**
 * A run withdrawn from its lane because the job timed out or was stopped while
 * it waited never started, and no other model can start it either. As an
 * AbortError, and one whose words read as no timeout, model fallback rethrows
 * it at once instead of walking it down the chain as a model failure.
 */
function stopFallbackOnWithdrawal(err: unknown): never {
  if (err instanceof CommandLaneWithdrawnError) {
    const abortErr = new Error("Scheduled run withdrawn before it started");
    abortErr.name = "AbortError";
    throw abortErr;
  }
  throw err;
}

export type RunCronAgentTurnResult = {
  /** Last non-empty agent text output (not truncated). */
  outputText?: string;
  /**
   * The job named no owner and the operator was assumed for this run: the
   * createdBy stamp the cron service writes onto its stored job, so every
   * later run reads the owner instead of assuming it (ruling 2026-09-11).
   */
  ownerAssumed?: { provider: string; senderId: string };
  /**
   * `true` when the isolated runner already handled the run's user-visible
   * delivery outcome. Cron-owned callers use this for cron delivery or
   * explicit suppression; shared callers may also use it for a matching
   * message-tool send that already reached the target.
   */
  delivered?: boolean;
  /**
   * `true` when cron attempted announce/direct delivery for this run.
   * This is tracked separately from `delivered` because some announce paths
   * cannot guarantee a final delivery ack synchronously.
   */
  deliveryAttempted?: boolean;
} & CronRunOutcome &
  CronRunTelemetry;

type ResolvedCronDeliveryTarget = Awaited<ReturnType<typeof resolveDeliveryTarget>>;

function resolveCronToolPolicy(params: {
  deliveryRequested: boolean;
  resolvedDelivery: ResolvedCronDeliveryTarget;
  deliveryContract: IsolatedDeliveryContract;
}) {
  return {
    // Only enforce an explicit message target when the cron delivery target
    // was successfully resolved. When resolution fails the agent should not
    // be blocked by a target it cannot satisfy (#27898).
    requireExplicitMessageTarget: params.deliveryRequested && params.resolvedDelivery.ok,
    // Cron-owned runs always route user-facing delivery through the runner
    // itself. Shared callers keep the previous behavior so non-cron paths do
    // not silently lose the message tool when no explicit delivery is active.
    disableMessageTool: params.deliveryContract === "cron-owned" ? true : params.deliveryRequested,
  };
}

/** Did the job itself name where its output goes? "last" is not a name. */
function cronDeliveryNamesATarget(plan: { channel?: string; to?: string }): boolean {
  if (typeof plan.to === "string" && plan.to.trim()) {
    return true;
  }
  const channel = typeof plan.channel === "string" ? plan.channel.trim() : "";
  return Boolean(channel) && channel !== "last";
}

async function resolveCronDeliveryContext(params: {
  cfg: PlayerOneConfig;
  job: CronJob;
  agentId: string;
  deliveryContract: IsolatedDeliveryContract;
}) {
  const deliveryPlan = resolveCronDeliveryPlan(params.job);
  if (!deliveryPlan.requested) {
    const resolvedDelivery = {
      ok: false as const,
      channel: undefined,
      to: undefined,
      accountId: undefined,
      threadId: undefined,
      mode: "implicit" as const,
      error: new Error("cron delivery not requested"),
    };
    return {
      deliveryPlan,
      deliveryRequested: false,
      resolvedDelivery,
      toolPolicy: resolveCronToolPolicy({
        deliveryRequested: false,
        resolvedDelivery,
        deliveryContract: params.deliveryContract,
      }),
    };
  }
  const resolvedDelivery = await resolveDeliveryTarget(params.cfg, params.agentId, {
    channel: deliveryPlan.channel ?? "last",
    to: deliveryPlan.to,
    accountId: deliveryPlan.accountId,
    sessionKey: params.job.sessionKey,
    // A task that named neither a channel nor a recipient may deliver only
    // where it is bound. Borrowing the agent's most recent conversation puts
    // a private answer in front of whoever happens to be in it (#532).
    implicitTargetScope: cronDeliveryNamesATarget(deliveryPlan) ? "any-recent-conversation" : "bound-session",
  });
  return {
    deliveryPlan,
    deliveryRequested: deliveryPlan.requested,
    resolvedDelivery,
    toolPolicy: resolveCronToolPolicy({
      deliveryRequested: deliveryPlan.requested,
      resolvedDelivery,
      deliveryContract: params.deliveryContract,
    }),
  };
}

function appendCronDeliveryInstruction(params: { commandBody: string; deliveryRequested: boolean }) {
  if (!params.deliveryRequested) {
    return params.commandBody;
  }
  return `${params.commandBody}\n\nReturn your summary as plain text; it will be delivered automatically. If the task explicitly calls for messaging a specific external recipient, note who/where it should go instead of sending it yourself.`.trim();
}

export async function runCronIsolatedAgentTurn(params: {
  cfg: PlayerOneConfig;
  deps: CliDeps;
  job: CronJob;
  message: string;
  abortSignal?: AbortSignal;
  signal?: AbortSignal;
  sessionKey: string;
  agentId?: string;
  lane?: string;
  deliveryContract?: IsolatedDeliveryContract;
  /** Where the run's message came from: a webhook's run says so; a scheduled job's is its creator's, else `cron`. */
  messageOrigin?: Extract<MessageOrigin, "hook" | "cron">;
  /** Producer-stamped webhook endpoint ID (`whk_...`) or `hooks.mappings` ID for a hook run (T-1210). */
  hookSourceId?: string;
  /** The hook was called at the Gmail hook's own address (`server-http.ts`). Never read from HTTP request bodies. */
  atGmailHook?: true;
  /** Producer-configured Project ID for a hook run (`webhook_endpoints.target.projectId` or `hooks.mappings[].projectId`). Never read from HTTP request bodies (T-1211). */
  projectId?: string;
  /** Optional non-user provenance override (defaults to `internal_system` for cron or hook runs). */
  inputProvenance?: InputProvenance;
  /**
   * Called once, the first time the run may have changed something: a tool call that does not only read
   * (`canon/tool-call-only-reads.ts`), or a command-line backend's run, whose tools are not seen here.
   */
  onActed?: () => void;
}): Promise<RunCronAgentTurnResult> {
  const abortSignal = params.abortSignal ?? params.signal;
  let actedReported = false;
  const reportActed = () => {
    if (actedReported) {
      return;
    }
    actedReported = true;
    try {
      params.onActed?.();
    } catch {
      // The mark is best effort: the run goes on.
    }
  };
  const isAborted = () => abortSignal?.aborted === true;
  const abortReason = () => {
    const reason = abortSignal?.reason;
    return typeof reason === "string" && reason.trim() ? reason.trim() : "cron: job execution timed out";
  };
  const isFastTestEnv = process.env.PLAYER_ONE_TEST_FAST === "1";
  const deliveryContract = params.deliveryContract ?? "cron-owned";
  const defaultAgentId = resolveDefaultAgentId(params.cfg);
  const requestedAgentId =
    typeof params.job.agentId === "string" && params.job.agentId.trim()
      ? params.job.agentId
      : typeof params.agentId === "string" && params.agentId.trim()
        ? params.agentId
        : undefined;
  if (requestedAgentId && !isValidAgentId(requestedAgentId)) {
    return { status: "error", error: `cron isolated run invalid agent id "${requestedAgentId}"` };
  }
  const normalizedRequested = requestedAgentId ? normalizeAgentId(requestedAgentId) : undefined;
  const agentConfigOverride = normalizedRequested ? resolveAgentConfig(params.cfg, normalizedRequested) : undefined;
  // Use the requested agentId even when there is no explicit agent config entry.
  // This ensures auth-profiles, workspace, and agentDir all resolve to the
  // correct per-agent paths (e.g. ~/.1p/agents/<agentId>/agent/).
  const agentId = normalizedRequested ?? defaultAgentId;
  if (isEngramAgentId(agentId)) {
    return { status: "error", error: "engram_coordinator_admission_required" };
  }
  if (agentId === FALLBACK_AGENT_ID || !isRegisteredAgentId(params.cfg, agentId)) {
    return { status: "error", error: `cron isolated run unknown agent id "${agentId}"` };
  }
  // Isolated cron resolves local workspace and model state and calls the local
  // runners directly, so it never passes through `isAuthorizedSessionAgent`
  // and needs the refusal stated here too. An imported agent executes on
  // another instance; running its schedule locally would be a different agent
  // doing the work under its name.
  if (isImportedAgentId(agentId)) {
    return {
      status: "error",
      error: `cron isolated run cannot run imported agent "${agentId}" locally`,
    };
  }
  const arcCheck = await readOnlyHarnessArcCheckAsync(agentId);
  if (!arcCheck.allowed) {
    return refusedByArcCheck(arcCheck);
  }
  const agentCfg = buildCronAgentDefaultsConfig({
    defaults: params.cfg.agents?.defaults,
    agentConfigOverride,
  });
  const cfgWithAgentDefaults: PlayerOneConfig = {
    ...params.cfg,
    agents: Object.assign({}, params.cfg.agents, { defaults: agentCfg }),
  };
  let catalog: Awaited<ReturnType<typeof loadModelCatalog>> | undefined;
  const loadCatalog = async () => {
    if (!catalog) {
      catalog = await loadModelCatalog({ config: cfgWithAgentDefaults });
    }
    return catalog;
  };

  const baseSessionKey = (params.sessionKey?.trim() || `cron:${params.job.id}`).trim();
  const agentSessionKey = resolveCronAgentSessionKey({ sessionKey: baseSessionKey, agentId });
  const payloadHookExternalContentSource =
    params.job.payload.kind === "agentTurn" ? params.job.payload.externalContentSource : undefined;
  const hookExternalContentSource =
    payloadHookExternalContentSource ?? resolveHookExternalContentSource(baseSessionKey);
  const isExternalHook = hookExternalContentSource !== undefined || isExternalHookSession(baseSessionKey);
  const isHookIngressSession = Boolean(
    parseAgentSessionKey(normalizeSessionKey(agentSessionKey))?.rest.startsWith("hook:"),
  );
  const isHookTurn =
    params.messageOrigin === "hook" ||
    params.inputProvenance?.origin === "hook" ||
    params.inputProvenance?.sourceChannel === "hook" ||
    isExternalHook ||
    isHookIngressSession;
  const effectiveMessageOrigin = isHookTurn
    ? "hook"
    : (params.messageOrigin ?? effectiveCronJobOrigin(params.job, params.cfg) ?? "cron");
  // Hook turns (any mapping, preset, or registry webhook), any cron job whose
  // effective origin is not positively "operator" (including explicit "cron" or
  // unstamped jobs with no maker), and any job created from a turn with owner
  // authority withheld (e.g. a waking harness notice) must never carry owner
  // authority. Scheduled cron jobs from the operator keep owner rights.
  const payloadOwnerAuthorityWithheld = params.job.payload.ownerAuthorityWithheld === true;
  const senderIsOwner = !isHookTurn && effectiveMessageOrigin === "operator" && !payloadOwnerAuthorityWithheld;

  const workspaceDirRaw = resolveAgentWorkspaceDir(params.cfg, agentId);
  const agentDir = resolveAgentDir(params.cfg, agentId);
  const workspace = await ensureAgentWorkspace({
    dir: workspaceDirRaw,
    ensureBootstrapFiles: !agentCfg?.skipBootstrap && !isFastTestEnv,
    agentId,
  });
  const workspaceDir = workspace.dir;

  // Resolve model - prefer hooks.gmail.model for Gmail hooks.
  const isGmailHook = hookExternalContentSource === "gmail";
  const normalizedHookSourceId =
    params.messageOrigin === "hook" && typeof params.hookSourceId === "string" && params.hookSourceId.trim()
      ? params.hookSourceId.trim()
      : undefined;
  const now = Date.now();
  const damagedChat = readDamagedChat(
    resolveStorePath(params.cfg.session?.store, { agentId }),
    normalizeSessionKey(agentSessionKey),
    { mainKey: params.cfg.session?.mainKey },
  );
  if (damagedChat) {
    return {
      status: "error",
      error: `The settings of the chat this job runs in are damaged, so it didn't run. ${
        damagedChat.replaceable
          ? "Give the job another chat to carry on."
          : "Open that chat in Arc and reset it to carry on."
      }`,
    };
  }
  const cronSession = resolveCronSession({
    cfg: params.cfg,
    sessionKey: agentSessionKey,
    agentId,
    nowMs: now,
    // Isolated cron runs must not carry prior turn context across executions.
    forceNew: params.job.sessionTarget === "isolated",
    ...(params.messageOrigin === "hook"
      ? { messageOrigin: "hook" as const, hookSourceId: normalizedHookSourceId }
      : {}),
  });
  const runSessionId = cronSession.sessionEntry.sessionId;
  const runSessionKey = baseSessionKey.startsWith("cron:") ? `${agentSessionKey}:run:${runSessionId}` : agentSessionKey;
  // Each row as this run last read or wrote it, so a save writes only what the run changed since.
  const savedRows = new Map<string, SessionEntry>();
  if (cronSession.storedEntry) {
    savedRows.set(agentSessionKey, cronSession.storedEntry);
  }
  const persistSessionEntry = async () => {
    if (isFastTestEnv) {
      return;
    }
    // Point-write each key instead of a whole-store read-modify-write: the old
    // updateSessionStore() parsed every session row just to set one or two
    // entries and rewrote the entire map back (a latent data-loss footgun on a
    // store mutated concurrently by other turns). Both keys carry the same entry.
    //
    // A job may run inside a live chat, whose row changes while it runs: a person
    // picks a model or an account, the agent loads a tool. `changesSince` keeps
    // all of that; `preserveLoadState` covers the first write of a row.
    for (const sessionKey of new Set([agentSessionKey, runSessionKey])) {
      const changesSince = savedRows.get(sessionKey);
      const entry = cronSession.sessionEntry;
      await upsertSessionStoreEntry({
        storePath: cronSession.storePath,
        sessionKey,
        entry,
        preserveLoadState: true,
        ...(changesSince ? { changesSince } : {}),
      });
      savedRows.set(sessionKey, { ...entry });
    }
  };
  // A scheduled task or hook run that belongs to a Project does its work there.
  // Nothing wrote a session-to-Project row before this, so every cron/hook
  // session was catalogued in the Default Project (0.3.206 integration-5,
  // abnormality 3; T-1211). See run-project.ts.
  if (!isFastTestEnv) {
    if (params.messageOrigin === "hook") {
      fileHookSessionInProject({
        agentId,
        sessionKey: agentSessionKey,
        explicitProjectId: params.projectId,
        onError: (error) =>
          logWarn(
            `hook: could not file hook session in Project: agentId=${agentId} sessionKey=${agentSessionKey} error=${String(error)}`,
          ),
      });
    } else {
      fileCronRunSessionsInJobProject({
        jobId: params.job.id,
        sessionKeys: [agentSessionKey, runSessionKey],
        onError: (error) =>
          logWarn(
            `cron: could not file run session in the job's Project: jobId=${params.job.id} error=${String(error)}`,
          ),
      });
    }
  }
  const withRunSession = (
    result: Omit<RunCronAgentTurnResult, "sessionId" | "sessionKey">,
  ): RunCronAgentTurnResult => ({
    ...result,
    ...(cronElevation.ownerAssumed ? { ownerAssumed: cronElevation.ownerAssumed } : {}),
    sessionId: runSessionId,
    sessionKey: runSessionKey,
  });
  if (!cronSession.sessionEntry.label?.trim() && baseSessionKey.startsWith("cron:")) {
    const labelSuffix =
      typeof params.job.name === "string" && params.job.name.trim() ? params.job.name.trim() : params.job.id;
    cronSession.sessionEntry.label = `Cron: ${labelSuffix}`;
  }

  const sessionProjectId = readSessionProjectId(agentSessionKey);
  // A job in a chat pays as the chat does: an account no person named there gives way when only a person may pick it.
  // The chat's pool says whether another can take the place of one a move to the default brought.
  if (agentNamedAccountOfRow(cronSession.sessionEntry)) {
    const chatPool = resolveActivePoolForContext({
      ...sessionRowPoolInput(cronSession.sessionEntry),
      agentId,
      ...(sessionProjectId ? { projectId: sessionProjectId } : {}),
    });
    dropAgentNamedAccount(cronSession.sessionEntry, ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }), {
      cfg: cfgWithAgentDefaults,
      poolId: chatPool.poolId,
      turnContext: turnUseContext(
        withSessionPassOnMark({ origin: effectiveMessageOrigin, passedOn: false }, agentSessionKey),
        { trigger: "cron" },
      ),
    });
  }
  // What this fire is, for the router: its agent, its session and the cron
  // scope, so its agent's own models and a rule for scheduled jobs decide its
  // first model and its fallbacks alike (Frank, 2026-11-16).
  const routingContext = cronRoutingContext({
    agentId,
    sessionKey: agentSessionKey,
    fromScheduler: params.messageOrigin !== "hook",
    ...sessionRowRoutingPoolInput(cronSession.sessionEntry),
    // Of the chat's account, only what comes before one the default names for a job: a pick, or where the chat fell over.
    ...(sessionAccountSource(cronSession.sessionEntry) === "user" || fellOver(cronSession.sessionEntry)
      ? sessionRowAccountInput(cronSession.sessionEntry)
      : {}),
    ...(sessionProjectId ? { projectId: sessionProjectId } : {}),
  });
  const jobRunsInChat = params.job.sessionTarget === "current" || params.job.sessionTarget.startsWith("session:");
  const chatRow = cronSession.sessionEntry; // Its model moves as the chat's own next message would move it.
  if (jobRunsInChat && (chatRow.modelInitiatedBy === "auto" || chatRow.modelPromotedFrom !== undefined)) {
    resolveStoredModelOverride({ sessionEntry: chatRow, sessionKey: agentSessionKey, cfg: params.cfg });
  }
  const resolvedModelSelection = await resolveCronModelSelection({
    cfg: params.cfg,
    cfgWithAgentDefaults,
    sessionEntry: cronSession.sessionEntry,
    routingContext,
    payload: params.job.payload,
    isGmailHook,
    atGmailHook: params.atGmailHook === true,
    runsInChat: jobRunsInChat,
  });
  if (!resolvedModelSelection.ok) {
    return { status: "error", error: resolvedModelSelection.error };
  }
  let effectiveTurnPoolId: string | undefined;
  let poolStoreUnreadable = false;
  if (resolvedModelSelection.route) {
    effectiveTurnPoolId = resolvedModelSelection.route.poolId;
    poolStoreUnreadable = Boolean(resolvedModelSelection.route.poolStoreUnavailableFenced);
  } else {
    const resolved = resolveActivePoolForContext({
      ...sessionRowPoolInput(cronSession.sessionEntry),
      agentId,
      ...(sessionProjectId ? { projectId: sessionProjectId } : {}),
    });
    if (resolved.pool) {
      const policy = resolvePoolAllowedHarnessesPolicy(resolved.pool);
      if (policy.mode === "invalid") {
        return {
          status: "error",
          error: `Account pool "${resolved.pool.name}" has an invalid allowed harnesses setting. Update the pool's Allowed harnesses setting or choose another pool.`,
        };
      }
      if (policy.mode === "restricted" && !policy.harnesses.includes("arc")) {
        return {
          status: "error",
          error: `${poolHarnessNotAllowed(resolved.pool.name, "arc", policy.harnesses)} ${POOL_HARNESS_NOT_ALLOWED_FIX}`,
        };
      }
    }
    effectiveTurnPoolId = resolved.source === "default" && !resolved.pool ? undefined : resolved.poolId;
    poolStoreUnreadable = Boolean(resolved.storeUnavailableFenced);
  }
  let provider = resolvedModelSelection.provider;
  let model = resolvedModelSelection.model;
  if (poolStoreUnreadable) {
    const storeForPoolCheck = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    const chatUserAccountPin =
      resolvedModelSelection.decidedBy !== "job-pin" &&
      cronSession.sessionEntry.authProfileOverride?.trim() &&
      isNamedAccountPinSource(sessionAccountSource(cronSession.sessionEntry))
        ? cronSession.sessionEntry.authProfileOverride.trim()
        : undefined;
    const pickedProfileId =
      (resolvedModelSelection.decidedBy !== "route"
        ? resolvedModelSelection.profileId?.trim() || undefined
        : undefined) ?? chatUserAccountPin;
    const hasPick = resolvedModelSelection.decidedBy !== "route" || Boolean(chatUserAccountPin);
    if (
      hasPick &&
      pinnedChoiceNeedsSignIn({
        ...(resolvedModelSelection.decidedBy !== "route" ? { provider } : {}),
        ...(pickedProfileId ? { profileId: pickedProfileId } : {}),
        store: storeForPoolCheck,
        cfg: cfgWithAgentDefaults,
      })
    ) {
      return { status: "error", error: ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL };
    }
  }
  // A scheduled run about to pay: an older child chat's proven inherited pool
  // gets its mark, and an unproven one its one notice, before the run starts.
  notePayingTurnPool(cronSession.sessionEntry, { sessionKey: agentSessionKey });
  // One line for the model this fire starts on and what decided it
  // (agents/routing/decision-log.ts): the job's own pin, the pin of the chat
  // it was aimed at, or the route asked as this fire.
  logModelRouteDecision({
    path: "job",
    job: params.job.id,
    session: runSessionKey,
    agent: agentId,
    model: { provider, model },
    by: resolvedModelSelection.decidedBy,
    ...(resolvedModelSelection.decidedBy === "chat-pin"
      ? { pinBy: readModelInitiatedBy(cronSession.sessionEntry.modelInitiatedBy) ?? "you" }
      : {}),
    ...(resolvedModelSelection.route ? { route: resolvedModelSelection.route } : {}),
  });
  // `subagents.model` chose a job's model until 2026-11-16 when nothing on the
  // job or its session did; say once per job why its model may have changed.
  const subagentsModel =
    normalizeModelSelection(agentConfigOverride?.subagents?.model) ??
    normalizeModelSelection(params.cfg.agents?.defaults?.subagents?.model);
  if (subagentsModel && resolvedModelSelection.decidedBy === "route") {
    logJobIgnoresSubagentsModel({ job: params.job.id, agent: agentId, setting: subagentsModel });
  }

  // The thinking level, per attempt (agents/thinking-resolution.ts). Whoever
  // named a level for this run fills the explicit slot, and which tier that
  // was is `resolveCronModelSelection`'s answer now, beside the model -- the
  // two travel the same tiers. Below the explicit slot sit the chain entry's
  // level for the model being tried and then the defaults; the clamp comes
  // last and replaces the old xhigh-only downgrade.
  const explicitThink = resolvedModelSelection.effort;
  if (!explicitThink) {
    // Read below from the catalogue, which holds a live-list provider's models once its list is read; a reset follows.
    await waitForProviderList(provider);
  }
  const thinkingCatalog = explicitThink ? undefined : await loadCatalog();
  const thinkLevelFor = (attemptProvider: string, attemptModel: string, standIn = false) => {
    const resolved = resolveAttemptThinking({
      cfg: cfgWithAgentDefaults,
      provider: attemptProvider,
      model: attemptModel,
      catalog: thinkingCatalog,
      route: resolvedModelSelection.route,
      agentId,
      explicit: explicitThink,
      requestedModel: {
        provider: resolvedModelSelection.provider,
        model: resolvedModelSelection.model,
      },
      standIn,
      startsOnStandIn:
        resolvedModelSelection.decidedBy === "route" && resolvedModelSelection.route?.primaryStandsInFor !== undefined,
    });
    if (resolved.requested !== undefined) {
      logWarn(
        `[cron:${params.job.id}] Thinking level "${resolved.requested}" is not supported for ${attemptProvider}/${attemptModel}; running at "${resolved.level}".`,
      );
    }
    return resolved.level;
  };
  const thinkLevel = thinkLevelFor(provider, model);
  // Whether the job starts on a model the switch of the chat it runs in was not turned on for: one the job names itself,
  // or one standing in for the route's first. In a chat a coding harness runs, the switch is for none of Arc's models.
  const offTheChatsModel =
    isHarnessSessionRow(agentSessionKey, cronSession.sessionEntry) ||
    (jobRunsInChat && resolvedModelSelection.decidedBy === "job-pin") ||
    (resolvedModelSelection.decidedBy === "route" && resolvedModelSelection.route?.primaryStandsInFor !== undefined);

  const timeoutMs = resolveAgentTimeoutMs({
    cfg: cfgWithAgentDefaults,
    overrideSeconds: params.job.payload.kind === "agentTurn" ? params.job.payload.timeoutSeconds : undefined,
  });

  const agentPayload = params.job.payload.kind === "agentTurn" ? params.job.payload : null;
  const { deliveryRequested, resolvedDelivery, toolPolicy } = await resolveCronDeliveryContext({
    cfg: cfgWithAgentDefaults,
    job: params.job,
    agentId,
    deliveryContract,
  });

  // Elevation is a per-run decision, and a scheduled run resolves it from the
  // job's owner rather than not at all (the tenant report of 2026-09-07). The
  // decision is logged because it is otherwise invisible until a command is
  // refused, and an operator reading a refusal needs to know whether the run
  // ever had a decision to refuse.
  const cronElevation: CronRunElevation = isHookTurn
    ? { decision: "unresolved (hook turn)" }
    : resolveCronRunElevation({
        cfg: params.cfg,
        agentId,
        job: params.job,
        sessionElevatedLevel: cronSession.sessionEntry.elevatedLevel,
        agentElevatedDefault: agentCfg?.elevatedDefault,
      });
  logInfo(`[cron:${params.job.id}] elevation ${cronElevation.decision}`);
  if (cronElevation.ownerAssumed) {
    // The job carried no owner: the operator was assumed for this run. The
    // stamp travels back in the result (`ownerAssumed`) and the cron service
    // writes it onto ITS copy of the job and persists -- the job this runner
    // holds is a JSON copy (service/ops.ts), so a write here would be lost.
    logInfo(
      `[cron:${params.job.id}] owner assumed: the service stamps createdBy=${cronElevation.ownerAssumed.provider}/${cronElevation.ownerAssumed.senderId}`,
    );
  }

  // The run's clock is in the zone this agent may be told: the operator's for
  // their own agents, UTC for a sandboxed one (`operatorTimeZoneForTurn`).
  const { formattedTime, timeLine, timeZone } = resolveCronStyleNow(
    params.cfg,
    now,
    operatorTimeZoneForTurn({ agentId, sessionKey: agentSessionKey }),
  );
  const base =
    `[cron:${params.job.id} ${params.job.name}] (You are running as a scheduled task. ` +
    `To manage this job from inside the run -- count attempts for bounded retries, ` +
    `change your own cadence, or stop yourself when done -- load the cron-self-manage skill.) ` +
    params.message.trim();

  // SECURITY: Wrap external hook content with security boundaries to prevent prompt injection
  // unless explicitly allowed via a dangerous config override.
  const allowUnsafeExternalContent =
    agentPayload?.allowUnsafeExternalContent === true ||
    (isGmailHook && params.cfg.hooks?.gmail?.allowUnsafeExternalContent === true);
  const shouldWrapExternal = isExternalHook && !allowUnsafeExternalContent;
  let commandBody: string;

  if (isExternalHook) {
    // Log suspicious patterns for security monitoring
    const suspiciousPatterns = detectSuspiciousPatterns(params.message);
    if (suspiciousPatterns.length > 0) {
      logWarn(
        `[security] Suspicious patterns detected in external hook content ` +
          `(session=${baseSessionKey}, patterns=${suspiciousPatterns.length}): ${suspiciousPatterns.slice(0, 3).join(", ")}`,
      );
    }
  }

  if (shouldWrapExternal) {
    // Wrap external content with security boundaries
    const hookType = mapHookExternalContentSource(hookExternalContentSource ?? "webhook");
    const safeContent = buildSafeExternalPrompt({
      content: params.message,
      source: hookType,
      jobName: params.job.name,
      jobId: params.job.id,
      timestamp: `${formattedTime} (${timeZone})`,
    });

    commandBody = `${safeContent}\n\n${timeLine}`.trim();
  } else {
    // Internal/trusted source - use original format
    commandBody = `${base}\n${timeLine}`.trim();
  }
  commandBody = [
    commandBody,
    "Scheduled-task rule: do not defer shell-command completion to exec's interactive callback. Keep this run active until every command has finished, using a bounded process poll when needed, and return the final result through this scheduled run.",
    `Scheduled-task outcome rule: if any required outcome remains incomplete when you finish, begin the first line of your final response with "${CRON_TASK_FAILURE_PREFIX} " followed by a brief reason. Do not use this marker for an intermediate error that you fully recovered from.`,
  ].join("\n\n");
  // A chat delivery posts the final answer too (`service/chat-post.ts`), so the
  // run is told the same as one whose answer goes to a channel.
  commandBody = appendCronDeliveryInstruction({
    commandBody,
    deliveryRequested: deliveryRequested || params.job.delivery?.mode === "chat",
  });

  const existingSkillsSnapshot = cronSession.sessionEntry.skillsSnapshot;
  const skillsSnapshot = resolveCronSkillsSnapshot({
    workspaceDir,
    config: cfgWithAgentDefaults,
    agentId,
    existingSnapshot: existingSkillsSnapshot,
    isFastTestEnv,
  });
  if (!isFastTestEnv && skillsSnapshot !== existingSkillsSnapshot) {
    cronSession.sessionEntry = {
      ...cronSession.sessionEntry,
      updatedAt: Date.now(),
      skillsSnapshot,
    };
    await persistSessionEntry();
  }

  let activeCandidateForFallbackAdmission = resolveSessionActiveModelCandidate(cronSession.sessionEntry);

  // Persist the intended model and systemSent before the run so that
  // sessions_list reflects the cron override even if the run fails or is
  // still in progress (#21057).  Best-effort: a filesystem error here
  // must not prevent the actual agent run executing.
  cronSession.sessionEntry.modelProvider = provider;
  cronSession.sessionEntry.model = model;
  cronSession.sessionEntry.systemSent = true;
  try {
    await persistSessionEntry();
  } catch (err) {
    logWarn(`[cron:${params.job.id}] Failed to persist pre-run session entry: ${String(err)}`);
  }
  // The run's session is in the store now: name it in the catalogue before the
  // first turn, not at the model's first reply (#863).
  if (!isFastTestEnv) {
    recordCronRunGeneration({
      sessionKeys: [agentSessionKey, runSessionKey],
      agentId,
      sessionId: runSessionId,
      playerOneSessionVersion: cronSession.sessionEntry.playerOneSessionVersion,
      onError: (error) =>
        logWarn(`cron: run session not recorded in the catalogue: jobId=${params.job.id} error=${String(error)}`),
    });
  }

  // Resolve auth profile for the session, mirroring the inbound auto-reply path
  // (get-reply-run.ts). Without this, isolated cron sessions fall back to env-var
  // auth which may not match the configured auth-profiles, causing 401 errors.
  const cronPinnedProfileId =
    resolvedModelSelection.decidedBy !== "route" ? resolvedModelSelection.profileId?.trim() || undefined : undefined;
  const cronAuthStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
  const personNamedAccount = keptAccountNamedByPerson(resolvedModelSelection, cronAuthStore);
  const personNamedAuth = (
    candidate: { provider: string; model: string },
    allowedProfileIds: readonly string[] | undefined,
  ) =>
    personNamedAuthFor({
      selection: resolvedModelSelection,
      named: personNamedAccount,
      provider: candidate.provider,
      model: candidate.model,
      allowedProfileIds,
    });
  const cronSessionRemovedPin =
    resolvedModelSelection.decidedBy !== "job-pin"
      ? removedDirectSessionPin(cronSession.sessionEntry, (id) => Boolean(cronAuthStore.profiles[id]))
      : undefined;
  const cronPinnedRemoval = cronPinnedProfileId
    ? removedDirectAccountRecordIfSingleStore(cronPinnedProfileId, (id) => Boolean(cronAuthStore.profiles[id]))
    : undefined;
  // An account the job itself names, deleted in its router, stops nothing: only chats set to one stop.
  const jobAccountDeletedInRouter =
    resolvedModelSelection.decidedBy === "job-pin" &&
    cronPinnedRemoval !== undefined &&
    !wasRemovedInArc(cronPinnedRemoval);
  const hasRemovedDirectModelPin = Boolean(
    cronSessionRemovedPin ||
    (cronPinnedProfileId &&
      cronPinnedRemoval &&
      !jobAccountDeletedInRouter &&
      isProfileIdForProvider(cronPinnedProfileId, provider)),
  );
  const cronSessionMissingExtPin =
    !hasRemovedDirectModelPin && resolvedModelSelection.decidedBy !== "job-pin"
      ? pinnedAccountMissingExtension(cronSession.sessionEntry, cronAuthStore)
      : undefined;
  const hasMissingExtensionModelPin = Boolean(
    cronSessionMissingExtPin ||
    (!hasRemovedDirectModelPin &&
      cronPinnedProfileId &&
      cronAuthStore.profiles[cronPinnedProfileId] &&
      isProfileIdForProvider(cronPinnedProfileId, provider) &&
      !mayCredentialExtensionServe(cronAuthStore.profiles[cronPinnedProfileId])),
  );
  const effectiveCronRemovedPinProfileId = cronSessionRemovedPin?.profileId ?? cronPinnedProfileId;
  const effectiveCronMissingExtPinProfileId = cronSessionMissingExtPin?.profileId ?? cronPinnedProfileId;
  const sessionAccount = hasRemovedDirectModelPin
    ? effectiveCronRemovedPinProfileId
    : hasMissingExtensionModelPin
      ? effectiveCronMissingExtPinProfileId
      : await resolveSessionAuthProfileOverride({
          cfg: cfgWithAgentDefaults,
          provider,
          modelId: model,
          agentDir,
          sessionEntry: cronSession.sessionEntry,
          // The resolver only needs the one entry for `sessionKey`. No `storePath`: it
          // would write this run's whole copy of the row; the save below writes the
          // account alone, and not over one picked meanwhile.
          sessionStore: { [agentSessionKey]: cronSession.sessionEntry },
          sessionKey: agentSessionKey,
          ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
          ...(poolStoreUnreadable ? { poolStoreUnavailableFenced: true } : {}),
          ...(resolvedModelSelection.decidedBy === "route" && resolvedModelSelection.profileId
            ? { routeProfileId: resolvedModelSelection.profileId }
            : {}),
          ...(resolvedModelSelection.decidedBy === "job-pin" && cronPinnedProfileId ? { turnNamesAccount: true } : {}),
          // Not while a turn of the chat the job runs in is under way.
          startsTurn: !isEmbeddedPiRunActive(cronSession.sessionEntry.sessionId, {
            orWaiting: true,
          }),
        });
  try {
    await persistSessionEntry();
  } catch (err) {
    logWarn(`[cron:${params.job.id}] Failed to persist the run's account: ${String(err)}`);
  }
  // The account the job names, else the one picked for its chat. A job with only a model of its own is on that pick only
  // where the pick's account was given to it.
  const chatPick = namedUserAccountPinOf(cronSession.sessionEntry);
  const jobPickedProfileId =
    cronPinnedProfileId ??
    (resolvedModelSelection.decidedBy !== "job-pin" || sessionAccount === chatPick ? chatPick : undefined);
  const rawAuthProfileIdSource =
    sessionAccount && sessionAccount === cronSession.sessionEntry.authProfileOverride
      ? cronSession.sessionEntry.authProfileOverrideSource
      : undefined;
  const hasRemovedDirectUserPin = Boolean(
    !hasRemovedDirectModelPin &&
    sessionAccount &&
    sessionAccount === cronSession.sessionEntry.authProfileOverride &&
    isNamedAccountPinSource(sessionAccountSource(cronSession.sessionEntry)) &&
    !cronAuthStore.profiles[sessionAccount] &&
    isProfileIdForProvider(sessionAccount, provider) &&
    removedDirectAccountRecordIfSingleStore(sessionAccount, (id) => Boolean(cronAuthStore.profiles[id])),
  );
  const hasMissingExtensionUserPin = Boolean(
    !hasRemovedDirectModelPin &&
    !hasRemovedDirectUserPin &&
    !hasMissingExtensionModelPin &&
    sessionAccount &&
    sessionAccount === cronSession.sessionEntry.authProfileOverride &&
    isNamedAccountPinSource(sessionAccountSource(cronSession.sessionEntry)) &&
    cronAuthStore.profiles[sessionAccount] &&
    isProfileIdForProvider(sessionAccount, provider) &&
    isCredentialExtensionNotConfirmedInstalled(cronAuthStore.profiles[sessionAccount]),
  );
  const hasOffUserPin = Boolean(
    sessionAccount &&
    pickedAccountOffAlone(cronSession.sessionEntry, cronAuthStore, {
      cfg: cfgWithAgentDefaults,
      provider,
      modelId: model,
      ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
    }) === sessionAccount,
  );
  const sessionAccountPinSource =
    hasRemovedDirectModelPin ||
    hasRemovedDirectUserPin ||
    hasMissingExtensionModelPin ||
    hasMissingExtensionUserPin ||
    hasOffUserPin
      ? "user"
      : rawAuthProfileIdSource;
  // Per-job payload.fallbacks takes priority over agent-level fallbacks.
  const listedFallbacks =
    params.job.payload.kind === "agentTurn" && Array.isArray(params.job.payload.fallbacks)
      ? params.job.payload.fallbacks
      : undefined;
  // While the pools or the project can't be read, a listed model that needs a sign-in is no fallback: an unreadable
  // project leaves Default's own accounts in reach. An entry that names no known model is dropped with it.
  const fallbackNeedsSignIn = (raw: string): boolean => {
    const { model: name, profileId } = parsePinnedModelOverride(raw);
    // A name without a provider is read as the fallback walk reads it: against the default route, not this run's model.
    const defaultProvider = resolveConfiguredModelRef({ cfg: cfgWithAgentDefaults })?.provider;
    const aliasIndex = buildModelAliasIndex({ cfg: cfgWithAgentDefaults, defaultProvider });
    const named = resolveModelRefFromString({
      raw: name,
      defaultProvider,
      cfg: cfgWithAgentDefaults,
      aliasIndex,
    });
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    return (
      !named ||
      pinnedChoiceNeedsSignIn({
        provider: named.ref.provider,
        profileId,
        store,
        cfg: cfgWithAgentDefaults,
      })
    );
  };
  const payloadFallbacks = poolStoreUnreadable
    ? listedFallbacks?.filter((raw) => !fallbackNeedsSignIn(raw))
    : listedFallbacks;
  // The default or a rule names the job's account. One someone picked for the chat the job runs in goes before it, and
  // a pick the job must stop on is never replaced by the route's.
  const pickedAccount =
    sessionAccount &&
    (sessionAccountPinSource === "user" ||
      (sessionAccount === cronSession.sessionEntry.authProfileOverride &&
        sessionAccountSource(cronSession.sessionEntry) === "user"))
      ? sessionAccount
      : undefined;
  // So does the one the chat fell over to from the account the default names: the chat stays there.
  const ownAccount =
    pickedAccount ??
    (sessionAccount === cronSession.sessionEntry.authProfileOverride && fellOver(cronSession.sessionEntry)
      ? sessionAccount
      : undefined);
  const stopsOnPick = hasRemovedDirectModelPin || hasRemovedDirectUserPin || hasMissingExtensionModelPin;
  const namedAccounts =
    resolvedModelSelection.decidedBy === "route" && !stopsOnPick
      ? routeAccounts({
          cfg: params.cfg,
          store: cronAuthStore,
          route: resolvedModelSelection.route,
          ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
          ...(ownAccount ? { own: ownAccount } : {}),
          ...(payloadFallbacks ? { fallbacks: payloadFallbacks } : {}),
        })
      : undefined;
  // The route asked as this fire gives the chain: a rule for scheduled
  // jobs or the agent's own models. When the route chose the first model
  // its fallbacks follow it; when a pin chose it, the route's own first
  // model leads the fallbacks (the walk drops the one already tried).
  const jobFallbacks = namedAccounts?.next ?? payloadFallbacks ?? cronFallbacks(resolvedModelSelection);
  const authProfileId = namedAccounts ? namedAccounts.order[0] : sessionAccount;
  const authProfileIdSource = namedAccounts && !pickedAccount ? ("auto" as const) : sessionAccountPinSource;
  const resolveCronCandidateAuthProfile = (candidateProvider: string) =>
    resolveProviderScopedAuthProfile({
      provider: candidateProvider,
      primaryProvider: provider,
      authProfileId,
      authProfileIdSource,
    });

  let runResult: Awaited<ReturnType<typeof runEmbeddedPiAgent>> | undefined;
  let fallbackProvider = provider;
  /** Why a command-line model in the run's list was passed over, for the run's record. */
  let modelNotice: string | undefined;
  let fallbackModel = model;
  const runStartedAt = Date.now();
  let runEndedAt = runStartedAt;
  const runId = cronSession.sessionEntry.sessionId;
  let lifecycleStarted = false;
  let lifecycleEnded = false;
  const terminalError = deferAgentTerminalError(runId);
  const releaseTerminalFailure = (error: unknown): void => {
    const emittedDeferredError = terminalError.flush();
    if (!emittedDeferredError && !lifecycleEnded) {
      const modelFailure = isModelFallbackFailureError(error) ? error : undefined;
      const nowEnded = Date.now();
      const cooldownResetAt = modelFailure ? resolveCooldownWaitResetAt(modelFailure, nowEnded) : undefined;
      emitAgentEvent({
        runId,
        stream: "lifecycle",
        data: {
          phase: "error",
          endedAt: nowEnded,
          error: modelFailure
            ? formatTerminalModelFailureForUser(modelFailure)
            : isCommandLaneCancelled(error)
              ? CANCELLED_TURN_MESSAGE
              : error instanceof Error
                ? error.message
                : String(error),
          ...(modelFailure
            ? {
                rawError: modelFailure.message,
                modelFailure: serializeTerminalModelFailure(modelFailure),
                ...(cooldownResetAt !== undefined ? { cooldownResetAt } : {}),
              }
            : {}),
        },
      });
    }
    lifecycleEnded = true;
  };
  // The job's own words, when the operator wrote it: an agent's choice of a model
  // outside routing in this run may count them (agents/agent-model-choice.ts).
  const releaseOperatorJobWords = holdRunOperatorText(
    runId,
    operatorWordsOfJob(params.job),
    RUN_OPERATOR_WORDS_WHERE.job(params.job.name),
  );
  activeCronSessionRuns.set(runId, (activeCronSessionRuns.get(runId) ?? 0) + 1);
  let releasedRunSlot = false;
  const closeLifecycleContext = (): void => {
    if (!releasedRunSlot) {
      releasedRunSlot = true;
      const remaining = (activeCronSessionRuns.get(runId) ?? 1) - 1;
      if (remaining > 0) {
        activeCronSessionRuns.set(runId, remaining);
      } else {
        activeCronSessionRuns.delete(runId);
      }
    }
    terminalError.cancel();
    clearAgentRunContext(runId);
    releaseOperatorJobWords();
  };
  try {
    const sessionFile = resolveSessionTranscriptPath(cronSession.sessionEntry.sessionId, agentId);
    const resolvedVerboseLevel =
      normalizeVerboseLevel(cronSession.sessionEntry.verboseLevel) ??
      normalizeVerboseLevel(agentCfg?.verboseDefault) ??
      "off";
    const registerCronRunContext = (): void => {
      const canAttribute = params.messageOrigin !== "hook" && activeCronSessionRuns.get(runId) === 1;
      registerAgentRunContext(runId, {
        sessionKey: agentSessionKey,
        verboseLevel: resolvedVerboseLevel,
        ...(canAttribute ? { cronJobId: params.job.id } : {}),
      });
      const existing = canAttribute ? undefined : getAgentRunContext(runId);
      if (existing) {
        existing.cronJobId = undefined;
      }
    };
    registerCronRunContext();
    // A webhook's reader can't be told.
    const undeliveredTarget = params.job.delivery?.mode === "webhook" ? {} : undefined;
    const answerTarget = deliveryRequested
      ? {
          channel: resolvedDelivery.channel,
          to: resolvedDelivery.to,
          accountId: resolvedDelivery.accountId,
        }
      : undeliveredTarget;
    const messageChannel = resolvedDelivery.channel;
    let bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
      cronSession.sessionEntry.systemPromptReport,
    );
    const fallbackCompaction = createModelFallbackCompactionController({
      initialProjectedInputTokens: resolveModelFallbackInitialInputTokens(cronSession.sessionEntry),
      compact: async (candidate) =>
        await compactEmbeddedPiSession({
          sessionId: cronSession.sessionEntry.sessionId,
          runId,
          sessionKey: agentSessionKey,
          messageChannel,
          agentAccountId: resolvedDelivery.accountId,
          senderIsOwner,
          sessionFile,
          currentTokenCount: candidate.persistedInputTokens,
          workspaceDir,
          agentDir,
          config: cfgWithAgentDefaults,
          skillsSnapshot,
          provider: candidate.provider,
          model: candidate.model,
          ...(poolStoreUnreadable
            ? { poolId: UNREADABLE_ACCOUNT_POOL_ID }
            : effectiveTurnPoolId
              ? { poolId: effectiveTurnPoolId }
              : {}),
          ...(() => {
            const rawAuth = resolveCronCandidateAuthProfile(candidate.provider).authProfileId;
            const allowed = candidate.allowedProfileIds;
            const ownAuth = personNamedAuth(candidate, allowed)?.authProfileId ?? rawAuth;
            if (allowed !== undefined) {
              return {
                allowedProfileIds: allowed,
                ...(candidate.routeAccount ? { routeAccount: candidate.routeAccount } : {}),
                ...(ownAuth && allowed.includes(ownAuth) ? { authProfileId: ownAuth } : {}),
              };
            }
            return { authProfileId: rawAuth };
          })(),
          ...(candidate.pickedAccountId ? { pickedAccountId: candidate.pickedAccountId } : {}),
          thinkLevel,
          tokenBudget: candidate.contextWindowTokens,
          force: true,
          trigger: "local_player_one",
          lane: resolveNestedAgentLane(params.lane),
          abortSignal,
          allowGatewaySubagentBinding: true,
        }),
    });

    const primaryAllowedProfileIds = (() => {
      const pinnedProfileId = resolvedModelSelection.profileId?.trim();
      if (!pinnedProfileId) {
        return undefined;
      }
      if (namedAccounts) {
        return namedAccounts.order;
      }
      return resolvePayerAffinityProfiles({
        store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
        profileId: pinnedProfileId,
        provider,
        modelId: model,
        ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
        includeSameConnectionSiblings: true,
      });
    })();

    const runPrompt = async (promptText: string) => {
      fallbackCompaction.includePendingInputTokens(estimateModelFallbackPendingInputTokens(promptText));
      let fallbackAttemptIndex = 0;
      let turnPersisted = false;
      // A refused recommendation is answered by its provider's next model, before any fallback the job lists.
      const nextRecommendedModel =
        resolvedModelSelection.decidedBy === "route"
          ? recommendedModelAfterRefusal({
              cfg: cfgWithAgentDefaults,
              context: routingContext,
              ref: { provider, model },
            })
          : resolvedModelSelection.nextAfterRefusal;
      const fallbackResult = await runWithModelFallback({
        cfg: cfgWithAgentDefaults,
        // A sandboxed session's walk names resting accounts by their stand-ins; a check that cannot tell reads as sandboxed.
        ...(sessionSandboxedOrUnknown({ cfg: cfgWithAgentDefaults, sessionKey: agentSessionKey })
          ? { sandboxed: true }
          : {}),
        provider,
        model,
        ...(primaryAllowedProfileIds ? { primaryAllowedProfileIds } : {}),
        ...(namedAccounts?.inOrder ? { primaryAllowedInOrder: true } : {}),
        ...(namedAccounts && resolvedModelSelection.route?.primaryProfileId
          ? { primaryRouteProfileId: resolvedModelSelection.route.primaryProfileId }
          : {}),
        ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
        runId: cronSession.sessionEntry.sessionId,
        agentId,
        agentDir,
        // What the fire is for the accounts it may use (T-1206): unattended always, and from outside when its stamp is
        // (a webhook's, a contact's job). The run reads it again from its whole origin, never wider than this.
        turnContext: {
          ...turnUseContext(
            withSessionPassOnMark(
              {
                origin: effectiveMessageOrigin,
                passedOn: false,
              },
              agentSessionKey,
            ),
            { trigger: "cron" },
          ),
          poolId: poolStoreUnreadable ? UNREADABLE_ACCOUNT_POOL_ID : (effectiveTurnPoolId ?? "default"),
        },
        ...(personNamedAccount
          ? { namedProfileId: personNamedAccount }
          : authProfileId && authProfileIdSource === "user"
            ? { namedProfileId: authProfileId }
            : cronPinnedProfileId && !jobAccountDeletedInRouter
              ? { namedProfileId: cronPinnedProfileId }
              : {}),
        ...(jobPickedProfileId ? { pickedProfileId: jobPickedProfileId } : {}),
        fallbacksOverride: jobFallbacks,
        ...(nextRecommendedModel ? { nextRecommendedModel } : {}),
        sessionInputTokens: fallbackCompaction.getProjectedInputTokens(),
        getProjectedInputTokens: fallbackCompaction.getProjectedInputTokens,
        // oxlint-disable-next-line typescript/unbound-method -- the compaction controller is a closure-backed object literal with no `this`.
        getProjectedInputMeasurement: fallbackCompaction.getProjectedInputMeasurement,
        activeCandidate: activeCandidateForFallbackAdmission,
        // oxlint-disable-next-line typescript/unbound-method -- the compaction controller is a closure-backed object literal with no `this`.
        beforeUndersizedCandidate: fallbackCompaction.beforeUndersizedCandidate,
        // The job is asked again after an answer that was only an acknowledgement, and the first prompt may have done work.
        turnAlreadyRan: () => runResult !== undefined || turnPersisted,
        includeFallbackTransition: true,
        run: async (providerOverride, modelOverride, runOptions) => {
          const isolatedInputProvenance: InputProvenance =
            params.inputProvenance ??
            (isHookTurn
              ? {
                  kind: "internal_system",
                  sourceChannel: "hook",
                  sourceTool: "gateway.hooks.agent",
                  origin: "hook",
                }
              : {
                  kind: "internal_system",
                  sourceChannel: "cron",
                  sourceTool: "cron.isolated_agent",
                  origin: effectiveMessageOrigin,
                });
          const isFallbackRetry = runOptions?.fallbackTransition !== undefined || fallbackAttemptIndex > 0;
          fallbackAttemptIndex += 1;
          if (abortSignal?.aborted) {
            throw new Error(abortReason());
          }
          const bootstrapPromptWarningSignature =
            bootstrapPromptWarningSignaturesSeen[bootstrapPromptWarningSignaturesSeen.length - 1];
          if (isCliProvider(providerOverride, cfgWithAgentDefaults)) {
            // The backend's own check, asked before the run is counted as acting: a refusal here has started nothing.
            await assertAgentMayRunOnArc({
              agentId,
              sessionKey: agentSessionKey,
              config: cfgWithAgentDefaults,
            });
            // Fresh isolated cron sessions must not reuse a stored CLI session ID.
            // Passing an existing ID activates the resume watchdog profile
            // (noOutputTimeoutRatio 0.3, maxMs 180 s) instead of the fresh profile
            // (ratio 0.8, maxMs 600 s), causing jobs to time out at roughly 1/3 of
            // the configured timeoutSeconds.
            const cliSessionId = cronSession.isNewSession
              ? undefined
              : getCliSessionId(cronSession.sessionEntry, providerOverride);
            if (!lifecycleStarted) {
              lifecycleStarted = true;
              emitAgentEvent({
                runId,
                stream: "lifecycle",
                data: { phase: "start", startedAt: Date.now() },
              });
            }
            const releaseCliTurnOrigin = holdRunTurnOrigin(
              runId,
              {
                origin: effectiveMessageOrigin,
                passedOn: false,
                ...(payloadOwnerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
                ...(normalizedHookSourceId ? { hookSourceId: normalizedHookSourceId } : {}),
                ...(params.messageOrigin === "hook" ? {} : scheduledJobsOfRun(params.job)),
              },
              agentSessionKey,
            );
            let result: Awaited<ReturnType<typeof runCliTurnWithLifecycle>>;
            // A command-line backend runs its own tools out of sight: count the run itself as acting.
            reportActed();
            const cliTranscriptFile = cronSession.sessionEntry.sessionFile?.trim() || sessionFile;
            try {
              result = await runCliTurnWithLifecycle({
                cli: {
                  sessionId: cronSession.sessionEntry.sessionId,
                  sessionKey: agentSessionKey,
                  // The fields the embedded run below reads its turn from, so the job's makers narrow it alike.
                  turn: {
                    run: {
                      trigger: "cron",
                      messageOrigin: effectiveMessageOrigin,
                      ...(normalizedHookSourceId ? { hookSourceId: normalizedHookSourceId } : {}),
                      inputProvenance: isolatedInputProvenance,
                      ...(params.messageOrigin === "hook" ? {} : scheduledJobsOfRun(params.job)),
                      senderIsOwner,
                      messageChannel,
                    },
                  },
                  agentId,
                  background: true,
                  trigger: "cron",
                  sessionFile,
                  workspaceDir,
                  config: cfgWithAgentDefaults,
                  prompt: promptText,
                  userRequestText: promptText,
                  provider: providerOverride,
                  model: modelOverride,
                  thinkLevel: thinkLevelFor(providerOverride, modelOverride),
                  timeoutMs,
                  abortSignal: combineModelFallbackAbortSignals(abortSignal, runOptions?.signal),
                  runId,
                  cliSessionId,
                  cliSessionMarked: cliSessionIsMarked(cronSession.sessionEntry, providerOverride, cliSessionId),
                  bootstrapPromptWarningSignaturesSeen,
                  bootstrapPromptWarningSignature,
                },
                storePath: isFastTestEnv ? undefined : cronSession.storePath,
                getSessionEntry: () => cronSession.sessionEntry,
                onSessionEntryUpdated: (updatedEntry) => {
                  cronSession.sessionEntry = updatedEntry;
                  savedRows.set(agentSessionKey, { ...updatedEntry });
                },
                onTurnPersisted: () => {
                  turnPersisted = true;
                },
                onAftermathError: (kind, error) => {
                  const label =
                    kind === "stopped"
                      ? "CLI stopped-turn persistence"
                      : kind === "session"
                        ? "CLI session-id persistence"
                        : "CLI transcript persistence";
                  logWarn(
                    `${label} failed for ${agentSessionKey}: ${error instanceof Error ? error.message : String(error)}`,
                  );
                },
                transcript: {
                  body: promptText,
                  sessionAgentId: agentId,
                  sessionCwd: workspaceDir,
                  sessionFile: cliTranscriptFile,
                  useStoreForTranscript: false,
                  skipUserMessage: isFallbackRetry && turnPersisted,
                  inputProvenance: isolatedInputProvenance,
                  emitAssistantSessionKey: false,
                },
              });
            } finally {
              releaseCliTurnOrigin();
            }
            bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
              result.meta?.systemPromptReport,
            );
            return result;
          }
          const result = await runEmbeddedPiAgent({
            sessionId: cronSession.sessionEntry.sessionId,
            sessionKey: agentSessionKey,
            agentId,
            trigger: "cron",
            // A webhook's run is the hook's; a scheduled job's acts as whoever set
            // it (its stamp, else what its creating session and recorded creator
            // show, the rule the migrations stamp by), and as a scheduled job's
            // own (outside) when that is unknown.
            messageOrigin: effectiveMessageOrigin,
            ...(payloadOwnerAuthorityWithheld ? { ownerAuthorityWithheld: true } : {}),
            ...(normalizedHookSourceId ? { hookSourceId: normalizedHookSourceId } : {}),
            // Always stamp internal_system provenance so Pi's leading-slash prompt
            // template / skill expansion layer stays off for isolated cron and hook runs.
            inputProvenance: isolatedInputProvenance,
            // A scheduled job's run carries its job, whatever session it runs in (a job bound to a chat runs under that
            // chat's key), so what it sends a coding harness is judged by the job's maker (the review of lane G, N1).
            ...(params.messageOrigin === "hook" ? {} : scheduledJobsOfRun(params.job)),
            // Cron runs execute inside the runtime process and need the same
            // explicit subagent late-binding as other runtime-owned runners.
            allowGatewaySubagentBinding: true,
            // Scheduled cron jobs from the operator keep owner-only tooling;
            // hook turns and outside-made jobs are outside and never carry senderIsOwner.
            senderIsOwner,
            // Resolved from the job owner's channel identity, so the run gets
            // what that person gets in their own chat and nothing more.
            bashElevated: cronElevation.defaults,
            messageChannel,
            answerTarget,
            agentAccountId: resolvedDelivery.accountId,
            sessionFile,
            agentDir,
            workspaceDir,
            config: cfgWithAgentDefaults,
            skillsSnapshot,
            prompt: promptText,
            lane: resolveNestedAgentLane(params.lane),
            provider: providerOverride,
            model: modelOverride,
            isFallbackRetry,
            resumeFailedTurn: isFallbackRetry && turnPersisted,
            callerHasFallbacks: (jobFallbacks?.length ?? 0) > 0,
            ...(runOptions?.hasNextCandidate ? { callerHasNextCandidate: true } : {}),
            // Inside the walk: an agent's own model switch moves this turn.
            acceptsModelSwitch: true,
            onTurnPersisted: () => {
              turnPersisted = true;
            },
            // oxlint-disable-next-line typescript/unbound-method -- the compaction controller is a closure-backed object literal with no `this`.
            onProviderPromptTokens: fallbackCompaction.observeProviderPromptTokens, // secret-scan-ok -- token callback
            fallbackTransition: runOptions?.fallbackTransition,
            ...(effectiveTurnPoolId ? { poolId: effectiveTurnPoolId } : {}),
            ...(poolStoreUnreadable ? { poolStoreUnavailableFenced: true as const } : {}),
            ...(runOptions?.allowedInOrder ? { allowedInOrder: true } : {}),
            ...(runOptions?.routeAccount ? { routeAccount: runOptions.routeAccount } : {}),
            ...(runOptions?.pickedAccountId ? { pickedAccountId: runOptions.pickedAccountId } : {}),
            ...(() => {
              const rawCronAuth = resolveCronCandidateAuthProfile(providerOverride);
              if (runOptions?.allowedProfileIds === undefined) {
                return rawCronAuth;
              }
              const allowed = runOptions.allowedProfileIds;
              if (allowed.length === 0) {
                return { allowedProfileIds: allowed };
              }
              const picked = personNamedAuth({ provider: providerOverride, model: modelOverride }, allowed);
              if (picked) {
                return { ...picked, allowedProfileIds: allowed };
              }
              if (rawCronAuth.authProfileId && allowed.includes(rawCronAuth.authProfileId)) {
                return { ...rawCronAuth, allowedProfileIds: allowed };
              }
              return {
                allowedProfileIds: allowed,
                authProfileId: allowed[0],
                authProfileIdSource: "auto" as const,
              };
            })(),
            // An agent's mid-turn switch may have set this candidate's effort.
            thinkLevel: runOptions?.thinkLevel ?? thinkLevelFor(providerOverride, modelOverride, runOptions?.standIn),
            ...(() => {
              const fast = resolveFastModeState({
                cfg: cfgWithAgentDefaults,
                provider: providerOverride,
                model: modelOverride,
                agentId,
                sessionEntry: cronSession.sessionEntry,
              });
              // The chat's switch, when on, is for the model the job started on and the account it starts on, as in a chat
              // turn. A follow-up prompt starts on whatever answered the first, so `provider` and `model` won't do here.
              return fast.source === "session" && fast.enabled
                ? fastModeOfAttempt({
                    chat: true,
                    turn: {
                      provider: resolvedModelSelection.provider,
                      model: resolvedModelSelection.model,
                    },
                    provider: providerOverride,
                    model: modelOverride,
                    fallback:
                      offTheChatsModel || runOptions?.fallbackTransition !== undefined || runOptions?.standIn === true,
                  })
                : { fastMode: fast.enabled };
            })(),
            verboseLevel: resolvedVerboseLevel,
            timeoutMs,
            bootstrapContextMode: agentPayload?.lightContext ? "lightweight" : undefined,
            bootstrapContextRunKind: "cron",
            runId,
            // A job bound to an existing chat (`current`, `session:<key>`) runs
            // on that chat's lane, where every message to the chat would steer
            // into it: the run then answers the job, carries on with whatever
            // the chat sent meanwhile, and is cut off with those messages at the
            // job's timeout, which records the job as failed although it had
            // answered (shakedown 2026-10-16). Closed, the run ends at its own
            // answer and the messages take their own turn after it.
            ...(params.job.sessionTarget.startsWith("session:") ? { closedToSteering: "scheduled-task" as const } : {}),
            deferAttemptTimeoutLifecycle: true,
            requireExplicitMessageTarget: toolPolicy.requireExplicitMessageTarget,
            disableMessageTool: toolPolicy.disableMessageTool,
            allowTransientCooldownProbe: runOptions?.allowTransientCooldownProbe,
            ...(runOptions?.onModelRefusal ? { onModelRefusal: runOptions.onModelRefusal } : {}),
            abortSignal: combineModelFallbackAbortSignals(abortSignal, runOptions?.signal),
            // A run queued behind a busy chat must not start once the job has
            // timed out or been stopped: it would write the prompt into the
            // chat, fail every model at once as "timed out" and post a provider
            // timeout notice there (shakedown 2026-10-16). Withdrawn instead.
            withdrawSignal: abortSignal,
            bootstrapPromptWarningSignaturesSeen,
            bootstrapPromptWarningSignature,
            onAgentEvent: (event) => {
              if (event.stream === "tool" && event.data.phase === "start" && event.data.onlyReads !== true) {
                reportActed();
                return;
              }
              if (event.stream !== "lifecycle") {
                return;
              }
              if (event.data.phase === "start") {
                lifecycleStarted = true;
              }
              if (event.data.phase === "end" || event.data.phase === "error") {
                lifecycleEnded = true;
              }
            },
          }).catch(stopFallbackOnWithdrawal);
          bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(result.meta?.systemPromptReport);
          return result;
        },
      });
      runResult = withFallbackCompactions(fallbackResult.result, fallbackCompaction.compactionsBeforeCandidates());
      const completedLastCallUsage = runResult.meta?.agentMeta?.lastCallUsage;
      const completedAccumulatedUsage = runResult.meta?.agentMeta?.usage;
      fallbackCompaction.completeTurn({
        promptTokens: deriveSessionTotalTokens({
          usage: completedLastCallUsage,
          promptTokens: runResult.meta?.agentMeta?.promptTokens,
        }),
        outputTokens: deriveLastCallOutputTokens(completedLastCallUsage) ?? completedAccumulatedUsage?.output,
      });
      modelNotice ??= cliBackendRefusalNote(fallbackResult.attempts);
      fallbackProvider = fallbackResult.provider;
      fallbackModel = fallbackResult.model;
      provider = fallbackResult.provider;
      model = fallbackResult.model;
      activeCandidateForFallbackAdmission = {
        provider: fallbackResult.provider,
        model: fallbackResult.model,
      };
      runEndedAt = Date.now();
    };

    await runPrompt(commandBody);
    if (!runResult) {
      throw new Error("cron isolated run returned no result");
    }

    // Guardrail for cron jobs: if the first turn is only an interim ack
    // (e.g. "on it") and no descendants are active, run one focused follow-up
    // turn so the cron run returns an actual completion. Skip the follow-up
    // when either the job signal or the run itself was aborted (for example, an
    // operator message superseded a scheduled run in the same chat): a stopped
    // scheduled task is not started again.
    if (!isAborted() && runResult.meta?.aborted !== true) {
      const interimRunResult = runResult;
      const interimPayloads = interimRunResult.payloads ?? [];
      const { deliveryPayloadHasStructuredContent: interimPayloadHasStructuredContent, outputText: interimOutputText } =
        resolveCronPayloadOutcome({
          payloads: interimPayloads,
          runLevelError: interimRunResult.meta?.error,
        });
      const interimText = interimOutputText?.trim() ?? "";
      const hasDescendantsSinceRunStart = listDescendantRunsForRequester(agentSessionKey).some((entry) => {
        const descendantStartedAt = typeof entry.startedAt === "number" ? entry.startedAt : entry.createdAt;
        return typeof descendantStartedAt === "number" && descendantStartedAt >= runStartedAt;
      });
      const shouldRetryInterimAck =
        !interimRunResult.meta?.error &&
        !interimRunResult.didSendViaMessagingTool &&
        !interimPayloadHasStructuredContent &&
        !interimPayloads.some((payload) => payload?.isError === true) &&
        countActiveDescendantRunsSince(agentSessionKey, runStartedAt) === 0 &&
        !hasDescendantsSinceRunStart &&
        isLikelyInterimCronMessage(interimText);

      if (shouldRetryInterimAck) {
        const continuationPrompt = [
          "Your previous response was only an acknowledgement and did not complete this cron task.",
          "Complete the original task now.",
          "Do not send a status update like 'on it'.",
          "Use tools when needed, including sessions_spawn for parallel subtasks, wait for spawned subagents to finish, then return only the final summary.",
        ].join(" ");
        registerCronRunContext();
        await runPrompt(continuationPrompt);
      }
    }
  } catch (err) {
    if (isAborted() && !lifecycleStarted) {
      // The job timed out or was stopped before its run began (withdrawn from
      // the lane queue): nothing started, so no failure is announced in the
      // run's chat. The job's own outcome is recorded by the cron service.
      closeLifecycleContext();
      return withRunSession({ status: "error", error: abortReason() });
    }
    // Refused by the runner's own check before anything of it started: that refusal is the outcome.
    const refusal = lifecycleStarted || actedReported ? undefined : arcRefusalOf(err);
    if (refusal) {
      closeLifecycleContext();
      return withRunSession(refusedByArcCheck(refusal));
    }
    releaseTerminalFailure(err);
    closeLifecycleContext();
    if (isModelFallbackFailureError(err)) {
      // The walk's own text stays the job's error: the retry of a one-time job reads it, and so does the owner's job
      // page. Both failure alerts sanitise it before it leaves.
      return withRunSession({
        status: "error",
        error: String(err),
        errorReason: err.presentation.reason,
        ownerFailure: true,
      });
    }
    return withRunSession({
      status: "error",
      error: String(err),
      ...(isFailoverError(err) ? { errorReason: err.reason, ownerFailure: true } : {}),
    });
  }

  if (isAborted()) {
    releaseTerminalFailure(abortReason());
    closeLifecycleContext();
    return withRunSession({ status: "error", error: abortReason() });
  }
  if (!runResult) {
    releaseTerminalFailure("cron isolated run returned no result");
    closeLifecycleContext();
    return withRunSession({ status: "error", error: "cron isolated run returned no result" });
  }
  const finalRunResult = runResult;
  // Stopped from outside while it ran, by the chat's Stop or the operator's message that may not join it
  // (T-0133da574a66, T-c205449d02e8): its turn ends as a stopped turn ends, never as a failed request. On mai at
  // 00:26:40 on 27 Nov such a run ended with "LLM request failed" and model switches in the chat.
  if (finalRunResult.meta.aborted === true && !didAgentRunAnswerSuccessfully(finalRunResult)) {
    if (!lifecycleEnded) {
      terminalError.cancel();
      emitAgentEvent({
        runId,
        stream: "lifecycle",
        data: { phase: "end", startedAt: runStartedAt, endedAt: Date.now(), aborted: true },
      });
      lifecycleEnded = true;
    }
  } else if (didAgentRunAnswerSuccessfully(finalRunResult)) {
    if (!lifecycleEnded) {
      emitAgentEvent({
        runId,
        stream: "lifecycle",
        data: { phase: "end", startedAt: runStartedAt, endedAt: Date.now() },
      });
      lifecycleEnded = true;
    }
  } else {
    releaseTerminalFailure(
      finalRunResult.meta.error?.message ??
        finalRunResult.payloads?.find((payload) => payload.isError)?.text ??
        "LLM request failed.",
    );
  }
  closeLifecycleContext();
  const payloads = finalRunResult.payloads ?? [];

  // Update token+model fields in the session store.
  // Also collect best-effort telemetry for the cron run log.
  let telemetry: CronRunTelemetry | undefined;
  {
    if (finalRunResult.meta?.systemPromptReport) {
      cronSession.sessionEntry.systemPromptReport = finalRunResult.meta.systemPromptReport;
    }
    const usage = finalRunResult.meta?.agentMeta?.usage;
    const lastCallUsage = finalRunResult.meta?.agentMeta?.lastCallUsage;
    const promptTokens = finalRunResult.meta?.agentMeta?.promptTokens;
    const modelUsed = finalRunResult.meta?.agentMeta?.model ?? fallbackModel ?? model;
    const providerUsed = finalRunResult.meta?.agentMeta?.provider ?? fallbackProvider ?? provider;
    const accountPlan = finalRunResult.meta?.agentMeta?.accountPlan === true;
    const contextTokens =
      agentCfg?.contextTokens ??
      resolveContextTokensForModel({
        cfg: cfgWithAgentDefaults,
        provider: providerUsed,
        model: modelUsed,
        allowAsyncLoad: false,
      }) ??
      DEFAULT_CONTEXT_TOKENS;

    setSessionRuntimeModel(cronSession.sessionEntry, {
      provider: providerUsed,
      model: modelUsed,
    });
    cronSession.sessionEntry.contextTokens = contextTokens;
    if (
      isCliProvider(providerUsed, cfgWithAgentDefaults) &&
      !finalRunResult.meta?.agentMeta?.cliSessionPersisted &&
      !(finalRunResult.meta?.aborted && finalRunResult.meta?.abortReason === "superseded")
    ) {
      const cliSessionId = finalRunResult.meta?.agentMeta?.sessionId?.trim();
      if (cliSessionId) {
        setCliSessionId(cronSession.sessionEntry, providerUsed, cliSessionId, {
          startedHere: finalRunResult.meta?.agentMeta?.cliSessionStarted === true,
        });
      }
    }
    const tokenSnapshot = deriveSessionTokenUsageSnapshot({
      usage,
      lastCallUsage,
      promptTokens,
      contextTokens,
      measuredOn: { provider: providerUsed, model: modelUsed, accountPlan },
    });
    if (tokenSnapshot) {
      Object.assign(cronSession.sessionEntry, tokenSnapshot);
    }
    if (hasNonzeroUsage(usage)) {
      const input = usage.input ?? 0;
      const output = usage.output ?? 0;
      const runEstimatedCostUsd = resolveNonNegativeNumber(
        estimateUsageCost({
          usage,
          cost: resolveModelCostConfig({
            provider: providerUsed,
            model: modelUsed,
            config: cfgWithAgentDefaults,
            accountPlan,
          }),
        }),
      );
      const telemetryUsage: NonNullable<CronRunTelemetry["usage"]> = {
        input_tokens: input,
        output_tokens: output,
      };
      if (tokenSnapshot?.totalTokens !== undefined) {
        telemetryUsage.total_tokens = tokenSnapshot.totalTokens;
      }
      if (runEstimatedCostUsd !== undefined) {
        cronSession.sessionEntry.estimatedCostUsd =
          (resolveNonNegativeNumber(cronSession.sessionEntry.estimatedCostUsd) ?? 0) + runEstimatedCostUsd;
      }

      telemetry = {
        model: modelUsed,
        provider: providerUsed,
        usage: telemetryUsage,
      };
    } else {
      telemetry = {
        model: modelUsed,
        provider: providerUsed,
      };
    }
    if (modelNotice) {
      telemetry.modelNotice = modelNotice;
    }
    await persistSessionEntry();
  }

  if (isAborted()) {
    return withRunSession({ status: "error", error: abortReason(), ...telemetry });
  }
  // A run stopped on purpose before it answered (superseded by an operator
  // message, Stop, /stop, or a manager stop) must not deliver partial text,
  // synthesize a quiet-run notice, post to its chat, or trigger a one-shot
  // retry. Timeouts and fault aborts stay errors instead of becoming "skipped".
  if (isDeliberatelyStoppedRun(finalRunResult) && !didAgentRunAnswerSuccessfully(finalRunResult)) {
    return withRunSession({
      status: "skipped",
      ...(deliveryRequested ? { delivered: false, deliveryOutcome: "suppressed-other" as const } : {}),
      ...telemetry,
    });
  }
  let {
    summary,
    outputText,
    synthesizedText,
    declaredTaskFailure,
    deliveryPayloads,
    deliveryPayloadHasStructuredContent,
    hasFatalErrorPayload,
    embeddedRunError,
    deliveryPayload,
  } = resolveCronPayloadOutcome({
    payloads,
    runLevelError: finalRunResult.meta?.error,
  });
  const deliveryBestEffort = resolveCronDeliveryBestEffort(params.job);
  const resolveRunOutcome = (params?: {
    delivered?: boolean;
    deliveryAttempted?: boolean;
    deliveryOutcome?: CronRunDeliveryOutcome;
    deliveryError?: string;
    missingDeliveryChannel?: string;
  }) => {
    const finalDeclaredTaskFailure = resolveDeclaredCronTaskFailure(outputText) ?? declaredTaskFailure;
    const runFailed = hasFatalErrorPayload || finalDeclaredTaskFailure !== undefined;
    return withRunSession({
      status: runFailed ? "error" : "ok",
      ...(runFailed
        ? {
            error: finalDeclaredTaskFailure ?? embeddedRunError ?? "cron isolated run returned an error payload",
          }
        : {}),
      summary,
      outputText,
      delivered: params?.delivered,
      deliveryAttempted: params?.deliveryAttempted,
      deliveryOutcome: params?.deliveryOutcome,
      ...(params?.deliveryError ? { deliveryError: params.deliveryError } : {}),
      ...(params?.missingDeliveryChannel ? { missingDeliveryChannel: params.missingDeliveryChannel } : {}),
      ...telemetry,
    });
  };

  // A sentry-only response (the ack token with no real content) is a quiet run.
  // A scheduled report still delivers one -- see resolveCronDeliverWhenQuiet --
  // carrying a readable notice instead of the raw token. Delivery is suppressed
  // only when the job opts out, and never invents a notice for a failed run:
  // that would dress a failure up as an all-quiet report.
  const ackMaxChars = resolveSentryAckMaxChars(agentCfg);
  const quietRun = deliveryRequested && isSentryOnlyResponse(payloads, ackMaxChars);
  const runFailedBeforeDelivery = hasFatalErrorPayload || declaredTaskFailure !== undefined;
  const deliverQuietRun =
    quietRun && !runFailedBeforeDelivery && resolveCronDeliverWhenQuiet(params.job, deliveryContract);
  const skipHeartbeatDelivery = quietRun && !deliverQuietRun;
  if (deliverQuietRun) {
    synthesizedText = buildQuietCronDeliveryText(payloads, buildCronJobLabel(params.job));
    deliveryPayloads = [{ ...deliveryPayload, text: synthesizedText }];
  }
  // An error reply is the owner's to read. The run keeps it (`embeddedRunError`), whatever the target is told.
  if (
    deliveryPayload?.isError === true &&
    resolvedDelivery.ok &&
    !isCronTargetOwner(cfgWithAgentDefaults, resolvedDelivery)
  ) {
    logWarn(`[cron:${params.job.id}] run ended in an error reply: ${embeddedRunError ?? "unknown error"}`);
    synthesizedText = CONTACT_FAILURE_TEXT;
    deliveryPayloads = [{ text: CONTACT_FAILURE_TEXT }];
  }
  const skipMessagingToolDelivery =
    deliveryContract === "shared" &&
    deliveryRequested &&
    finalRunResult.didSendViaMessagingTool === true &&
    (finalRunResult.messagingToolSentTargets ?? []).some((target) =>
      matchesMessagingToolDeliveryTarget(target, {
        channel: resolvedDelivery.channel,
        to: resolvedDelivery.to,
        accountId: resolvedDelivery.accountId,
      }),
    );
  const deliveryResult = await dispatchCronDelivery({
    cfg: params.cfg,
    cfgWithAgentDefaults,
    deps: params.deps,
    job: params.job,
    agentId,
    agentSessionKey,
    runSessionId,
    runStartedAt,
    runEndedAt,
    timeoutMs,
    resolvedDelivery,
    deliveryRequested,
    skipHeartbeatDelivery,
    skipMessagingToolDelivery,
    deliveryBestEffort,
    deliveryPayloadHasStructuredContent,
    deliveryPayloads,
    synthesizedText,
    summary,
    outputText,
    telemetry,
    abortSignal,
    isAborted,
    abortReason,
    withRunSession,
  });
  if (deliveryResult.result) {
    const resultWithDeliveryMeta: RunCronAgentTurnResult = {
      ...deliveryResult.result,
      deliveryAttempted: deliveryResult.result.deliveryAttempted ?? deliveryResult.deliveryAttempted,
      deliveryOutcome: deliveryResult.result.deliveryOutcome ?? deliveryResult.deliveryOutcome,
    };
    summary = resultWithDeliveryMeta.summary ?? summary;
    outputText = resultWithDeliveryMeta.outputText ?? outputText;
    const finalDeclaredTaskFailure = resolveDeclaredCronTaskFailure(outputText) ?? declaredTaskFailure;
    const runFailed = hasFatalErrorPayload || finalDeclaredTaskFailure !== undefined;
    if (!runFailed || deliveryResult.result.status !== "ok") {
      return resultWithDeliveryMeta;
    }
    return resolveRunOutcome({
      delivered: deliveryResult.result.delivered,
      deliveryAttempted: resultWithDeliveryMeta.deliveryAttempted,
      deliveryOutcome: resultWithDeliveryMeta.deliveryOutcome,
      deliveryError: resultWithDeliveryMeta.deliveryError,
      missingDeliveryChannel: resultWithDeliveryMeta.missingDeliveryChannel,
    });
  }
  const delivered = deliveryResult.delivered;
  const deliveryAttempted = deliveryResult.deliveryAttempted;
  summary = deliveryResult.summary;
  outputText = deliveryResult.outputText;

  return resolveRunOutcome({
    delivered,
    deliveryAttempted,
    deliveryOutcome: deliveryResult.deliveryOutcome,
  });
}
