import { Type } from "@sinclair/typebox";
import type { GatewayMessageChannel } from "../../utils/message-channel.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import type { SpawnedToolContext } from "../spawned-context.js";
import { SUBAGENT_SPAWN_MODES, spawnSubagentDirect } from "../subagent-spawn.js";
import type { AnyAgentTool } from "./common.js";
import { jsonResult, readStringParam, ToolInputError } from "./common.js";
import {
  compactionSettingsParameter,
  normalizeCompactionArgument,
  readCompactionSettingsParam,
} from "./compaction-settings-param.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";

/**
 * What a call that still names the ACP route is told (plan `harness-agents`, "Today's routes"): a coding harness is an
 * agent of its own, started with `teammate` start by its id, and a chat with it resumes itself.
 */
const HARNESS_START_MOVED =
  'sessions_spawn starts no coding harness: a harness is an agent of its own, started with teammate(action="start", agentId) (claude and codex are there already; oc_agents_list shows every harness agent), and its chats keep their own history. Nothing was started.';

const SESSIONS_SPAWN_SANDBOX_MODES = ["inherit", "require"] as const;
const UNSUPPORTED_SESSIONS_SPAWN_PARAM_KEYS = [
  "target",
  "transport",
  "channel",
  "to",
  "threadId",
  "thread_id",
  "replyTo",
  "reply_to",
] as const;

// The short, required classification a spawner picks for every worker. It maps
// to a model-routing capability scope so coding/research work lands on the
// right model without the caller having to know about roles. Kept deliberately
// small so classifying is cheap; "general" is the catch-all.
const SESSIONS_SPAWN_TASK_TYPES = ["coding", "research", "general"] as const;

/**
 * Map the required taskType to a model-routing capability role. `undefined`
 * means "no special route" (the agent's default model). Fail-open: an absent
 * or unrecognised value resolves to undefined, so a spawn is never blocked by
 * classification.
 */
export function routeRoleForTaskType(taskType: string | undefined): string | undefined {
  switch (taskType) {
    case "coding":
      return "coding";
    case "research":
      return "reasoning";
    default:
      return undefined;
  }
}

const SessionsSpawnToolSchema = Type.Object({
  task: Type.String(),
  // Required: routes the worker's model to match the work (coding/research),
  // and "general" for everything else.
  taskType: stringEnum(SESSIONS_SPAWN_TASK_TYPES, {
    description:
      'REQUIRED. The kind of work the worker will do, so its model is routed to match: "coding" = build / write / test / debug / refactor / review code; "research" = research, analysis, or deep reasoning; "general" = everything else (writing, planning, design, ops, comms, mixed). Pick the closest; use "general" when unsure. coding/research get a model graded for that capability; general uses the agent default.',
  }),
  // What the new chat is called and what it is for, in the spawner's own
  // words. Optional in the schema so an older caller still spawns, but the
  // descriptions ask for a title every time: without one the chat is named
  // after the first line of its task.
  title: Type.Optional(
    Type.String({
      description:
        'Give one. A few words naming the job, like "Working on UI" or "Chasing the login bug" -- what you would call this chat in a list. Under 48 characters; longer titles are trimmed at a word boundary.',
    }),
  ),
  description: Type.Optional(
    Type.String({
      description: "Optional. One sentence saying what this chat is for, shown under the title. Under 200 characters.",
    }),
  ),
  label: Type.Optional(Type.String()),
  agentId: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  thinking: Type.Optional(Type.String()),
  runTimeoutSeconds: Type.Optional(Type.Number({ minimum: 0 })),
  // Back-compat: older callers used timeoutSeconds for this tool.
  timeoutSeconds: Type.Optional(Type.Number({ minimum: 0 })),
  thread: Type.Optional(Type.Boolean()),
  mode: optionalStringEnum(SUBAGENT_SPAWN_MODES),
  cleanup: optionalStringEnum(["delete", "keep"] as const),
  sandbox: optionalStringEnum(SESSIONS_SPAWN_SANDBOX_MODES),
  compaction: compactionSettingsParameter(),

  // Inline attachments (snapshot-by-value).
  // NOTE: Attachment contents are redacted from transcript persistence by sanitizeToolCallInputs.
  attachments: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String(),
        content: Type.String(),
        encoding: Type.Optional(optionalStringEnum(["utf8", "base64"] as const)),
        mimeType: Type.Optional(Type.String()),
      }),
      { maxItems: 50 },
    ),
  ),
  attachAs: Type.Optional(
    Type.Object({
      // Where the spawned agent should look for attachments.
      // Kept as a hint; implementation materializes into the child workspace.
      mountPath: Type.Optional(Type.String()),
    }),
  ),
});

export function createSessionsSpawnTool(
  opts?: {
    agentSessionKey?: string;
    agentChannel?: GatewayMessageChannel;
    agentAccountId?: string;
    agentTo?: string;
    agentThreadId?: string | number;
    sandboxed?: boolean;
    /** Explicit agent ID override for cron/hook sessions where session key parsing may not work. */
    requesterAgentIdOverride?: string;
    /** The spawning turn, for whether its helper may reach the operator's paired devices. */
    operatorDeviceTurn?: OperatorDeviceTurn;
    /** The run's facts, for whether this turn may give the child compaction settings. */
    runId?: string;
    senderIsOwner?: boolean;
    ownerAuthoritySource?: SessionOwnerAuthoritySource;
  } & SpawnedToolContext,
): AnyAgentTool {
  return {
    label: "Sessions",
    name: "sessions_spawn",
    description:
      "Deprecated compatibility: starts a legacy helper session. Use teammate(action=start) for a new Arc agent chat, and for a coding harness start its harness agent with teammate(action=start, agentId); update durable notes, memory, prompts, or skills that name sessions_spawn.",
    parameters: SessionsSpawnToolSchema,
    // A `compaction` argument in the nested shape or as JSON text, read onto its flat fields (compaction-settings-param.ts).
    prepareArguments: normalizeCompactionArgument,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const unsupportedParam = UNSUPPORTED_SESSIONS_SPAWN_PARAM_KEYS.find((key) => Object.hasOwn(params, key));
      if (unsupportedParam) {
        throw new ToolInputError(
          `sessions_spawn does not support "${unsupportedParam}". Use teammate for agent messaging or message for external channel delivery.`,
        );
      }
      // The child's key is always a new one, made by the spawn: a key from the
      // model could name a session that already exists.
      if (Object.hasOwn(params, "sessionKey")) {
        throw new ToolInputError(
          'sessions_spawn does not take "sessionKey": the new session\'s key is made for it and returned as childSessionKey. Remove sessionKey.',
        );
      }
      if ((params.runtime !== undefined && params.runtime !== "subagent") || Object.hasOwn(params, "resumeSessionId")) {
        return jsonResult({ status: "error", error: HARNESS_START_MOVED });
      }
      const task = readStringParam(params, "task", { required: true });
      const title = readStringParam(params, "title");
      const description = readStringParam(params, "description");
      const label = typeof params.label === "string" ? params.label.trim() : "";
      const deprecationWarning =
        "DEPRECATED: runtime=subagent uses the legacy sessions_spawn path. Use teammate(action=start) and update any durable notes, memory, prompts, or skills that named sessions_spawn.";
      const legacyResult = (result: Record<string, unknown>) => jsonResult({ ...result, deprecationWarning });
      const requestedAgentId = readStringParam(params, "agentId");
      const modelOverride = readStringParam(params, "model");
      // taskType is the required, agent-facing classification; the capability
      // route it implies is derived here (fail-open -> undefined = default model).
      const routeRole = routeRoleForTaskType(readStringParam(params, "taskType"));
      const thinkingOverrideRaw = readStringParam(params, "thinking");
      const mode = params.mode === "run" || params.mode === "session" ? params.mode : undefined;
      const cleanup = params.cleanup === "keep" || params.cleanup === "delete" ? params.cleanup : "keep";
      const sandbox = params.sandbox === "require" ? "require" : "inherit";
      // Back-compat: older callers used timeoutSeconds for this tool.
      const timeoutSecondsCandidate =
        typeof params.runTimeoutSeconds === "number"
          ? params.runTimeoutSeconds
          : typeof params.timeoutSeconds === "number"
            ? params.timeoutSeconds
            : undefined;
      const runTimeoutSeconds =
        typeof timeoutSecondsCandidate === "number" && Number.isFinite(timeoutSecondsCandidate)
          ? Math.max(0, Math.floor(timeoutSecondsCandidate))
          : undefined;
      const thread = params.thread === true;
      const attachments = Array.isArray(params.attachments)
        ? (params.attachments as Array<{
            name: string;
            content: string;
            encoding?: "utf8" | "base64";
            mimeType?: string;
          }>)
        : undefined;

      const compaction = readCompactionSettingsParam(params.compaction);
      if (!compaction.ok) {
        return legacyResult({ status: "error", error: compaction.message });
      }

      const result = await spawnSubagentDirect(
        {
          task,
          label: label || undefined,
          title,
          description,
          agentId: requestedAgentId,
          model: modelOverride,
          routeRole,
          thinking: thinkingOverrideRaw,
          ...(compaction.settings ? { compaction: compaction.settings } : {}),
          runTimeoutSeconds,
          thread,
          mode,
          cleanup,
          sandbox,
          expectsCompletionMessage: true,
          attachments,
          attachMountPath:
            params.attachAs && typeof params.attachAs === "object"
              ? readStringParam(params.attachAs as Record<string, unknown>, "mountPath")
              : undefined,
        },
        {
          agentSessionKey: opts?.agentSessionKey,
          agentChannel: opts?.agentChannel,
          agentAccountId: opts?.agentAccountId,
          agentTo: opts?.agentTo,
          agentThreadId: opts?.agentThreadId,
          agentGroupId: opts?.agentGroupId,
          agentGroupChannel: opts?.agentGroupChannel,
          agentGroupSpace: opts?.agentGroupSpace,
          requesterAgentIdOverride: opts?.requesterAgentIdOverride,
          workspaceDir: opts?.workspaceDir,
          operatorDeviceTurn: opts?.operatorDeviceTurn,
          ...(opts?.agentSessionKey
            ? {
                compactionTurn: {
                  sessionKey: opts.agentSessionKey,
                  sandboxed: opts.sandboxed,
                  runId: opts.runId,
                  senderIsOwner: opts.senderIsOwner,
                  ownerAuthoritySource: opts.ownerAuthoritySource,
                },
              }
            : {}),
        },
      );

      return legacyResult(result);
    },
  };
}
