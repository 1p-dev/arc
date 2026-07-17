import { randomUUID } from "crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { getConfigPath } from "./openclaw-paths.js";
import { completeAskWithReply } from "./runtime/dispatcher.js";
import { listAsks } from "./runtime/pendingAsks.js";
import {
  validateRecipientShapes,
  validateRecipientResolution,
  validateEntryPointSchema,
  readEntryPointFromManifest,
  collectGroundedAcceptanceWarnings,
} from "./runtime/recipientGate.js";

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { getDb } from "./db.js";
import { DEFAULT_FLOW_SHAPE, type FlowRun, type FlowShape } from "../../flowdown/lib/types.js";
import { parseFlow } from "../../flowdown/lib/parser.js";
import { validateFlowRuntimeGrant } from "./flowRuntimeGrants.js";
import { requestFlowRunHealing } from "./flowRuntimeHealing.js";
import {
  startFlowRuntimeLocalBridge,
  type FlowRuntimeMethodHandler,
} from "./flowRuntimeLocalBridge.js";
import {
  FLOWDOWN_VAULT_BINDINGS_ENV,
  getFlowVaultInvocationBinding,
  instantiateAgentFlowArtifact,
  parseFlowVaultBindingDefinitions,
  releaseFlowVaultInvocationBinding,
  runIsolatedFlowCheck,
  startArtifactRun,
  stopArtifactRun,
  vendorRuntimeIntoFlow,
  type FlowArtifactSpec,
  type FlowVaultBindingDefinition,
} from "./flowArtifactRunner.js";
import { askOperator, cancelOperatorRequest, type Urgency } from "./operatorChannel.js";
import {
  claimConversationForRun,
  clearAllConversationLocks,
  listConversationLocks,
  releaseConversationLock,
  releaseConversationLocksByRunId,
} from "./flowConversationLocks.js";
import {
  createFlowBuild,
  cleanupFlowBuildArtifacts,
  getFlowBuild,
  getLatestSuccessfulFlowBuild,
  listFlowBuilds,
} from "./flowBuildRegistry.js";
import {
  appendRuntimeEvent,
  clearRuns,
  countRuns,
  getRun,
  listEvents,
  listRuns,
  newId,
  saveRunResult,
} from "./flowRegistry.js";
import { DEFAULT_PROJECT_ID, projectMembershipSet } from "./projects.js";
import {
  registerFlowTriggerStatesForFlow,
  type FlowTriggerRuntimeState,
} from "./flowTriggerRegistry.js";
import {
  createLoopbackGatewaySubagentBackend,
  createPluginSubagentBackend,
  shouldFallbackToLoopbackSubagent,
} from "./subagentRuntimeFallback.js";
import {
  parseSkillNames,
  resolveSkillsForRun,
  buildSkillsPreamble,
} from "./runtime/skills-injection.js";

type GatewayHandler = (args: {
  params?: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

type JsonSchema = Record<string, unknown>;

type ValidationResult = { valid: true; errors: [] } | { valid: false; errors: string[] };

const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped", "cancelled"]);
const DEFAULT_RAW_LLM_AGENT_ID = "passthrough";

const RUNTIME_TOOL_DESCRIPTORS = {
  channel_send: {
    name: "channel_send",
    description:
      "Send a text message through an already configured Easy channel, such as Telegram, Slack, WhatsApp, Discord, Signal, iMessage, or Line.",
    parameters: {
      type: "object",
      required: ["channel", "to", "text"],
      properties: {
        channel: {
          type: "string",
          description:
            "Normalised channel id, such as telegram, slack, whatsapp, discord, signal, imessage, or line.",
        },
        to: {
          type: "string",
          description:
            "Conversation, chat, user, address, phone, or channel target accepted by the configured channel.",
        },
        text: { type: "string", description: "Message text to send." },
        accountId: {
          type: "string",
          description:
            "Optional channel account id when the gateway has multiple accounts for the same channel.",
        },
        idempotencyKey: {
          type: "string",
          description: "Optional idempotency key. The runtime supplies one when omitted.",
        },
      },
    },
    probe: {
      safeByDefault: true,
      liveRequires: "live: true with channel, to, and text in input",
      description:
        "Default probe validates the tool contract without sending a message. live: true sends the supplied test message.",
    },
  },
  operator_notify: {
    name: "operator_notify",
    description:
      "Send a one-way notification through the operator's configured channels, including Telegram when configured.",
    parameters: {
      type: "object",
      required: ["message"],
      properties: {
        message: { type: "string", description: "Notification text." },
        urgency: {
          type: "string",
          enum: ["critical", "normal", "fyi"],
          description: "Routing hint. Default: normal.",
        },
      },
    },
    probe: {
      safeByDefault: true,
      liveRequires: "live: true",
      description:
        "Default probe validates the tool contract without sending a message. live: true sends a test notification.",
    },
  },
  operator_ask: {
    name: "operator_ask",
    description:
      "Ask the operator a question through configured channels and return the request id for reply tracking.",
    parameters: {
      type: "object",
      required: ["question"],
      properties: {
        question: { type: "string", description: "Question for the operator." },
        context: { type: "string", description: "Optional supporting context." },
        urgency: {
          type: "string",
          enum: ["critical", "normal", "fyi"],
          description: "Routing hint. Default: normal.",
        },
        timeoutMs: { type: "number", description: "Optional operator request deadline." },
      },
    },
    probe: {
      safeByDefault: true,
      liveRequires: "live: true",
      description:
        "Default probe validates the tool contract without asking the operator. live: true creates a test ask.",
    },
  },
} as const;

type RuntimeToolName = keyof typeof RUNTIME_TOOL_DESCRIPTORS;

// Module handle to the plugin api, set at registration. Used by runAcceptanceSmoke
// (a standalone export that isn't passed api) to parse scripted replies during the
// live-resume build check.
let _gatewayApi: OpenClawPluginApi | null = null;

export interface FlowRuntimeCredentialExecutorInput {
  /** Present for normal flow runs; provider runtimes use the same broker executor. */
  run?: FlowRun;
  bindingName: string;
  runtimeIdentity: string;
  /** Trusted gateway memory only. Never return or log this capability. */
  capability: string;
  sessionId: string;
  request: Record<string, unknown>;
}

export type FlowRuntimeCredentialExecutor = (
  input: FlowRuntimeCredentialExecutorInput,
) => Promise<unknown>;

let flowRuntimeCredentialExecutor: FlowRuntimeCredentialExecutor | undefined;

/**
 * Main supplies the narrow broker/helper implementation. It must execute as
 * input.runtimeIdentity and must never expose input.capability to the artifact.
 */
export function setFlowRuntimeCredentialExecutor(
  executor: FlowRuntimeCredentialExecutor | undefined,
): void {
  flowRuntimeCredentialExecutor = executor;
}

/** Shared trusted execution seam for flow and trigger-provider runtimes. */
export function executeInstalledFlowRuntimeCredentialRequest(
  input: FlowRuntimeCredentialExecutorInput,
): Promise<unknown> {
  if (!flowRuntimeCredentialExecutor) {
    throw new Error("Flowdown credential executor is unavailable");
  }
  return flowRuntimeCredentialExecutor(input);
}

export function registerFlowRuntimeGateway(api: OpenClawPluginApi): void {
  _gatewayApi = api;
  const handlers = createFlowRuntimeHandlers(api);
  for (const [method, handler] of handlers) {
    register(api, method, handler);
  }
  void startFlowRuntimeLocalBridge(handlers, api.logger).catch((err) => {
    const reason = err instanceof Error ? err.message : String(err);
    api.logger?.warn?.(`[flow-runtime] failed to start local bridge: ${reason}`);
  });
}

export function createFlowRuntimeHandlers(
  api: OpenClawPluginApi,
): Map<string, FlowRuntimeMethodHandler> {
  const handlers = new Map<string, FlowRuntimeMethodHandler>();

  handlers.set("flow.build", async (params) => runFlowBuild(params));

  handlers.set("flow.builds.get", async (params) => {
    const build = getFlowBuild(requiredString(params.buildId, "buildId"));
    if (!build) throw new Error(`flow build not found: ${params.buildId}`);
    return { build };
  });

  handlers.set("flow.builds.list", async (params) => ({
    builds: listFlowBuilds({
      workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
      flowName: typeof params.flowName === "string" ? params.flowName : undefined,
      status: params.status === "built" || params.status === "failed" ? params.status : undefined,
      artifactAvailable:
        typeof params.artifactAvailable === "boolean" ? params.artifactAvailable : undefined,
      limit: params.limit == null ? undefined : numberParam(params.limit, "limit"),
      offset: params.offset == null ? undefined : numberParam(params.offset, "offset"),
    }),
  }));

  handlers.set("flow.builds.cleanup", async (params) => {
    const stateDir = api.runtime?.state?.resolveStateDir?.();
    if (!stateDir) throw new Error("runtime state directory is unavailable");
    return {
      cleanup: cleanupFlowBuildArtifacts({
        buildsRoot: `${stateDir}/flowdown-builds`,
        failedOlderThanMs:
          params.failedOlderThanMs == null
            ? undefined
            : numberParam(params.failedOlderThanMs, "failedOlderThanMs"),
        unreferencedOlderThanMs:
          params.unreferencedOlderThanMs == null
            ? undefined
            : numberParam(params.unreferencedOlderThanMs, "unreferencedOlderThanMs"),
        keepLatestPerFlow:
          params.keepLatestPerFlow == null
            ? undefined
            : numberParam(params.keepLatestPerFlow, "keepLatestPerFlow"),
        dryRun: params.dryRun === true,
      }),
    };
  });

  handlers.set("flow.runs.start", async (params) => {
    const workspaceId = requiredString(params.workspaceId, "workspaceId");
    const flowName = requiredString(params.flowName, "flowName");
    const explicitBuildId =
      typeof params.buildId === "string" && params.buildId.trim() ? params.buildId.trim() : null;
    const build = explicitBuildId
      ? getFlowBuild(explicitBuildId)
      : params.artifact
        ? null
        : getLatestSuccessfulFlowBuild({ workspaceId, flowName });
    if (explicitBuildId && !build) throw new Error(`flow build not found: ${explicitBuildId}`);
    if (build && !build.artifactAvailable) {
      throw new Error(`flow build ${build.id} artifact files are no longer available`);
    }
    if (build && (build.workspaceId !== workspaceId || build.flowName !== flowName)) {
      throw new Error(`flow build ${build.id} does not match ${workspaceId}/${flowName}`);
    }
    if (!params.artifact && !build) {
      throw new Error(
        `artifact is required because no successful build exists for ${workspaceId}/${flowName}`,
      );
    }
    const run = await startArtifactRun({
      workspaceId,
      flowName,
      projectId: typeof params.projectId === "string" ? params.projectId : undefined,
      artifact: (params.artifact ?? build?.artifact) as any,
      shape: build?.shape,
      input: isPlainObject(params.input) ? params.input : {},
      agentId: typeof params.agentId === "string" ? params.agentId : undefined,
      flowPath: typeof params.flowPath === "string" ? params.flowPath : build?.flowPath,
      parentRunId: typeof params.parentRunId === "string" ? params.parentRunId : null,
      callerStep: typeof params.callerStep === "string" ? params.callerStep : null,
      gatewayUrl: typeof params.gatewayUrl === "string" ? params.gatewayUrl : undefined,
      triggeredBy: isPlainObject(params.triggeredBy)
        ? (params.triggeredBy as any)
        : build
          ? { kind: "manual", ref: `flow.build:${build.id}` }
          : undefined,
      buildId: build?.id,
      sourceHash: build?.sourceHash,
      onRuntimeError: (failure) => requestFlowRunHealing(api, failure),
    });
    return { run, build: build ?? null };
  });

  handlers.set("flow.runs.stop", async (params) => {
    const run = await stopArtifactRun(
      requiredString(params.runId, "runId"),
      stringParam(params.reason, "stopped_by_request"),
    );
    return { run };
  });

  handlers.set("flow.runs.get", async (params) => {
    const run = requireRun(params);
    return { run };
  });

  handlers.set("flow.runs.list", async (params) => {
    const projectEntityIds =
      typeof params.projectId === "string"
        ? [...projectMembershipSet(params.projectId, "flow")]
        : undefined;
    const filter = {
      workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
      flowName: typeof params.flowName === "string" ? params.flowName : undefined,
      status: parseRunStatusFilter(params.status),
      projectEntityIds,
    };
    return {
      runs: listRuns({
        ...filter,
        limit: params.limit == null ? undefined : numberParam(params.limit, "limit"),
        offset: params.offset == null ? undefined : numberParam(params.offset, "offset"),
        order: params.order === "active-order" ? "active-order" : undefined,
      }),
      total: countRuns(filter),
    };
  });

  handlers.set("flow.runs.events", async (params) => ({
    events: listEvents({
      runId: requiredString(params.runId, "runId"),
      since: params.since == null ? undefined : numberParam(params.since, "since"),
      limit: params.limit == null ? undefined : numberParam(params.limit, "limit"),
    }),
  }));

  // Clear terminal run history (#81). Deletes flow_runs + their flow_events /
  // flow_run_waits in one transaction; never touches non-terminal runs.
  handlers.set("flow.runs.clear", async (params) =>
    clearRuns({
      workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
      flowName: typeof params.flowName === "string" ? params.flowName : undefined,
      status: parseRunStatusFilter(params.status),
      olderThanMs:
        params.olderThanMs == null ? undefined : numberParam(params.olderThanMs, "olderThanMs"),
    }),
  );

  handlers.set("flow.conversation-locks.list", async () => ({
    locks: listConversationLocks(),
  }));

  // Force-release conversation locks. Operator escape hatch: when a flow
  // has muzzled a chat and won't release until TTL (4h), this lets the
  // operator clear it deliberately. Also unbinds the paired EasyClaw
  // session-binding so the agent can take over the chat immediately.
  handlers.set("flow.conversation-locks.clear", async (params) => {
    const reason = stringParam(params.reason, "cleared_by_operator");
    if (typeof params.runId === "string" && params.runId.trim()) {
      const removed = await releaseConversationLocksByRunId(params.runId.trim(), reason);
      return { removed, mode: "byRunId" as const };
    }
    if (
      typeof params.channel === "string" &&
      typeof params.conversationId === "string" &&
      params.channel.trim() &&
      params.conversationId.trim()
    ) {
      const ok = await releaseConversationLock(
        {
          channel: params.channel.trim(),
          accountId: typeof params.accountId === "string" ? params.accountId : null,
          conversationId: params.conversationId.trim(),
        },
        reason,
      );
      return { removed: ok ? 1 : 0, mode: "byConversation" as const };
    }
    const removed = await clearAllConversationLocks(reason);
    return { removed, mode: "all" as const };
  });

  handlers.set("flow.runtime.doctor", async (params) => {
    const toolNames = Object.keys(RUNTIME_TOOL_DESCRIPTORS);
    const run =
      typeof params.runId === "string" && params.runId.trim() ? getRun(params.runId.trim()) : null;
    return {
      ok: true,
      runtime: "flowdown",
      commands: [
        "doctor",
        "bindings check",
        "rpc",
        "log",
        "status",
        "progress",
        "event",
        "call-agent",
        "tool",
        "result",
        "heartbeat",
      ],
      runtimeMethods: [
        "flow.runtime.log",
        "flow.runtime.updateStatus",
        "flow.runtime.setProgress",
        "flow.runtime.emitEvent",
        "flow.runtime.saveResult",
        "flow.runtime.heartbeat",
        "flow.runtime.callAgent",
        "flow.runtime.tools.list",
        "flow.runtime.tools.describe",
        "flow.runtime.tools.probe",
        "flow.runtime.tools.call",
      ],
      tools: toolNames,
      context: {
        runId: typeof params.runId === "string" ? params.runId : null,
        runFound: Boolean(run),
      },
    };
  });

  handlers.set("flow.runtime.tools.list", async () => ({
    tools: Object.values(RUNTIME_TOOL_DESCRIPTORS).map((tool) => ({
      name: tool.name,
      description: tool.description,
      probe: tool.probe,
    })),
  }));

  handlers.set("flow.runtime.tools.describe", async (params) => {
    const tool = getRuntimeTool(requiredString(params.name ?? params.toolName, "name"));
    return { tool };
  });

  handlers.set("flow.runtime.tools.probe", async (params) => {
    const tool = getRuntimeTool(requiredString(params.name ?? params.toolName, "name"));
    const live = params.live === true;
    if (!live) {
      return {
        ok: true,
        status: "dry_run",
        tool: tool.name,
        requestShape: tool.parameters,
        responseShape: responseShapeForRuntimeTool(tool.name),
        message: "Tool contract is available. No external action was performed.",
      };
    }

    if (tool.name === "operator_notify") {
      const run = requireRun(params);
      const { requestId, notifiedChannels, failedChannels } = await askOperator({
        question: "Flowdown runtime tool probe: operator_notify is available.",
        source: {
          kind: "flow",
          runId: run.id,
          dispatchId: "tool-probe",
          stepName: "operator_notify probe",
        },
        urgency: "fyi",
        expectReply: false,
      });
      await cancelOperatorRequest({ requestId, reason: "runtime_tool_probe" });
      return {
        ok: true,
        status: "live_probe_sent",
        tool: tool.name,
        requestId,
        notifiedChannels,
        failedChannels,
      };
    }

    if (tool.name === "operator_ask") {
      const run = requireRun(params);
      const { requestId, token, notifiedChannels, failedChannels } = await askOperator({
        question: "Flowdown runtime tool probe: operator_ask is available. No reply is required.",
        source: {
          kind: "flow",
          runId: run.id,
          dispatchId: "tool-probe",
          stepName: "operator_ask probe",
        },
        urgency: "fyi",
        timeoutMs: 60_000,
      });
      return {
        ok: true,
        status: "live_probe_created",
        tool: tool.name,
        requestId,
        token,
        notifiedChannels,
        failedChannels,
      };
    }

    if (tool.name === "channel_send") {
      const run = requireRun(params);
      const input = isPlainObject(params.input) ? params.input : {};
      const result = await sendRuntimeChannelMessage(api, {
        channel: requiredString(input.channel, "input.channel"),
        to: requiredString(input.to, "input.to"),
        text: requiredString(input.text, "input.text"),
        accountId: typeof input.accountId === "string" ? input.accountId : undefined,
        idempotencyKey:
          typeof input.idempotencyKey === "string" && input.idempotencyKey.trim()
            ? input.idempotencyKey.trim()
            : `flow_probe_${run.id}_${randomUUID()}`,
      });
      if (!result.ok) throw new Error(result.error);
      return {
        ok: true,
        status: "live_probe_sent",
        tool: tool.name,
        channel: result.channel,
        to: result.to,
        accountId: result.accountId,
      };
    }

    return { ok: false, status: "unsupported_probe", tool: (tool as { name: string }).name };
  });

  handlers.set("flow.runtime.tools.call", async (params) => {
    validateRuntimeGrantIfPresent("flow.runtime.tools.call", params);
    const run = requireRun(params);
    const name = requiredString(params.name ?? params.toolName, "name");
    const tool = getRuntimeTool(name);
    const input = isPlainObject(params.input) ? params.input : {};

    if (tool.name === "operator_notify") {
      const message = requiredString(input.message, "message");
      const urgency = parseUrgency(input.urgency);
      if (isAcceptanceSmokeRun(run)) {
        return {
          tool: tool.name,
          status: "dry_run",
          notified: false,
          notifiedChannels: [],
          failedChannels: [],
          message,
          urgency,
        };
      }
      const { requestId, notifiedChannels, failedChannels } = await askOperator({
        question: message,
        source: {
          kind: "flow",
          runId: run.id,
          dispatchId: "runtime-tool",
          stepName: "operator_notify",
        },
        urgency,
        expectReply: false,
      });
      await cancelOperatorRequest({ requestId, reason: "notify_only" });
      return {
        tool: tool.name,
        status: "sent",
        requestId,
        notified: notifiedChannels.length > 0,
        notifiedChannels,
        failedChannels,
      };
    }

    if (tool.name === "operator_ask") {
      const question = requiredString(input.question, "question");
      const context = typeof input.context === "string" ? input.context : undefined;
      const urgency = parseUrgency(input.urgency);
      const timeoutMs =
        input.timeoutMs == null ? undefined : numberParam(input.timeoutMs, "timeoutMs");
      if (isAcceptanceSmokeRun(run)) {
        return {
          tool: tool.name,
          status: "dry_run",
          requestId: null,
          token: null,
          notifiedChannels: [],
          failedChannels: [],
          question,
          context,
          urgency,
        };
      }
      const { requestId, token, notifiedChannels, failedChannels } = await askOperator({
        question,
        context,
        source: {
          kind: "flow",
          runId: run.id,
          dispatchId: "runtime-tool",
          stepName: "operator_ask",
        },
        urgency,
        timeoutMs,
      });
      return {
        tool: tool.name,
        status: "pending",
        requestId,
        token,
        notifiedChannels,
        failedChannels,
      };
    }

    if (tool.name === "channel_send") {
      const channel = requiredString(input.channel, "channel");
      const to = requiredString(input.to ?? input.chatId ?? input.conversationId, "to");
      const text = requiredString(input.text ?? input.message, "text");
      if (isAcceptanceSmokeRun(run)) {
        return {
          tool: tool.name,
          status: "dry_run",
          channel,
          to,
          accountId: typeof input.accountId === "string" ? input.accountId : null,
          text,
        };
      }
      const result = await sendRuntimeChannelMessage(api, {
        channel,
        to,
        text,
        accountId: typeof input.accountId === "string" ? input.accountId : undefined,
        idempotencyKey:
          typeof input.idempotencyKey === "string" && input.idempotencyKey.trim()
            ? input.idempotencyKey.trim()
            : `flow_${run.id}_channel_send_${randomUUID()}`,
      });
      if (!result.ok) throw new Error(result.error);
      // Lock + bind only when the artifact opts in via opts.awaitReply
      // (or opts.lock). Most channel_send calls — hash-echo replies,
      // notification fan-outs, transient progress updates — don't want
      // to hold the chat. Flows that ASK something and then wait for a
      // human reply (daily-incident's "Anything important happen
      // yesterday?") pass awaitReply: true so the agent stays silent
      // on the locked chat until the flow releases or the TTL expires.
      const shouldClaim = input.awaitReply === true || input.lock === true;
      if (shouldClaim) {
        // Hold the chat for this run: lock + bind so inbound_claim swallows the
        // partner's reply and the main agent stays silent. Single source of
        // truth shared with askHuman's muzzle (see flowConversationLocks).
        await claimConversationForRun({
          channel: result.channel,
          accountId: result.accountId ?? null,
          conversationId: result.to,
          flowName: run.flowName,
          runId: run.id,
          workspaceId: run.workspaceId,
          reason: "channel_send_outbound",
          logger: api.logger,
        });
      }
      return {
        tool: tool.name,
        status: "sent",
        channel: result.channel,
        to: result.to,
        accountId: result.accountId,
      };
    }

    throw new Error(`unsupported runtime tool: ${name}`);
  });

  handlers.set("flow.runtime.log", async (params) => {
    validateRuntimeGrantIfPresent("flow.runtime.log", params);
    const run = requireRun(params);
    const level = stringParam(params.level, "info");
    if (!["debug", "info", "warn", "error"].includes(level)) {
      throw new Error("level must be debug, info, warn, or error");
    }
    const message = requiredString(params.message, "message");
    const event = appendRuntimeEvent(run.id, "runtime_log", {
      level,
      message,
      data: params.data ?? null,
    });
    if (level === "error") {
      void requestFlowRunHealing(api, {
        runId: run.id,
        reason: "runtime_error_log",
        error: message,
        payload: isPlainObject(params.data)
          ? (params.data as Record<string, unknown>)
          : { data: params.data ?? null },
      });
    }
    return { event };
  });

  handlers.set("flow.runtime.updateStatus", async (params) => {
    validateRuntimeGrantIfPresent("flow.runtime.updateStatus", params);
    const run = requireRun(params);
    const statusText = requiredString(params.statusText ?? params.status, "statusText");
    const event = appendRuntimeEvent(run.id, "runtime_status_updated", {
      statusText,
      data: params.data ?? null,
    });
    return { event };
  });

  handlers.set("flow.runtime.setProgress", async (params) => {
    validateRuntimeGrantIfPresent("flow.runtime.setProgress", params);
    const run = requireRun(params);
    const completed = numberParam(params.completed, "completed");
    const total = params.total == null ? null : numberParam(params.total, "total");
    if (completed < 0) throw new Error("completed must be >= 0");
    if (total != null && total < 0) throw new Error("total must be >= 0");
    const event = appendRuntimeEvent(run.id, "runtime_progress_updated", {
      completed,
      total,
      label: typeof params.label === "string" ? params.label : null,
    });
    return { event };
  });

  handlers.set("flow.runtime.emitEvent", async (params) => {
    validateRuntimeGrantIfPresent("flow.runtime.emitEvent", params);
    const run = requireRun(params);
    const type = requiredString(params.type, "type");
    const event = appendRuntimeEvent(run.id, "runtime_event", {
      type,
      payload: params.payload ?? null,
    });
    return { event };
  });

  handlers.set("flow.runtime.saveResult", async (params) => {
    validateRuntimeGrantIfPresent("flow.runtime.saveResult", params);
    const run = requireRun(params);
    const updated = await saveRunResult(run.id, params.result ?? null);
    return { run: updated };
  });

  handlers.set("flow.runtime.heartbeat", async (params) => {
    validateRuntimeGrantIfPresent("flow.runtime.heartbeat", params);
    const run = requireRun(params);
    const stopRequested = TERMINAL_STATUSES.has(run.status);
    return {
      runId: run.id,
      status: run.status,
      stopRequested,
      reason: stopRequested ? (run.terminalReason ?? `run_${run.status}`) : null,
    };
  });

  const executeCredentialRequest = async (method: string, params: Record<string, unknown>) => {
    validateRuntimeGrantIfPresent(method, params);
    const run = requireRun(params);
    const bindingName = requiredString(params.binding, "binding");
    const request = isPlainObject(params.request) ? params.request : null;
    if (!request) throw new Error("credential request must be an object");
    const binding = getFlowVaultInvocationBinding(run.id, bindingName);
    if (!binding) throw new Error("credential binding is missing, expired, or released");
    return executeInstalledFlowRuntimeCredentialRequest({
      run,
      bindingName,
      runtimeIdentity: binding.runtimeIdentity,
      capability: binding.capability,
      sessionId: binding.session.id,
      request,
    });
  };

  handlers.set("flow.runtime.credentials.request", (params) =>
    executeCredentialRequest("flow.runtime.credentials.request", params),
  );
  handlers.set("flow.runtime.credentials.use", (params) =>
    executeCredentialRequest("flow.runtime.credentials.use", params),
  );
  handlers.set("flow.runtime.credentials.release", async (params) => {
    validateRuntimeGrantIfPresent("flow.runtime.credentials.release", params);
    const run = requireRun(params);
    const bindingName = requiredString(params.binding, "binding");
    const released = await releaseFlowVaultInvocationBinding(run.id, bindingName);
    if (!released) throw new Error("credential binding is missing, expired, or released");
    return { ok: true, binding: bindingName, released: true };
  });

  handlers.set("flow.runtime.callAgent", async (params) => {
    validateRuntimeGrantIfPresent("flow.runtime.callAgent", params);
    return callAgent(api, params);
  });

  // Inject a message into another agent session and wake it. This is the
  // Concierge primitive: a partner reply caught by the flow is formatted as an
  // [[e:inbound-flow-message]] turn and delivered into the operator's session.
  // Rides the same per-session lane as the orchestrator's job-completion nudge
  // (api.runtime.subagent.run), which serialises concurrent injects (no drop)
  // for an existing session. The flow's own await gives restart durability; the
  // lane gives in-process ordering. The artifact builds the marker + body; this
  // delivers verbatim.
  handlers.set("flow.runtime.injectIntoSession", async (params) => {
    validateRuntimeGrantIfPresent("flow.runtime.injectIntoSession", params);
    const run = requireRun(params);
    const sessionKey = requiredString(params.sessionKey, "sessionKey");
    const message = requiredString(params.message, "message");
    const idempotencyKey =
      typeof params.idempotencyKey === "string" && params.idempotencyKey
        ? params.idempotencyKey
        : `inject_${run.id}_${newId()}`;
    return injectMessageIntoSession(api, { runId: run.id, sessionKey, message, idempotencyKey });
  });

  handlers.set("flow.runtime.skills.resolve", async (params) => {
    validateRuntimeGrantIfPresent("flow.runtime.skills.resolve", params);
    const run = requireRun(params);
    const names = parseSkillNames(params.names);
    return { skills: await resolveSkillsForRun(run, names) };
  });

  return handlers;
}

/**
 * Land a message as a real turn in a target agent session AND wake its agent.
 * Shared by the `injectIntoSession` runtime verb and by askHuman's session-inject
 * delivery mode (the conductor injecting a step into the driver's session).
 *
 * deliver:false matches callAgent: the turn is recorded and the agent runs, but
 * its reply is NOT pushed to an outbound channel (injecting into a session must
 * not route a channel send; with multiple channels deliver:true throws). The
 * agent decides what to do via its own tools/flow actions. subagent.run is only
 * request-scoped and the local runtime bridge has no scope, so mirror callAgent:
 * try the in-process backend, then fall back to a loopback gateway connection
 * that re-enters with a request scope. That call rides the same per-session lane
 * the orchestrator nudges use, so concurrent injects serialise (no drop).
 */
export async function injectMessageIntoSession(
  api: OpenClawPluginApi,
  args: { runId: string; sessionKey: string; message: string; idempotencyKey: string },
): Promise<{ ok: true; deliveredRunId: string | null; sessionKey: string }> {
  appendRuntimeEvent(args.runId, "session_inject", {
    sessionKey: args.sessionKey,
    chars: args.message.length,
    idempotencyKey: args.idempotencyKey,
  });
  const runRequest = {
    sessionKey: args.sessionKey,
    message: args.message,
    deliver: false,
    idempotencyKey: args.idempotencyKey,
  };
  let backend = createPluginSubagentBackend(
    api as Parameters<typeof createPluginSubagentBackend>[0],
  );
  try {
    let started;
    try {
      started = await backend.run(runRequest);
    } catch (err) {
      if (!shouldFallbackToLoopbackSubagent(err)) throw err;
      backend = await createLoopbackGatewaySubagentBackend();
      started = await backend.run(runRequest);
    }
    return { ok: true, deliveredRunId: started?.runId ?? null, sessionKey: args.sessionKey };
  } finally {
    await backend.close().catch(() => undefined);
  }
}

interface AcceptanceSmokeResult {
  status: "passed";
  runId: string;
  events: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveWorkspaceId(input: string): string {
  if (UUID_RE.test(input)) return input;
  try {
    const row = getDb().prepare("SELECT id FROM workspaces WHERE slug = ? LIMIT 1").get(input) as
      | { id?: string }
      | undefined;
    if (row?.id) return row.id;
  } catch {
    // fall through to original input
  }
  return input;
}

// Shared implementation of `flow.build`. Both the gateway RPC handler
// (above) and the worker-callable `flow_build` plugin tool (in
// runtime/flowBuildTool.ts) call through this. Keeping it exported as
// one function ensures the same validation, smoke gate, build creation,
// and trigger registration regardless of how it's invoked — workers no
// longer have to hand-roll a WebSocket gateway client to reach this code
// path.
// Resolve the v6 shape to stamp on a build. The source FLOW.md is the source
// of truth (its `## Shape` section); an explicit `params.shape` overrides for
// callers that already know it. Anything unrecognised, or an unreadable
// source, falls back to state-machine so pre-v6 flows build unchanged.
function resolveBuildShape(params: Record<string, unknown>, flowPath: string): FlowShape {
  const known: FlowShape[] = ["state-machine", "agent", "llm-stepped"];
  const explicit = typeof params.shape === "string" ? params.shape.trim() : "";
  if ((known as string[]).includes(explicit)) return explicit as FlowShape;
  try {
    const src =
      typeof params.sourceText === "string" && params.sourceText
        ? params.sourceText
        : existsSync(flowPath)
          ? readFileSync(flowPath, "utf8")
          : "";
    if (src) return parseFlow(src, flowPath).shape;
  } catch {
    // unreadable / unparseable source -- fall through to the default
  }
  return DEFAULT_FLOW_SHAPE;
}

export async function runFlowBuild(params: Record<string, unknown>): Promise<{
  build: ReturnType<typeof createFlowBuild>;
  acceptance: Awaited<ReturnType<typeof runAcceptanceSmoke>> | null;
  triggers: { registered: number; subscriptions: unknown[] };
}> {
  // Accept either the canonical workspace UUID or a slug like "main".
  // The channel-message dispatcher (and inbound enrichment) keys on the
  // UUID, so a build registered under a slug is invisible to it — the
  // trigger fires but bounces with `No accepted compiled build exists
  // for this flow.` Resolve aggressively here so callers using either
  // form get a usable build. Caught 2026-05-15 during direct flow.build
  // testing — see engram inbox 2026-05-15-flow-system-direct-build-e2e.
  const workspaceId = resolveWorkspaceId(requiredString(params.workspaceId, "workspaceId"));
  const flowName = requiredString(params.flowName, "flowName");
  const flowPath = requiredString(params.flowPath ?? params.sourcePath, "flowPath");
  const status = params.status === "failed" ? "failed" : "built";
  const shape = resolveBuildShape(params, flowPath);
  let artifact = params.artifact as FlowArtifactSpec;
  const effectiveCompileReport = mergeCompileReportFromManifest(params);
  let acceptanceSmoke: Awaited<ReturnType<typeof runAcceptanceSmoke>> | null = null;
  // Pin the build: copy (vendor) the runtime into the flow dir so the accepted
  // build runs against exactly the runtime it was smoke-tested with, instead of
  // a shared symlink that could drift underneath it. Done BEFORE the smoke so
  // the smoke spawn resolves `flowdown-runtime` from the copy.
  let runtimeVersion: string | null = null;
  let agentEntryPoint: Record<string, unknown> | null = null;
  // Capture the smoke params actually used so writeFlowBuildInfo can persist
  // them on the build (so flow_instantiate can re-smoke a variant with the
  // same shape). Hoisted out of the per-shape branches below.
  let smokeInputUsed: Record<string, unknown> | null = null;
  let smokeTapeUsed: unknown[] | null = null;

  // Agent shape: no compiler. When no artifact was supplied, instantiate the
  // shared backbone (copy its artifact.mjs into the flow dir + read its
  // entry-point schema) so the rest of the build is uniform across shapes.
  let agentSmokeInput: Record<string, unknown> | null = null;
  if (shape === "agent" && !artifact) {
    const inst = instantiateAgentFlowArtifact({ workspaceId, flowName, flowPath });
    artifact = inst.artifact;
    agentEntryPoint = inst.entryPointInputSchema;
    agentSmokeInput = inst.smokeInput;
  }

  if (status === "built") {
    artifact = attachFlowVaultBindings(artifact, resolveFlowVaultBindings(params, artifact));
    validateAgentSafeFlowArtifact({
      flowPath,
      artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
      artifactEnv: artifact?.env,
    });
  }

  if (status === "built" && shape === "agent") {
    // Agent build: skip the state-machine acceptance validators (coverage
    // contract / primitive usage / scenarios assume codegen and don't apply).
    // Vendor the runtime, then smoke the backbone so it must start cleanly.
    if (typeof artifact?.cwd === "string" && artifact.cwd.trim()) {
      runtimeVersion = vendorRuntimeIntoFlow(artifact.cwd).runtimeVersion;
    }
    smokeInputUsed = (agentSmokeInput ?? {}) as Record<string, unknown>;
    smokeTapeUsed = [];
    acceptanceSmoke = await runAcceptanceSmoke({
      workspaceId,
      flowName,
      flowPath,
      artifact,
      smokeInput: smokeInputUsed,
      smokeTape: smokeTapeUsed,
      smokeTimeoutMs: resolveSmokeTimeoutMs(params),
    });
  } else if (status === "built" && shape === "llm-stepped") {
    // llm-stepped build: a hand-written backbone (the conductor), NOT codegen — so
    // skip the state-machine coverage / primitive / scenario validators (they assume
    // a compiled artifact), exactly like the agent branch. But DO run the live-resume
    // smoke with the reply tape so the conductor's spawn -> inject -> report -> resume
    // loop is exercised for real (the same gate that proved the state-machine resume).
    const smokeInput = resolveSmokeInput(params);
    const smokeTape = resolveSmokeTape(params);
    validateBuildAcceptanceInputs({ artifact, smokeInput, smokeTape });
    if (typeof artifact?.cwd === "string" && artifact.cwd.trim()) {
      runtimeVersion = vendorRuntimeIntoFlow(artifact.cwd).runtimeVersion;
    }
    smokeInputUsed = (smokeInput ?? {}) as Record<string, unknown>;
    smokeTapeUsed = Array.isArray(smokeTape) ? smokeTape : null;
    acceptanceSmoke = await runAcceptanceSmoke({
      workspaceId,
      flowName,
      flowPath,
      artifact,
      smokeInput: smokeInputUsed,
      smokeTape,
      smokeTimeoutMs: resolveSmokeTimeoutMs(params),
    });
  } else if (status === "built") {
    const smokeInput = resolveSmokeInput(params);
    const smokeTape = resolveSmokeTape(params);
    validateBuildAcceptanceInputs({ artifact, smokeInput, smokeTape });
    validateCoverageContract({
      flowPath,
      artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
    });
    validateCoverageReachability({
      flowPath,
      artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
    });
    validateEntryInvocation({
      flowPath,
      artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
    });
    validatePrimitiveUsage({
      flowPath,
      artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
      triggerSubscriptions: Array.isArray(params.triggerSubscriptions)
        ? params.triggerSubscriptions
        : [],
    });
    // Recipient gate teeth: the smoke stubs the contact boundary, so enforce
    // the canonical recipient shape + that named lists actually resolve.
    validateRecipientShapes({
      flowPath,
      artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
    });
    validateRecipientResolution({
      flowPath,
      artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
    });
    // Entry-point gate: a declared `## Entry Point` must produce an inputSchema,
    // or the build is accepted-but-not_direct_callable.
    validateEntryPointSchema({
      flowPath,
      entryPointInputSchema: resolveEntryPointInputSchema(params),
    });
    // Grounded acceptance (Piece 4): the smoke stubs the recipient + grounding
    // boundary, so a flow that would contact no-one, or read a data source that
    // is not there, would still pass. Enforce it. This is a new system (no fleet
    // to migrate) and the catalogue is clean, so it ratchets straight to a hard
    // fail: an accepted build must actually work. Two outcomes downstream:
    //   - code/shape gaps (wrong recipient shape, declares a file it should read
    //     from config) -> the compile/revise loop fixes and re-accepts.
    //   - roster/data gaps (empty list, no channel, file genuinely absent) -> the
    //     compiler cannot invent them; the rejection is escalated to the operator
    //     via the coordinator pre-flight chain (in a test the agent populates the
    //     list itself). Either way "accepted" means "will contact someone".
    const groundedIssues = collectGroundedAcceptanceWarnings({
      flowPath,
      artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
    });
    if (groundedIssues.length > 0) {
      throw new Error(
        `Flowdown build acceptance failed (grounded acceptance): ${flowName} would not work as built:\n` +
          groundedIssues.map((w) => `  - ${w}`).join("\n") +
          `\nResolve each: populate the contact list (contact_lists_manage) and give members a channel, ` +
          `provide the missing data file, or switch to a config-default source — then re-accept. ` +
          `In a test you may create + populate the list yourself via the gateway.`,
      );
    }
    await validateScenarios({
      workspaceId,
      flowName,
      flowPath,
      artifactCwd: typeof artifact?.cwd === "string" ? artifact.cwd : undefined,
    });
    if (typeof artifact?.cwd === "string" && artifact.cwd.trim()) {
      runtimeVersion = vendorRuntimeIntoFlow(artifact.cwd).runtimeVersion;
    }
    smokeInputUsed = (smokeInput ?? {}) as Record<string, unknown>;
    smokeTapeUsed = Array.isArray(smokeTape) ? smokeTape : null;
    acceptanceSmoke = await runAcceptanceSmoke({
      workspaceId,
      flowName,
      flowPath,
      artifact,
      smokeInput: smokeInputUsed,
      smokeTape,
      smokeTimeoutMs: resolveSmokeTimeoutMs(params),
    });
  }

  const build = createFlowBuild({
    workspaceId,
    flowName,
    flowPath,
    shape,
    runtimeVersion,
    sourceText: typeof params.sourceText === "string" ? params.sourceText : undefined,
    artifact,
    compileReport: effectiveCompileReport,
    specHashes: isPlainObject(params.specHashes)
      ? (params.specHashes as Record<string, string>)
      : undefined,
    status,
    entryPointInputSchema: agentEntryPoint ?? resolveEntryPointInputSchema(params),
  });

  if (status === "built") {
    const infoDir =
      typeof artifact?.cwd === "string" && artifact.cwd.trim() ? artifact.cwd : dirname(flowPath);
    writeFlowBuildInfo(infoDir, build, acceptanceSmoke, "flow.build", {
      smokeInput: smokeInputUsed,
      smokeTape: smokeTapeUsed,
    });
    snapshotFlowMdIfChanged(dirname(flowPath));
  }

  const triggers =
    status === "built"
      ? registerFlowTriggerStatesForFlow({
          workspaceId,
          flowName,
          flowPath,
          state:
            parseTriggerState(params.triggerState) ??
            triggerStateFromCompileReport(effectiveCompileReport) ??
            "active",
        })
      : [];

  return {
    build,
    acceptance: acceptanceSmoke,
    triggers: {
      registered: triggers.length,
      subscriptions: triggers,
    },
  };
}

// ---------------------------------------------------------------------------
// Cheap patch (Piece 3 — config re-accept, no recompile).
//
// Most review corrections are CONFIG-level (a list remap, a threshold, the
// reminder tone, a timeout, a data-source path) — values the artifact already
// reads from bindings.json via loadFlowConfig. Such a correction needs NO
// codegen: edit bindings.json and re-accept the EXISTING artifact. That turns a
// ~30-min recompile into a seconds-long re-accept, which is what makes the
// review back-and-forth feel solid (planning/flow-review/README.md → cheap patch).
//
// Re-accept reuses the latest accepted build's artifact + compileReport +
// entryPoint + shape, runs the config-relevant acceptance gates (recipient
// shape/resolution + entry-point) and a clean-start smoke against the unchanged
// artifact with the new bindings, then writes a new accepted build row. The
// FLOW.md is unchanged so triggers stay tied to it by sourceHash — no
// re-registration. Corrections that touch keys outside the bindings schema (i.e.
// need a code change) are rejected with a clear message: those go through the
// normal recompile (the Tier-1 patch-worker is future work).
// ---------------------------------------------------------------------------

export async function runFlowPatchConfig(params: {
  workspaceId: string;
  flowName: string;
  set: Record<string, unknown>;
  note?: string;
  smokeTimeoutMs?: number;
}): Promise<{
  patched: string[];
  bindingsPath: string;
  build: ReturnType<typeof createFlowBuild>;
  acceptance: Awaited<ReturnType<typeof runAcceptanceSmoke>>;
}> {
  const workspaceId = resolveWorkspaceId(requiredString(params.workspaceId, "workspaceId"));
  const flowName = requiredString(params.flowName, "flowName");
  const set = isPlainObject(params.set) ? params.set : {};
  const keys = Object.keys(set);
  if (keys.length === 0) {
    throw new Error("flow_patch: `set` must contain at least one bindings key to change.");
  }

  const prior = getLatestSuccessfulFlowBuild({ workspaceId, flowName });
  if (!prior) {
    throw new Error(
      `flow_patch: no accepted build exists for "${flowName}" — a config patch reuses the existing build. ` +
        "Compile the flow first.",
    );
  }
  if (prior.shape !== "state-machine") {
    throw new Error(
      `flow_patch: config patch supports state-machine builds; "${flowName}" is shape "${prior.shape}". ` +
        "Use the normal recompile path.",
    );
  }

  const artifact = prior.artifact as FlowArtifactSpec;
  const flowDir = dirname(prior.flowPath);
  const artifactCwd =
    typeof artifact?.cwd === "string" && artifact.cwd.trim() ? artifact.cwd : flowDir;

  // bindings.json is the runtime config the artifact reads (loadFlowConfig ->
  // FLOWDOWN_FLOW_CONFIG_PATH). Editing it changes behaviour with no codegen.
  const bindingsPath = join(artifactCwd, "bindings.json");
  if (!existsSync(bindingsPath)) {
    throw new Error(
      `flow_patch: "${flowName}" has no bindings.json at ${bindingsPath} — it has no externalised config to ` +
        "patch. This correction needs a recompile.",
    );
  }
  let current: Record<string, unknown>;
  try {
    current = JSON.parse(readFileSync(bindingsPath, "utf8")) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`flow_patch: could not parse ${bindingsPath}: ${(e as Error).message}`);
  }

  // A key not in the bindings schema is config the artifact doesn't read, so a
  // patch wouldn't take effect — that correction needs a code change. Reject it
  // (the Tier-0/Tier-1 boundary) so the operator isn't misled into thinking a
  // no-op patch landed.
  const schemaPath = join(artifactCwd, "bindings.schema.json");
  if (existsSync(schemaPath)) {
    try {
      const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
        properties?: Record<string, unknown>;
      };
      if (isPlainObject(schema.properties)) {
        const known = Object.keys(schema.properties);
        const unknown = keys.filter((k) => !known.includes(k));
        if (unknown.length > 0) {
          throw new Error(
            `flow_patch: key(s) not in "${flowName}"'s bindings schema: ${unknown.join(", ")}. ` +
              "A config patch can only change declared bindings; this correction needs a code change (recompile). " +
              `Declared keys: ${known.join(", ")}.`,
          );
        }
      }
    } catch (e) {
      if ((e as Error).message.startsWith("flow_patch:")) throw e;
      // Unparsable schema — skip the check rather than block the patch.
    }
  }

  // Merge + write the new config.
  const next = { ...current, ...set };
  writeFileSync(bindingsPath, `${JSON.stringify(next, null, 2)}\n`);

  // Durable correction note next to the FLOW.md (the review record).
  if (typeof params.note === "string" && params.note.trim()) {
    appendReviewAmendment(flowDir, params.note.trim(), keys);
  }

  // Re-accept against the UNCHANGED artifact with the new bindings. Run the
  // config-relevant gates (recipient shape/resolution + entry-point) + a
  // clean-start smoke; the coverage/primitive/scenario gates already passed at
  // compile and the artifact code didn't change.
  validateRecipientShapes({ flowPath: prior.flowPath, artifactCwd });
  validateRecipientResolution({ flowPath: prior.flowPath, artifactCwd });
  validateEntryPointSchema({
    flowPath: prior.flowPath,
    entryPointInputSchema: prior.entryPointInputSchema ?? null,
  });

  const acceptance = await runAcceptanceSmoke({
    workspaceId,
    flowName,
    flowPath: prior.flowPath,
    artifact,
    smokeInput: {},
    smokeTape: [],
    smokeTimeoutMs: params.smokeTimeoutMs,
  });

  const build = createFlowBuild({
    workspaceId,
    flowName,
    flowPath: prior.flowPath,
    shape: prior.shape,
    runtimeVersion: prior.runtimeVersion,
    artifact,
    compileReport: prior.compileReport,
    specHashes: prior.specHashes,
    status: "built",
    entryPointInputSchema: prior.entryPointInputSchema ?? null,
  });

  writeFlowBuildInfo(flowDir, build, acceptance, "flow.patch");
  snapshotFlowMdIfChanged(flowDir);

  return { patched: keys, bindingsPath, build, acceptance };
}

/** Lowercase month abbreviations for the backup filename format
 *  (`YYYY-mmm-DD-HH-MM-SS.FLOW.md` per the operator's convention). */
const BACKUP_MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
] as const;

function formatBackupStamp(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${BACKUP_MONTHS[d.getMonth()]}-${pad(d.getDate())}-${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

/**
 * Snapshot the flow's FLOW.md into `<flowDir>/backups/<timestamp>.FLOW.md` if
 * its content differs from the most recent backup. Idempotent — no-op when the
 * source hasn't changed since the last snapshot. Called automatically on every
 * accepted build (state-machine `flow_build`, `flow_patch`, `flow_instantiate`),
 * so an operator always has a recoverable history of the FLOW.md the build was
 * accepted against. Best-effort: a failed write never breaks the build.
 */
function snapshotFlowMdIfChanged(flowDir: string | null | undefined): void {
  if (!flowDir) return;
  try {
    const sourcePath = join(flowDir, "FLOW.md");
    if (!existsSync(sourcePath)) return;
    const current = readFileSync(sourcePath, "utf8");
    const backupsDir = join(flowDir, "backups");
    if (existsSync(backupsDir)) {
      const prior = readdirSync(backupsDir)
        .filter((f) => f.endsWith(".FLOW.md"))
        .sort()
        .reverse();
      for (const candidate of prior) {
        try {
          if (readFileSync(join(backupsDir, candidate), "utf8") === current) return; // unchanged → no-op
          break; // first readable backup differed; we'll write a new one below
        } catch {
          // unreadable; try the next-most-recent
        }
      }
    } else {
      mkdirSync(backupsDir, { recursive: true });
    }
    writeFileSync(join(backupsDir, `${formatBackupStamp()}.FLOW.md`), current);
  } catch {
    // best-effort; never fail a build on a backup write error
  }
}

/** "Inherited from <source>" preamble we prepend to REVIEW.md / TESTING.md when
 *  a variant is instantiated. Self-explanatory marker — any LLM reading the file
 *  sees provenance + a clear "judge what still applies and prune" instruction. */
function buildInheritedPreamble(
  kind: "REVIEW.md" | "TESTING.md",
  sourceFlowName: string,
  dateIso: string,
): string {
  const label = kind === "REVIEW.md" ? "review" : "testing log";
  const itemName = kind === "REVIEW.md" ? "amendments" : "case statuses";
  return [
    `> **Inherited from \`${sourceFlowName}\` on ${dateIso}.** This ${label} was`,
    `> copied from the parent flow at instantiate time. Some of what's below`,
    `> will still apply to this variant, some won't — anything tied to the`,
    `> bindings the operator changed at instantiate-time may now be stale.`,
    `> Treat as a starting point: keep what's still right, delete what isn't,`,
    `> add new ${itemName} as you discover them. The content below this line is`,
    `> the parent's, not yet vetted for this flow.`,
  ].join("\n");
}

/**
 * Fork a built flow to a new name with binding overrides. Source is untouched
 * (immutability preserved); the variant is its own first-class flow with its own
 * dir, its own build row, its own REVIEW.md / TESTING.md (inherited from the
 * source with a "judge what applies" preamble), and its own scenarios. Reuses
 * the source artifact as-is — no compile LLM, no plan, no worker spawn; just
 * a copy + binding merge + re-accept via the same gate `flow_patch` uses.
 * Seconds, not 15 minutes.
 *
 * Use when you want to RE-USE a flow's behaviour with different config (a
 * second calendar flow for sales with a different list + threshold), keeping
 * the original variant intact. Use `flow_patch` instead when you want to
 * UPDATE the existing flow's config in place.
 */
export async function runFlowInstantiate(params: {
  workspaceId: string;
  sourceFlowName: string;
  newFlowName: string;
  bindings?: Record<string, unknown>;
  note?: string;
  smokeTimeoutMs?: number;
}): Promise<{
  build: ReturnType<typeof createFlowBuild>;
  acceptance: Awaited<ReturnType<typeof runAcceptanceSmoke>>;
  flowName: string;
  flowPath: string;
  flowDir: string;
  inheritedFiles: string[];
  overridesApplied: string[];
}> {
  const workspaceId = resolveWorkspaceId(requiredString(params.workspaceId, "workspaceId"));
  const sourceFlowName = requiredString(params.sourceFlowName, "sourceFlowName");
  const newFlowName = requiredString(params.newFlowName, "newFlowName");

  // The new name becomes a directory name + a registry key; constrain it to a
  // safe slug so we can't accidentally escape the flows dir or collide with
  // shell-special characters.
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(newFlowName)) {
    throw new Error(
      `flow_instantiate: invalid newFlowName "${newFlowName}" — use kebab-case (letters, digits, dot, dash, underscore).`,
    );
  }
  if (sourceFlowName === newFlowName) {
    throw new Error(
      "flow_instantiate: newFlowName cannot match sourceFlowName. Use flow_patch to mutate the source in place.",
    );
  }

  const prior = getLatestSuccessfulFlowBuild({ workspaceId, flowName: sourceFlowName });
  if (!prior) {
    throw new Error(
      `flow_instantiate: no accepted build exists for source "${sourceFlowName}". Compile the source first.`,
    );
  }
  // All three shapes are supported. State-machine ships the heavy build-time
  // validators (coverage, primitives, recipients); agent + llm-stepped have
  // no compiled artifact to validate — they ride the same backbone the source
  // built with, so the smoke alone is the acceptance gate. Mirrors flow_build.

  const sourceDir = dirname(prior.flowPath);
  const flowsDir = dirname(sourceDir);
  const newDir = join(flowsDir, newFlowName);
  const newFlowPath = join(newDir, "FLOW.md");

  if (existsSync(newDir)) {
    throw new Error(
      `flow_instantiate: a flow directory already exists at ${newDir}. ` +
        "Choose a different newFlowName, or remove the existing one first.",
    );
  }
  const conflicting = getLatestSuccessfulFlowBuild({ workspaceId, flowName: newFlowName });
  if (conflicting) {
    throw new Error(
      `flow_instantiate: a flow named "${newFlowName}" already has an accepted build. Choose a different name.`,
    );
  }

  // Copy the source dir verbatim.
  cpSync(sourceDir, newDir, { recursive: true });

  // Patch '# Flow: <name>' line in FLOW.md so the source name doesn't shadow the
  // folder/registry name (the flow-test session surfaced exactly this mismatch
  // when I hand-copied a flow earlier — `main` had to reconcile it manually).
  try {
    const flowSrc = readFileSync(newFlowPath, "utf8");
    const patched = flowSrc.replace(/^#\s+Flow:\s+\S+/m, `# Flow: ${newFlowName}`);
    if (patched !== flowSrc) writeFileSync(newFlowPath, patched);
  } catch {
    // Missing FLOW.md will be caught by the gate below.
  }

  // Patch the manifest `name` field if present, for the same reason.
  const manifestPath = join(newDir, "manifest.json");
  if (existsSync(manifestPath)) {
    try {
      const m = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      if (typeof m.name === "string" && m.name !== newFlowName) {
        m.name = newFlowName;
        writeFileSync(manifestPath, `${JSON.stringify(m, null, 2)}\n`);
      }
    } catch {
      /* unparsable manifest -> skip */
    }
  }

  // Apply binding overrides (merge into the copied bindings.json).
  const bindingsPath = join(newDir, "bindings.json");
  const overrides = isPlainObject(params.bindings) ? params.bindings : {};
  const overrideKeys = Object.keys(overrides);
  if (overrideKeys.length > 0) {
    if (!existsSync(bindingsPath)) {
      throw new Error(
        `flow_instantiate: "${sourceFlowName}" has no bindings.json to override at ${bindingsPath}.`,
      );
    }
    try {
      const current = JSON.parse(readFileSync(bindingsPath, "utf8")) as Record<string, unknown>;
      const next = { ...current, ...overrides };
      writeFileSync(bindingsPath, `${JSON.stringify(next, null, 2)}\n`);
    } catch (e) {
      throw new Error(
        `flow_instantiate: could not merge bindings overrides into ${bindingsPath}: ${(e as Error).message}`,
      );
    }
  }

  // Prepend "inherited from" preambles to REVIEW.md / TESTING.md if present.
  const inheritedFiles: string[] = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const kind of ["REVIEW.md", "TESTING.md"] as const) {
    const path = join(newDir, kind);
    if (!existsSync(path)) continue;
    try {
      const existing = readFileSync(path, "utf8");
      const preamble = buildInheritedPreamble(kind, sourceFlowName, today);
      writeFileSync(path, `${preamble}\n\n---\n\n${existing}`);
      inheritedFiles.push(kind);
    } catch {
      /* best-effort */
    }
  }

  // Provenance amendment at the end of REVIEW.md.
  const provenance = (() => {
    const base = `instantiated from \`${sourceFlowName}\``;
    const desc =
      overrideKeys.length > 0
        ? `overrides: ${overrideKeys.map((k) => `${k}=${JSON.stringify(overrides[k])}`).join(", ")}`
        : "no binding overrides";
    const extra = typeof params.note === "string" ? params.note.trim() : "";
    return extra ? `${base} (${desc}). ${extra}` : `${base} (${desc})`;
  })();
  try {
    appendReviewAmendment(newDir, provenance, overrideKeys);
  } catch {
    /* best-effort */
  }

  // Build the artifact spec pointing at the new dir (cwd swap; everything else
  // is inherited from the source's accepted artifact).
  const sourceArtifact = prior.artifact as FlowArtifactSpec;
  const artifact: FlowArtifactSpec = { ...sourceArtifact, cwd: newDir };

  // State-machine validators check the COMPILED artifact (artifact.mjs) — they
  // exist for that shape only. Agent + llm-stepped have no codegen, so these
  // would silently no-op anyway; gating them explicitly keeps the dispatch
  // honest and mirrors how flow_build branches in this same file.
  if (prior.shape === "state-machine") {
    validateRecipientShapes({ flowPath: newFlowPath, artifactCwd: newDir });
    validateRecipientResolution({ flowPath: newFlowPath, artifactCwd: newDir });
    validateEntryPointSchema({
      flowPath: newFlowPath,
      entryPointInputSchema: prior.entryPointInputSchema ?? null,
    });
    const groundedIssues = collectGroundedAcceptanceWarnings({
      flowPath: newFlowPath,
      artifactCwd: newDir,
    });
    if (groundedIssues.length > 0) {
      throw new Error(
        `Flowdown build acceptance failed (grounded acceptance) on instantiated "${newFlowName}":\n` +
          groundedIssues.map((w) => `  - ${w}`).join("\n") +
          "\nResolve before re-instantiating: populate the contact list / provide the data file / adjust the bindings override.",
      );
    }
  }

  // Inherit the source's smoke input + tape so the variant smokes with the
  // same shape the source smoked with (llm-stepped flows in particular
  // depend on a scripted reply tape; running them with {}/[] would suspend
  // forever or fail the live-resume check). Source of truth: the source's
  // own build-info.json (writeFlowBuildInfo persists smoke params there);
  // the variant inherits a COPY of that file from the cpSync, so just read
  // the file in the variant dir.
  let smokeInput: Record<string, unknown> = {};
  let smokeTape: unknown[] = [];
  const newBuildInfoPath = join(newDir, "build-info.json");
  if (existsSync(newBuildInfoPath)) {
    try {
      const bi = JSON.parse(readFileSync(newBuildInfoPath, "utf8")) as Record<string, unknown>;
      if (isPlainObject(bi.smokeInput)) smokeInput = bi.smokeInput as Record<string, unknown>;
      if (Array.isArray(bi.smokeTape)) smokeTape = bi.smokeTape as unknown[];
    } catch {
      /* unparsable -> fall back to {} / [] */
    }
  }

  const acceptance = await runAcceptanceSmoke({
    workspaceId,
    flowName: newFlowName,
    flowPath: newFlowPath,
    artifact,
    smokeInput,
    smokeTape,
    smokeTimeoutMs: params.smokeTimeoutMs,
  });

  const build = createFlowBuild({
    workspaceId,
    flowName: newFlowName,
    flowPath: newFlowPath,
    shape: prior.shape,
    runtimeVersion: prior.runtimeVersion,
    artifact,
    compileReport: prior.compileReport,
    specHashes: prior.specHashes,
    status: "built",
    entryPointInputSchema: prior.entryPointInputSchema ?? null,
  });

  writeFlowBuildInfo(newDir, build, acceptance, "flow.instantiate", { smokeInput, smokeTape });
  snapshotFlowMdIfChanged(newDir);

  return {
    build,
    acceptance,
    flowName: newFlowName,
    flowPath: newFlowPath,
    flowDir: newDir,
    inheritedFiles,
    overridesApplied: overrideKeys,
  };
}

/** Write a `build-info.json` into the flow dir on each accepted build so the
 *  build provenance (id, accepted time, runtime version, source hash,
 *  direct-callability, acceptance result) lives ALONGSIDE FLOW.md + the compiled
 *  artifact + manifest + REVIEW.md — not only in the flow_builds DB row. Makes
 *  recompiling/reviewing self-contained from the flow directory. Best-effort: a
 *  failed write never fails the build. */
function writeFlowBuildInfo(
  flowDir: string,
  build: ReturnType<typeof createFlowBuild>,
  acceptance: { status: string; runId?: string } | null,
  generatedBy: string,
  smokeParams?: {
    smokeInput?: Record<string, unknown> | null;
    smokeTape?: unknown[] | null;
  } | null,
): void {
  if (!flowDir) return;
  const info: Record<string, unknown> = {
    buildId: build.id,
    flowName: build.flowName,
    workspaceId: build.workspaceId,
    shape: build.shape,
    status: build.status,
    createdAt: build.createdAt,
    acceptedAt: build.acceptedAt,
    runtimeVersion: build.runtimeVersion,
    sourceHash: build.sourceHash,
    directCallable: !!build.entryPointInputSchema,
    entryPointInputSchema: build.entryPointInputSchema ?? null,
    acceptance: acceptance ? { status: acceptance.status, runId: acceptance.runId ?? null } : null,
    generatedBy,
    writtenAt: new Date().toISOString(),
  };
  // Persist the smoke params used at acceptance so flow_instantiate can
  // re-smoke a variant with the same shape the source smoked with. The DB row
  // doesn't carry them; manifest.json is shape-conditional; build-info.json
  // is the only on-disk artifact written for every accepted build.
  if (smokeParams) {
    if (smokeParams.smokeInput && typeof smokeParams.smokeInput === "object") {
      info.smokeInput = smokeParams.smokeInput;
    }
    if (Array.isArray(smokeParams.smokeTape)) {
      info.smokeTape = smokeParams.smokeTape;
    }
  }
  try {
    writeFileSync(join(flowDir, "build-info.json"), `${JSON.stringify(info, null, 2)}\n`);
  } catch (e) {
    console.warn(
      `[flow.build] could not write build-info.json in ${flowDir}: ${(e as Error).message}`,
    );
  }
}

/** Append a dated correction to the flow's REVIEW.md (creating it if needed) so
 *  a config patch is recorded the same way a manual review note is. */
function appendReviewAmendment(flowDir: string, note: string, keys: string[]): void {
  const reviewPath = join(flowDir, "REVIEW.md");
  const date = new Date().toISOString().slice(0, 10);
  const line = `- ${date}: (config patch — ${keys.join(", ")}) ${note}\n`;
  try {
    if (existsSync(reviewPath)) {
      const body = readFileSync(reviewPath, "utf8");
      const header = "## Amendments (authoritative — honour over/with FLOW.md)";
      if (body.includes(header)) {
        // Insert right after the Amendments header so newest config notes sit with the others.
        const updated = body.replace(header, `${header}\n${line.trimEnd()}`);
        writeFileSync(reviewPath, updated);
      } else {
        writeFileSync(reviewPath, `${body.trimEnd()}\n\n${header}\n${line}`);
      }
    } else {
      const flowName = flowDir.split(/[\\/]/).filter(Boolean).pop() ?? "flow";
      writeFileSync(
        reviewPath,
        `# Review — ${flowName}\n\n## Amendments (authoritative — honour over/with FLOW.md)\n${line}`,
      );
    }
  } catch (e) {
    // Best-effort: the patch itself already landed in bindings.json; a failed
    // REVIEW.md write should not fail the patch.
    console.warn(
      `[flow.patch] could not write REVIEW.md at ${reviewPath}: ${(e as Error).message}`,
    );
  }
}

/**
 * Server-side enforcement of the Coverage Contract — the load-bearing
 * accept gate. The plan agent writes a `## REQUIRED BY COMPILER —
 * Coverage Contract` table at the top of `plan.md` with one row per
 * verb the FLOW.md prose uses. The worker MUST copy the FINAL
 * filled-in table into `compilation-notes.md` under a `coverage:`
 * heading, with every cell containing real values (not the
 * `<artifact.mjs:LINE>` / `<function>` placeholders) and every
 * `Confirmed by worker` box flipped to `☑`. Builds that ship without
 * this contract fulfilled are rejected here — no LLM in the loop for
 * this check; a placeholder cell or unchecked box is mechanical.
 *
 * This is the floor. Coordinator's acceptance review adds a semantic
 * row-by-row verification on top: opens each cited file:line, asks
 * if the code actually performs the verb. But the floor catches the
 * easy failures (table missing, cells empty, boxes unchecked) at the
 * server boundary so the worker can't even ship a build that
 * obviously failed the contract.
 */
function validateCoverageContract(params: { flowPath: string; artifactCwd?: string }): void {
  const notesPath = resolveCompilationNotesPath(params);
  if (!notesPath) {
    // No flow path to resolve — skip. The flow_build call's other
    // validators will have already complained about missing flowPath.
    return;
  }
  if (!existsSync(notesPath)) {
    throw new Error(
      `Flowdown build acceptance failed: compilation-notes.md not found at ${notesPath}. ` +
        `The worker must call the flow_compilation_notes tool to write the file (including ` +
        `the final filled-in Coverage Contract table) before calling flow_build. ` +
        `See flowdown-compile-plan SKILL.md § REQUIRED BY COMPILER — Coverage Contract.`,
    );
  }
  const content = readFileSync(notesPath, "utf8");
  const coverage = extractCoverageBlock(content);
  if (!coverage) {
    throw new Error(
      `Flowdown build acceptance failed: compilation-notes.md is missing a 'coverage:' section ` +
        `with the filled-in Coverage Contract table. The worker must copy the final table from ` +
        `plan.md's '## REQUIRED BY COMPILER — Coverage Contract' section into compilation-notes.md ` +
        `under a 'coverage:' heading, with every cell filled and every 'Confirmed by worker' box ` +
        `flipped to ☑. See flowdown-compile-plan SKILL.md.`,
    );
  }
  const rows = parseCoverageRows(coverage);
  if (rows.length === 0) {
    throw new Error(
      `Flowdown build acceptance failed: the coverage table in compilation-notes.md has no data rows. ` +
        `Every verb the FLOW.md prose uses needs a row.`,
    );
  }
  const failures: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (
      row.implementationRef.includes("<") ||
      row.implementationRef.trim() === "" ||
      /\bLINE\b/.test(row.implementationRef)
    ) {
      failures.push(
        `row ${i + 1} (${row.verb || "verb missing"}): 'Implementation reference' cell still has a placeholder ('${row.implementationRef}'). Fill in the real <file>:<line>.`,
      );
    }
    if (row.functionName.includes("<") || row.functionName.trim() === "") {
      failures.push(
        `row ${i + 1} (${row.verb || "verb missing"}): 'Function name' cell still has a placeholder ('${row.functionName}').`,
      );
    }
    if (!row.confirmed) {
      failures.push(
        `row ${i + 1} (${row.verb || "verb missing"}): 'Confirmed by worker' box is not ☑ (found '${row.confirmedRaw}').`,
      );
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `Flowdown build acceptance failed: Coverage Contract has ${failures.length} incomplete row(s) ` +
        `in compilation-notes.md:\n- ${failures.join("\n- ")}\n` +
        `Rewrite the artifact, fill the table, and re-call flow_build.`,
    );
  }
}

function resolveCompilationNotesPath(params: {
  flowPath: string;
  artifactCwd?: string;
}): string | null {
  if (!params.flowPath) return null;
  const flowDir = dirname(params.flowPath);
  const candidate = join(flowDir, "compilation-notes.md");
  if (existsSync(candidate)) return candidate;
  // Fallback: artifact.cwd from the manifest (in case the worker put
  // compilation-notes.md alongside the artifact rather than the source).
  if (params.artifactCwd && isAbsolute(params.artifactCwd)) {
    const alt = join(params.artifactCwd, "compilation-notes.md");
    if (existsSync(alt)) return alt;
  }
  return candidate; // return path so the missing-file error message is concrete
}

function extractCoverageBlock(content: string): string | null {
  // Coverage block starts with a line containing `coverage:` (case-insensitive,
  // either as a heading like `## coverage:` or `### coverage:` or a bare
  // `coverage:` line) and runs to the next heading at the same or higher
  // level, or to EOF.
  const lines = content.split(/\r?\n/);
  let startIdx = -1;
  let startHeadingLevel = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s*coverage\s*:?\s*$/i);
    if (m) {
      startIdx = i;
      startHeadingLevel = m[1].length;
      break;
    }
    if (/^\s*coverage\s*:\s*$/i.test(lines[i])) {
      startIdx = i;
      startHeadingLevel = 99; // any subsequent heading ends the block
      break;
    }
  }
  if (startIdx < 0) return null;
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s/);
    if (m && m[1].length <= startHeadingLevel) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx + 1, endIdx).join("\n");
}

interface CoverageRow {
  verb: string;
  requiredCall: string;
  implementationRef: string;
  functionName: string;
  confirmed: boolean;
  confirmedRaw: string;
}

function parseCoverageRows(block: string): CoverageRow[] {
  const rows: CoverageRow[] = [];
  for (const line of block.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    // Skip header row and the separator row (---|---|...).
    if (/^\|[\s\-:|]+\|$/.test(trimmed)) continue;
    const cells = trimmed
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells.length < 6) continue;
    // First cell is a row number ("1", "2", "#"). Skip the header row
    // which has a non-numeric first cell that's also a label.
    const firstCell = cells[0];
    if (!/^\d+$/.test(firstCell)) continue;
    rows.push({
      verb: cells[1],
      requiredCall: cells[2],
      implementationRef: cells[3],
      functionName: cells[4],
      confirmed: /[☑✅✓x]/i.test(cells[5]),
      confirmedRaw: cells[5],
    });
  }
  return rows;
}

/**
 * Reachability check — every Coverage Contract row's cited function must be
 * reachable from `main()` via the artifact's call graph. Catches the failure
 * pattern where the worker writes a function (so the row's coverage check
 * passes) but never wires it into the entry-point dispatch (so it never runs
 * in production).
 *
 * Approach: parse artifact.mjs via regex (the compiled artifact follows
 * predictable JS shape). Build caller→callee map for every named function.
 * BFS from `main`. Every row's `Function name` cell must be in the reachable
 * set. Reject the build with row-specific errors if not.
 *
 * Method calls (`obj.method()`) and dynamically-dispatched calls
 * (`dispatch[step](args)`) are not traced — those false negatives are
 * acceptable because the compiler skill discourages those patterns for
 * action verbs. False positives (a function reachable only via dynamic
 * dispatch) get reported and the worker can either rewire to a direct
 * call or split the row.
 */
function validateCoverageReachability(params: { flowPath: string; artifactCwd?: string }): void {
  const notesPath = resolveCompilationNotesPath(params);
  if (!notesPath || !existsSync(notesPath)) return; // coverage check above already errored
  const artifactPath = resolveArtifactPath(params);
  if (!artifactPath || !existsSync(artifactPath)) {
    throw new Error(
      `Flowdown build acceptance failed: artifact.mjs not found at ${artifactPath} for reachability check.`,
    );
  }
  const notes = readFileSync(notesPath, "utf8");
  const coverage = extractCoverageBlock(notes);
  if (!coverage) return;
  const rows = parseCoverageRows(coverage);
  if (rows.length === 0) return;

  const source = readFileSync(artifactPath, "utf8");
  const reachable = computeReachableFunctions(source, "main");
  if (reachable.size === 0) {
    throw new Error(
      `Flowdown build acceptance failed: artifact.mjs has no \`main\` function entry point. ` +
        `Every compiled artifact must export or define \`async function main()\` as the runtime entry.`,
    );
  }

  const unreachable: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const fnName = extractPrimaryFunctionName(row.functionName);
    if (!fnName) continue; // empty / placeholder cells handled by validateCoverageContract
    if (!reachable.has(fnName)) {
      unreachable.push(
        `row ${i + 1} (${row.verb || "verb missing"}): function \`${fnName}\` is defined but not reached from \`main()\`. The Coverage Contract row's coverage is structural only — the function never runs at trigger time. Wire it into the dispatch from main() (or a function main() reaches).`,
      );
    }
  }

  if (unreachable.length > 0) {
    throw new Error(
      `Flowdown build acceptance failed: Coverage Contract has ${unreachable.length} unreachable function(s):\n- ${unreachable.join("\n- ")}\n` +
        `Reachable from main(): ${[...reachable].sort().join(", ")}`,
    );
  }
}

function resolveArtifactPath(params: { flowPath: string; artifactCwd?: string }): string | null {
  if (!params.flowPath) return null;
  const flowDir = dirname(params.flowPath);
  const candidate = join(flowDir, "artifact.mjs");
  if (existsSync(candidate)) return candidate;
  if (params.artifactCwd && isAbsolute(params.artifactCwd)) {
    const alt = join(params.artifactCwd, "artifact.mjs");
    if (existsSync(alt)) return alt;
  }
  return candidate;
}

/**
 * Primitive-usage gate (v5, PLAN §7). Closes the adoption gap seen in
 * round 11: the worker had the primitives described but wrote old-style
 * `flowdown-runtime/helpers` plumbing anyway because nothing forced it.
 *
 * Two structural requirements, both deterministic:
 *
 * 1. If the flow has a `channel.message` trigger (human-facing), the
 *    artifact MUST import the routing primitives — at least
 *    `flowdown-runtime/inbound` (normaliseInbound) and
 *    `flowdown-runtime/conversation` (the LLM router). This is what makes
 *    "route via LLM, not regex" structural rather than advisory.
 * 2. If a `scenarios.test.mjs` is present, it MUST import
 *    `flowdown-runtime/scenario-runner` — otherwise a hand-rolled assert
 *    test passes the scenario gate without exercising the primitives'
 *    hooks (the hole that let round 11 through).
 *
 * Absence of a channel.message trigger relaxes (1) — pipeline/cron/webhook
 * flows aren't required to use the conversation primitives.
 */
/**
 * The artifact is spawned as `node artifact.mjs`, so it MUST invoke main() at
 * module load — via `runArtifact(main)` (optionally guarded by `import.meta.url`).
 * A compiler that omits this produces a file that loads, defines main, and exits 0
 * without running anything (a real, observed compiler flake — the smoke imports
 * main directly so it passes, but production never calls it). Reject the build so
 * the no-op artifact never ships and the compiler is forced to regenerate.
 */
function validateEntryInvocation(params: { flowPath: string; artifactCwd?: string }): void {
  const artifactPath = resolveArtifactPath(params);
  if (!artifactPath || !existsSync(artifactPath)) return; // other gates handle a missing artifact
  const source = readFileSync(artifactPath, "utf8");
  const invokesMain =
    /runArtifact\s*\(\s*main\b/.test(source) ||
    (/import\.meta\.url/.test(source) && /\bmain\s*\(/.test(source));
  if (!invokesMain) {
    throw new Error(
      "Flowdown build acceptance failed: artifact.mjs never invokes main() at module load. " +
        "It is spawned as `node artifact.mjs`, so it must end with `runArtifact(main)` " +
        "(optionally guarded by `import.meta.url`), or it loads and exits 0 without doing anything. " +
        "See flowdown/runtime/js/lib/examples/approval-request/artifact.mjs.",
    );
  }
}

function validatePrimitiveUsage(params: {
  flowPath: string;
  artifactCwd?: string;
  triggerSubscriptions: unknown[];
}): void {
  const artifactPath = resolveArtifactPath(params);
  if (!artifactPath || !existsSync(artifactPath)) return; // other gates handle a missing artifact
  const source = readFileSync(artifactPath, "utf8");

  const hasChannelTrigger = params.triggerSubscriptions.some((sub) => {
    const eventType = (sub as { eventType?: unknown })?.eventType;
    return typeof eventType === "string" && eventType.includes("channel.message");
  });

  if (hasChannelTrigger) {
    const importsInbound =
      /from\s+["']flowdown-runtime\/inbound["']/.test(source) ||
      /normaliseInbound\s*\(/.test(source);
    const importsConversation =
      /from\s+["']flowdown-runtime\/conversation["']/.test(source) ||
      /AgentConversation\b/.test(source);
    const missing: string[] = [];
    if (!importsInbound) missing.push("flowdown-runtime/inbound (normaliseInbound)");
    if (!importsConversation)
      missing.push("flowdown-runtime/conversation (AgentConversation router)");
    if (missing.length > 0) {
      throw new Error(
        `Flowdown build acceptance failed: this flow has a channel.message trigger but artifact.mjs does not use the v5 routing primitives (${missing.join(", ")}). ` +
          `Route inbound via normaliseInbound + an AgentConversation router — do NOT hand-roll payload parsing or regex routing. ` +
          `See the reference flow at flowdown/runtime/js/lib/examples/approval-request/.`,
      );
    }
  }

  // Scenario gate integrity: a present scenarios.test.mjs must use the runner.
  const flowDir = dirname(params.flowPath);
  let scenariosPath = join(flowDir, "scenarios.test.mjs");
  if (!existsSync(scenariosPath) && params.artifactCwd && isAbsolute(params.artifactCwd)) {
    const alt = join(params.artifactCwd, "scenarios.test.mjs");
    if (existsSync(alt)) scenariosPath = alt;
  }
  if (existsSync(scenariosPath)) {
    const sc = readFileSync(scenariosPath, "utf8");
    // The scenario test must exercise the artifact through the primitives'
    // test hooks — either via the ScenarioRunner wrapper OR directly
    // (AgentConversation.__test.feed / resetConversationTestState / etc.).
    // What we reject is a trivial assert-only test that never touches the
    // primitives. Both shapes are fine; a bare assert test is not.
    const usesRunner = /ScenarioRunner\b/.test(sc);
    const usesHooks =
      /__test\b/.test(sc) ||
      /resetConversationTestState\b/.test(sc) ||
      /resetStateTestStore\b/.test(sc);
    const importsArtifact = /artifact\.mjs/.test(sc);
    if (!usesRunner && !(usesHooks && importsArtifact)) {
      throw new Error(
        `Flowdown build acceptance failed: scenarios.test.mjs must drive the artifact through the primitives' test hooks — ` +
          `either ScenarioRunner (from "flowdown-runtime/scenario-runner") OR direct hooks ` +
          `(AgentConversation.__test.feed / resetConversationTestState) while importing ./artifact.mjs. ` +
          `A bare assert test that never touches the primitives defeats the scenario gate. ` +
          `See flowdown/runtime/js/lib/examples/approval-request/scenarios.test.mjs.`,
      );
    }
  }
}

export interface FlowArtifactSecurityFinding {
  file: string;
  line: number;
  rule: string;
  message: string;
}

const FLOW_ARTIFACT_SECURITY_RULES: Array<{
  rule: string;
  pattern: RegExp;
  message: string;
}> = [
  {
    rule: "credential_file",
    pattern: /CREDENTIALS_PATH|config[\\/]+credentials|credentials[\\/][^\s"']+\.json/iu,
    message: "credential files are retired; use an approved broker binding",
  },
  {
    rule: "raw_secret_environment",
    pattern:
      /process\.env(?:\.[A-Za-z0-9_]*(?:API_KEY|TOKEN|PASSWORD|SECRET|PRIVATE_KEY)|\[\s*["'][^"']*(?:API_KEY|TOKEN|PASSWORD|SECRET|PRIVATE_KEY)[^"']*["']\s*\])/iu,
    message: "raw key, token, password and secret environment variables are forbidden",
  },
  {
    rule: "credential_header",
    pattern:
      /(?:["'`]?(?:authorization|x-api-key|api-key)["'`]?\s*:|(?:set|append)\(\s*["'](?:authorization|x-api-key|api-key)["'])/iu,
    message: "credential headers belong to the broker policy, not generated code",
  },
  {
    rule: "vault_resolve",
    pattern: /vault[_-]?resolve|resolveForIntegration|consumeLease/iu,
    message:
      "model-readable vault resolution is forbidden; use the structured broker request surface",
  },
  {
    rule: "environment_inheritance",
    pattern: /\.\.\.\s*process\.env|env\s*:\s*process\.env|Object\.assign\([^\n]*process\.env/iu,
    message: "child processes must use a clean allowlisted environment",
  },
  {
    rule: "broker_capability_access",
    pattern: /FLOWDOWN_VAULT_SESSIONS_JSON|capabilityPath/iu,
    message:
      "broker capability projection is retired; call rt.credentials with an approved binding name",
  },
];

export function collectFlowArtifactSecurityFindings(params: {
  flowPath: string;
  artifactCwd?: string;
  artifactEnv?: Record<string, string>;
}): FlowArtifactSecurityFinding[] {
  const root = resolve(
    params.artifactCwd && isAbsolute(params.artifactCwd)
      ? params.artifactCwd
      : dirname(params.flowPath),
  );
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (
        entry.name === "node_modules" ||
        entry.name === ".git" ||
        entry.name === ".flowdown-state"
      )
        continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile() || !/\.(?:mjs|cjs|js|ts|sh|py)$/iu.test(entry.name)) continue;
      if (/(?:^|\.)test\.|^scenarios\.test\./iu.test(entry.name)) continue;
      files.push(path);
      if (files.length > 256) {
        throw new Error(
          "Flowdown build acceptance failed: artifact source exceeds the 256-file security scan limit",
        );
      }
    }
  };
  walk(root);

  const findings: FlowArtifactSecurityFinding[] = [];
  for (const path of files) {
    const source = readFileSync(path, "utf8");
    if (Buffer.byteLength(source, "utf8") > 1_000_000) {
      throw new Error(
        `Flowdown build acceptance failed: ${relative(root, path)} exceeds the 1 MB security scan limit`,
      );
    }
    const lines = source.split(/\r?\n/u);
    for (let index = 0; index < lines.length; index += 1) {
      for (const rule of FLOW_ARTIFACT_SECURITY_RULES) {
        if (!rule.pattern.test(lines[index] ?? "")) continue;
        findings.push({
          file: relative(root, path).replaceAll("\\", "/"),
          line: index + 1,
          rule: rule.rule,
          message: rule.message,
        });
      }
    }
  }
  for (const key of Object.keys(params.artifactEnv ?? {})) {
    if (key === FLOWDOWN_VAULT_BINDINGS_ENV) continue;
    if (/(?:API_KEY|TOKEN|PASSWORD|SECRET|PRIVATE_KEY|CREDENTIALS_PATH)/iu.test(key)) {
      findings.push({
        file: "<artifact.env>",
        line: 1,
        rule: "raw_secret_environment",
        message: `artifact env '${key}' is a forbidden secret source`,
      });
    }
  }
  return findings;
}

export function validateAgentSafeFlowArtifact(params: {
  flowPath: string;
  artifactCwd?: string;
  artifactEnv?: Record<string, string>;
}): void {
  const findings = collectFlowArtifactSecurityFindings(params);
  if (findings.length === 0) return;
  const details = findings
    .slice(0, 12)
    .map((finding) => `${finding.file}:${finding.line} [${finding.rule}] ${finding.message}`)
    .join("\n  - ");
  throw new Error(
    "Flowdown build acceptance failed (agent-safe credentials):\n" +
      `  - ${details}\n` +
      "Load heal-vault-migration for old credential-file or environment bindings, then use rt.credentials with an approved exact broker binding.",
  );
}

/**
 * Scenario gate (v5 testing pattern, PLAN §5d). If the flow ships a
 * `scenarios.test.mjs`, run it BEFORE smoke. Zero scenario failures is a
 * prerequisite for accepting the build.
 *
 * scenarios.test.mjs uses ScenarioRunner (flowdown/runtime/js/lib/
 * scenario-runner.mjs); it drives the artifact in FLOWDOWN_TEST_MODE=1,
 * reads the primitives' __test hooks, and exits non-zero on any failed
 * scenario. We just run `node scenarios.test.mjs` and reject the build if
 * it fails.
 *
 * Absence of scenarios.test.mjs is allowed (older flows, pipeline-only
 * flows that rely on smoke). When present, it is load-bearing.
 */
async function validateScenarios(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  artifactCwd?: string;
}): Promise<void> {
  const flowDir = dirname(params.flowPath);
  let scenariosPath = join(flowDir, "scenarios.test.mjs");
  if (!existsSync(scenariosPath) && params.artifactCwd && isAbsolute(params.artifactCwd)) {
    const alt = join(params.artifactCwd, "scenarios.test.mjs");
    if (existsSync(alt)) scenariosPath = alt;
  }
  if (!existsSync(scenariosPath)) return; // no scenarios -> smoke is the only gate

  const cwd = params.artifactCwd && isAbsolute(params.artifactCwd) ? params.artifactCwd : flowDir;
  const result = await runIsolatedFlowCheck({
    workspaceId: params.workspaceId,
    flowName: params.flowName,
    cwd,
    command: process.execPath,
    args: [scenariosPath],
    env: {
      FLOWDOWN_TEST_MODE: "1",
      FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS: "1",
    },
    timeoutMs: 120_000,
  });

  if (result.status !== 0) {
    const out = `${result.stdout}\n${result.stderr}`.trim();
    throw new Error(
      `Flowdown build acceptance failed: scenarios.test.mjs reported failures (exit ${result.status}).\n${out.slice(-2000)}`,
    );
  }
}

/**
 * If the worker put a method-style or qualified reference in the Function name
 * cell (e.g. `Module.runOperatorCampaign`, `obj.method`, `runOperatorCampaign / handleResume`),
 * use only the leaf identifier for the reachability lookup. Worker-friendly:
 * the cell can be a primary symbol with parenthetical context.
 */
function extractPrimaryFunctionName(raw: string): string | null {
  if (!raw) return null;
  let trimmed = raw.replace(/`/g, "").trim();
  if (!trimmed || trimmed.includes("<")) return null;
  // Drop parenthetical context so a descriptive cell reduces to its primary
  // reference: `handleTrigger (reads inbound)` -> `handleTrigger`,
  // `n/a (manifest)` -> `n/a`. Without this the last-identifier heuristic below
  // would pick the word inside the parentheses (`inbound` / `manifest`) and
  // report it as an unreachable function — the exact false positive that
  // rejected a valid whatsapp-ping build (a manifest-level triggerSubscriptions
  // row legitimately has no runtime function).
  trimmed = trimmed.replace(/\([^)]*\)/g, " ").trim();
  if (!trimmed) return null;
  // Rows that map to config rather than a runtime function (a manifest-level
  // trigger subscription, a binding, etc.) carry a not-applicable marker in the
  // Function name cell. There is no call-graph node to check, so skip
  // reachability for them. Compare on letters/digits only so `n/a`, `N / A`,
  // `none` and `n.a.` all collapse to the same marker token.
  const marker = trimmed.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (NON_FUNCTION_CELL_MARKERS.has(marker)) return null;
  // Take an identifier-looking token (drop method-qualifier prefix).
  const match = trimmed.match(/[A-Za-z_$][\w$]*/g);
  if (!match || match.length === 0) return null;
  // For `Module.foo` style, the leaf is more discriminating; for `foo / bar`
  // (multi-row), prefer the first.
  const tokens = match.filter((t) => !RESERVED_JS_KEYWORDS.has(t));
  return tokens[tokens.length - 1] ?? tokens[0] ?? null;
}

/**
 * Function-name cells that mean "this row maps to config, not a runtime
 * function" — reachability does not apply. Matched against the cell with all
 * non-alphanumerics stripped (`n/a` -> `na`), after parenthetical context has
 * been removed, so `n/a (manifest)` and a bare `manifest` both resolve here.
 */
const NON_FUNCTION_CELL_MARKERS = new Set([
  "na", // n/a, N/A, n / a, n.a.
  "none",
  "nil",
  "null",
  "skip",
  "placeholder",
  "tbd",
  "notapplicable",
  "manifest", // a manifest.json row (e.g. triggerSubscriptions): config, not code
  "bindings", // a bindings row: config, not code
]);

const RESERVED_JS_KEYWORDS = new Set([
  "async",
  "await",
  "function",
  "const",
  "let",
  "var",
  "return",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "break",
  "continue",
  "throw",
  "try",
  "catch",
  "finally",
  "new",
  "this",
  "class",
  "extends",
  "static",
  "import",
  "export",
  "from",
  "default",
  "true",
  "false",
  "null",
  "undefined",
]);

/**
 * Build a forward call graph and BFS from `entry`. Returns the set of all
 * function names reachable from `entry` (including `entry` itself).
 *
 * Function definitions matched:
 *   async function foo(...)
 *   function foo(...)
 *   const foo = async function ...
 *   const foo = function ...
 *   const foo = async (...) => ...
 *   const foo = (...) => ...
 *
 * Calls matched: bare-identifier call sites `foo(` where `foo` is one of the
 * defined names. Method calls (`obj.foo(`) are NOT traced — the LHS is what
 * matters, not the rightmost identifier.
 */
function computeReachableFunctions(source: string, entry: string): Set<string> {
  const defs = extractFunctionDefinitions(source);
  if (!defs.has(entry)) return new Set();

  // Build caller -> callees
  const callees = new Map<string, Set<string>>();
  for (const [name, body] of defs.entries()) {
    callees.set(name, extractCalledIdentifiers(body, defs));
  }

  const reachable = new Set<string>([entry]);
  const queue: string[] = [entry];
  while (queue.length > 0) {
    const next = queue.shift()!;
    const out = callees.get(next);
    if (!out) continue;
    for (const target of out) {
      if (!reachable.has(target)) {
        reachable.add(target);
        queue.push(target);
      }
    }
  }
  return reachable;
}

function extractFunctionDefinitions(source: string): Map<string, string> {
  const defs = new Map<string, string>();
  // function decl: optional `async`, then `function name(` then body until matching `}`.
  // We use a regex to locate the start, then bracket-match the body.
  const declRe = /(?:^|[\n;{])\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = declRe.exec(source)) !== null) {
    const name = m[1];
    // declRe ends at the params `(`; sliceBalancedBody must start just INSIDE
    // the body `{` (it counts braces, not parens). Find the body brace after
    // the param list — matching the const/arrow path below. Starting at the
    // post-paren index made it count from mid-signature and over-consume past
    // the body, intermittently returning null so the function (even `main`)
    // dropped out of the call graph.
    const body = sliceBalancedBody(source, source.indexOf("{", m.index + m[0].length) + 1);
    if (body !== null) defs.set(name, body);
  }
  // const|let|var assigned: `(?:export\s+)?(?:const|let|var)\s+name\s*=\s*(?:async\s+)?(?:function|\()...`
  const assignRe =
    /(?:^|[\n;{])\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\()/g;
  while ((m = assignRe.exec(source)) !== null) {
    const name = m[1];
    if (defs.has(name)) continue;
    // Move past `=` then capture from the function start
    const startAfterEq = m.index + m[0].length;
    const body = sliceBalancedBody(source, source.indexOf("{", startAfterEq) + 1);
    if (body !== null) defs.set(name, body);
  }
  return defs;
}

/**
 * Starting just inside a `{` (caller passes the index AFTER the opening brace),
 * walk forward respecting brace nesting and string/regex/comment context, and
 * return the body content up to the matching `}` (exclusive).
 *
 * Approximate — handles the common JS shapes the compiled artifacts use.
 * Edge cases (regex containing `{`, templates with nested expressions) may
 * undercount nesting but won't crash; worst case: a function body is slightly
 * truncated and a call inside it gets missed, producing a false-negative
 * (the row gets reported as unreachable when it actually is). Worker amends
 * with a different wiring or splits the row.
 */
function sliceBalancedBody(source: string, openIdx: number): string | null {
  if (openIdx < 0 || openIdx >= source.length) return null;
  let depth = 1;
  let i = openIdx;
  let inString: '"' | "'" | "`" | null = null;
  let inLineComment = false;
  let inBlockComment = false;
  while (i < source.length && depth > 0) {
    const c = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (c === "\n") inLineComment = false;
    } else if (inBlockComment) {
      if (c === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
    } else if (inString) {
      if (c === "\\") {
        i++;
      } else if (c === inString) inString = null;
    } else {
      if (c === "/" && next === "/") inLineComment = true;
      else if (c === "/" && next === "*") inBlockComment = true;
      else if (c === '"' || c === "'" || c === "`") inString = c as '"' | "'" | "`";
      else if (c === "{") depth++;
      else if (c === "}") depth--;
    }
    i++;
  }
  if (depth !== 0) return null;
  return source.slice(openIdx, i - 1);
}

function extractCalledIdentifiers(body: string, defs: Map<string, string>): Set<string> {
  const out = new Set<string>();
  // Match `name(` not preceded by `.` (i.e. not a method call).
  const callRe = /(^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(body)) !== null) {
    const name = m[2];
    if (!defs.has(name)) continue; // only count calls to functions defined in this file
    if (RESERVED_JS_KEYWORDS.has(name)) continue;
    out.add(name);
  }
  return out;
}

function validateBuildAcceptanceInputs(params: {
  artifact: FlowArtifactSpec;
  smokeInput: unknown;
  smokeTape: unknown;
}): void {
  const errors: string[] = [];

  // v4: smokeTape (array) is the canonical contract per SURFACE.md § 9.
  // v3: smokeInput (object) is the legacy contract — still accepted for
  // backwards compatibility with any in-flight v3 builds. At least one
  // must be present.
  const hasV4Tape = Array.isArray(params.smokeTape);
  const hasV3Input = isPlainObject(params.smokeInput);
  if (!hasV4Tape && !hasV3Input) {
    errors.push(
      "either smokeTape (v4 array of {for, payload} entries) or smokeInput " +
        "(v3 JSON object passed to the artifact) is required for build acceptance.",
    );
  }

  if (
    !params.artifact ||
    typeof params.artifact.command !== "string" ||
    !params.artifact.command.trim()
  ) {
    errors.push("artifact.command is required and must be a non-empty string.");
  }
  if (!Array.isArray(params.artifact?.args)) {
    errors.push("artifact.args is required and must be an array.");
  }

  // v4 smoke shape check. Each channel-message tape entry MUST have
  // envelope fields inside payload.message — that's the canonical
  // shape buildChannelMessageTriggerInput emits at fire time. Fixtures
  // that put envelope at payload.* top-level (and skip payload.message
  // envelope) match the artifact validator at compile time but fail at
  // run time. Reject those at compile-acceptance to surface drift.
  if (hasV4Tape) {
    const tape = params.smokeTape as unknown[];
    for (let i = 0; i < tape.length; i++) {
      const entry = tape[i];
      if (!isPlainObject(entry)) continue;
      const forStr = typeof entry.for === "string" ? entry.for : "";
      if (!forStr.startsWith("trigger:channel.message:")) continue;
      const payload = isPlainObject(entry.payload) ? entry.payload : null;
      const message = payload && isPlainObject(payload.message) ? payload.message : null;
      if (!message) {
        errors.push(
          `smokeTape[${i}] (${forStr}) is missing payload.message — channel-message triggers receive the inbound at payload.message.{channel,accountId,senderId,messageType,text,...}.`,
        );
        continue;
      }
      const missing = ["channel", "accountId", "senderId", "messageType"].filter(
        (key) => typeof (message as Record<string, unknown>)[key] !== "string",
      );
      if (missing.length > 0) {
        const topLevelHas = missing.filter(
          (key) => typeof (payload as Record<string, unknown>)[key] === "string",
        );
        const hint =
          topLevelHas.length > 0
            ? ` — those fields exist at payload.* top-level but the artifact's validator reads payload.message.*. The runtime canonicalises real inbound via buildChannelMessageTriggerInput which puts them at payload.message.*.`
            : "";
        errors.push(
          `smokeTape[${i}] (${forStr}) payload.message is missing envelope fields: ${missing.join(", ")}${hint}`,
        );
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Flowdown build acceptance failed:\n- ${errors.join("\n- ")}`);
  }
}

export async function runAcceptanceSmoke(params: {
  workspaceId: string;
  flowName: string;
  flowPath: string;
  artifact: FlowArtifactSpec;
  smokeInput: Record<string, unknown>;
  smokeTape?: unknown[] | null;
  smokeTimeoutMs?: number;
}): Promise<AcceptanceSmokeResult> {
  const timeoutMs = clampSmokeTimeoutMs(params.smokeTimeoutMs);
  // v4 mode: smokeTape was provided. The artifact is expected to fire
  // ask_*/await on its trigger invocation and exit-0-with-open-waits
  // ("suspended"). Full in-process tape replay is the longer-term goal
  // (SURFACE.md § 9); this bridge accepts "suspended" as proof that the
  // artifact's state machine started cleanly. Trigger-only flows that
  // call rt.result without suspending end up "completed" — also accepted.
  const v4Mode = Array.isArray(params.smokeTape);
  const run = await startArtifactRun({
    workspaceId: params.workspaceId,
    flowName: params.flowName,
    projectId: DEFAULT_PROJECT_ID,
    flowPath: params.flowPath,
    artifact: {
      ...params.artifact,
      env: {
        ...(params.artifact.env ?? {}),
        FLOWDOWN_TEST_MODE: "1",
        FLOWDOWN_ACCEPTANCE_SMOKE: "1",
        FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS: "1",
      },
    },
    input: params.smokeInput,
    agentId: "passthrough",
    triggeredBy: { kind: "validation", ref: "flow.build.acceptance_smoke" },
  });
  let final = await waitForTerminalRun(run.id, timeoutMs, { acceptSuspended: v4Mode });

  // Live-resume build check. If the smokeTape carries scripted replies, drive the
  // suspended run to COMPLETION through the real reply path (completeAskWithReply —
  // the same code a live inbound takes: schema-parse → ask.completed → resume) and
  // require it to finish. A broken suspend/resume/parse/decode then fails the build
  // instead of a live run. Opt-in + additive: tapes with no replies behave as
  // before (the older "suspended is proof it started" acceptance).
  const tapeReplies = extractTapeReplies(params.smokeTape);
  if (v4Mode && tapeReplies.length > 0 && _gatewayApi) {
    // Track which asks we've answered by correlationId. Completing an ask wakes the
    // run ASYNCHRONOUSLY (publish ask.completed -> dispatcher resumes a fresh
    // artifact process), so right after completeAskWithReply the run is still in its
    // OLD "suspended" state for a beat. We must wait for genuine progress — the run
    // reaching a terminal state, or suspending on a NEW (unanswered) ask — not accept
    // that stale suspend (which used to make the check give up one tick before the
    // flow actually completed).
    const answered = new Set<string>();
    const isOpenHuman = (a: { kind?: string; status?: string; correlationId: string }) =>
      a.kind === "human" &&
      !["completed", "timed_out", "cancelled", "failed"].includes(String(a.status)) &&
      !answered.has(a.correlationId);
    let guard = 0;
    while (!TERMINAL_STATUSES.has(final.status) && guard++ < 16) {
      const open = listAsks({ ownerRunId: run.id }).filter(isOpenHuman);
      if (open.length === 0) break; // suspended on a timer/webhook, not a human ask
      let delivered = 0;
      for (const ask of open) {
        const reply = matchTapeReply(tapeReplies, ask);
        if (reply == null) continue;
        await completeAskWithReply(
          _gatewayApi,
          { correlationId: ask.correlationId, ownerRunId: ask.ownerRunId, schema: ask.schema },
          reply,
        );
        answered.add(ask.correlationId);
        delivered++;
      }
      if (delivered === 0) {
        throw new Error(
          "Flowdown live-resume check: the run suspended on ask(s) with no matching smokeTape reply, so the resume path is untested. " +
            `Add a tape entry { for, reply } for: ${open.map((a) => `"${String(a.ownerStep ?? a.goal ?? a.correlationId).slice(0, 40)}"`).join(", ")}.`,
        );
      }
      final = await waitForResumeOrNextAsk(run.id, answered, timeoutMs);
    }
    if (final.status !== "completed") {
      throw new Error(
        `Flowdown live-resume check: the flow did not complete after its replies (status=${final.status}). ` +
          "The suspend/resume path is broken — a real reply would not drive this flow to completion.",
      );
    }
    // Completed is necessary but not sufficient: a flow that errors calls rt.result
    // with ok:false and still reaches "completed". Require a SUCCESSFUL outcome.
    // Read the result from the reliable result_saved event (getRun's snapshot may
    // not carry `output`). The payload is { result: <output> }; the output may be
    // at .result, .result.data, or be the result itself — check each for failure.
    const resultEvts = listEvents({ runId: run.id }).filter((e) => e.kind === "result_saved");
    const lastPayload = (
      resultEvts.length ? resultEvts[resultEvts.length - 1].payload : final.output
    ) as Record<string, unknown> | null;
    const r = (lastPayload?.result ?? lastPayload ?? {}) as Record<string, unknown>;
    const layers = [r, r.data].filter(
      (x): x is Record<string, unknown> => !!x && typeof x === "object",
    );
    const okFlag = layers.map((l) => l.ok).find((v) => v === false || v === true);
    const code = layers.map((l) => String(l.code ?? "")).find((c) => c) ?? "";
    if (okFlag === false || /error|fail/i.test(code)) {
      throw new Error(
        `Flowdown live-resume check: the flow completed with a FAILURE result (${code || "ok:false"}). ` +
          "A real reply did not drive it to a successful outcome.",
      );
    }
  }

  const okStatuses = v4Mode ? ["completed", "suspended"] : ["completed"];
  if (!okStatuses.includes(final.status)) {
    const events = listEvents({ runId: run.id, limit: 10 });
    const lastError = events
      .slice()
      .reverse()
      .find(
        (event) =>
          event.kind === "runtime_log" ||
          event.kind === "artifact_failed" ||
          event.kind === "artifact_stderr",
      );
    throw new Error(
      `Flowdown acceptance smoke failed for run ${run.id}: ${final.terminalReason ?? final.status}${lastError ? ` (${JSON.stringify(lastError.payload)})` : ""}`,
    );
  }
  return {
    status: "passed",
    runId: run.id,
    events: listEvents({ runId: run.id }).length,
  };
}

/** Pull `{ for?, reply }` entries out of a smokeTape — the scripted replies that
 *  drive the live-resume build check. Entries without a `reply` string are ignored
 *  (a normal trigger-payload tape), so the check is opt-in per flow. */
function extractTapeReplies(tape: unknown): { for?: string; reply: string }[] {
  if (!Array.isArray(tape)) return [];
  const out: { for?: string; reply: string }[] = [];
  for (const e of tape) {
    if (e && typeof e === "object" && typeof (e as { reply?: unknown }).reply === "string") {
      const forVal = (e as { for?: unknown }).for;
      out.push({
        for: typeof forVal === "string" ? forVal : undefined,
        reply: (e as { reply: string }).reply,
      });
    }
  }
  return out;
}

/** Pick the scripted reply for an open ask: by `for` (matched against the ask's
 *  step or goal), else the first reply with no `for` (a single-ask flow). */
function matchTapeReply(
  replies: { for?: string; reply: string }[],
  ask: { ownerStep?: string | null; goal?: string | null; correlationId: string },
): string | null {
  for (const r of replies) {
    if (!r.for) continue;
    if (ask.ownerStep === r.for || (typeof ask.goal === "string" && ask.goal.includes(r.for)))
      return r.reply;
  }
  const wildcard = replies.find((r) => !r.for);
  return wildcard ? wildcard.reply : null;
}

/**
 * Wait for a resumed run to make real progress: return when it reaches a terminal
 * state, OR when it suspends on a NEW human ask we haven't answered yet (a
 * multi-ask flow). A bare "suspended" on an already-answered ask is NOT progress —
 * the resume just hasn't fired in this tick — so we keep polling. This closes the
 * race where completeAskWithReply wakes the run asynchronously and the check would
 * otherwise read the pre-resume "suspended" status and give up too early.
 */
async function waitForResumeOrNextAsk(
  runId: string,
  answered: Set<string>,
  timeoutMs: number,
): Promise<FlowRun> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const run = getRun(runId);
    if (!run) throw new Error(`flow run not found: ${runId}`);
    if (TERMINAL_STATUSES.has(run.status)) return run;
    if (run.status === "suspended") {
      const openNew = listAsks({ ownerRunId: runId }).some(
        (a) =>
          a.kind === "human" &&
          !["completed", "timed_out", "cancelled", "failed"].includes(String(a.status)) &&
          !answered.has(a.correlationId),
      );
      if (openNew) return run;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Flowdown acceptance smoke timed out after ${timeoutMs}ms for run ${runId}.`);
}

async function waitForTerminalRun(
  runId: string,
  timeoutMs: number,
  opts: { acceptSuspended?: boolean } = {},
): Promise<FlowRun> {
  const acceptStatuses: Set<string> = opts.acceptSuspended
    ? new Set([...TERMINAL_STATUSES, "suspended"])
    : TERMINAL_STATUSES;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const run = getRun(runId);
    if (!run) throw new Error(`flow run not found: ${runId}`);
    if (acceptStatuses.has(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Flowdown acceptance smoke timed out after ${timeoutMs}ms for run ${runId}.`);
}

function clampSmokeTimeoutMs(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(1_000, Math.min(value, 120_000))
    : 20_000;
}

function resolveSmokeInput(params: Record<string, unknown>): Record<string, unknown> | null {
  if (isPlainObject(params.smokeInput)) return params.smokeInput;
  // Transition fallback: previous shape nested smokeInput under compileReport.testMode.
  // The new compiler skill writes top-level smokeInput; this fallback keeps any
  // in-flight callers working without a hard break.
  const report = isPlainObject(params.compileReport) ? params.compileReport : null;
  if (!report) return null;
  const testMode = isPlainObject(report.testMode) ? report.testMode : null;
  const candidate = testMode?.acceptanceSmokeInput ?? testMode?.smokeInput;
  return isPlainObject(candidate) ? candidate : null;
}

// v4 smoke contract per SURFACE.md § 9. The compiler emits smokeTape (or
// smokeRuns: [{tape:[...]}, ...] for multi-branch) on the manifest, which
// flow.build forwards as a top-level param. This resolver flattens the
// shapes into a single array so runAcceptanceSmoke can decide whether
// it's running in v4 mode.
function resolveSmokeTape(params: Record<string, unknown>): unknown[] | null {
  if (Array.isArray(params.smokeTape)) return params.smokeTape;
  if (Array.isArray(params.smokeRuns)) {
    const merged: unknown[] = [];
    for (const entry of params.smokeRuns) {
      if (isPlainObject(entry) && Array.isArray(entry.tape)) {
        merged.push(...entry.tape);
      }
    }
    if (merged.length > 0) return merged;
  }
  return null;
}

function resolveSmokeTimeoutMs(params: Record<string, unknown>): number | undefined {
  if (typeof params.smokeTimeoutMs === "number") return params.smokeTimeoutMs;
  const report = isPlainObject(params.compileReport) ? params.compileReport : null;
  const testMode = report && isPlainObject(report.testMode) ? report.testMode : null;
  const fromTestMode = testMode?.acceptanceSmokeTimeoutMs;
  if (typeof fromTestMode === "number") return fromTestMode;
  return undefined;
}

function mergeCompileReportFromManifest(
  params: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const fromCompileReport = isPlainObject(params.compileReport)
    ? { ...params.compileReport }
    : undefined;
  const merged: Record<string, unknown> = fromCompileReport ?? {};

  // The v3 manifest puts triggerSubscriptions, smokeInput, and bindings at the
  // top level. The build registry persistence still reads compileReport for
  // historical reasons (trigger routing, healing context). Promote top-level
  // fields into compileReport so persistence keeps working.
  if (Array.isArray(params.triggerSubscriptions) && !Array.isArray(merged.triggerSubscriptions)) {
    merged.triggerSubscriptions = params.triggerSubscriptions;
  }
  if (isPlainObject(params.smokeInput) && !isPlainObject(merged.smokeInput)) {
    merged.smokeInput = params.smokeInput;
  }
  if (isPlainObject(params.bindings) && !isPlainObject(merged.bindings)) {
    merged.bindings = params.bindings;
  }
  // Promote entryPoint (with both inputSchema and exampleCall) into
  // compileReport so flow_describe can return the example sentence to
  // consuming agents. The inputSchema also flows to its own column for
  // fast validation in flow_runs_start; this is for the descriptive
  // surface only.
  if (isPlainObject(params.entryPoint) && !isPlainObject(merged.entryPoint)) {
    merged.entryPoint = params.entryPoint;
  }
  // Top-level description field (some manifests carry one) is useful in
  // flow_describe for the operator-facing summary.
  if (typeof params.description === "string" && typeof merged.description !== "string") {
    merged.description = params.description;
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

function resolveEntryPointInputSchema(
  params: Record<string, unknown>,
): Record<string, unknown> | null {
  // Manifest top-level `entryPoint.inputSchema` is the canonical place.
  // Workers writing the manifest should emit it when the source FLOW.md
  // declared a `## Entry Point` section (the linter populates the schema
  // and stashes it on the parsed flow; the compiler reads it through).
  const ep = params.entryPoint;
  if (isPlainObject(ep) && isPlainObject(ep.inputSchema)) {
    return ep.inputSchema as Record<string, unknown>;
  }
  // Fallback: read the on-disk manifest.json in the flow dir. A REVISE that
  // edits business-logic and calls flow_build WITHOUT re-passing entryPoint
  // would otherwise lose the schema and fail the entry-point gate (a costly
  // retry — observed on the first real revise). Reading the existing manifest
  // makes "don't touch the manifest" deterministically preserve the entry
  // point, so a logic-only edit re-accepts in one pass.
  const artifact = isPlainObject(params.artifact) ? params.artifact : undefined;
  const cwd =
    artifact && typeof artifact.cwd === "string" && artifact.cwd.trim() ? artifact.cwd : undefined;
  const flowPath =
    typeof params.flowPath === "string"
      ? params.flowPath
      : typeof params.sourcePath === "string"
        ? params.sourcePath
        : undefined;
  const dir = cwd ?? (flowPath ? dirname(flowPath) : undefined);
  return dir ? readEntryPointFromManifest(dir) : null;
}

function resolveFlowVaultBindings(
  params: Record<string, unknown>,
  artifact: FlowArtifactSpec | undefined,
): FlowVaultBindingDefinition[] {
  if (isPlainObject(params.bindings)) {
    return parseFlowVaultBindingDefinitions(params.bindings);
  }
  const directory =
    artifact?.cwd && isAbsolute(artifact.cwd)
      ? artifact.cwd
      : typeof params.flowPath === "string"
        ? dirname(params.flowPath)
        : undefined;
  if (!directory) return [];
  const manifestPath = join(directory, "manifest.json");
  if (!existsSync(manifestPath)) return [];
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (cause) {
    throw new Error(`Flowdown manifest is invalid JSON: ${manifestPath}`, { cause });
  }
  const bindings =
    isPlainObject(manifest) && isPlainObject(manifest.bindings) ? manifest.bindings : undefined;
  return parseFlowVaultBindingDefinitions(bindings);
}

function attachFlowVaultBindings(
  artifact: FlowArtifactSpec | undefined,
  definitions: FlowVaultBindingDefinition[],
): FlowArtifactSpec {
  if (!artifact) throw new Error("artifact is required");
  const env = { ...(artifact.env ?? {}) };
  if (definitions.length > 0) {
    env[FLOWDOWN_VAULT_BINDINGS_ENV] = JSON.stringify(definitions);
  } else {
    delete env[FLOWDOWN_VAULT_BINDINGS_ENV];
  }
  return {
    ...artifact,
    env: Object.keys(env).length > 0 ? env : undefined,
  };
}

function triggerStateFromCompileReport(compileReport: unknown): FlowTriggerRuntimeState | null {
  if (!isPlainObject(compileReport)) return null;
  const value =
    compileReport.triggerState ??
    (isPlainObject(compileReport.triggerActivation)
      ? compileReport.triggerActivation.state
      : undefined);
  return parseTriggerState(value);
}

function parseTriggerState(value: unknown): FlowTriggerRuntimeState | null {
  return value === "active" || value === "draft" || value === "disabled" ? value : null;
}

function getRuntimeTool(name: string): (typeof RUNTIME_TOOL_DESCRIPTORS)[RuntimeToolName] {
  const tool = RUNTIME_TOOL_DESCRIPTORS[name as RuntimeToolName];
  if (!tool) throw new Error(`runtime tool not available: ${name}`);
  return tool;
}

function responseShapeForRuntimeTool(name: RuntimeToolName): Record<string, unknown> {
  if (name === "channel_send") {
    return {
      tool: "channel_send",
      status: "sent|dry_run|live_probe_sent",
      channel: "string",
      to: "string",
      accountId: "string|null",
    };
  }
  if (name === "operator_notify") {
    return {
      tool: "operator_notify",
      status: "sent|dry_run|live_probe_sent",
      requestId: "string?",
      notified: "boolean?",
      notifiedChannels: "string[]?",
      failedChannels: "string[]?",
    };
  }
  return {
    tool: "operator_ask",
    status: "pending|dry_run|live_probe_created",
    requestId: "string?",
    token: "string?",
    notifiedChannels: "string[]?",
    failedChannels: "string[]?",
  };
}

const CHANNEL_SEND_FN: Record<string, string> = {
  telegram: "sendMessageTelegram",
  slack: "sendMessageSlack",
  discord: "sendMessageDiscord",
  signal: "sendMessageSignal",
  whatsapp: "sendMessageWhatsApp",
  imessage: "sendMessageIMessage",
  line: "sendMessageLine",
};

/**
 * Last-resort email subject when a send/ask supplies none. Derives a short,
 * human-readable subject from the first meaningful line of the body (markdown
 * markers stripped, whitespace collapsed, truncated to an RFC-friendly
 * length). This is a safety net — flows SHOULD pass an explicit subject — but
 * it guarantees no outbound email ever leaves with an empty subject line,
 * which reads as broken and trips spam filters.
 */
function deriveEmailSubject(body: string): string {
  const firstLine = (body ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  const cleaned = (firstLine ?? "")
    .replace(/^[#>\-*+\s]+/, "") // leading markdown block markers
    .replace(/^\d+[.)]\s+/, "") // leading ordered-list marker
    .replace(/[*_`]+/g, "") // inline emphasis / code markers
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "Message from your assistant";
  const MAX = 78;
  return cleaned.length > MAX ? `${cleaned.slice(0, MAX - 1).trimEnd()}…` : cleaned;
}

/**
 * Resolve the workspace's default email account id from openclaw.json
 * (channels.email): the configured `defaultAccount` if valid, else the sole
 * account when exactly one is configured, else null (ambiguous → caller errors).
 * Mirrors the email plugin's resolveDefaultAccountId without coupling to it.
 */
function resolveDefaultEmailAccountId(): string | null {
  try {
    const cfgPath = getConfigPath();
    if (!existsSync(cfgPath)) return null;
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      channels?: { email?: { defaultAccount?: string; accounts?: Record<string, unknown> } };
    };
    const email = cfg.channels?.email;
    const accounts =
      email?.accounts && typeof email.accounts === "object" ? Object.keys(email.accounts) : [];
    if (email?.defaultAccount && accounts.includes(email.defaultAccount))
      return email.defaultAccount;
    return accounts.length === 1 ? accounts[0] : null;
  } catch {
    return null;
  }
}

/**
 * Would an inbound email FROM `address` be let through the account's allowFrom
 * spam gate? Mirrors the email channel's filter: allowFrom is a case-insensitive
 * glob list (`*` wildcard); an empty/absent list means "allow everyone". Returns
 * true on any uncertainty (no config, unknown account, parse error) so callers
 * only ever warn when we are CONFIDENT the address is blocked — never a false
 * alarm. Used to flag the dead-end where a flow emails a contact and then awaits
 * a reply that the gate would silently drop. See .local/email-testers.md.
 */
export function isEmailSenderAllowed(
  accountIdInput: string | null | undefined,
  address: string,
): boolean {
  try {
    const addr = address.trim().toLowerCase();
    if (!addr) return true;
    const cfgPath = getConfigPath();
    if (!existsSync(cfgPath)) return true;
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      channels?: { email?: { accounts?: Record<string, { filters?: { allowFrom?: unknown } }> } };
    };
    const accounts = cfg.channels?.email?.accounts ?? {};
    const accountId = accountIdInput?.trim() || resolveDefaultEmailAccountId() || undefined;
    const allow = accountId ? accounts[accountId]?.filters?.allowFrom : undefined;
    if (!Array.isArray(allow) || allow.length === 0) return true; // empty list = allow all
    return allow.some((entry) => {
      if (typeof entry !== "string" || !entry.trim()) return false;
      const pat = entry
        .trim()
        .toLowerCase()
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*");
      return new RegExp(`^${pat}$`).test(addr);
    });
  } catch {
    return true;
  }
}

export async function sendRuntimeChannelMessage(
  api: OpenClawPluginApi,
  params: {
    channel: string;
    to: string;
    text: string;
    accountId?: string;
    subject?: string;
    idempotencyKey: string;
  },
): Promise<
  { ok: true; channel: string; to: string; accountId: string | null } | { ok: false; error: string }
> {
  const channel = params.channel.trim().toLowerCase();
  const to = params.to.trim();
  const text = params.text;

  // Build/smoke: suppress the actual outbound (no real email/telegram leaves the
  // box) but report success, so the CALLER still registers its pending ask + wait.
  // This is what lets the live-resume build check exercise the real suspend→resume
  // without sending — "test mode suppresses the SEND, not the ASK". Live runs never
  // set these flags. (Also protects against a flow that forgets its isTestMode
  // guard from emailing real people during a build.)
  if (
    process.env.FLOWDOWN_DISABLE_EXTERNAL_SIDE_EFFECTS === "1" ||
    process.env.FLOWDOWN_ACCEPTANCE_SMOKE === "1"
  ) {
    return { ok: true, channel, to, accountId: params.accountId ?? null };
  }

  // Email is a separate plugin (@openclaw/email) whose runtime singleton
  // is reachable via globalThis (the cross-plugin coordination pattern
  // both plugins use to survive openclaw's multi-evaluation model). We
  // can't directly import the email module from the main plugin without
  // adding a package dependency that would break the independent
  // build/deploy story; reading the globalThis singleton is the same
  // thing without the coupling.
  if (channel === "email") {
    // Default to the workspace's configured email account when the caller gives
    // none — the common case (one account). This lets a flow send email without
    // hardcoding the account (e.g. the committed agent backbone, which reads its
    // account from config, not a baked-in name). Ambiguous (multiple, no
    // default) still errors so we never guess.
    const accountId = params.accountId?.trim() || resolveDefaultEmailAccountId();
    if (!accountId) {
      return {
        ok: false,
        error:
          "email send requires accountId (none given and no single default email account is configured)",
      };
    }
    const runtime = getEmailChannelRuntimeFromGlobal();
    if (!runtime) {
      return {
        ok: false,
        error:
          "email channel runtime not initialised — is the @openclaw/email plugin loaded and an account configured?",
      };
    }
    try {
      // The email-channel sendEmail expects: to is an array of
      // {address, name?} (not bare strings); the body is markdown
      // (rendered to text+html before SMTP); a sessionKey scopes thread
      // tracking (groups subsequent Re: replies onto the same outbound
      // thread record). For a runtime-driven send like this we derive
      // a stable sessionKey from the idempotencyKey so two send
      // attempts for the same correlation share threading state.
      const outcome = await runtime.send(accountId, {
        sessionKey: `flow:${params.idempotencyKey}`,
        to: [{ address: to }],
        subject: params.subject?.trim() || deriveEmailSubject(text),
        body: text,
      });
      if (outcome && typeof outcome === "object" && (outcome as { ok?: unknown }).ok === false) {
        return {
          ok: false,
          error: `email send failed: ${(outcome as { error?: string }).error ?? "unknown"}`,
        };
      }
      return { ok: true, channel, to, accountId };
    } catch (err) {
      return {
        ok: false,
        error: `email send threw: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const fnName = CHANNEL_SEND_FN[channel];
  if (!fnName) {
    return {
      ok: false,
      error: `channel '${channel}' has no supported send function`,
    };
  }

  const runtime = (api as any)?.runtime;
  const channelRuntime = runtime?.channel?.[channel];
  if (!channelRuntime) {
    return {
      ok: false,
      error: `channel '${channel}' not available on this gateway build`,
    };
  }

  const sendFn = channelRuntime[fnName];
  if (typeof sendFn !== "function") {
    return {
      ok: false,
      error: `'${fnName}' not exposed on api.runtime.channel.${channel}`,
    };
  }

  try {
    await sendFn(to, text, {
      accountId: params.accountId,
      idempotencyKey: params.idempotencyKey,
    });
    return {
      ok: true,
      channel,
      to,
      accountId: params.accountId ?? null,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Read the EmailChannelRuntime singleton off globalThis. The email
 * plugin (@openclaw/email) stashes its runtime there to survive
 * openclaw's multi-evaluation of plugin default exports; reading from
 * the same key here is the cross-plugin coordination contract.
 *
 * If the key isn't set yet (the email plugin hasn't bootstrapped), this
 * returns null and the caller surfaces a clear error. Returns `unknown`-
 * typed to avoid having to import the email-channel types from a sibling
 * package; the caller only uses the `.send(accountId, msg)` shape.
 */
type EmailSendInput = {
  sessionKey: string;
  to: Array<{ address: string; name?: string }>;
  subject: string;
  body: string;
};

function getEmailChannelRuntimeFromGlobal(): {
  send: (accountId: string, msg: EmailSendInput) => Promise<unknown>;
} | null {
  const GKEY = "__openclawEmailChannelGlobals__";
  const g = globalThis as unknown as Record<string, { runtimeSingleton?: unknown } | undefined>;
  const holder = g[GKEY];
  const rt = holder?.runtimeSingleton;
  if (!rt || typeof rt !== "object") return null;
  const send = (rt as { send?: unknown }).send;
  if (typeof send !== "function") return null;
  return rt as { send: (accountId: string, msg: EmailSendInput) => Promise<unknown> };
}

function parseUrgency(value: unknown): Urgency {
  return value === "critical" || value === "fyi" || value === "normal" ? value : "normal";
}

function register(api: OpenClawPluginApi, method: string, handler: FlowRuntimeMethodHandler): void {
  api.registerGatewayMethod(method, (async ({ params, respond }) => {
    try {
      const payload = await handler((params ?? {}) as Record<string, unknown>);
      respond(true, payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      respond(false, { error: "flow_runtime_error", message });
    }
  }) as GatewayHandler);
}

function validateRuntimeGrantIfPresent(method: string, params: Record<string, unknown>): void {
  if (params.__grantValidated === true) return;
  const grantId =
    typeof params.capabilityGrant === "string" && params.capabilityGrant.trim()
      ? params.capabilityGrant.trim()
      : null;
  if (!grantId) return;
  const result = validateFlowRuntimeGrant({ grantId, method, payload: params });
  if (!result.ok) throw new Error(result.message);
}

export async function callAgent(api: OpenClawPluginApi, params: Record<string, unknown>) {
  const run = requireRun(params);
  const callId = `call_${newId()}`;
  const agentId =
    typeof params.agentId === "string" && params.agentId.trim()
      ? params.agentId.trim()
      : DEFAULT_RAW_LLM_AGENT_ID;
  const userPrompt = requiredString(params.prompt, "prompt");
  // Optional: auto-prepend skill bodies. The artifact passes config.skills
  // through as options.skills; we resolve to text and inline. This replaces
  // the older "tell the LLM to call skills_load" pattern that leaked
  // <skills_load> tags into agent responses (see flowdown-compiler-credentials
  // § 6 and engram/inbox/2026-05-18-skills-as-runtime-injection.md).
  const skillNames = Array.isArray(params.skills) ? parseSkillNames(params.skills) : [];
  const resolvedSkills = skillNames.length > 0 ? await resolveSkillsForRun(run, skillNames) : [];
  const prompt =
    resolvedSkills.length > 0 ? `${buildSkillsPreamble(resolvedSkills)}${userPrompt}` : userPrompt;
  const timeoutMs = params.timeoutMs == null ? 300_000 : numberParam(params.timeoutMs, "timeoutMs");
  const responseFormat = parseResponseFormat(params.responseFormat);
  const maxValidationAttempts = Math.max(
    1,
    Math.min(
      5,
      params.maxValidationAttempts == null
        ? 2
        : numberParam(params.maxValidationAttempts, "maxValidationAttempts"),
    ),
  );
  const sessionKey = `agent:${agentId}:flow-runtime:${run.id}:${callId}`;

  appendRuntimeEvent(run.id, "agent_call_started", {
    callId,
    agentId,
    responseFormat: responseFormat.kind,
    metadata: params.metadata ?? null,
    skills:
      resolvedSkills.length > 0
        ? resolvedSkills.map((s) => ({ name: s.name, source: s.source, chars: s.content.length }))
        : null,
  });

  let lastText = "";
  let lastErrors: string[] = [];
  const attempts = responseFormat.kind === "json_schema" ? maxValidationAttempts : 1;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const message = buildAgentPrompt({
      prompt,
      responseFormat,
      validationErrors: lastErrors,
      attempt,
    });

    let agentRunId = "";
    let backend = createPluginSubagentBackend(api);
    try {
      const runRequest = {
        sessionKey,
        message,
        deliver: false,
        agentId,
        idempotencyKey: `${callId}:${attempt}:${randomUUID()}`,
      };
      let started;
      try {
        started = await backend.run(runRequest);
      } catch (err) {
        if (!shouldFallbackToLoopbackSubagent(err)) throw err;
        backend = await createLoopbackGatewaySubagentBackend({
          requestTimeoutMs: Math.min(timeoutMs + 5_000, 2_147_483_647),
        });
        started = await backend.run(runRequest);
      }
      agentRunId = started.runId;
      const waited = await backend.waitForRun({ runId: agentRunId, timeoutMs });
      if (waited.status === "timeout") {
        appendRuntimeEvent(run.id, "agent_call_failed", {
          callId,
          agentId,
          status: "timed_out",
          attempts: attempt,
        });
        return {
          callId,
          status: "timed_out",
          text: null,
          data: null,
          timedOut: true,
          validation:
            responseFormat.kind === "json_schema"
              ? { valid: false, attempts: attempt, errors: ["agent call timed out"] }
              : undefined,
        };
      }
      if (waited.status === "error") {
        const error = waited.error || "agent run failed";
        appendRuntimeEvent(run.id, "agent_call_failed", {
          callId,
          agentId,
          status: "failed",
          error,
          attempts: attempt,
        });
        return {
          callId,
          status: "failed",
          text: null,
          data: null,
          timedOut: false,
          error,
        };
      }

      const messages = await backend.getSessionMessages({ sessionKey, limit: 30 });
      lastText = extractLastAssistantText(messages.messages);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      appendRuntimeEvent(run.id, "agent_call_failed", {
        callId,
        agentId,
        status: "failed",
        error,
        agentRunId,
        attempts: attempt,
      });
      return {
        callId,
        status: "failed",
        text: null,
        data: null,
        timedOut: false,
        error,
      };
    } finally {
      await backend.close().catch(() => undefined);
    }

    if (responseFormat.kind === "text") {
      appendRuntimeEvent(run.id, "agent_call_completed", {
        callId,
        agentId,
        responseFormat: "text",
      });
      return {
        callId,
        status: "completed",
        text: lastText,
        data: null,
        timedOut: false,
      };
    }

    const parsed = parseJsonFromText(lastText);
    if (!parsed.ok) {
      lastErrors = [parsed.error];
      continue;
    }
    const validation = validateJsonSchema(parsed.value, responseFormat.schema);
    if (!validation.valid) {
      lastErrors = validation.errors;
      continue;
    }

    appendRuntimeEvent(run.id, "agent_call_completed", {
      callId,
      agentId,
      responseFormat: "json_schema",
      attempts: attempt,
      schemaName: responseFormat.name,
    });
    return {
      callId,
      status: "completed",
      text: null,
      data: parsed.value,
      timedOut: false,
      validation: {
        valid: true,
        attempts: attempt,
        errors: [],
      },
    };
  }

  appendRuntimeEvent(run.id, "agent_call_failed", {
    callId,
    agentId,
    status: "invalid_response",
    attempts,
    errors: lastErrors,
  });
  return {
    callId,
    status: "invalid_response",
    text: lastText || null,
    data: null,
    timedOut: false,
    validation: {
      valid: false,
      attempts,
      errors: lastErrors,
    },
  };
}

function requireRun(params: Record<string, unknown>): FlowRun {
  const runId = requiredString(params.runId, "runId");
  const run = getRun(runId);
  if (!run) throw new Error(`run not found: ${runId}`);
  return run;
}

function isAcceptanceSmokeRun(run: FlowRun): boolean {
  const triggeredBy = run.triggeredBy as { kind?: string; ref?: string } | undefined;
  return triggeredBy?.kind === "validation" && triggeredBy?.ref === "flow.build.acceptance_smoke";
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function stringParam(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function numberParam(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  return value;
}

function parseRunStatusFilter(value: unknown): any {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
  if (value == null) return undefined;
  throw new Error("status must be a string or array of strings");
}

type ResponseFormat = { kind: "text" } | { kind: "json_schema"; name?: string; schema: JsonSchema };

function parseResponseFormat(value: unknown): ResponseFormat {
  if (value == null || value === "text") return { kind: "text" };
  if (typeof value !== "object") throw new Error("responseFormat must be text or json_schema");
  const obj = value as Record<string, unknown>;
  if (obj.type !== "json_schema") {
    throw new Error("responseFormat.type must be json_schema");
  }
  if (!obj.schema || typeof obj.schema !== "object" || Array.isArray(obj.schema)) {
    throw new Error("responseFormat.schema is required");
  }
  return {
    kind: "json_schema",
    name: typeof obj.name === "string" ? obj.name : undefined,
    schema: obj.schema as JsonSchema,
  };
}

function buildAgentPrompt(params: {
  prompt: string;
  responseFormat: ResponseFormat;
  validationErrors: string[];
  attempt: number;
}): string {
  if (params.responseFormat.kind === "text") return params.prompt;

  const retry =
    params.validationErrors.length > 0
      ? `\n\nYour previous response failed validation. Fix these errors:\n${params.validationErrors.map((e) => `- ${e}`).join("\n")}\n`
      : "";
  return `${params.prompt}

Return ONLY valid JSON matching this JSON Schema. Do not wrap the JSON in markdown. Do not include commentary.

Schema:
${JSON.stringify(params.responseFormat.schema, null, 2)}${retry}`;
}

function extractLastAssistantText(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as Record<string, unknown> | undefined;
    if (!msg || msg.role !== "assistant") continue;
    const text = extractContentText(msg.content);
    if (text.trim()) return text.trim();
  }
  return "";
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const obj = part as Record<string, unknown>;
    if (typeof obj.text === "string") parts.push(obj.text);
  }
  return parts.join("\n");
}

function parseJsonFromText(
  text: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: "empty response" };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    const match = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (match?.[1]) {
      try {
        return { ok: true, value: JSON.parse(match[1].trim()) };
      } catch {
        return { ok: false, error: "response contained a JSON code block but it was invalid JSON" };
      }
    }
    return { ok: false, error: "response was not valid JSON" };
  }
}

export function validateJsonSchema(value: unknown, schema: JsonSchema): ValidationResult {
  const errors: string[] = [];
  validateValue(value, schema, "$", errors);
  return errors.length === 0 ? { valid: true, errors: [] } : { valid: false, errors };
}

function validateValue(value: unknown, schema: JsonSchema, path: string, errors: string[]): void {
  if (typeof schema.const !== "undefined" && value !== schema.const) {
    errors.push(`${path} must equal ${JSON.stringify(schema.const)}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path} must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`);
  }

  const type = schema.type;
  if (typeof type === "string" && !matchesType(value, type)) {
    errors.push(`${path} must be ${type}`);
    return;
  }

  if (type === "object" || (type == null && isPlainObject(value) && schema.properties)) {
    if (!isPlainObject(value)) {
      errors.push(`${path} must be object`);
      return;
    }
    const obj = value as Record<string, unknown>;
    const required = Array.isArray(schema.required)
      ? schema.required.filter((v): v is string => typeof v === "string")
      : [];
    for (const key of required) {
      if (!(key in obj)) errors.push(`${path}.${key} is required`);
    }
    const properties = isPlainObject(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : {};
    for (const [key, childSchema] of Object.entries(properties)) {
      if (key in obj && isPlainObject(childSchema)) {
        validateValue(obj[key], childSchema as JsonSchema, `${path}.${key}`, errors);
      }
    }
    if (schema.additionalProperties === false) {
      const allowed = new Set(Object.keys(properties));
      for (const key of Object.keys(obj)) {
        if (!allowed.has(key)) errors.push(`${path}.${key} is not allowed`);
      }
    }
  }

  if (type === "array" || (type == null && Array.isArray(value) && schema.items)) {
    if (!Array.isArray(value)) {
      errors.push(`${path} must be array`);
      return;
    }
    if (isPlainObject(schema.items)) {
      value.forEach((item, index) =>
        validateValue(item, schema.items as JsonSchema, `${path}[${index}]`, errors),
      );
    }
  }
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
