import type { OpenClawPluginApi } from "easy/plugin-sdk";
import nodePath from "node:path";
import {
  checkFlowExecutionProjectBinding,
  computeFlowSourceHash,
  digestFlowdownIngressContract,
  findChannelByAddress,
  getLatestSuccessfulFlowBuild,
  isWildcardSenderSet,
  parseFlowdownIngressContract,
  publishEvent,
  startArtifactRun,
  type FlowdownIngressExpectation,
} from "easy/plugin-sdk/easy-flowdown";
import { getAllFlowTriggerSubscriptions, listFlows } from "easy/plugin-sdk/easy-flowdown-tools";
import {
  defaultFlowTriggerRegistrationState,
  disableFlowTriggers,
  flowTriggerRequiresStagedActivation,
  getFlowTriggerState,
  recordFlowTriggerFire,
  setFlowTriggerState,
  unregisterFlowTriggerStatesForFlow,
  type FlowTriggerRuntimeState,
  type FlowTriggerSubscription,
} from "easy/plugin-sdk/easy-flowdown-tools";
import { verifyIssuedFlowActivationReadinessReport } from "easy/plugin-sdk/easy-flowdown-tools";
import { webhookSubscriptionCoveredByIngressExpectation } from "./flowWebhookScope.js";
import { requestFlowRunHealing } from "./flowRuntimeHealing.js";
import { releaseConversationLock } from "easy/plugin-sdk/easy-operator-channel";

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

export function normaliseMessageReceivedEvent(
  event: unknown,
  context: unknown,
): Record<string, unknown> | null {
  const eventObject = isPlainObject(event) ? event : {};
  const contextObject = isPlainObject(context) ? context : {};
  const metadata = isPlainObject(eventObject.metadata) ? eventObject.metadata : {};

  const channel = firstString(
    eventObject.channel,
    contextObject.channelId,
    metadata.originatingChannel,
    metadata.provider,
    metadata.surface,
    metadata.channel,
  );
  if (!channel) return null;

  const text = firstString(
    eventObject.content,
    eventObject.text,
    eventObject.body,
    eventObject.transcript,
  );
  const conversationId = firstString(
    eventObject.conversationId,
    contextObject.conversationId,
    metadata.conversationId,
    metadata.chatId,
    metadata.originatingTo,
    metadata.to,
  );
  const senderId = firstString(eventObject.senderId, metadata.senderId, eventObject.from);
  // The address the message was delivered TO. Distinct from `conversationId` on
  // email, where it is our own mailbox; the email chatId compatibility path in
  // chatIdMatches needs it, and it was previously only reachable through `raw`.
  const to = firstString(eventObject.to, metadata.to, metadata.originatingTo);
  const messageId = firstString(eventObject.messageId, metadata.messageId);
  const accountId = firstString(eventObject.accountId, contextObject.accountId, metadata.accountId);
  const threadId = firstString(eventObject.threadId, metadata.threadId);
  const isGroup = asBoolean(eventObject.isGroup) ?? asBoolean(metadata.isGroup);
  const timestamp = firstFiniteNumber(eventObject.timestamp, metadata.timestamp);

  return {
    channel,
    accountId,
    chatId: conversationId,
    conversationId,
    senderId,
    to,
    messageId,
    messageType: text ? "text" : "unknown",
    text,
    threadId,
    isGroup,
    timestamp,
    raw: eventObject,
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

export function assertFlowTriggerActivationReady(params: {
  subscription: FlowTriggerSubscription;
  state: FlowTriggerRuntimeState;
  readinessReportId: unknown;
  ingress: unknown;
  now?: number;
}): void {
  if (params.state !== "active") return;
  // Activating a trigger whose flow has no accepted build arms a schedule
  // that fires into the void on every slot. Refuse up front, on every path,
  // naming the one next step; flow_build re-registers the flow's triggers
  // once a build is accepted.
  const build = getLatestSuccessfulFlowBuild({
    workspaceId: params.subscription.workspaceId,
    flowName: params.subscription.flowName,
  });
  if (!build) {
    throw new Error(
      `no_build: flow '${params.subscription.flowName}' has no accepted compiled build, so its triggers cannot run. Compile and accept the flow (flow_build); the accepted build registers its triggers.`,
    );
  }
  if (!build.artifactAvailable) {
    throw new Error(
      `artifact_missing: accepted build ${build.id} for flow '${params.subscription.flowName}' no longer has artifact files on disk. Recompile the flow (flow_build).`,
    );
  }
  if (!flowTriggerRequiresStagedActivation(params.subscription)) return;
  if (typeof params.readinessReportId !== "string" || !params.readinessReportId.trim()) {
    throw new Error(
      "activation_readiness_required: external ingress stays disabled until flowdown_check_readiness phase=activation issues a ready report",
    );
  }

  if (!build.sourceHash) {
    throw new Error(
      "activation_readiness_stale: the external trigger has no current accepted build with an available artifact",
    );
  }
  const currentSourceHash = computeFlowSourceHash(params.subscription.flowPath);
  if (
    !currentSourceHash ||
    build.sourceHash !== currentSourceHash ||
    !samePath(build.flowPath, params.subscription.flowPath)
  ) {
    throw new Error(
      "activation_readiness_stale: the accepted build does not match the trigger's current source and path",
    );
  }

  let ingress: FlowdownIngressExpectation[];
  try {
    ingress = parseFlowdownIngressContract(params.ingress);
  } catch (error) {
    throw new Error(`activation_readiness_contract_invalid: ${(error as Error).message}`);
  }
  if (
    !ingress.some((expectation) =>
      activationIngressMatchesSubscription(expectation, params.subscription),
    )
  ) {
    throw new Error(
      "activation_readiness_contract_mismatch: the supplied ingress contract does not cover this trigger subscription",
    );
  }

  const verification = verifyIssuedFlowActivationReadinessReport({
    reportId: params.readinessReportId,
    sourceHash: currentSourceHash,
    buildId: build.id,
    flowPath: params.subscription.flowPath,
    workspaceId: params.subscription.workspaceId,
    ingressContractDigest: digestFlowdownIngressContract(ingress),
    requireFresh: true,
    now: params.now,
  });
  if (!verification.ok) {
    throw new Error(`${verification.reason}: ${verification.message}`);
  }
}

function activationIngressMatchesSubscription(
  expectation: FlowdownIngressExpectation,
  subscription: FlowTriggerSubscription,
): boolean {
  return flowTriggerSubscriptionCoveredByIngressContract(subscription, expectation);
}

export function flowTriggerSubscriptionCoveredByIngressContract(
  subscription: FlowTriggerSubscription,
  expectation: FlowdownIngressExpectation,
): boolean {
  if (expectation.kind === "channel") {
    const eventType = firstString(subscription.declaration.eventType)?.toLowerCase();
    const filter = isPlainObject(subscription.declaration.filter)
      ? subscription.declaration.filter
      : {};
    if (
      eventType !== "channel.message" ||
      firstString(filter.source)?.toLowerCase() !== "channel"
    ) {
      return false;
    }
    if (!exactConstraint(filter.channel, expectation.channel, true)) return false;
    if (!exactConstraint(filter.accountId, expectation.accountId, false)) return false;

    const allowedSenders = stringValues(filter.from);
    if (isWildcardSenderSet(expectation.senderIds)) {
      // A sealed wildcard contract defers sender policy to the adapter: it
      // covers `from: ["*"]` and any narrower explicit list. The manifest must
      // still declare its execution allowlist — an omitted `from` stays
      // uncoverable.
      if (allowedSenders.length === 0) return false;
    } else if (allowedSenders.length === 0 || allowedSenders.includes("*")) {
      return false;
    } else {
      const expectedSenders = new Set(expectation.senderIds.map(canonicalAddressToken));
      if (
        allowedSenders.some((senderId) => !expectedSenders.has(canonicalAddressToken(senderId)))
      ) {
        return false;
      }
    }
    if (
      !optionalConstraintIsSubset(
        firstString(filter.chatId, filter.conversationId),
        expectation.conversationId,
        canonicalAddressToken,
      )
    ) {
      return false;
    }
    return optionalConstraintIsSubset(
      firstString(filter.messageType),
      expectation.messageType,
      (value) => value.toLowerCase(),
    );
  }

  return webhookSubscriptionCoveredByIngressExpectation(subscription, expectation);
}

function stringValues(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
    : [];
}

function exactConstraint(value: unknown, expected: string, lowerCase: boolean): boolean {
  const actual = firstString(value);
  if (!actual || actual === "*") return false;
  return lowerCase ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
}

function optionalConstraintIsSubset(
  actualValue: string | undefined,
  expectedValue: string | undefined,
  normalise: (value: string) => string,
): boolean {
  if (actualValue === "*") return false;
  if (!expectedValue) return true;
  if (!actualValue) return false;
  return normalise(actualValue) === normalise(expectedValue);
}

function samePath(left: string, right: string): boolean {
  const leftResolved = nodePath.resolve(left);
  const rightResolved = nodePath.resolve(right);
  return process.platform === "win32"
    ? leftResolved.toLowerCase() === rightResolved.toLowerCase()
    : leftResolved === rightResolved;
}

// Exported for unit tests (tests/unit/flowdown-channel-jid-match.test.ts).
// It is otherwise an internal of dispatchChannelEvent.
export function channelEventMatches(
  subscription: FlowTriggerSubscription,
  message: Record<string, unknown>,
): boolean {
  const filter = isPlainObject(subscription.declaration.filter)
    ? subscription.declaration.filter
    : inferChannelFilterFromTriggerText(subscription.declaration);
  if (!hasUsableChannelFilter(filter)) return false;
  const source = typeof filter.source === "string" ? filter.source.trim().toLowerCase() : "";
  if (source && source !== "channel") return false;
  const expectedChannel = typeof filter.channel === "string" ? filter.channel : null;
  const expectedAccountId = typeof filter.accountId === "string" ? filter.accountId : null;
  const expectedChatId = firstString(filter.chatId, filter.conversationId) ?? null;
  const expectedType = typeof filter.messageType === "string" ? filter.messageType : null;
  if (expectedChannel && expectedChannel !== "*" && message.channel !== expectedChannel)
    return false;
  if (expectedAccountId && expectedAccountId !== "*" && message.accountId !== expectedAccountId)
    return false;
  if (expectedChatId && expectedChatId !== "*" && !chatIdMatches(expectedChatId, message))
    return false;
  if (expectedType && expectedType !== "*" && message.messageType !== expectedType) return false;
  if (Array.isArray(filter.from) && filter.from.length > 0 && !filter.from.includes("*")) {
    const allowedRaw = filter.from.filter((entry): entry is string => typeof entry === "string");
    const sender = String(message.senderId ?? "");
    const allowed = new Set(allowedRaw);
    if (!allowed.has(sender)) {
      // WhatsApp (and similar) deliver senderId as a JID (`<e164>@s.whatsapp.net`,
      // no leading "+"), but operators author `from` allowlists as bare E.164
      // numbers, usually with a "+". Fall back to a canonicalised compare so the
      // allowlist actually gates the JID on the wire. See #140.
      const senderCanon = canonicalAddressToken(sender);
      const allowedCanon = new Set(allowedRaw.map(canonicalAddressToken));
      if (!senderCanon || !allowedCanon.has(senderCanon)) return false;
    }
  }
  const text = typeof message.text === "string" ? message.text : "";
  const exactText = typeof filter.text === "string" ? filter.text : null;
  if (exactText && !matchesTextFilter(exactText, text)) return false;
  const regex = typeof filter.textRegex === "string" ? filter.textRegex : null;
  if (regex) {
    try {
      if (!new RegExp(regex, "i").test(text)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function inferChannelFilterFromTriggerText(
  declaration: Record<string, unknown>,
): Record<string, unknown> {
  const text =
    firstString(declaration.eventText, declaration.description, declaration.triggerText) ?? "";
  const lower = text.toLowerCase();
  const channel = inferChannelName(lower);
  if (channel) {
    return {
      source: "channel",
      channel,
      messageType: lower.includes("message") || lower.includes("text") ? "text" : undefined,
    };
  }
  if (/\b(any|all)\s+(inbound\s+)?(channel|conversation|chat)\s+messages?\b/.test(lower)) {
    return { source: "channel", channel: "*" };
  }
  const mentionsMessageReceipt =
    /\b(incoming|inbound|new|received|receive[sd]?)\b/.test(lower) &&
    /\b(messages?|texts?|chat|conversation)\b/.test(lower);
  const mentionsExternalChannel =
    /\b(external\s+channel|channel|chat|conversation|person|people|user|customer|sender)\b/.test(
      lower,
    );
  if (mentionsMessageReceipt && mentionsExternalChannel) {
    return { source: "channel", channel: "*", messageType: "text" };
  }
  return {};
}

function inferChannelName(text: string): string | undefined {
  if (/\btelegram\b/.test(text)) return "telegram";
  if (/\bslack\b/.test(text)) return "slack";
  if (/\bwhats\s*app\b|\bwhatsapp\b/.test(text)) return "whatsapp";
  if (/\bweb\s*chat\b|\bwebchat\b/.test(text)) return "webchat";
  if (/\bemail\b|\be-mail\b/.test(text)) return "email";
  return undefined;
}

/**
 * Address-domain suffixes used by messaging channels that carry the routing
 * address inline (WhatsApp JIDs and friends). We only collapse the `@…` suffix
 * for these known domains so that e-mail addresses — where the domain is
 * significant — never get stripped (two distinct mailboxes at the same
 * domain must not collapse into one).
 */
const MESSAGING_ADDRESS_DOMAINS = new Set([
  "s.whatsapp.net",
  "g.us",
  "c.us",
  "lid",
  "broadcast",
  "newsletter",
]);

/**
 * Reduce a channel address (chatId, conversationId or a `from` allowlist entry)
 * to a comparable token so the same participant matches regardless of the form
 * each side happens to hold:
 *   - strip a `<channel>:` routing prefix (`telegram:555000123` -> `555000123`)
 *   - strip a WhatsApp/JID address domain (`3569…@s.whatsapp.net` -> `3569…`)
 *   - drop a leading `+` so E.164 written with or without it reconciles
 * WhatsApp is the motivating case (#140): the bridge delivers `<e164>@s.whatsapp.net`
 * with no `+`, while operators author filters as `+<e164>`.
 */
function canonicalAddressToken(address: string): string {
  let addr = address.trim();
  if (!addr) return addr;
  const colon = addr.indexOf(":");
  if (colon > 0 && /^[a-z0-9_-]+$/i.test(addr.slice(0, colon))) {
    addr = addr.slice(colon + 1);
  }
  const at = addr.lastIndexOf("@");
  if (at > 0 && MESSAGING_ADDRESS_DOMAINS.has(addr.slice(at + 1).toLowerCase())) {
    addr = addr.slice(0, at);
  }
  if (addr.startsWith("+")) addr = addr.slice(1);
  return addr;
}

/**
 * Match an expected chatId against a normalised inbound message.
 *
 * Channel adapters deliver `chatId`/`conversationId` as `<channel>:<id>`
 * (e.g. `telegram:555000123`), but flow manifest filters often store the
 * bare id (`555000123`). Accept any of: exact match, prefix-stripped
 * match, or expected-prefix-added match — so the dispatcher matches in
 * either direction regardless of which form the compiler wrote. WhatsApp
 * additionally delivers a JID (`<e164>@s.whatsapp.net`); the canonical-token
 * compare reconciles that against a bare-E.164 filter (#140).
 */
function chatIdMatches(expected: string, message: Record<string, unknown>): boolean {
  const candidates = [message.chatId, message.conversationId]
    .map((v) => (typeof v === "string" ? v : ""))
    .filter(Boolean);
  // Email compatibility. Its `conversationId` used to be the mailbox the mail
  // was delivered to (ours) rather than the correspondent, so a filter authored
  // against the old payload holds our own address and would stop matching once
  // the payload started reporting the sender. Accept the account address as
  // well, which keeps both generations of filter working. Email only: on every
  // other channel `to` is a genuinely different conversation, and accepting it
  // would quietly widen unrelated filters.
  if (typeof message.channel === "string" && message.channel.toLowerCase() === "email") {
    const accountAddress = typeof message.to === "string" ? message.to.trim() : "";
    if (accountAddress) candidates.push(accountAddress);
  }
  if (candidates.length === 0) return false;

  const channelPrefix =
    typeof message.channel === "string" && message.channel ? `${message.channel}:` : null;
  const expectedBare = expected.includes(":")
    ? expected.slice(expected.indexOf(":") + 1)
    : expected;
  const expectedWithPrefix = channelPrefix ? `${channelPrefix}${expectedBare}` : expected;
  const expectedCanon = canonicalAddressToken(expected);

  for (const candidate of candidates) {
    if (candidate === expected) return true;
    if (candidate === expectedBare) return true;
    if (candidate === expectedWithPrefix) return true;
    const candidateBare = candidate.includes(":")
      ? candidate.slice(candidate.indexOf(":") + 1)
      : candidate;
    if (candidateBare === expectedBare) return true;
    if (expectedCanon && canonicalAddressToken(candidate) === expectedCanon) return true;
  }
  return false;
}

function hasUsableChannelFilter(filter: Record<string, unknown>): boolean {
  if (typeof filter.channel === "string" && filter.channel.trim()) return true;
  if (typeof filter.accountId === "string" && filter.accountId.trim()) return true;
  if (typeof filter.chatId === "string" && filter.chatId.trim()) return true;
  if (
    Array.isArray(filter.from) &&
    filter.from.some((entry) => typeof entry === "string" && entry.trim())
  )
    return true;
  if (typeof filter.text === "string" && filter.text.trim()) return true;
  if (typeof filter.textRegex === "string" && filter.textRegex.trim()) return true;
  return false;
}

function matchesTextFilter(filterText: string, text: string): boolean {
  if (!filterText.includes("*") && !filterText.includes("?")) return text === filterText;
  const escaped = filterText
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(text);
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

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

/**
 * Lift email-style header lines out of the inbound message text into
 * structured envelope fields. The email channel adapter prepends a
 * "Subject: ... / From: ... / Auth: ..." block to the body so chat-
 * style consumers can see those fields; flow triggers want them as
 * structured payload.message.{subject,from,auth} instead of having
 * to parse text. Idempotent and harmless for channels that don't use
 * the convention — non-matching messages pass through unchanged.
 */
function enrichInboundEnvelope(message: Record<string, unknown>): Record<string, unknown> {
  const text = typeof message.text === "string" ? message.text : null;
  if (!text) return message;

  // Match leading "Header: value\n" lines until a blank line. Only the
  // three canonical email headers (Subject, From, Auth) are recognised;
  // anything else stays in the body so we don't silently drop content.
  const HEADER_RE = /^(Subject|From|Auth):\s*(.+)$/;
  const lines = text.split("\n");
  const headers: Record<string, string> = {};
  let bodyStart = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === "") {
      // Blank line: end of header block IF we saw at least one header.
      if (Object.keys(headers).length > 0) {
        bodyStart = i + 1;
      }
      break;
    }
    const m = line.match(HEADER_RE);
    if (!m) break; // First non-blank, non-header line ends parsing — no enrichment for this message.
    headers[m[1].toLowerCase()] = m[2].trim();
  }
  if (Object.keys(headers).length === 0) return message;

  const cleanText = lines.slice(bodyStart).join("\n");
  const enriched: Record<string, unknown> = { ...message, text: cleanText, rawText: text };

  if (headers.subject) enriched.subject = headers.subject;
  if (headers.from) {
    // "Jane <jane@example.com>" or "jane@example.com"
    const nameAddr = headers.from.match(/^(.+?)\s*<([^>]+)>$/);
    if (nameAddr) {
      enriched.from = { name: nameAddr[1].trim(), address: nameAddr[2].trim() };
    } else {
      enriched.from = { address: headers.from };
    }
  }
  if (headers.auth) {
    // "dmarc=none spf=none dkim=none"
    const auth: Record<string, string> = {};
    for (const part of headers.auth.split(/\s+/)) {
      const eq = part.indexOf("=");
      if (eq > 0) auth[part.slice(0, eq).toLowerCase()] = part.slice(eq + 1);
    }
    if (Object.keys(auth).length > 0) enriched.auth = auth;
  }
  return enriched;
}

/**
 * Single source of truth for building the trigger input payload from a
 * raw channel-message inbound. Used by:
 *   1. dispatchChannelEvent (real inbound via message_received hook)
 *   2. flowdown.dispatch_channel_event RPC (synthetic dispatch)
 *   3. flowdown.triggers.testFire RPC (agent-fired trigger)
 *   4. flow_triggers_fire tool (agent-fired trigger via tool)
 *
 * Returns the canonical trigger payload: `{message, contactId}` where
 * `message` carries the channel envelope + enriched headers, and
 * `contactId` is the resolved contact for the sender (null if no
 * registered contact matches).
 */
export function buildChannelMessageTriggerInput(rawMessage: Record<string, unknown>): {
  message: Record<string, unknown>;
  contactId: string | null;
} {
  const message = enrichInboundEnvelope(rawMessage);
  return { message, contactId: resolveContactId(message) };
}

function resolveContactId(message: Record<string, unknown>): string | null {
  const channel = typeof message.channel === "string" ? message.channel : null;
  const senderId = typeof message.senderId === "string" ? message.senderId : null;
  if (!channel || !senderId) return null;
  const account = typeof message.accountId === "string" ? message.accountId : undefined;
  try {
    const hit = findChannelByAddress({ channel, address: senderId, account });
    return hit?.contact.id ?? null;
  } catch {
    return null;
  }
}

function firstFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  return undefined;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
