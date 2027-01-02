import { randomUUID } from "node:crypto";
import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { isFailoverError } from "../../agents/failover-error.js";
import { isModelFallbackFailureError } from "../../agents/model-fallback-failure.js";
import { operatorTimeZoneForTurn, withholdsOperatorFacts } from "../../agents/prompt/operator-section.js";
import { failureTextForChat } from "../../agents/run-failure-for-chat.js";
import * as sessionInputDelivery from "../../agents/session-input/system-delivery.js";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import type { CliDeps } from "../../cli/deps.js";
import { createOutboundSendDeps } from "../../cli/outbound-send-deps.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { resolveAgentMainSessionKey, resolveMainSessionKeyFromConfig } from "../../config/sessions.js";
import { runCronIsolatedAgentTurn } from "../../cron/isolated-agent.js";
import { resolveDeliveryTarget } from "../../cron/isolated-agent/delivery-target.js";
import { shouldEnqueueCronMainSummary } from "../../cron/sentry-policy.js";
import type { CronJob } from "../../cron/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { deliverOutboundPayloads } from "../../infra/outbound/deliver.js";
import { resolveOutsideWakeMode } from "../../infra/outside-wake-limit.js";
import { requestSentryNow } from "../../infra/sentry-wake.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import { recordEndpointRunError } from "../../infra/webhook-endpoints.js";
import { redactSensitiveText } from "../../logging/redact.js";
import type { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { leadOwnerFailure } from "../../sessions/owner-failure-text.js";
import {
  normalizeHookDispatchSessionKey,
  type HookAgentDispatchPayload,
  type HookMessageChannel,
  type HooksConfigResolved,
} from "../hooks.js";
import { createHooksRequestHandler, type HookClientIpConfig } from "../server-http.js";

type SubsystemLogger = ReturnType<typeof createSubsystemLogger>;

export type HookNotifyDispatchPayload = {
  message: string;
  channel?: HookMessageChannel;
  to?: string;
  accountId?: string;
};

export type HookNotifyResult = { ok: true } | { ok: false; error: string; status: number };

// Bound the awaited notify delivery so a slow/hung channel API cannot hold the
// inbound HTTP request open indefinitely (gap G8 hardening).
const NOTIFY_DELIVERY_TIMEOUT_MS = 15_000;
export const HOOK_FAILURE_NOTICE_COOLDOWN_MS = 15 * 60_000;
const compactFact = (value: string, maxChars: number) => value.replaceAll(/\s+/g, " ").trim().slice(0, maxChars);
const thrownFailoverReason = (err: unknown) =>
  isModelFallbackFailureError(err) ? err.presentation.reason : isFailoverError(err) ? err.reason : undefined;

function formatNoticeTime(ms: number, timeZone?: string): string {
  const d = new Date(ms);
  try {
    const tz = timeZone || "UTC";
    const hm = d.toLocaleTimeString("en-US", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const dm = d.toLocaleDateString("en-GB", { timeZone: tz, day: "numeric", month: "short" });
    return `${hm.replace(/^24:/, "00:")} on ${dm}${timeZone && timeZone !== "UTC" ? "" : " UTC"}`;
  } catch {
    return `${d.toISOString().replace("T", " ").slice(0, 16)} UTC`;
  }
}

export function resolveHookClientIpConfig(cfg: PlayerOneConfig): HookClientIpConfig {
  return {
    trustedProxies: cfg.gateway?.trustedProxies,
    allowRealIpFallback: cfg.gateway?.allowRealIpFallback === true,
  };
}

export function createGatewayHooksRequestHandler(params: {
  deps: CliDeps;
  getHooksConfig: () => HooksConfigResolved | null;
  getClientIpConfig: () => HookClientIpConfig;
  bindHost: string;
  port: number;
  logHooks: SubsystemLogger;
}) {
  const { deps, getHooksConfig, getClientIpConfig, bindHost, port, logHooks } = params;
  const lastFailureNotice = new Map<string, { at: number; key?: string }>();

  const dispatchWakeHook = (value: { text: string; mode: "now" | "next-sentry" }) => {
    const sessionKey = resolveMainSessionKeyFromConfig();
    enqueueSystemEvent(value.text, { sessionKey, origin: "hook" });
    const effectiveMode = resolveOutsideWakeMode({
      callerKey: "hook",
      requestedMode: value.mode,
    });
    if (effectiveMode === "now") {
      requestSentryNow({ reason: "hook:wake" });
    }
  };

  // Lightweight inbound webhook -> notification (gap G8). Deliver a rendered
  // message straight to a channel using the same outbound resolution cron uses --
  // no agent turn, no flow. Awaited so the POST gets a real delivery verdict.
  const dispatchNotifyHook = async (value: HookNotifyDispatchPayload): Promise<HookNotifyResult> => {
    const cfg = loadConfig();
    const agentId = resolveDefaultAgentId(cfg);
    const target = await resolveDeliveryTarget(cfg, agentId, {
      channel: value.channel,
      to: value.to,
      accountId: value.accountId,
    });
    if (!target.ok) {
      // Keep the detailed resolution error (channel/account/config topology) in
      // the log only; return a generic message so a token holder cannot probe
      // deployment topology via crafted notify POSTs.
      logHooks.warn(`hook notify: could not resolve delivery target: ${formatErrorMessage(target.error)}`);
      return { ok: false, error: "could not resolve a delivery target", status: 400 };
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), NOTIFY_DELIVERY_TIMEOUT_MS);
    try {
      await deliverOutboundPayloads({
        cfg,
        channel: target.channel,
        to: target.to,
        accountId: target.accountId,
        threadId: target.threadId,
        payloads: [{ text: value.message }],
        deps: createOutboundSendDeps(deps),
        abortSignal: abort.signal,
      });
      return { ok: true };
    } catch (err) {
      const timedOut = abort.signal.aborted;
      logHooks.warn(`hook notify delivery ${timedOut ? "timed out" : "failed"}: ${formatErrorMessage(err)}`);
      return timedOut
        ? { ok: false, error: "notify delivery timed out", status: 504 }
        : { ok: false, error: "notify delivery failed", status: 502 };
    } finally {
      clearTimeout(timer);
    }
  };

  const dispatchAgentHook = (value: HookAgentDispatchPayload) => {
    const sessionKey = normalizeHookDispatchSessionKey({
      sessionKey: value.sessionKey,
      targetAgentId: value.agentId,
    });
    const mainSessionKey = resolveMainSessionKeyFromConfig();
    const jobId = randomUUID();
    const now = value.acceptedAtMs ?? Date.now();
    const job: CronJob = {
      id: jobId,
      agentId: value.agentId,
      name: value.name,
      enabled: true,
      createdAtMs: now,
      updatedAtMs: now,
      schedule: { kind: "at", at: new Date(now).toISOString() },
      sessionTarget: "isolated",
      wakeMode: value.wakeMode,
      payload: {
        kind: "agentTurn",
        message: value.message,
        model: value.model,
        thinking: value.thinking,
        timeoutSeconds: value.timeoutSeconds,
        deliver: value.deliver,
        channel: value.channel,
        to: value.to,
        allowUnsafeExternalContent: value.allowUnsafeExternalContent,
        externalContentSource: value.externalContentSource,
      },
      state: { nextRunAtMs: now },
    };

    const handleFailure = async (
      cfg: PlayerOneConfig,
      errorText: string,
      errorReason?: string,
      fallback?: [string, string],
    ) => {
      const endpointLabel = value.endpointName ? compactFact(value.endpointName, 80) : undefined;
      const hookLabel =
        !value.endpointName || value.endpointName === "agent" ? "agent" : compactFact(value.name, 80) || "Hook";
      const endpointError = compactFact(redactSensitiveText(errorText), 300) || "hook run failed";
      logHooks.warn(
        `hook agent failed (hook=${JSON.stringify(hookLabel)}${errorReason ? ` (${errorReason})` : ""}): ${endpointError}`,
      );
      if (value.endpointId || value.endpointName) {
        recordEndpointRunError({ id: value.endpointId, name: value.endpointName }, endpointError, now);
      }
      const failedAtMs = Date.now();
      const agentId = value.agentId?.trim() || parseAgentSessionKey(sessionKey)?.agentId || resolveDefaultAgentId(cfg);
      const targetKey = cfg.session?.scope === "global" ? "global" : resolveAgentMainSessionKey({ cfg, agentId });
      const rateKey = `${targetKey}\0${value.endpointId ? `id:${value.endpointId}` : `name:${value.endpointName ?? "agent"}`}`;
      const prev = lastFailureNotice.get(rateKey);
      if (prev && failedAtMs - prev.at < HOOK_FAILURE_NOTICE_COOLDOWN_MS) {
        return;
      }
      const pending = prev?.key
        ? await sessionInputDelivery
            .getSystemSessionInputDeliveryStatus({ sessionKey: targetKey, idempotencyKey: prev.key })
            .catch(() => null)
        : null;
      if (pending?.status === "queued" || pending?.status === "processing" || lastFailureNotice.get(rateKey) !== prev) {
        return;
      }
      const oldest = lastFailureNotice.size >= 1_000 ? lastFailureNotice.keys().next().value : undefined;
      if (oldest !== undefined && !lastFailureNotice.has(rateKey)) {
        lastFailureNotice.delete(oldest);
      }
      const noticeKey = `hook:${jobId}:failed`;
      lastFailureNotice.set(rateKey, { at: failedAtMs, key: noticeKey });
      const mayReadReason =
        !withholdsOperatorFacts({ agentId, sessionKey: targetKey }) &&
        failureTextForChat(leadOwnerFailure("x"), targetKey) !== CONTACT_FAILURE_TEXT;
      const why =
        compactFact(endpointError.replace(/^(?:[A-Z][A-Za-z0-9]*Error:\s*)+/, ""), 240).replace(/\.+$/, "") ||
        "hook run failed";
      const which =
        endpointLabel && endpointLabel !== hookLabel ? `"${hookLabel}" (${endpointLabel})` : `"${hookLabel}"`;
      const when = formatNoticeTime(now, operatorTimeZoneForTurn({ agentId, sessionKey: targetKey }));
      const outcome = mayReadReason ? `its run failed: ${why}.` : "its run failed.";
      const text = `The webhook ${which} arrived at ${when}, but ${outcome} It won't be tried again. Its content isn't included here.`;
      const data: Record<string, unknown> = {
        source: "hook-failure",
        hookName: hookLabel,
        receivedAt: new Date(now).toISOString(),
      };
      if (mayReadReason && errorReason) {
        data.errorReason = errorReason;
      }
      try {
        const receipt = await sessionInputDelivery.deliverSystemSessionInput({
          sessionKey: targetKey,
          idempotencyKey: noticeKey,
          input: { kind: "system", type: "system-notice", origin: "hook", severity: "warn", text, data },
        });
        if (receipt?.status !== "dropped") {
          return;
        }
      } catch (noticeErr) {
        logHooks.warn(`hook failure notice fell back to main: ${formatErrorMessage(noticeErr)}`);
      }
      if (fallback) {
        if (lastFailureNotice.get(rateKey)?.at === failedAtMs) {
          lastFailureNotice.set(rateKey, { at: failedAtMs });
        }
        const eventText = `Hook ${compactFact(redactSensitiveText(value.name), 80) || "Hook"} (error): ${compactFact(redactSensitiveText(fallback[0]), 300) || "hook run failed"}`;
        enqueueSystemEvent(eventText, { sessionKey: mainSessionKey, origin: "hook" });
        if (resolveOutsideWakeMode({ callerKey: "hook", requestedMode: value.wakeMode }) === "now") {
          requestSentryNow({ reason: fallback[1] });
        }
      } else if (lastFailureNotice.get(rateKey)?.at === failedAtMs) {
        lastFailureNotice.delete(rateKey);
      }
    };

    const runId = randomUUID();
    void (async () => {
      let cfg: PlayerOneConfig = {};
      try {
        cfg = loadConfig();
        const result = await runCronIsolatedAgentTurn({
          cfg,
          deps,
          job,
          message: value.message,
          sessionKey,
          lane: "cron",
          deliveryContract: "shared",
          // A webhook's message, stamped where it enters.
          messageOrigin: "hook",
          ...(value.hookSourceId ? { hookSourceId: value.hookSourceId } : {}),
          ...(value.atGmailHook ? { atGmailHook: true as const } : {}),
          ...(value.projectId ? { projectId: value.projectId } : {}),
          inputProvenance: {
            kind: "internal_system",
            sourceChannel: "hook",
            sourceTool: "gateway.hooks.agent",
            origin: "hook",
          },
        });
        if (result.status === "error") {
          const detail = result.error?.trim() || result.deliveryError?.trim() || result.status;
          await handleFailure(
            cfg,
            detail,
            result.errorReason,
            result.delivered ? undefined : [detail, `hook:${jobId}`],
          );
          return;
        }
        const summary = result.summary?.trim() || result.error?.trim() || result.deliveryError?.trim() || result.status;
        const prefix = result.status === "ok" ? `Hook ${value.name}` : `Hook ${value.name} (${result.status})`;
        const shouldNotifyMain =
          !result.delivered &&
          (result.status !== "ok" ||
            (value.deliver && result.deliveryOutcome === "missed") ||
            shouldEnqueueCronMainSummary({
              summaryText: summary,
              deliveryRequested: value.deliver,
              delivered: result.delivered,
              deliveryAttempted: result.deliveryAttempted,
              suppressMainSummary: false,
              isCronSystemEvent: () => true,
            }));
        if (shouldNotifyMain) {
          enqueueSystemEvent(`${prefix}: ${summary}`.trim(), {
            sessionKey: mainSessionKey,
            origin: "hook",
          });
          const effectiveMode = resolveOutsideWakeMode({
            callerKey: "hook",
            requestedMode: value.wakeMode,
          });
          if (effectiveMode === "now") {
            requestSentryNow({ reason: `hook:${jobId}` });
          }
        }
      } catch (err) {
        await handleFailure(cfg, formatErrorMessage(err), thrownFailoverReason(err), [
          String(err),
          `hook:${jobId}:error`,
        ]);
      }
    })();

    return runId;
  };

  return createHooksRequestHandler({
    getHooksConfig,
    bindHost,
    port,
    logHooks,
    getClientIpConfig,
    dispatchAgentHook,
    dispatchWakeHook,
    dispatchNotifyHook,
  });
}
