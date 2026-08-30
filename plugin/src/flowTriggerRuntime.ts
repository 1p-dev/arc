/**
 * The half of the trigger runtime that needs the plugin api.
 *
 * `registerFlowTriggerGateway` registers gateway methods and the inbound
 * message hook; `fireCompiledTrigger` threads `api` through to
 * `requestFlowRunHealing`. The matching logic they call -- does an event match
 * a trigger, is a subscription covered by a contract, what payload does a
 * message become -- moved to `easyclaw/src/flowdown/ingress/trigger-matching.ts`
 * on 2026-08-30 and is reached through the seam.
 */
import type { OpenClawPluginApi } from "easy/plugin-sdk";
import {
  assertFlowTriggerActivationReady,
  buildChannelMessageTriggerInput,
  channelEventMatches,
  checkFlowExecutionProjectBinding,
  computeFlowSourceHash,
  getLatestSuccessfulFlowBuild,
  normaliseMessageReceivedEvent,
  publishEvent,
  startArtifactRun,
} from "easy/plugin-sdk/easy-flowdown";
import {
  defaultFlowTriggerRegistrationState,
  disableFlowTriggers,
  getAllFlowTriggerSubscriptions,
  getFlowTriggerState,
  listFlows,
  recordFlowTriggerFire,
  setFlowTriggerState,
  unregisterFlowTriggerStatesForFlow,
  type FlowTriggerRuntimeState,
  type FlowTriggerSubscription,
} from "easy/plugin-sdk/easy-flowdown-tools";
import { requestFlowRunHealing } from "./flowRuntimeHealing.js";
import { releaseConversationLock } from "easy/plugin-sdk/easy-operator-channel";

/** A three-line generic guard, kept local rather than exported across the seam. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type GatewayHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

export function registerFlowTriggerGateway(api: OpenClawPluginApi): void {
  registerFlowChannelMessageHook(api);

  api.registerGatewayMethod(
    "flowdown.triggers.list",
    withResponse(async () => ({
      subscriptions: await getAllFlowTriggerSubscriptions(),
    })),
  );

  api.registerGatewayMethod(
    "flowdown.triggers.setState",
    withResponse(async (params) => {
      const id = requiredString(params.id, "id");
      const state = parseState(params.state);
      const subscription = await requireSubscription(id);
      assertFlowTriggerActivationReady({
        subscription,
        state,
        readinessReportId: params.readinessReportId,
        ingress: params.ingress,
      });
      setFlowTriggerState({ subscription, state });
      api.logger.info(
        `[flowdown] trigger_admin action=set_state id=${subscription.id} workspaceId=${subscription.workspaceId} flowName=${subscription.flowName} state=${state}`,
      );
      return { subscription: { ...subscription, state } };
    }),
  );

  api.registerGatewayMethod(
    "flowdown.triggers.killAll",
    withResponse(async () => {
      const subscriptions = await getAllFlowTriggerSubscriptions();
      return { disabled: disableFlowTriggers(subscriptions) };
    }),
  );

  api.registerGatewayMethod(
    "flowdown.triggers.testFire",
    withResponse(async (params) => {
      const subscription = await requireSubscription(requiredString(params.id, "id"));
      // For channel triggers, pass `message: <raw inbound>` — the runtime
      // canonicalises via buildChannelMessageTriggerInput so the artifact
      // sees the same shape it sees on real inbound. For other trigger
      // types (cron, webhook), pass `payload` directly.
      let payload: Record<string, unknown> = {};
      if (isPlainObject(params.message)) {
        payload = buildChannelMessageTriggerInput(params.message);
      } else if (isPlainObject(params.payload)) {
        payload = params.payload;
      }
      const outcome = await fireCompiledTrigger(api, subscription, {
        reason: "test_fire",
        payload,
        agentId: typeof params.agentId === "string" ? params.agentId : undefined,
      });
      return { outcome };
    }),
  );

  api.registerGatewayMethod(
    "flowdown.triggers.reregisterFlow",
    withResponse(async (params) => {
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
      const subscriptions = (flow?.triggers ?? []).map((subscription) =>
        setFlowTriggerState({
          subscription,
          state: requestedState ?? defaultFlowTriggerRegistrationState(subscription),
        }),
      );
      api.logger.info(
        `[flowdown] trigger_admin action=reregister workspaceId=${workspaceId} flowName=${flowName} registered=${subscriptions.length} state=${requestedState ?? "staged"}`,
      );
      return {
        flowName,
        registered: subscriptions.length,
        subscriptions,
        errors: flow?.parseError ? [flow.parseError] : [],
      };
    }),
  );

  api.registerGatewayMethod(
    "flowdown.triggers.unregisterFlow",
    withResponse(async (params) => {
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
    withResponse(async (params) => {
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
  if (!channel) return null;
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
      messageType:
        typeof message.messageType === "string"
          ? message.messageType
          : message.text
            ? "text"
            : "unknown",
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

function registerFlowChannelMessageHook(api: OpenClawPluginApi): void {
  api.on(
    "message_received",
    async (event: unknown, context: unknown) => {
      try {
        const message = normaliseMessageReceivedEvent(event, context);
        if (!message) return;
        if (!claimLiveMessage(message)) return;
        const result = await dispatchChannelEvent(api, message, "message_received");
        const report = isPlainObject(result.report) ? result.report : {};
        const total = Number(report.total ?? 0);
        const matched = Number(report.matched ?? 0);
        const fired = Number(report.fired ?? 0);
        const outcomes = Array.isArray(report.outcomes) ? report.outcomes : [];
        for (const rawOutcome of outcomes) {
          if (!isPlainObject(rawOutcome) || rawOutcome.fired !== true) continue;
          api.logger.info(
            `[flowdown] natural_ingress reason=message_received channel=${encodeURIComponent(String(message.channel ?? "?"))} accountId=${encodeURIComponent(String(message.accountId ?? ""))} subscription=${encodeURIComponent(String(rawOutcome.subscriptionId ?? "?"))} run=${encodeURIComponent(String(rawOutcome.runId ?? "?"))}`,
          );
        }
        if (matched > 0 || fired > 0) {
          api.logger.info(
            `[flowdown] message_received channel=${message.channel ?? "?"} matched=${matched} fired=${fired}`,
          );
        } else if (total > 0) {
          // The bridge delivered an inbound and there ARE active channel.message
          // subscriptions, yet none matched. Without this line a mis-scoped filter
          // (e.g. a WhatsApp JID that never reconciled against a bare-E.164 allowlist)
          // looks identical to a dead bridge: the hook logs nothing at all. Surface
          // the near-miss so the gap is diagnosable from the tenant log. See #140.
          api.logger.info(
            `[flowdown] message_received channel=${message.channel ?? "?"} chatId=${message.chatId ?? "?"} senderId=${message.senderId ?? "?"} matched=0 of ${total} active subscription(s)`,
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

async function dispatchChannelEvent(
  api: OpenClawPluginApi,
  message: Record<string, unknown>,
  reason: string,
): Promise<{ report: Record<string, unknown> }> {
  // Build the canonical trigger input. buildChannelMessageTriggerInput
  // is the single source of truth — also used by testFire and
  // dispatch_channel_event — so the artifact sees the same shape
  // regardless of which path fired the trigger.
  const triggerInput = buildChannelMessageTriggerInput(message);
  const enrichedMessage = triggerInput.message;

  const subscriptions = (await getAllFlowTriggerSubscriptions()).filter(
    (subscription) => subscription.state === "active" && subscription.type === "event",
  );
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
    const outcome = await fireCompiledTrigger(api, subscription, {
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
        const released = await releaseConversationLock(
          { channel, accountId, conversationId },
          "flow_consumed_inbound",
        );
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

export async function fireCompiledTrigger(
  api: OpenClawPluginApi,
  subscription: FlowTriggerSubscription,
  params: {
    reason: string;
    payload: Record<string, unknown>;
    trigger?: Record<string, unknown>;
    agentId?: string;
    projectId?: string;
  },
): Promise<{
  ok: boolean;
  runId?: string;
  error?: string;
  buildId?: string;
  /** Set on failures that can NEVER succeed until a new build is accepted --
   *  callers with a schedule (the cron ticker) use it to stop re-firing into
   *  the void. Absent on transient/run-time failures. */
  code?: "inactive" | "no_build" | "artifact_missing" | "execution_project_invalid";
}> {
  const build = getLatestSuccessfulFlowBuild({
    workspaceId: subscription.workspaceId,
    flowName: subscription.flowName,
  });
  if (!build) {
    const error =
      "No accepted compiled build exists for this flow. Compile and accept the flow before enabling trigger execution.";
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error, code: "no_build" };
  }
  if (!build.artifactAvailable) {
    const error = `Accepted build ${build.id} no longer has available artifact files. Recompile the flow.`;
    recordFlowTriggerFire({ subscription, error });
    return { ok: false, error, code: "artifact_missing", buildId: build.id };
  }

  // A caller can hold an active subscription while an accepted build removes
  // or replaces it. Rehydrate from the current accepted contract before the
  // durable state check so a deleted state row cannot revive the stale object.
  const currentSubscription = (
    await getAllFlowTriggerSubscriptions({
      workspaceId: subscription.workspaceId,
    })
  ).find(
    (entry) =>
      entry.id === subscription.id &&
      entry.flowName === subscription.flowName &&
      entry.flowPath === subscription.flowPath,
  );
  if (!currentSubscription) {
    return {
      ok: false,
      error:
        "Trigger execution was not started because the subscription no longer belongs to the latest accepted build.",
      code: "inactive",
      buildId: build.id,
    };
  }

  const persistedState = getFlowTriggerState(currentSubscription.id)?.state;
  const effectiveState = persistedState ?? currentSubscription.state;
  if (effectiveState !== "active") {
    return {
      ok: false,
      error: `Trigger execution was not started because the subscription is ${effectiveState}.`,
      code: "inactive",
      buildId: build.id,
    };
  }

  const currentHash = computeFlowSourceHash(currentSubscription.flowPath);
  if (build.sourceHash && currentHash && build.sourceHash !== currentHash) {
    const error =
      "The flow source has changed since the accepted build. Recompile and accept the latest source before running this trigger.";
    recordFlowTriggerFire({ subscription: currentSubscription, error });
    return { ok: false, error, buildId: build.id };
  }
  if (build.sourceHash && !currentHash) {
    const error = "The flow source file could not be read. Trigger execution was not started.";
    recordFlowTriggerFire({ subscription: currentSubscription, error });
    return { ok: false, error, buildId: build.id };
  }

  try {
    // Acceptance replaces the complete trigger contract. Recheck the build at
    // the final execution boundary so membership and artifact stay coherent.
    const dispatchBuild = getLatestSuccessfulFlowBuild({
      workspaceId: currentSubscription.workspaceId,
      flowName: currentSubscription.flowName,
    });
    if (!dispatchBuild || dispatchBuild.id !== build.id) {
      return {
        ok: false,
        error:
          "Trigger execution was not started because the accepted build changed during dispatch. Retry with the current subscription.",
        buildId: dispatchBuild?.id ?? build.id,
      };
    }
    let executionProjectId = params.projectId;
    if (dispatchBuild.executionProjectId) {
      if (params.projectId && params.projectId !== dispatchBuild.executionProjectId) {
        const error =
          "Trigger execution Project does not match the authority sealed onto the accepted build.";
        recordFlowTriggerFire({ subscription: currentSubscription, error });
        return {
          ok: false,
          error,
          code: "execution_project_invalid",
          buildId: dispatchBuild.id,
        };
      }
      const binding = checkFlowExecutionProjectBinding(dispatchBuild);
      if (!binding.ok) {
        recordFlowTriggerFire({ subscription: currentSubscription, error: binding.message });
        return {
          ok: false,
          error: binding.message,
          code: "execution_project_invalid",
          buildId: dispatchBuild.id,
        };
      }
      executionProjectId = binding.projectId!;
    }
    const run = await startArtifactRun({
      workspaceId: currentSubscription.workspaceId,
      flowName: currentSubscription.flowName,
      // Legacy builds without a binding preserve the old resolver behaviour.
      // Every newly accepted build supplies this explicit authority.
      projectId: executionProjectId,
      flowPath: currentSubscription.flowPath,
      artifact: dispatchBuild.artifact,
      shape: dispatchBuild.shape,
      input: {
        trigger: {
          id: currentSubscription.id,
          type: currentSubscription.type,
          reason: params.reason,
          declaration: currentSubscription.declaration,
          ...(params.trigger ?? {}),
        },
        payload: params.payload,
      },
      agentId: params.agentId ?? "main",
      triggeredBy: { kind: "trigger", ref: currentSubscription.id },
      buildId: dispatchBuild.id,
      sourceHash: dispatchBuild.sourceHash,
      onRuntimeError: (failure) => requestFlowRunHealing(api, failure),
    });
    recordFlowTriggerFire({ subscription: currentSubscription, runId: run.id });
    return { ok: true, runId: run.id, buildId: dispatchBuild.id };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    recordFlowTriggerFire({ subscription: currentSubscription, error });
    return { ok: false, error, buildId: build.id };
  }
}

// Moved to easyclaw/src/flowdown/list.ts by chunk 18 (it is a flat-map over
// listFlows and needed nothing else here). Imported for this file's own six
// call sites and re-exported so the eight plugin importers stay unchanged.
// `export { x } from` alone would not bind it locally.
export { getAllFlowTriggerSubscriptions };

async function requireSubscription(id: string): Promise<FlowTriggerSubscription> {
  const subscription = (await getAllFlowTriggerSubscriptions()).find(
    (entry) => entry.id === id || entry.subscriptionId === id,
  );
  if (!subscription) throw new Error(`trigger subscription not found: ${id}`);
  return subscription;
}

function withResponse(fn: (params: Record<string, unknown>) => Promise<unknown>): GatewayHandler {
  return async ({ params, respond }) => {
    try {
      respond(true, await fn((params ?? {}) as Record<string, unknown>));
    } catch (err) {
      respond(false, {
        error: "flow_trigger_error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

function parseState(value: unknown): FlowTriggerRuntimeState {
  if (value === "active" || value === "draft" || value === "disabled") return value;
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
    if (expiresAt <= now) seen.delete(key);
  }
  const channel = typeof message.channel === "string" ? message.channel : "";
  const accountId = typeof message.accountId === "string" ? message.accountId : "";
  const chatId = typeof message.chatId === "string" ? message.chatId : "";
  const messageId = typeof message.messageId === "string" ? message.messageId : "";
  const text = typeof message.text === "string" ? message.text : "";
  const timestamp =
    typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
      ? String(message.timestamp)
      : "";
  const key = [channel, accountId, chatId, messageId || `${timestamp}:${text}`].join(":");
  if (!channel || !key.trim()) return false;
  if (seen.has(key)) return false;
  seen.set(key, now + 60_000);
  return true;
}

function getLiveMessageDedupe(): Map<string, number> {
  const root = globalThis as typeof globalThis & {
    __flowdownLiveMessageDedupe?: Map<string, number>;
  };
  if (!root.__flowdownLiveMessageDedupe) root.__flowdownLiveMessageDedupe = new Map();
  return root.__flowdownLiveMessageDedupe;
}
