import { releaseConversationLock } from "../../channels/flow-conversation-locks.js";
import {
  checkChannelTriggerFireRate,
  resolveChannelTriggerRateLimits,
} from "../../flowdown/ingress/channel-trigger-guards.js";
import { resolveInboundFlowClaim } from "../../flowdown/ingress/inbound-claim.js";
import {
  assertFlowTriggerActivationReady,
  buildChannelMessageTriggerInput,
  channelEventMatches,
  normaliseMessageReceivedEvent,
} from "../../flowdown/ingress/trigger-matching.js";
import { getAllFlowTriggerSubscriptions, listFlows } from "../../flowdown/list.js";
import {
  maskCommandTextForResponse,
  maskFlowTriggerForResponse,
} from "../../flowdown/runtime/artifact-response-mask.js";
import { publishEvent } from "../../flowdown/runtime/event-bus.js";
import { assertFlowTriggerConnectionsApproved } from "../../flowdown/runtime/flow-connection-facts.js";
import { fireCompiledTrigger } from "../../flowdown/runtime/trigger-fire.js";
import {
  disableFlowTriggers,
  getFlowTriggerState,
  setFlowTriggerState,
  unregisterFlowTriggerStatesForFlow,
} from "../../flowdown/store/trigger-registry.js";
import type { FlowTriggerRuntimeState, FlowTriggerSubscription } from "../../flowdown/store/trigger-registry.js";
/**
 * The half of the trigger runtime that needs the plugin api.
 *
 * `registerFlowTriggerGateway` registers runtime methods and the inbound
 * message hook; `fireCompiledTrigger` threads `api` through to
 * `requestFlowRunHealing`. The matching logic they call -- does an event match
 * a trigger, is a subscription covered by a contract, what payload does a
 * message become -- moved to `runtime/src/flowdown/ingress/trigger-matching.ts`
 * on 2026-08-30 and is reached through the seam.
 */
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { isOwnerOperatorCaller } from "../server-methods/agent-config-writer.js";
import type { GatewayClient } from "../server-methods/types.js";
import { type FlowGatewayClient, flowRunStarterOrigin, gatewayRuntimeParams } from "./flow-run-starter.js";

/** A three-line generic guard, kept local rather than exported across the seam. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type GatewayHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
  client?: FlowGatewayClient | null;
}) => Promise<void> | void;

export function registerFlowTriggerGateway(api: PlayerOnePluginApi): void {
  registerFlowInboundClaimHook(api);
  registerFlowChannelMessageHook(api);

  api.registerGatewayMethod(
    "flowdown.triggers.list",
    withResponse(async () => ({
      subscriptions: (await getAllFlowTriggerSubscriptions()).map(maskFlowTriggerForResponse),
    })),
  );

  api.registerGatewayMethod(
    "flowdown.triggers.setState",
    withResponse(async (params, client) => {
      if (client && !isOwnerOperatorCaller(client as GatewayClient | null | undefined)) {
        throw new Error("flowdown.triggers.setState requires an owner connection");
      }
      const id = requiredString(params.id, "id");
      const state = parseState(params.state);
      const subscription = await requireSubscription(id);
      assertFlowTriggerActivationReady({
        subscription,
        state,
        readinessReportId: params.readinessReportId,
        ingress: params.ingress,
      });
      await assertFlowTriggerConnectionsApproved({
        workspaceId: subscription.workspaceId,
        flowName: subscription.flowName,
        state,
      });
      setFlowTriggerState({ subscription, state });
      api.logger.info(
        `[flowdown] trigger_admin action=set_state id=${subscription.id} workspaceId=${subscription.workspaceId} flowName=${subscription.flowName} state=${state}`,
      );
      return { subscription: maskFlowTriggerForResponse({ ...subscription, state }) };
    }),
  );

  api.registerGatewayMethod(
    "flowdown.triggers.killAll",
    withResponse(async (_params, client) => {
      if (client && !isOwnerOperatorCaller(client as GatewayClient | null | undefined)) {
        throw new Error("flowdown.triggers.killAll requires an owner connection");
      }
      const subscriptions = await getAllFlowTriggerSubscriptions();
      return { disabled: disableFlowTriggers(subscriptions) };
    }),
  );

  api.registerGatewayMethod(
    "flowdown.triggers.testFire",
    withResponse(async (params, client) => {
      if (client && !isOwnerOperatorCaller(client as GatewayClient | null | undefined)) {
        throw new Error("flowdown.triggers.testFire requires an owner connection");
      }
      const runtimeParams = gatewayRuntimeParams(params, client);
      const starterOrigin = flowRunStarterOrigin(runtimeParams);
      const subscription = await requireSubscription(requiredString(runtimeParams.id, "id"));
      // For channel triggers, pass `message: <raw inbound>` — the runtime
      // canonicalises via buildChannelMessageTriggerInput so the artifact
      // sees the same shape it sees on real inbound. For other trigger
      // types (cron, webhook), pass `payload` directly.
      let payload: Record<string, unknown> = {};
      if (isPlainObject(runtimeParams.message)) {
        payload = buildChannelMessageTriggerInput(runtimeParams.message);
      } else if (isPlainObject(runtimeParams.payload)) {
        payload = runtimeParams.payload;
      }
      const restrictedStarter = starterOrigin !== null && starterOrigin !== "operator";
      const outcome = await fireCompiledTrigger(subscription, {
        reason: "test_fire",
        payload,
        agentId: !restrictedStarter && typeof runtimeParams.agentId === "string" ? runtimeParams.agentId : undefined,
        starterOrigin,
      });
      return {
        outcome:
          typeof outcome.error === "string"
            ? { ...outcome, error: maskCommandTextForResponse(outcome.error) }
            : outcome,
      };
    }),
  );

  api.registerGatewayMethod(
    "flowdown.triggers.reregisterFlow",
    withResponse(async (params, client) => {
      if (client && !isOwnerOperatorCaller(client as GatewayClient | null | undefined)) {
        throw new Error("flowdown.triggers.reregisterFlow requires an owner connection");
      }
      const workspaceId = requiredString(params.workspaceId, "workspaceId");
      const flowName = requiredString(params.flowName, "flowName");
      const requestedState = params.state == null ? null : parseState(params.state);
      if (requestedState === "active") {
        throw new Error(
          "reregisterFlow revives declarations inert. Run activation readiness, then use setState to enable a subscription.",
        );
      }
      const flows = await listFlows({ workspaceId, includeUnregisteredTriggers: true });
      const flow = flows.find((entry) => entry.name === flowName);
      const subscriptions = (flow?.triggers ?? []).map((subscription) => {
        const persisted = getFlowTriggerState(subscription.id)?.state;
        const state = requestedState ?? (persisted === "active" ? "active" : "disabled");
        return setFlowTriggerState({
          subscription,
          state,
        });
      });
      api.logger.info(
        `[flowdown] trigger_admin action=reregister workspaceId=${workspaceId} flowName=${flowName} registered=${subscriptions.length} state=${requestedState ?? "staged"}`,
      );
      return {
        flowName,
        registered: subscriptions.length,
        subscriptions: subscriptions.map(maskFlowTriggerForResponse),
        errors: flow?.parseError ? [flow.parseError] : [],
      };
    }),
  );

  api.registerGatewayMethod(
    "flowdown.triggers.unregisterFlow",
    withResponse(async (params, client) => {
      if (client && !isOwnerOperatorCaller(client as GatewayClient | null | undefined)) {
        throw new Error("flowdown.triggers.unregisterFlow requires an owner connection");
      }
      const flowName = requiredString(params.flowName, "flowName");
      const workspaceId = typeof params.workspaceId === "string" ? params.workspaceId : undefined;
      const subscriptions = (await getAllFlowTriggerSubscriptions({ workspaceId })).filter(
        (subscription) => subscription.flowName === flowName,
      );
      const removed = unregisterFlowTriggerStatesForFlow({
        workspaceId,
        flowName,
        subscriptions,
      });
      const alreadyUnregistered = removed === 0;
      api.logger.info(
        `[flowdown] trigger_admin action=unregister workspaceId=${workspaceId ?? "*"} flowName=${flowName} removed=${removed} alreadyUnregistered=${alreadyUnregistered}`,
      );
      return {
        flowName,
        workspaceId: workspaceId ?? null,
        removed,
        alreadyUnregistered,
        flowRetained: true,
        reRegister:
          "Accept a new flow_build or call flowdown.triggers.reregisterFlow explicitly; external ingress is restored disabled until activation readiness passes.",
      };
    }),
  );

  api.registerGatewayMethod(
    "flowdown.dispatch_channel_event",
    withResponse(async (params, client) => {
      if (client && !isOwnerOperatorCaller(client as GatewayClient | null | undefined)) {
        throw new Error("flowdown.dispatch_channel_event requires an owner connection");
      }
      const message = isPlainObject(params.message) ? params.message : {};
      // Real inbound paths fire BOTH dispatchers via the message_received hook
      // (v3 trigger subscriptions + v4 open waits). The plugin SDK has no emit
      // primitive, so we fan out manually here so synthetic dispatch reaches v4.
      const v3Result = await dispatchChannelEvent(api, message, "channel_event");
      const v4Event = publishChannelMessageToV4(message);
      return { ...v3Result, v4Event: v4Event ? { id: v4Event.id, type: v4Event.type } : null };
    }),
  );
}

function publishChannelMessageToV4(message: Record<string, unknown>) {
  const channel = typeof message.channel === "string" ? message.channel : undefined;
  if (!channel) {
    return null;
  }
  const chatId =
    typeof message.chatId === "string"
      ? message.chatId
      : typeof message.conversationId === "string"
        ? message.conversationId
        : undefined;
  return publishEvent({
    type: "channel.message",
    source: `channel:${channel}`,
    payload: {
      channel,
      accountId: typeof message.accountId === "string" ? message.accountId : undefined,
      conversationId: chatId,
      chatId,
      senderId:
        typeof message.senderId === "string"
          ? message.senderId
          : typeof message.from === "string"
            ? message.from
            : undefined,
      messageId: typeof message.messageId === "string" ? message.messageId : undefined,
      messageType: typeof message.messageType === "string" ? message.messageType : message.text ? "text" : "unknown",
      text:
        typeof message.text === "string"
          ? message.text
          : typeof message.body === "string"
            ? message.body
            : typeof message.content === "string"
              ? message.content
              : undefined,
    },
  });
}

/**
 * Flows that OWN an inbound message claim it here.
 *
 * `inbound_claim` is the one synchronous point before agent dispatch, so it is
 * where the ownership question is answered. The answer is a decision only: the
 * flow is still started by the `message_received` hook below, which is why the
 * claim keeps the observer fan-out alive. Without `notifyObservers` a claim
 * would suppress the very flow that claimed.
 *
 * Priority 70 puts this AFTER the operator channel's own claim hook (100), so
 * an operator reply and an active flow conversation lock are still seen and
 * still win, exactly as before. A subscription that does not say
 * `handling: "handle"` never reaches a claim, so no existing flow changes.
 */
function registerFlowInboundClaimHook(api: PlayerOnePluginApi): void {
  api.on(
    "inbound_claim",
    async (event: unknown, context: unknown) => {
      try {
        const message = normaliseMessageReceivedEvent(event, context);
        if (!message) {
          return { handled: false };
        }
        const claim = await resolveInboundFlowClaim(message);
        if (!claim) {
          return { handled: false };
        }
        api.logger.info(
          `[flowdown] evt=inbound-claimed channel=${textFromUnknown(message.channel ?? "?")} account=${textFromUnknown(message.accountId ?? "default")} flow=${claim.flowName} subscription=${claim.subscriptionId}`,
        );
        return { handled: true, notifyObservers: true };
      } catch (err) {
        // A claim decision that throws must not swallow the message: fall
        // through to today's behaviour rather than silencing the agent.
        api.logger.warn(
          `[flowdown] inbound_claim decision failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { handled: false };
      }
    },
    { priority: 70 },
  );
}

function registerFlowChannelMessageHook(api: PlayerOnePluginApi): void {
  api.on(
    "message_received",
    async (event: unknown, context: unknown) => {
      try {
        const message = normaliseMessageReceivedEvent(event, context);
        if (!message) {
          return;
        }
        if (!claimLiveMessage(message)) {
          return;
        }
        const result = await dispatchChannelEvent(api, message, "message_received");
        const report = isPlainObject(result.report) ? result.report : {};
        const total = Number(report.total ?? 0);
        const matched = Number(report.matched ?? 0);
        const fired = Number(report.fired ?? 0);
        const outcomes = Array.isArray(report.outcomes) ? report.outcomes : [];
        for (const rawOutcome of outcomes) {
          if (!isPlainObject(rawOutcome) || rawOutcome.fired !== true) {
            continue;
          }
          api.logger.info(
            `[flowdown] natural_ingress reason=message_received channel=${encodeURIComponent(textFromUnknown(message.channel ?? "?"))} accountId=${encodeURIComponent(textFromUnknown(message.accountId ?? ""))} subscription=${encodeURIComponent(textFromUnknown(rawOutcome.subscriptionId ?? "?"))} run=${encodeURIComponent(textFromUnknown(rawOutcome.runId ?? "?"))}`,
          );
        }
        if (matched > 0 || fired > 0) {
          api.logger.info(
            `[flowdown] message_received channel=${textFromUnknown(message.channel ?? "?")} matched=${matched} fired=${fired}`,
          );
        } else if (total > 0) {
          // The bridge delivered an inbound and there ARE active channel.message
          // subscriptions, yet none matched. Without this line a mis-scoped filter
          // (e.g. a WhatsApp JID that never reconciled against a bare-E.164 allowlist)
          // looks identical to a dead bridge: the hook logs nothing at all. Surface
          // the near-miss so the gap is diagnosable from the tenant log. See #140.
          api.logger.info(
            `[flowdown] message_received channel=${textFromUnknown(message.channel ?? "?")} chatId=${textFromUnknown(message.chatId ?? "?")} senderId=${textFromUnknown(message.senderId ?? "?")} matched=0 of ${total} active subscription(s)`,
          );
        }
      } catch (err) {
        api.logger.warn(
          `[flowdown] message_received dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    { priority: 80 },
  );
}

export type DispatchChannelEventDependencies = {
  getSubscriptions?: typeof getAllFlowTriggerSubscriptions;
  fireTrigger?: typeof fireCompiledTrigger;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
};

export async function dispatchChannelEvent(
  api: PlayerOnePluginApi,
  message: Record<string, unknown>,
  reason: string,
  dependencies: DispatchChannelEventDependencies = {},
): Promise<{ report: Record<string, unknown> }> {
  // Build the canonical trigger input. buildChannelMessageTriggerInput
  // is the single source of truth — also used by testFire and
  // dispatch_channel_event — so the artifact sees the same shape
  // regardless of which path fired the trigger.
  const triggerInput = buildChannelMessageTriggerInput(message);
  const enrichedMessage = triggerInput.message;
  const nowMs = (dependencies.now ?? Date.now)();

  const subscriptions = (await (dependencies.getSubscriptions ?? getAllFlowTriggerSubscriptions)()).filter(
    (subscription) => subscription.state === "active" && subscription.type === "event",
  );
  const channelName = typeof enrichedMessage.channel === "string" ? enrichedMessage.channel : "";
  const accountId = typeof enrichedMessage.accountId === "string" ? enrichedMessage.accountId : null;
  const conversationId =
    typeof enrichedMessage.chatId === "string"
      ? enrichedMessage.chatId
      : typeof enrichedMessage.conversationId === "string"
        ? enrichedMessage.conversationId
        : null;
  const outcomes = [];
  for (const subscription of subscriptions) {
    const matched = channelEventMatches(subscription, enrichedMessage);
    if (!matched) {
      outcomes.push({
        subscriptionId: subscription.id,
        flowName: subscription.flowName,
        matched: false,
        fired: false,
      });
      continue;
    }
    const limits = resolveChannelTriggerRateLimits({
      cfg: api.config,
      declaration: subscription.declaration,
      env: dependencies.env,
    });
    const rateCheck = checkChannelTriggerFireRate({
      subscriptionId: subscription.id,
      channel: channelName,
      accountId,
      conversationId,
      limits,
      nowMs,
    });
    if (!rateCheck.allowed) {
      api.logger?.warn?.(
        `[flowdown] channel.message trigger rate-limited reason=${rateCheck.reason} subscription=${subscription.id} flow=${subscription.flowName} channel=${channelName || "?"}`,
      );
      outcomes.push({
        subscriptionId: subscription.id,
        flowName: subscription.flowName,
        matched: true,
        fired: false,
        error: rateCheck.reason,
      });
      continue;
    }
    const outcome = await (dependencies.fireTrigger ?? fireCompiledTrigger)(subscription, {
      reason,
      payload: triggerInput,
    });
    outcomes.push({
      subscriptionId: subscription.id,
      flowName: subscription.flowName,
      matched: true,
      fired: outcome.ok,
      runId: outcome.runId,
      error: outcome.error,
    });
  }
  // If an inbound matched at least one flow subscription, the flow has
  // now consumed the operator's reply -- the conversation is handed
  // back to the agent. Release any lock on this chat so the agent is
  // reachable again without waiting for the 4h TTL. If the flow wants
  // another turn of dialogue, its artifact has to call channel_send
  // with awaitReply: true again, which re-acquires a fresh lock.
  const matchedSomething = outcomes.some((outcome) => outcome.matched);
  if (matchedSomething) {
    const channel = typeof message.channel === "string" ? message.channel : "";
    const accountId = typeof message.accountId === "string" ? message.accountId : null;
    const conversationId =
      typeof message.chatId === "string"
        ? message.chatId
        : typeof message.conversationId === "string"
          ? message.conversationId
          : "";
    if (channel && conversationId) {
      try {
        const released = await releaseConversationLock({ channel, accountId, conversationId }, "flow_consumed_inbound");
        if (released) {
          api.logger?.info?.(
            `[flow-conversation-lock] released after inbound match channel=${channel} accountId=${accountId ?? "*"} conversationId=${conversationId}`,
          );
        }
      } catch (err) {
        api.logger?.warn?.(
          `[flow-conversation-lock] release-after-match failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return {
    report: {
      total: outcomes.length,
      matched: outcomes.filter((outcome) => outcome.matched).length,
      fired: outcomes.filter((outcome) => outcome.fired).length,
      outcomes,
    },
  };
}

async function requireSubscription(id: string): Promise<FlowTriggerSubscription> {
  const subscription = (await getAllFlowTriggerSubscriptions()).find(
    (entry) => entry.id === id || entry.subscriptionId === id,
  );
  if (!subscription) {
    throw new Error(`trigger subscription not found: ${id}`);
  }
  return subscription;
}

function withResponse(
  fn: (params: Record<string, unknown>, client?: FlowGatewayClient | null) => Promise<unknown>,
): GatewayHandler {
  return async ({ params, respond, client }) => {
    try {
      respond(true, await fn(params ?? {}, client ?? undefined));
    } catch (err) {
      respond(false, {
        error: "flow_trigger_error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

function parseState(value: unknown): FlowTriggerRuntimeState {
  if (value === "active" || value === "draft" || value === "disabled") {
    return value;
  }
  throw new Error("state must be active, draft, or disabled");
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

function claimLiveMessage(message: Record<string, unknown>): boolean {
  const seen = getLiveMessageDedupe();
  const now = Date.now();
  for (const [key, expiresAt] of seen) {
    if (expiresAt <= now) {
      seen.delete(key);
    }
  }
  const channel = typeof message.channel === "string" ? message.channel : "";
  const accountId = typeof message.accountId === "string" ? message.accountId : "";
  const chatId = typeof message.chatId === "string" ? message.chatId : "";
  const messageId = typeof message.messageId === "string" ? message.messageId : "";
  const text = typeof message.text === "string" ? message.text : "";
  const timestamp =
    typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? String(message.timestamp) : "";
  const key = [channel, accountId, chatId, messageId || `${timestamp}:${text}`].join(":");
  if (!channel || !key.trim()) {
    return false;
  }
  if (seen.has(key)) {
    return false;
  }
  seen.set(key, now + 60_000);
  return true;
}

function getLiveMessageDedupe(): Map<string, number> {
  const root = globalThis as typeof globalThis & {
    __flowdownLiveMessageDedupe?: Map<string, number>;
  };
  if (!root.__flowdownLiveMessageDedupe) {
    root.__flowdownLiveMessageDedupe = new Map();
  }
  return root.__flowdownLiveMessageDedupe;
}

// Moved to runtime/src/flowdown/list.ts by chunk 18 and reached through the
// tools seam; re-exported so this file's own call sites and the plugin
// importers that bind it here stay unchanged. `export { x } from` alone would
// not bind it locally.
export { getAllFlowTriggerSubscriptions };
