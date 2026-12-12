import { randomUUID } from "node:crypto";
import { resolveDefaultAgentId } from "../../agents/agent-scope.js";
import type { CliDeps } from "../../cli/deps.js";
import { createOutboundSendDeps } from "../../cli/outbound-send-deps.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { resolveMainSessionKeyFromConfig } from "../../config/sessions.js";
import { runCronIsolatedAgentTurn } from "../../cron/isolated-agent.js";
import { resolveDeliveryTarget } from "../../cron/isolated-agent/delivery-target.js";
import type { CronJob } from "../../cron/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { deliverOutboundPayloads } from "../../infra/outbound/deliver.js";
import { resolveOutsideWakeMode } from "../../infra/outside-wake-limit.js";
import { requestSentryNow } from "../../infra/sentry-wake.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import type { createSubsystemLogger } from "../../logging/subsystem.js";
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
    const now = Date.now();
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

    const runId = randomUUID();
    void (async () => {
      try {
        const cfg = loadConfig();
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
          ...(value.projectId ? { projectId: value.projectId } : {}),
          inputProvenance: {
            kind: "internal_system",
            sourceChannel: "hook",
            sourceTool: "gateway.hooks.agent",
            origin: "hook",
          },
        });
        const summary = result.summary?.trim() || result.error?.trim() || result.status;
        const prefix = result.status === "ok" ? `Hook ${value.name}` : `Hook ${value.name} (${result.status})`;
        if (!result.delivered) {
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
        logHooks.warn(`hook agent failed: ${String(err)}`);
        enqueueSystemEvent(`Hook ${value.name} (error): ${String(err)}`, {
          sessionKey: mainSessionKey,
          origin: "hook",
        });
        const effectiveMode = resolveOutsideWakeMode({
          callerKey: "hook",
          requestedMode: value.wakeMode,
        });
        if (effectiveMode === "now") {
          requestSentryNow({ reason: `hook:${jobId}:error` });
        }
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
