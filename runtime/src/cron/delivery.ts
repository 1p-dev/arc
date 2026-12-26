import type { CliDeps } from "../cli/deps.js";
import { createOutboundSendDeps } from "../cli/outbound-send-deps.js";
import type { CronFailureDestinationConfig } from "../config/types.cron.js";
import type { PlayerOneConfig } from "../config/types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { deliverOutboundPayloads } from "../infra/outbound/deliver.js";
import { resolveAgentOutboundIdentity } from "../infra/outbound/identity.js";
import { buildOutboundSessionContext } from "../infra/outbound/session-context.js";
import { createServiceLogger, type ServiceLogger } from "../logging.js";
import { normalizeCronTargetId } from "./creator-owner.js";
import { normalizeAccountId, normalizeChannel, normalizeTo } from "./delivery-plan.js";
import { resolveDeliveryTarget } from "./isolated-agent/delivery-target.js";
import type { CronDelivery, CronJob, CronMessageChannel } from "./types.js";

// The plan lives in its own light module; the run path, the timer and their
// test harness read it from here.
export { type CronDeliveryPlan, resolveCronDeliveryPlan } from "./delivery-plan.js";

export type CronFailureDeliveryPlan = {
  mode: "announce" | "webhook";
  channel?: CronMessageChannel;
  to?: string;
  accountId?: string;
};

export type CronFailureDestinationInput = {
  channel?: CronMessageChannel;
  to?: string;
  accountId?: string;
  mode?: "announce" | "webhook";
};

function normalizeFailureMode(value: unknown): "announce" | "webhook" | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "announce" || trimmed === "webhook") {
    return trimmed;
  }
  return undefined;
}

export function resolveFailureDestination(
  job: CronJob,
  globalConfig?: CronFailureDestinationConfig,
): CronFailureDeliveryPlan | null {
  const delivery = job.delivery;
  const jobFailureDest = delivery?.failureDestination as CronFailureDestinationInput | undefined;
  const hasJobFailureDest = jobFailureDest && typeof jobFailureDest === "object";

  let channel: CronMessageChannel | undefined;
  let to: string | undefined;
  let accountId: string | undefined;
  let mode: "announce" | "webhook" | undefined;

  // Start with global config as base
  if (globalConfig) {
    channel = normalizeChannel(globalConfig.channel);
    to = normalizeTo(globalConfig.to);
    accountId = normalizeAccountId(globalConfig.accountId);
    mode = normalizeFailureMode(globalConfig.mode);
  }

  // Override with job-level values if present
  if (hasJobFailureDest) {
    const jobChannel = normalizeChannel(jobFailureDest.channel);
    const jobTo = normalizeTo(jobFailureDest.to);
    const jobAccountId = normalizeAccountId(jobFailureDest.accountId);
    const jobMode = normalizeFailureMode(jobFailureDest.mode);
    const hasJobChannelField = "channel" in jobFailureDest;
    const hasJobToField = "to" in jobFailureDest;
    const hasJobAccountIdField = "accountId" in jobFailureDest;

    // Track if 'to' was explicitly set at job level
    const jobToExplicitValue = hasJobToField && jobTo !== undefined;

    // Respect explicit clears from partial patches.
    if (hasJobChannelField) {
      channel = jobChannel;
    }
    if (hasJobToField) {
      to = jobTo;
    }
    if (hasJobAccountIdField) {
      accountId = jobAccountId;
    }
    if (jobMode !== undefined) {
      // Mode was explicitly overridden - clear inherited 'to' since URL semantics differ
      // between announce (channel recipient) and webhook (HTTP endpoint)
      // But preserve explicit 'to' that was set at job level
      // Treat undefined global mode as "announce" for comparison
      const globalMode = globalConfig?.mode ?? "announce";
      if (!jobToExplicitValue && globalMode !== jobMode) {
        to = undefined;
      }
      mode = jobMode;
    }
  }

  if (!channel && !to && !accountId && !mode) {
    return null;
  }

  const resolvedMode = mode ?? "announce";

  // Webhook mode requires a URL
  if (resolvedMode === "webhook" && !to) {
    return null;
  }

  const result: CronFailureDeliveryPlan = {
    mode: resolvedMode,
    channel: resolvedMode === "announce" ? (channel ?? "last") : undefined,
    to,
    accountId,
  };

  if (delivery && isSameDeliveryTarget(delivery, result)) {
    return null;
  }

  return result;
}

function isSameDeliveryTarget(delivery: CronDelivery, failurePlan: CronFailureDeliveryPlan): boolean {
  const primaryMode = delivery.mode ?? "announce";
  if (primaryMode === "none") {
    return false;
  }

  const primaryChannel = delivery.channel;
  const primaryTo = delivery.to;
  const primaryAccountId = delivery.accountId;

  if (failurePlan.mode === "webhook") {
    return primaryMode === "webhook" && primaryTo?.trim() === failurePlan.to?.trim();
  }

  const primaryChannelNormalized = primaryChannel?.trim().toLowerCase() || "last";
  const failureChannelNormalized = failurePlan.channel?.trim().toLowerCase() || "last";
  if (failureChannelNormalized !== primaryChannelNormalized) {
    return false;
  }

  const primaryAccountNormalized = primaryAccountId?.trim().toLowerCase() ?? "";
  const failureAccountNormalized = failurePlan.accountId?.trim().toLowerCase() ?? "";
  if (primaryAccountNormalized !== failureAccountNormalized) {
    return false;
  }

  if (primaryTo && failurePlan.to) {
    const primaryId = normalizeCronTargetId(
      primaryChannelNormalized === "last" ? undefined : primaryChannelNormalized,
      primaryTo,
    );
    const failureId = normalizeCronTargetId(
      failureChannelNormalized === "last" ? undefined : failureChannelNormalized,
      failurePlan.to,
    );
    return Boolean(primaryId) && primaryId === failureId;
  }

  return failurePlan.to === primaryTo;
}

const FAILURE_NOTIFICATION_TIMEOUT_MS = 30_000;
// First use, not module load (see cron/store.ts for the import-cycle reason).
let cronDeliveryLoggerInstance: ServiceLogger | undefined;
function cronDeliveryLogger(): ServiceLogger {
  cronDeliveryLoggerInstance ??= createServiceLogger({ subsystem: "cron-delivery" });
  return cronDeliveryLoggerInstance;
}

export async function sendFailureNotificationAnnounce(
  deps: CliDeps,
  cfg: PlayerOneConfig,
  agentId: string,
  jobId: string,
  target: { channel?: string; to?: string; accountId?: string },
  /** The words for the target it resolves to. */
  messageFor: (target: { channel: string; to: string; accountId?: string; threadId?: string | number }) => string,
): Promise<void> {
  const resolvedTarget = await resolveDeliveryTarget(cfg, agentId, {
    channel: target.channel as CronMessageChannel | undefined,
    to: target.to,
    accountId: target.accountId,
  });

  if (!resolvedTarget.ok) {
    cronDeliveryLogger().warn(
      { error: resolvedTarget.error.message },
      "cron: failed to resolve failure destination target",
    );
    return;
  }

  const identity = resolveAgentOutboundIdentity(cfg, agentId);
  const session = buildOutboundSessionContext({
    cfg,
    agentId,
    sessionKey: `cron:${jobId}:failure`,
  });

  const abortController = new AbortController();
  const timeout = setTimeout(() => {
    abortController.abort();
  }, FAILURE_NOTIFICATION_TIMEOUT_MS);

  try {
    await deliverOutboundPayloads({
      cfg,
      channel: resolvedTarget.channel,
      to: resolvedTarget.to,
      accountId: resolvedTarget.accountId,
      threadId: resolvedTarget.threadId,
      payloads: [{ text: messageFor(resolvedTarget) }],
      session,
      identity,
      bestEffort: false,
      deps: createOutboundSendDeps(deps),
      abortSignal: abortController.signal,
    });
  } catch (err) {
    cronDeliveryLogger().warn(
      {
        err: formatErrorMessage(err),
        channel: resolvedTarget.channel,
        to: resolvedTarget.to,
      },
      "cron: failure destination announce failed",
    );
  } finally {
    clearTimeout(timeout);
  }
}
