import type { PlayerOneConfig } from "../../config/config.js";
import {
  checkChannelTriggerFireRate,
  isBotChannelMessage,
  isSelfEchoChannelMessage,
  resolveChannelTriggerRateLimits,
  subscriptionAllowsBotMessages,
} from "../ingress/channel-trigger-guards.js";
import { getAllFlowTriggerSubscriptions } from "../list.js";
/**
 * Emitting a provider event: validate it against the manifest, sanitise the
 * payload, enforce the declared rate limits, record it, and dispatch it to
 * every flow trigger that matches.
 *
 * The last piece of `plugin/src/flowProviderRuntime.ts` that could leave. What
 * stays there needs the plugin api: `registerFlowProviderGateway` registers
 * runtime methods, and `createFlowProviderBridgeHandlers` closes over the api
 * for the local bridge. This function stopped needing it in series 17n, when
 * the healing backend went on a slot and `fireCompiledTrigger` -- the only
 * reason `api` was ever threaded here -- stopped taking it.
 *
 * `sanitisePayload` is the boundary a provider's output crosses into a flow's
 * input, so it drops anything key-shaped rather than trusting the emitter.
 */
import {
  countFlowProviderEventsSince,
  disableFlowProvider,
  discoverFlowProviders,
  getFlowProvider,
  recordFlowProviderEvent,
  updateFlowProviderEventDispatch,
  type FlowProvider,
} from "../store/provider-registry.js";
import { subscriptionMatchesProviderEvent } from "./provider-approval.js";
import { fireCompiledTrigger } from "./trigger-fire.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function emitProviderEvent(params: {
  providerId: string;
  type: string;
  payload: unknown;
  dedupeKey?: string | null;
  occurredAt?: string | null;
  agentId?: string;
  cfg?: PlayerOneConfig;
}) {
  await discoverFlowProviders();
  const provider = getFlowProvider(params.providerId);
  if (!provider) {
    throw new Error(`provider not found: ${params.providerId}`);
  }
  validateEventType(provider, params.type);

  const payload = sanitisePayload(params.payload ?? {});
  if (provider.state === "disabled") {
    return recordFlowProviderEvent({
      providerId: provider.id,
      type: params.type,
      payload,
      dedupeKey: params.dedupeKey,
      occurredAt: params.occurredAt,
      state: provider.state,
      droppedReason: "provider_disabled",
    });
  }

  const event = recordFlowProviderEvent({
    providerId: provider.id,
    type: params.type,
    payload,
    dedupeKey: params.dedupeKey,
    occurredAt: params.occurredAt,
    state: provider.state,
    droppedReason: provider.state === "draft" ? "provider_draft" : null,
  });

  if (provider.state !== "active") {
    return event;
  }

  const rateBlock = enforceRateLimits(provider);
  if (rateBlock) {
    return updateFlowProviderEventDispatch({
      eventId: event.id,
      matchedFlowNames: [],
      startedRunIds: [],
      droppedReason: rateBlock,
    });
  }

  const channelMsg =
    params.type === "channel.message" && isPlainObject(payload) && isPlainObject(payload.message)
      ? payload.message
      : null;
  if (channelMsg && isSelfEchoChannelMessage(channelMsg)) {
    return updateFlowProviderEventDispatch({
      eventId: event.id,
      matchedFlowNames: [],
      startedRunIds: [],
      droppedReason: "self_echo",
    });
  }

  const subscriptions = (await getAllFlowTriggerSubscriptions({ workspaceId: provider.workspaceId }))
    .filter((subscription) => subscription.state === "active")
    .filter((subscription) => subscriptionMatchesProviderEvent(subscription, provider, params.type, payload));

  const matchedFlowNames: string[] = [];
  const startedRunIds: string[] = [];
  let lastDropReason: string | null = subscriptions.length === 0 ? "no_matching_flow_trigger" : null;

  for (const subscription of subscriptions) {
    if (channelMsg && isBotChannelMessage(channelMsg) && !subscriptionAllowsBotMessages(subscription.declaration)) {
      lastDropReason = "bot_message";
      continue;
    }
    if (channelMsg) {
      const limits = resolveChannelTriggerRateLimits({
        cfg: params.cfg,
        declaration: subscription.declaration,
      });
      const rateCheck = checkChannelTriggerFireRate({
        subscriptionId: subscription.id,
        channel: typeof channelMsg.channel === "string" ? channelMsg.channel : "",
        accountId: typeof channelMsg.accountId === "string" ? channelMsg.accountId : null,
        conversationId:
          typeof channelMsg.chatId === "string"
            ? channelMsg.chatId
            : typeof channelMsg.conversationId === "string"
              ? channelMsg.conversationId
              : null,
        limits,
      });
      if (!rateCheck.allowed) {
        lastDropReason = rateCheck.reason;
        continue;
      }
    }
    matchedFlowNames.push(subscription.flowName);
    const flowPayload = providerPayloadForFlowInput(payload);
    const outcome = await fireCompiledTrigger(subscription, {
      reason: "provider_event",
      trigger: {
        providerId: provider.id,
        providerName: provider.name,
        eventId: event.id,
        eventType: params.type,
        dedupeKey: params.dedupeKey ?? null,
        occurredAt: params.occurredAt ?? null,
      },
      payload: flowPayload,
      agentId: params.agentId,
    });
    if (outcome.ok && outcome.runId) {
      startedRunIds.push(outcome.runId);
    } else {
      lastDropReason = outcome.error ?? "flow_dispatch_failed";
    }
  }

  return updateFlowProviderEventDispatch({
    eventId: event.id,
    matchedFlowNames: [...new Set(matchedFlowNames)],
    startedRunIds,
    droppedReason: startedRunIds.length > 0 ? null : lastDropReason,
  });
}

function enforceRateLimits(provider: FlowProvider): string | null {
  const rateLimit = isPlainObject(provider.manifest.rateLimit) ? provider.manifest.rateLimit : {};
  const maxEventsPerMinute = positiveInteger(rateLimit.maxEventsPerMinute);
  const maxRunsPerMinute = positiveInteger(rateLimit.maxRunsPerMinute);
  if (!maxEventsPerMinute && !maxRunsPerMinute) {
    return null;
  }

  const sinceIso = new Date(Date.now() - 60_000).toISOString();
  if (maxEventsPerMinute) {
    const recentEvents = countFlowProviderEventsSince({
      providerId: provider.id,
      sinceIso,
    });
    if (recentEvents > maxEventsPerMinute) {
      disableFlowProvider({
        providerId: provider.id,
        reason: `Provider exceeded maxEventsPerMinute (${maxEventsPerMinute})`,
      });
      return "provider_rate_limited";
    }
  }
  if (maxRunsPerMinute) {
    const recentRuns = countFlowProviderEventsSince({
      providerId: provider.id,
      sinceIso,
      startedOnly: true,
    });
    if (recentRuns >= maxRunsPerMinute) {
      disableFlowProvider({
        providerId: provider.id,
        reason: `Provider exceeded maxRunsPerMinute (${maxRunsPerMinute})`,
      });
      return "provider_run_rate_limited";
    }
  }
  return null;
}

function providerPayloadForFlowInput(payload: unknown): Record<string, unknown> {
  return isPlainObject(payload) ? payload : { value: payload };
}

function validateEventType(provider: FlowProvider, type: string): void {
  const eventTypes = Array.isArray(provider.manifest.eventTypes)
    ? provider.manifest.eventTypes.filter((value): value is string => typeof value === "string")
    : [];
  if (eventTypes.length > 0 && !eventTypes.includes(type)) {
    throw new Error(`provider ${provider.name} cannot emit event type ${type}`);
  }
}

function sanitisePayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitisePayload);
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (/(secret|password|token|api[_-]?key|authorization)/i.test(key)) {
      out[key] = "[redacted]";
    } else {
      out[key] = sanitisePayload(child);
    }
  }
  return out;
}

function positiveInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    return null;
  }
  return value;
}
