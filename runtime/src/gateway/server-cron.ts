import { isRegisteredAgentId, resolveDefaultAgentId } from "../agents/agent-scope.js";
import { mainJobRunsIsolated, readOnlyHarnessArcCheck } from "../agents/harness-permissions/index.js";
import { jailedAgentTimerDropReason } from "../agents/sandbox/jailed-timers.js";
import { SessionInputTargetNotFoundError } from "../agents/session-input/types.js";
import { narrowNoticeOriginForSession } from "../agents/turn-origin.js";
import { installBackupAdapters, type ScheduledTaskAdapter } from "../backup/scheduled-task-adapter.js";
import type { CliDeps } from "../cli/deps.js";
import { createOutboundSendDeps } from "../cli/outbound-send-deps.js";
import { loadConfig } from "../config/config.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  canonicalizeMainSessionAlias,
  resolveAgentIdFromSessionKey,
  resolveAgentMainSessionKey,
} from "../config/sessions.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { cronFailureTextFor, effectiveCronJobOrigin, isSameNormalizedCronTarget } from "../cron/creator-owner.js";
import {
  resolveCronDeliveryPlan,
  resolveFailureDestination,
  sendFailureNotificationAnnounce,
} from "../cron/delivery.js";
import { runCronIsolatedAgentTurn } from "../cron/isolated-agent.js";
import { resolveDeliveryTarget } from "../cron/isolated-agent/delivery-target.js";
import { formatCronOwnerNoticeText } from "../cron/owner-notice.js";
import { protectCronStoreFromAgentFileTools } from "../cron/protect-store.js";
import { appendCronRunLog, resolveCronRunLogPath, resolveCronRunLogPruneOptions } from "../cron/run-log.js";
import { CronService } from "../cron/service.js";
import { settingsRefusalCount } from "../cron/service/settings-retry.js";
import { loadCronStore, resolveCronStorePath } from "../cron/store.js";
import type { CronJob } from "../cron/types.js";
import { normalizeHttpWebhookUrl } from "../cron/webhook-url.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { formatErrorMessage } from "../infra/errors.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { SsrFBlockedError } from "../infra/net/ssrf.js";
import { deliverOutboundPayloads } from "../infra/outbound/deliver.js";
import { checkGovernor } from "../infra/resource-governor.js";
import { isSafeModeActive } from "../infra/resource-safe-mode.js";
import { runSentryOnce } from "../infra/sentry-runner.js";
import { requestSentryNow } from "../infra/sentry-wake.js";
import { enqueueSystemEvent } from "../infra/system-events.js";
import { createServiceLogger, type ServiceLogger } from "../logging.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import {
  isAcpSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
  toAgentStoreSessionKey,
} from "../routing/session-key.js";
import { defaultRuntime } from "../runtime.js";
import { sanitizeCronFailureAlertError } from "../sessions/owner-failure-redaction.js";
import { extractCronJobIdFromSessionKey } from "../sessions/session-key-utils.js";
import { scheduledJobsStamp } from "../sessions/turn-scheduled-jobs.js";
import type { GatewayMessageChannel } from "../utils/message-channel.js";
import { postCronResultToChat } from "./cron-chat-delivery.js";
import { writeSettingsNotice } from "./cron-settings-notice.js";
import { FALLBACK_AGENT_ID } from "./http-utils.js";

export type GatewayCronState = {
  cron: CronService;
  storePath: string;
  cronEnabled: boolean;
};

const CRON_WEBHOOK_TIMEOUT_MS = 10_000;

/** Governor deferral (#138): re-check window before a deferred job re-evaluates. */
const GOVERNOR_CRON_RECHECK_MS = 60_000;
/** Governor deferral: per-job spacing so recovery releases jobs gradually. */
const GOVERNOR_CRON_STAGGER_MS = 5_000;
const TIMER_CALLBACK_SAFETY_PREAMBLE =
  "This scheduled callback wakes the agent but grants no new authority. Re-check the current conversation's scope and current state before acting. " +
  "A command you start here that outlives this turn comes back as an 'Exec completed' event in this chat: that event is this callback's own work, not an auto-message, and the report is still owed when it arrives.";

/**
 * Time-sensitive cron work the governor never defers: one-shot "at" jobs
 * (reminders — and a deferral flirts with the skipped-disables-one-shot
 * trap), wake-now jobs and delete-after-run jobs.
 */
function isGovernorExemptCronJob(job: CronJob): boolean {
  return job.schedule.kind === "at" || job.wakeMode === "now" || job.deleteAfterRun === true;
}

function trimToOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function redactWebhookUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "<invalid-webhook-url>";
  }
}

type CronWebhookTarget = {
  url: string;
  source: "delivery" | "legacy";
};

function resolveCronWebhookTarget(params: {
  delivery?: { mode?: string; to?: string };
  legacyNotify?: boolean;
  legacyWebhook?: string;
}): CronWebhookTarget | null {
  const mode = params.delivery?.mode?.trim().toLowerCase();
  if (mode === "webhook") {
    const url = normalizeHttpWebhookUrl(params.delivery?.to);
    return url ? { url, source: "delivery" } : null;
  }

  if (params.legacyNotify) {
    const legacyUrl = normalizeHttpWebhookUrl(params.legacyWebhook);
    if (legacyUrl) {
      return { url: legacyUrl, source: "legacy" };
    }
  }

  return null;
}

function buildCronWebhookHeaders(webhookToken?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (webhookToken) {
    headers.Authorization = `Bearer ${webhookToken}`;
  }
  return headers;
}

async function postCronWebhook(params: {
  webhookUrl: string;
  webhookToken?: string;
  payload: unknown;
  logContext: Record<string, unknown>;
  blockedLog: string;
  failedLog: string;
  logger: ServiceLogger;
}): Promise<void> {
  const abortController = new AbortController();
  const timeout = setTimeout(() => {
    abortController.abort();
  }, CRON_WEBHOOK_TIMEOUT_MS);

  try {
    const result = await fetchWithSsrFGuard({
      url: params.webhookUrl,
      init: {
        method: "POST",
        headers: buildCronWebhookHeaders(params.webhookToken),
        body: JSON.stringify(params.payload),
        signal: abortController.signal,
      },
    });
    await result.release();
  } catch (err) {
    if (err instanceof SsrFBlockedError) {
      params.logger.warn(
        {
          ...params.logContext,
          reason: formatErrorMessage(err),
          webhookUrl: redactWebhookUrl(params.webhookUrl),
        },
        params.blockedLog,
      );
    } else {
      params.logger.warn(
        {
          ...params.logContext,
          err: formatErrorMessage(err),
          webhookUrl: redactWebhookUrl(params.webhookUrl),
        },
        params.failedLog,
      );
    }
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Ordered candidate chats for a scheduler owner notice, dropping non-ACP chats
 * whose agent cannot run natively on Arc so delivery falls back to the maker
 * or default main chat without depending on another layer's refusal. A notice
 * that starts no turn (`startsNoTurn`) also keeps a chat whose agent's settings
 * could not be read: nothing runs there, and the owner still sees it.
 */
export function resolveCronOwnerNoticeCandidates(params: {
  primarySessionKey: string;
  makerSessionKey?: string;
  defaultMainSessionKey: string;
  startsNoTurn?: boolean;
}): string[] {
  const unique = [params.primarySessionKey, params.makerSessionKey?.trim(), params.defaultMainSessionKey].filter(
    (key, idx, list): key is string => Boolean(key) && list.indexOf(key) === idx,
  );
  return unique.filter((sessionKey) => {
    if (isAcpSessionKey(sessionKey)) {
      return true;
    }
    const targetAgentId = parseAgentSessionKey(sessionKey)?.agentId;
    if (!targetAgentId) {
      return true;
    }
    const check = readOnlyHarnessArcCheck(targetAgentId);
    return (
      check.allowed ||
      (params.startsNoTurn === true && check.code === "harness_settings_unreadable" && check.readFailed === true)
    );
  });
}

/** Whether this gateway runs its scheduler at all. */
function cronSchedulerEnabled(cfg: PlayerOneConfig): boolean {
  return process.env.PLAYER_ONE_SKIP_CRON !== "1" && cfg.cron?.enabled !== false;
}

export function buildGatewayCronService(params: {
  cfg: ReturnType<typeof loadConfig>;
  deps: CliDeps;
  broadcast: (event: string, payload: unknown, opts?: { dropIfSlow?: boolean }) => void;
}): GatewayCronState {
  const cronLogger = createServiceLogger({ module: "cron" });
  const storePath = resolveCronStorePath(params.cfg.cron?.store);
  protectCronStoreFromAgentFileTools(storePath);
  const cronEnabled = cronSchedulerEnabled(params.cfg);

  const resolveCronAgent = (requested?: string | null) => {
    const runtimeConfig = loadConfig();
    const normalized = typeof requested === "string" && requested.trim() ? normalizeAgentId(requested) : undefined;
    const hasAgent =
      normalized !== undefined &&
      Array.isArray(runtimeConfig.agents?.list) &&
      runtimeConfig.agents.list.some(
        (entry) => entry && typeof entry.id === "string" && normalizeAgentId(entry.id) === normalized,
      );
    const agentId = hasAgent ? normalized : resolveDefaultAgentId(runtimeConfig);
    return { agentId, cfg: runtimeConfig };
  };

  const resolveCronSessionKey = (params: {
    runtimeConfig: ReturnType<typeof loadConfig>;
    agentId: string;
    requestedSessionKey?: string | null;
  }) => {
    const requested = params.requestedSessionKey?.trim();
    if (!requested) {
      return resolveAgentMainSessionKey({
        cfg: params.runtimeConfig,
        agentId: params.agentId,
      });
    }
    const candidate = toAgentStoreSessionKey({
      agentId: params.agentId,
      requestKey: requested,
      mainKey: params.runtimeConfig.session?.mainKey,
    });
    const canonical = canonicalizeMainSessionAlias({
      cfg: params.runtimeConfig,
      agentId: params.agentId,
      sessionKey: candidate,
    });
    if (canonical !== "global") {
      const sessionAgentId = resolveAgentIdFromSessionKey(canonical);
      if (normalizeAgentId(sessionAgentId) !== normalizeAgentId(params.agentId)) {
        return resolveAgentMainSessionKey({
          cfg: params.runtimeConfig,
          agentId: params.agentId,
        });
      }
    }
    return canonical;
  };

  const resolveCronWakeTarget = (opts?: { agentId?: string; sessionKey?: string | null }) => {
    const runtimeConfig = loadConfig();
    const requestedAgentId = opts?.agentId ? resolveCronAgent(opts.agentId).agentId : undefined;
    const derivedAgentId =
      requestedAgentId ??
      (opts?.sessionKey ? normalizeAgentId(resolveAgentIdFromSessionKey(opts.sessionKey)) : undefined);
    const agentId = derivedAgentId || undefined;
    const sessionKey =
      opts?.sessionKey && agentId
        ? resolveCronSessionKey({
            runtimeConfig,
            agentId,
            requestedSessionKey: opts.sessionKey,
          })
        : undefined;
    return { runtimeConfig, agentId, sessionKey };
  };

  const defaultAgentId = resolveDefaultAgentId(params.cfg);
  const runLogPrune = resolveCronRunLogPruneOptions(params.cfg.cron?.runLog);
  const resolveSessionStorePath = (agentId?: string) =>
    resolveStorePath(params.cfg.session?.store, {
      agentId: agentId ?? defaultAgentId,
    });
  const sessionStorePath = resolveSessionStorePath(defaultAgentId);
  const warnedLegacyWebhookJobs = new Set<string>();
  const sessionInputRuntime = createPluginRuntime({
    allowGatewaySessionInputBinding: true,
  }).sessionInput;

  const cron = new CronService({
    storePath,
    cronEnabled,
    cronConfig: params.cfg.cron,
    defaultAgentId,
    loadConfig,
    isAgentIdAllowed: (agentId) => {
      const runtimeConfig = loadConfig();
      return agentId !== FALLBACK_AGENT_ID && !isEngramAgentId(agentId) && isRegisteredAgentId(runtimeConfig, agentId);
    },
    resolveSessionStorePath,
    sessionStorePath,
    enqueueSystemEvent: (text, opts) => {
      const { agentId, cfg: runtimeConfig } = resolveCronAgent(opts?.agentId);
      const sessionKey = resolveCronSessionKey({
        runtimeConfig,
        agentId,
        requestedSessionKey: opts?.sessionKey,
      });
      const isOperatorOrigin = opts?.origin === "operator";
      enqueueSystemEvent(text, {
        sessionKey,
        contextKey: opts?.contextKey,
        // Only positively operator-originated cron events carry owner authority; an unstamped event fails closed.
        ...(isOperatorOrigin ? { runAuthority: "owner" as const } : {}),
        // The origin of the turn that set the job: the heartbeat it wakes carries it, and the jobs it descends from.
        ...(opts?.origin ? { origin: opts.origin } : {}),
        ...scheduledJobsStamp(opts),
      });
    },
    requestSentryNow: (opts) => {
      const { agentId, sessionKey } = resolveCronWakeTarget(opts);
      requestSentryNow({
        reason: opts?.reason,
        agentId,
        sessionKey,
      });
    },
    runSentryOnce: async (opts) => {
      const { runtimeConfig, agentId, sessionKey } = resolveCronWakeTarget(opts);
      // Merge cron-supplied sentry overrides (e.g. target: "last") with the
      // fully resolved agent sentry config so cron-triggered heartbeats
      // respect agent-specific overrides (agents.list[].sentry) before
      // falling back to agents.defaults.sentry.
      const agentEntry =
        Array.isArray(runtimeConfig.agents?.list) &&
        runtimeConfig.agents.list.find(
          (entry) => entry && typeof entry.id === "string" && normalizeAgentId(entry.id) === agentId,
        );
      const agentHeartbeat = agentEntry && typeof agentEntry === "object" ? agentEntry.sentry : undefined;
      const baseHeartbeat = {
        ...runtimeConfig.agents?.defaults?.sentry,
        ...agentHeartbeat,
      };
      const heartbeatOverride = opts?.sentry ? { ...baseHeartbeat, ...opts.sentry } : undefined;
      return await runSentryOnce({
        cfg: runtimeConfig,
        reason: opts?.reason,
        agentId,
        sessionKey,
        sentry: heartbeatOverride,
        deps: { ...params.deps, runtime: defaultRuntime },
        ...(opts?.onActed ? { onActed: opts.onActed } : {}),
      });
    },
    deliverSessionInput: async ({ sessionKey, idempotencyKey, systemMessage, data, route, origin }) => {
      try {
        const receipt = await sessionInputRuntime.deliver({
          sessionKey,
          idempotencyKey,
          input: {
            kind: "system",
            type: "timer-callback",
            text: `${TIMER_CALLBACK_SAFETY_PREAMBLE}\n\n${systemMessage}`,
            data,
            // The origin of the turn that set the timer, which this turn carries.
            ...(origin ? { origin } : {}),
          },
          // The route the timer was set from: a report asked for on Telegram
          // is answered on Telegram, the way an exec-approval follow-up
          // answers where the approval was asked (#725).
          ...(route
            ? {
                delivery: {
                  deliver: true,
                  channel: route.channel as GatewayMessageChannel,
                  to: route.to,
                  ...(route.accountId ? { accountId: route.accountId } : {}),
                  ...(route.threadId !== undefined ? { threadId: route.threadId } : {}),
                },
              }
            : {}),
        });
        return receipt.status === "dropped" ? "dropped" : "accepted";
      } catch (error) {
        if (error instanceof SessionInputTargetNotFoundError) {
          return "dropped";
        }
        throw error;
      }
    },
    // A main job runs on its own unless the operator made it or the chat it wakes is its maker's own (G4).
    mainJobRunsIsolated: (job) => {
      const { agentId, cfg: runtimeConfig } = resolveCronAgent(job.agentId);
      return mainJobRunsIsolated({
        job,
        wokenSessionKey: resolveCronSessionKey({
          runtimeConfig,
          agentId,
          requestedSessionKey: job.sessionKey,
        }),
      });
    },
    runIsolatedAgentJob: async ({ job, message, abortSignal, onActed }) => {
      const { agentId, cfg: runtimeConfig } = resolveCronAgent(job.agentId);
      let sessionKey = `cron:${job.id}`;
      if (job.sessionTarget.startsWith("session:")) {
        const customSessionId = job.sessionTarget.slice(8).trim();
        if (customSessionId) {
          sessionKey = customSessionId;
        }
      }
      return await runCronIsolatedAgentTurn({
        cfg: runtimeConfig,
        deps: params.deps,
        job,
        message,
        abortSignal,
        agentId,
        sessionKey,
        lane: "cron",
        ...(onActed ? { onActed } : {}),
      });
    },
    // A task that posts into its chat: the chat it recorded, and no other.
    postCronResultToChat: ({ sessionKey, post }) => postCronResultToChat({ sessionKey, post }),
    notifyCronJobOwner: async ({ job, notice }) => {
      // The owner's chat, resolved the way every other cron wake resolves it:
      // the chat the task is bound to, else the agent's main session. If that
      // session cannot receive notices (for example a harness agent's non-ACP
      // session), fall back to the job's maker session and then the default
      // agent's main session so the owner still sees the alert.
      const { agentId, cfg: runtimeConfig } = resolveCronAgent(job.agentId);
      const primarySessionKey = resolveCronSessionKey({
        runtimeConfig,
        agentId,
        requestedSessionKey: job.sessionKey,
      });
      const defaultMainSessionKey = resolveAgentMainSessionKey({
        cfg: runtimeConfig,
        agentId: resolveDefaultAgentId(runtimeConfig),
      });
      const candidates = resolveCronOwnerNoticeCandidates({
        primarySessionKey,
        makerSessionKey: job.makerSessionKey,
        defaultMainSessionKey,
        startsNoTurn: notice.settingsUnreadable === true,
      });
      if (notice.settingsUnreadable) {
        return await writeSettingsNotice({
          sessionKeys: candidates,
          notice,
          readRetry: async () => await cron.readSettingsRefusalRetry(notice.jobId, notice.runAtMs),
        });
      }
      const jobOrigin = effectiveCronJobOrigin(job, runtimeConfig);
      for (const sessionKey of candidates) {
        const noticeStamp = narrowNoticeOriginForSession({
          sessionKey,
          ...(jobOrigin ? { origin: jobOrigin } : {}),
        });
        try {
          const receipt = await sessionInputRuntime.deliver({
            sessionKey,
            // One notice per run, so a redelivery after a restart is discarded
            // rather than said twice.
            idempotencyKey: `cron:${job.id}:owner-notice:${notice.runAtMs}`,
            input: {
              kind: "system",
              type: "scheduled-task-alert",
              ...noticeStamp,
              text: formatCronOwnerNoticeText(notice),
              severity: notice.outcome === "recovered" ? "info" : "warn",
              data: {
                source: "cron-owner-notice",
                originRecorded: true,
                jobId: notice.jobId,
                jobName: notice.jobName,
                outcome: notice.outcome,
                runAtMs: notice.runAtMs,
                failureCount: notice.failureCount,
                ...(notice.timeoutSeconds === undefined ? {} : { timeoutSeconds: notice.timeoutSeconds }),
                ...(notice.reason === undefined ? {} : { reason: notice.reason }),
                ...(notice.readOnlyAgent ? { readOnlyAgent: notice.readOnlyAgent } : {}),
                ...(notice.acted ? { acted: true } : {}),
                ...(notice.mainChat ? { mainChat: true } : {}),
              },
            },
          });
          if (receipt.status !== "dropped") {
            return "accepted";
          }
        } catch (error) {
          if (error instanceof SessionInputTargetNotFoundError) {
            continue;
          }
          throw error;
        }
      }
      return "dropped";
    },
    sendCronFailureAlert: async ({ job, text, ownerText, channel, to, mode, accountId }) => {
      const { agentId, cfg: runtimeConfig } = resolveCronAgent(job.agentId);
      const webhookToken = trimToOptionalString(params.cfg.cron?.webhookToken);

      // Webhook mode requires a URL - fail closed if missing
      if (mode === "webhook" && !to) {
        cronLogger.warn({ jobId: job.id }, "cron: failure alert webhook mode requires URL, skipping");
        return;
      }

      if (mode === "webhook" && to) {
        const webhookUrl = normalizeHttpWebhookUrl(to);
        if (webhookUrl) {
          await postCronWebhook({
            webhookUrl,
            webhookToken,
            payload: {
              jobId: job.id,
              jobName: job.name,
              message: text,
            },
            logContext: { jobId: job.id },
            blockedLog: "cron: failure alert webhook blocked by SSRF guard",
            failedLog: "cron: failure alert webhook failed",
            logger: cronLogger,
          });
        } else {
          cronLogger.warn(
            {
              jobId: job.id,
              webhookUrl: redactWebhookUrl(to),
            },
            "cron: failure alert webhook URL is invalid, skipping",
          );
        }
        return;
      }

      const target = await resolveDeliveryTarget(runtimeConfig, agentId, {
        channel,
        to,
        accountId,
      });
      if (!target.ok) {
        throw target.error;
      }
      // An alert sent to a distinct place explicitly chosen for alerts carries the reason.
      // One that falls back to (or resolves to) the job's own recipient, or cannot be distinguished from it,
      // carries the reason for the owner alone. Only the owner's own chat reads the detail of a model failure.
      const alertTo = trimToOptionalString(job.failureAlert ? job.failureAlert.to : undefined);
      const primaryPlan = resolveCronDeliveryPlan(job);
      let chosen = false;
      if (alertTo !== undefined) {
        if (!primaryPlan.requested) {
          chosen = true;
        } else {
          try {
            const primaryTarget = await resolveDeliveryTarget(runtimeConfig, agentId, {
              channel: primaryPlan.channel,
              to: primaryPlan.to,
              accountId: primaryPlan.accountId,
              sessionKey: job.sessionKey,
            });
            if (primaryTarget.ok && !isSameNormalizedCronTarget(target, primaryTarget)) {
              chosen = true;
            }
          } catch {
            chosen = false;
          }
        }
      }
      await deliverOutboundPayloads({
        cfg: runtimeConfig,
        channel: target.channel,
        to: target.to,
        accountId: target.accountId,
        threadId: target.threadId,
        payloads: [{ text: cronFailureTextFor(runtimeConfig, target, ownerText, chosen ? text : undefined) }],
        deps: createOutboundSendDeps(params.deps),
      });
    },
    skipStartupCatchup: () => isSafeModeActive(),
    // Timers set in sandboxed agents' chats before `timer` left the jail
    // (operator ruling, 2026-10-20): removed before the catch-up can run one.
    dropOnStart: (job) => jailedAgentTimerDropReason(job),
    planGovernorDeferral: ({ jobs, nowMs }) => {
      // Partition exemptions FIRST: a tick whose due batch is entirely
      // exempt must not consult (and thus not count) a governor decision —
      // nothing would be deferred. One posture decision per tick batch; the
      // governor records visibility events and handles dark mode
      // (wouldDeny=true, allow=true) itself.
      const deferrable = jobs.filter((job) => !isGovernorExemptCronJob(job));
      if (deferrable.length === 0) {
        return { run: jobs, defer: [] };
      }
      const decision = checkGovernor("cron");
      if (decision.allow) {
        return { run: jobs, defer: [] };
      }
      const reason = decision.reason ?? "memory pressure: run deferred by the load governor";
      const run = jobs.filter((job) => isGovernorExemptCronJob(job));
      const defer = deferrable.map((job, index) => ({
        job,
        reason,
        resumeAtMs: nowMs + GOVERNOR_CRON_RECHECK_MS + GOVERNOR_CRON_STAGGER_MS * index,
      }));
      return { run, defer };
    },
    log: createServiceLogger({ module: "cron", storePath }),
    onEvent: (evt) => {
      params.broadcast("cron", evt, { dropIfSlow: true });
      if (evt.action === "finished") {
        const webhookToken = trimToOptionalString(params.cfg.cron?.webhookToken);
        const legacyWebhook = trimToOptionalString(params.cfg.cron?.webhook);
        const job = cron.getJob(evt.jobId);
        const legacyNotify = (job as { notify?: unknown } | undefined)?.notify === true;
        const webhookTarget = resolveCronWebhookTarget({
          delivery:
            job?.delivery && typeof job.delivery.mode === "string"
              ? { mode: job.delivery.mode, to: job.delivery.to }
              : undefined,
          legacyNotify,
          legacyWebhook,
        });

        if (!webhookTarget && job?.delivery?.mode === "webhook") {
          cronLogger.warn(
            {
              jobId: evt.jobId,
              deliveryTo: job.delivery.to,
            },
            "cron: skipped webhook delivery, delivery.to must be a valid http(s) URL",
          );
        }

        if (webhookTarget?.source === "legacy" && !warnedLegacyWebhookJobs.has(evt.jobId)) {
          warnedLegacyWebhookJobs.add(evt.jobId);
          cronLogger.warn(
            {
              jobId: evt.jobId,
              legacyWebhook: redactWebhookUrl(webhookTarget.url),
            },
            "cron: deprecated notify+cron.webhook fallback in use, migrate to delivery.mode=webhook with delivery.to",
          );
        }

        if (webhookTarget && evt.summary) {
          const safeWebhookError = typeof evt.error === "string" ? sanitizeCronFailureAlertError(evt.error) : undefined;
          const webhookPayload =
            safeWebhookError !== undefined && safeWebhookError !== evt.error
              ? { ...evt, error: safeWebhookError }
              : evt;
          void (async () => {
            await postCronWebhook({
              webhookUrl: webhookTarget.url,
              webhookToken,
              payload: webhookPayload,
              logContext: { jobId: evt.jobId },
              blockedLog: "cron: webhook delivery blocked by SSRF guard",
              failedLog: "cron: webhook delivery failed",
              logger: cronLogger,
            });
          })();
        }

        // A job waiting for its agent's settings is reported at its first refusal, not at every try after it.
        if (evt.status === "error" && job && settingsRefusalCount(job) <= 1) {
          const failureDest = resolveFailureDestination(job, params.cfg.cron?.failureDestination);
          if (failureDest) {
            const isBestEffort =
              job.delivery?.bestEffort === true ||
              (job.payload.kind === "agentTurn" && job.payload.bestEffortDeliver === true);

            if (!isBestEffort) {
              const safeError = sanitizeCronFailureAlertError(evt.error);
              const failureMessage = `Cron job "${job.name}" failed: ${safeError}`;
              const failurePayload = {
                jobId: job.id,
                jobName: job.name,
                message: failureMessage,
                status: evt.status,
                error: safeError,
                runAtMs: evt.runAtMs,
                durationMs: evt.durationMs,
                nextRunAtMs: evt.nextRunAtMs,
              };

              if (failureDest.mode === "webhook" && failureDest.to) {
                const webhookUrl = normalizeHttpWebhookUrl(failureDest.to);
                if (webhookUrl) {
                  void (async () => {
                    await postCronWebhook({
                      webhookUrl,
                      webhookToken,
                      payload: failurePayload,
                      logContext: { jobId: evt.jobId },
                      blockedLog: "cron: failure destination webhook blocked by SSRF guard",
                      failedLog: "cron: failure destination webhook failed",
                      logger: cronLogger,
                    });
                  })();
                } else {
                  cronLogger.warn(
                    {
                      jobId: evt.jobId,
                      webhookUrl: redactWebhookUrl(failureDest.to),
                    },
                    "cron: failure destination webhook URL is invalid, skipping",
                  );
                }
              } else if (failureDest.mode === "announce") {
                const { agentId, cfg: runtimeConfig } = resolveCronAgent(job.agentId);
                const destTo = trimToOptionalString(failureDest.to);
                const primaryPlan = resolveCronDeliveryPlan(job);
                void (async () => {
                  let primaryTarget:
                    | { channel: string; to: string; accountId?: string; threadId?: string | number }
                    | undefined;
                  if (destTo !== undefined && primaryPlan.requested) {
                    try {
                      const resolvedPrimary = await resolveDeliveryTarget(runtimeConfig, agentId, {
                        channel: primaryPlan.channel,
                        to: primaryPlan.to,
                        accountId: primaryPlan.accountId,
                        sessionKey: job.sessionKey,
                      });
                      if (resolvedPrimary.ok) {
                        primaryTarget = resolvedPrimary;
                      }
                    } catch {
                      primaryTarget = undefined;
                    }
                  }
                  await sendFailureNotificationAnnounce(
                    params.deps,
                    runtimeConfig,
                    agentId,
                    job.id,
                    {
                      channel: failureDest.channel,
                      to: failureDest.to,
                      accountId: failureDest.accountId,
                    },
                    // As for an alert: a destination explicitly chosen for failures (and distinct from any channel
                    // delivery recipient on the job) carries the job name and reason.
                    (target) => {
                      const ownersReason = `[Cron Failure] Cron job "${job.name}" failed: ${evt.error?.trim() || "unknown error"}`;
                      const distinctChosen =
                        destTo !== undefined &&
                        (!primaryPlan.requested ||
                          (primaryTarget !== undefined && !isSameNormalizedCronTarget(target, primaryTarget)));
                      return cronFailureTextFor(
                        runtimeConfig,
                        target,
                        ownersReason,
                        distinctChosen ? `[Cron Failure] ${failureMessage}` : undefined,
                      );
                    },
                  );
                })();
              }
            }
          }
        }

        const logPath = resolveCronRunLogPath({
          storePath,
          jobId: evt.jobId,
        });
        void appendCronRunLog(
          logPath,
          {
            ts: Date.now(),
            jobId: evt.jobId,
            action: "finished",
            status: evt.status,
            error: evt.error,
            summary: evt.summary,
            delivered: evt.delivered,
            deliveryStatus: evt.deliveryStatus,
            deliveryError: evt.deliveryError,
            sessionId: evt.sessionId,
            sessionKey: evt.sessionKey,
            runAtMs: evt.runAtMs,
            durationMs: evt.durationMs,
            nextRunAtMs: evt.nextRunAtMs,
            model: evt.model,
            provider: evt.provider,
            usage: evt.usage,
            modelNotice: evt.modelNotice,
          },
          runLogPrune,
        ).catch((err) => {
          cronLogger.warn({ err: String(err), logPath }, "cron: run log append failed");
        });
      }
    },
  });
  // The backup domain reads scheduled tasks through this service (exports,
  // restores, the fresh check of a pull): installed here, the one place every
  // path shares, so none depends on another call having run first.
  installBackupAdapters({ scheduledTasks: cron as unknown as ScheduledTaskAdapter });

  return { cron, storePath, cronEnabled };
}

/**
 * Whether `sessionKey` is the own session (`agent:<id>:cron:<jobId>`, not a helper below it) of a one-time job the
 * scheduler acts on as it starts: it stops a job that had acted, switched off or not, and starts an enabled one that
 * is due. The restart recovery then leaves the cut-off turn alone. It resumes the turn of any other job, as with the
 * scheduler off. Read before the scheduler starts, so the store is as the last gateway left it.
 */
export async function oneTimeCronJobOwnsSession(
  cfg: PlayerOneConfig,
  sessionKey: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (!cronSchedulerEnabled(cfg) || /:subagent:/iu.test(sessionKey)) {
    return false;
  }
  const jobId = extractCronJobIdFromSessionKey(sessionKey);
  if (!jobId) {
    return false;
  }
  const store = await loadCronStore(resolveCronStorePath(cfg.cron?.store));
  const job = store.jobs.find((entry) => entry.id === jobId);
  if (job?.schedule.kind !== "at") {
    return false;
  }
  const { actedAtMs, nextRunAtMs } = job.state ?? {};
  return typeof actedAtMs === "number" || (job.enabled && typeof nextRunAtMs === "number" && nextRunAtMs <= nowMs);
}
