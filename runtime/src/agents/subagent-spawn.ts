import crypto from "node:crypto";
import { formatThinkingLevels } from "../auto-reply/thinking.js";
import { DEFAULT_SUBAGENT_MAX_CHILDREN_PER_AGENT, DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH } from "../config/agent-limits.js";
import type { CompactionSettings } from "../config/compaction-settings.js";
import { loadConfig } from "../config/config.js";
import { mergeSessionEntry, updateSessionStoreKeys } from "../config/sessions.js";
import { isEngramAgentId } from "../engram/runtime-policy.js";
import { callGateway } from "../gateway/call.js";
import { applyOperatorSessionPatch } from "../gateway/operator-session-patch.js";
import { isSessionExistsRefusal } from "../gateway/session-create-only.js";
import { loadSessionEntry, pruneLegacyStoreKeys, resolveGatewaySessionStoreTarget } from "../gateway/session-utils.js";
import { checkGovernor, getResourceGovernorStatus } from "../infra/resource-governor.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { getTurnBudgetSnapshot } from "../process/turn-budget.js";
import { deleteSessionProjectIds, getSessionProjectId, inheritSessionProjectId } from "../projects/store.js";
import { isValidAgentId, isCronSessionKey, normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { type InputProvenance, runtimeNoticeInputProvenance } from "../sessions/input-provenance.js";
import {
  narrowStatedOrigin,
  originToRecord,
  type TurnOrigin,
  turnProvenanceStamp,
} from "../sessions/message-origin.js";
import { emitSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { spawnChatDescription, spawnChatTitle, writeSpawnChatTitle } from "../sessions/spawn-chat-identity.js";
import type { TeamChatRunContext } from "../sessions/team-chat.js";
import { mergeScheduledJobsCarriers, scheduledJobsStamp } from "../sessions/turn-scheduled-jobs.js";
import { normalizeDeliveryContext } from "../utils/delivery-context.js";
import { resolveAgentProjectScope } from "./agent-project-scope.js";
import { isRegisteredAgentId, resolveAgentConfig } from "./agent-scope.js";
import { readRunAnswerTarget, type RunAnswerFacts } from "./answer-target-of-run.js";
import { stampHelperOwnerAuthority } from "./helper-owner-authority.js";
import { AGENT_LANE_SUBAGENT } from "./lanes.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { childStartBlockedByUnconfirmedPool, resolveInheritedPoolIdToStore } from "./routing/active-pool.js";
import { isKnownRole } from "./routing/roles.js";
import { rowPoolInheritedFromOperator } from "./routing/session-pool-rule.js";
import { starterPoolRow } from "./routing/starter-pool-row.js";
import { resolveSandboxRuntimeStatus } from "./sandbox/runtime-status.js";
import { isAuthorizedSessionAgent } from "./session-agent-authority.js";
import { modelRefusalFromResolverError, resolveSessionModelChoice } from "./session-model-authority.js";
import {
  mapToolContextToSpawnedRunMetadata,
  normalizeSpawnedRunMetadata,
  resolveSpawnedWorkspaceInheritance,
} from "./spawned-context.js";
import { buildSubagentSystemPrompt } from "./subagent-announce.js";
import {
  decodeStrictBase64,
  materializeSubagentAttachments,
  removeAttachmentsDir,
  type SubagentAttachmentReceiptFile,
} from "./subagent-attachments.js";
import { resolveSubagentCapabilities } from "./subagent-capabilities.js";
import { getSubagentDepthFromSessionStore } from "./subagent-depth.js";
import { countActiveRunsForSession, registerSubagentRun } from "./subagent-registry.js";
import {
  SUBAGENT_SPAWN_MODES,
  SUBAGENT_SPAWN_SANDBOX_MODES,
  type SpawnSubagentMode,
  type SpawnSubagentSandboxMode,
} from "./subagent-spawn-modes.js";
import { readStringParam } from "./tools/common.js";
import { compactionSettingsTurnRefusal } from "./tools/compaction-settings-param.js";
import type { InsideTurnCaller } from "./tools/inside-turn.js";
import type { OperatorDeviceTurn } from "./tools/policy/operator-devices.js";
import {
  resolveDisplaySessionKey,
  resolveInternalSessionKey,
  resolveMainSessionAlias,
} from "./tools/sessions-helpers.js";
import { isHeldRunOfSession, noticeTurnForSession, readRunTurnOrigin } from "./turn-origin.js";

const log = createSubsystemLogger("agents/subagent-spawn");

/** The `sourceTool` of a helper's first task when its caller declares no provenance of its own. */
const SUBAGENT_SPAWN_SOURCE_TOOL = "sessions_spawn";

export { SUBAGENT_SPAWN_MODES, SUBAGENT_SPAWN_SANDBOX_MODES, type SpawnSubagentMode, type SpawnSubagentSandboxMode };

export { decodeStrictBase64 };

export type SpawnSubagentParams = {
  task: string;
  label?: string;
  /**
   * A few words naming the job, from the spawning agent. Becomes the child
   * chat's title; the first line of `task` is used when none is given, so a
   * helper chat is never untitled. See sessions/spawn-chat-identity.ts.
   */
  title?: string;
  /** One sentence saying what the child chat is for, from the spawner. */
  description?: string;
  agentId?: string;
  /**
   * The child's session key, in place of a random one, for job orchestration,
   * which embeds the job and run ids in it. Runtime callers only: no tool lets
   * a model name it. Must be agent:<agentId>:subagent:<suffix> and must not
   * have a row yet: a key that names an existing session is refused, and that
   * session is left as it was.
   */
  sessionKey?: string;
  model?: string;
  /**
   * Route this worker's model by capability role (e.g. "coding"/"reasoning").
   * Declares a routing SCOPE on the run so the model router resolves a
   * catalogue-graded, agentic model for that role at run time — below operator
   * rules, no model id pinned (it follows the catalogue). Unknown/agentic roles
   * are ignored. Below an explicit `model` override. The sessions_spawn tool
   * derives this from its required `taskType`.
   */
  routeRole?: string;
  thinking?: string;
  /**
   * Start the child on Auto: its first turn asks the decision model for its
   * model and effort, from the task (agents/auto-model). Never beside `model`
   * or `thinking`; the configured `subagents.model` and `subagents.thinking`
   * stand aside for it. Refused when no decision model can answer.
   */
  autoModel?: true;
  /**
   * The child's own compaction settings, in their one shape, already checked
   * by the caller (`tools/compaction-settings-param.ts`). Written by
   * `sessions.patch` as the agent's before its first turn; a refusal unwinds
   * the child.
   */
  compaction?: CompactionSettings;
  runTimeoutSeconds?: number;
  thread?: boolean;
  mode?: SpawnSubagentMode;
  cleanup?: "delete" | "keep";
  sandbox?: SpawnSubagentSandboxMode;
  expectsCompletionMessage?: boolean;
  /** Register the child for lifecycle/control without posting its completion
   * back to the spawner. Team-chat replies use their typed thread instead. */
  suppressCompletionAnnounce?: boolean;
  inputProvenance?: InputProvenance;
  teamChat?: TeamChatRunContext;
  attachments?: Array<{
    name: string;
    content: string;
    encoding?: "utf8" | "base64";
    mimeType?: string;
  }>;
  attachMountPath?: string;
};

export type SpawnSubagentContext = {
  agentSessionKey?: string;
  agentChannel?: string;
  agentAccountId?: string;
  agentTo?: string;
  /** What the spawning run says of where its answer goes; its helper keeps it. */
  runAnswer?: RunAnswerFacts;
  agentThreadId?: string | number;
  agentGroupId?: string | null;
  agentGroupChannel?: string | null;
  agentGroupSpace?: string | null;
  requesterAgentIdOverride?: string;
  /** Explicit workspace directory for subagent to inherit (optional). */
  workspaceDir?: string;
  /** Internal test/runtime seam for Project-scoped cross-agent admission. */
  resolveAgentProjectScope?: typeof resolveAgentProjectScope;
  /**
   * The spawning turn, for whether its helper may reach the operator's paired
   * devices (`tools/policy/operator-devices.ts`). Absent, the requester's
   * session, agent and channel are judged with no owner verdict.
   */
  operatorDeviceTurn?: OperatorDeviceTurn;
  /**
   * The spawning turn's facts, for whether it may give the child compaction
   * settings (`tools/compaction-settings-param.ts`, `compactionSettingsTurnRefusal`).
   * Absent, a spawn that names `compaction` is refused.
   */
  compactionTurn?: InsideTurnCaller;
  /**
   * The operator typed the model of this start themselves (`/subagents spawn ... --model`), so it is their pick, the
   * account named with it included. Set by that command alone, never from a tool's arguments.
   */
  modelNamedByOperator?: true;
};

export const SUBAGENT_SPAWN_ACCEPTED_NOTE =
  "Auto-announce is push-based. After spawning children, do NOT call sessions_list, sessions_history, exec sleep, or any polling tool. Wait for completion events to arrive as user messages, track expected child session keys, and only send your final answer after ALL expected completions arrive. If a child completion event arrives AFTER your final answer, reply ONLY with NO_REPLY.";
export const SUBAGENT_SPAWN_SESSION_ACCEPTED_NOTE =
  "thread-bound session stays active after this task; continue in-thread for follow-ups.";

/**
 * One-line queue heads-up appended to spawn acks while the turn budget is
 * saturated or background dispatch is held (#223). Position is not knowable
 * here — the child's run enqueues asynchronously — so this reports the live
 * backlog instead, which is what sets the requester's latency expectation.
 */
export function describeTurnQueueBacklogForSpawn(): string | undefined {
  const queue = getTurnBudgetSnapshot();
  if (queue.backgroundHeld) {
    const reason = queue.holds[0]?.reason ?? "background work is paused";
    return `NOTE: background turn dispatch is currently paused (${reason}); the child is queued and will start automatically when dispatch resumes.`;
  }
  if (queue.budget === null) {
    return undefined;
  }
  const backlog = queue.waiting.filter((entry) => entry.class === "background").length;
  const saturated = queue.executing.total >= queue.budget;
  if (!saturated && backlog === 0) {
    return undefined;
  }
  const backlogNote = backlog > 0 ? ` behind ~${backlog} queued turn${backlog === 1 ? "" : "s"}` : "";
  return (
    `NOTE: the concurrency budget (${queue.budget} executing turns) is currently full; ` +
    `the child is queued${backlogNote} and will start automatically when a slot frees. ` +
    "Expect a delayed announce — do not respawn or poll in a loop; resource_status shows the live queue."
  );
}

export type SpawnSubagentResult = {
  status: "accepted" | "forbidden" | "error";
  childSessionKey?: string;
  runId?: string;
  mode?: SpawnSubagentMode;
  note?: string;
  modelApplied?: boolean;
  error?: string;
  attachments?: {
    count: number;
    totalBytes: number;
    files: Array<{ name: string; bytes: number; sha256: string }>;
    relDir: string;
  };
};

/**
 * Remove a child session that was created but never got to run, so a spawn
 * that fails partway leaves nothing behind.
 *
 * Best-effort by design: the caller is already returning an error and the
 * session is unreachable either way, so a failure to clean up must not replace
 * the real reason with a cleanup error.
 */
async function deleteHalfMadeChildSession(childSessionKey: string): Promise<void> {
  try {
    await callGateway({
      method: "sessions.delete",
      params: {
        key: childSessionKey,
        internalDeleteKind: "ephemeral",
        emitLifecycleHooks: false,
      },
      timeoutMs: 10_000,
    });
  } catch {
    // Best-effort cleanup only.
  }
}

export function splitModelRef(ref?: string) {
  if (!ref) {
    return { provider: undefined, model: undefined };
  }
  const trimmed = ref.trim();
  if (!trimmed) {
    return { provider: undefined, model: undefined };
  }
  const [provider, model] = trimmed.split("/", 2);
  if (model) {
    return { provider, model };
  }
  return { provider: undefined, model: trimmed };
}

async function persistInitialChildSessionRuntimeModel(params: {
  cfg: ReturnType<typeof loadConfig>;
  childSessionKey: string;
  resolvedModel?: string;
}): Promise<string | undefined> {
  const { provider, model } = splitModelRef(params.resolvedModel);
  if (!model) {
    return undefined;
  }
  try {
    const target = resolveGatewaySessionStoreTarget({
      cfg: params.cfg,
      key: params.childSessionKey,
    });
    // Bounded, not whole-map (#735). MULTI-key, not single: it prunes the legacy
    // spellings as well as writing the canonical entry, and narrowing it to one
    // entry would quietly drop the prune. `target.storeKeys` is exactly the set
    // `pruneLegacyStoreKeys` can touch.
    await updateSessionStoreKeys({
      storePath: target.storePath,
      caller: "subagent:spawn",
      sessionKeys: [target.canonicalKey, ...target.storeKeys],
      mutate: (store) => {
        pruneLegacyStoreKeys({
          store,
          canonicalKey: target.canonicalKey,
          candidates: target.storeKeys,
        });
        store[target.canonicalKey] = mergeSessionEntry(store[target.canonicalKey], {
          model,
          ...(provider ? { modelProvider: provider } : {}),
        });
      },
    });
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : typeof err === "string" ? err : "error";
  }
}

function sanitizeMountPathHint(value?: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  // Prevent prompt injection via control/newline characters in system prompt hints.
  // eslint-disable-next-line no-control-regex
  if (/[\r\n\u0000-\u001F\u007F\u0085\u2028\u2029]/.test(trimmed)) {
    return undefined;
  }
  if (!/^[A-Za-z0-9._\-/:]+$/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

async function cleanupProvisionalSession(
  childSessionKey: string,
  options?: {
    emitLifecycleHooks?: boolean;
    deleteTranscript?: boolean;
  },
): Promise<void> {
  try {
    await callGateway({
      method: "sessions.delete",
      params: {
        key: childSessionKey,
        internalDeleteKind: "ephemeral",
        emitLifecycleHooks: options?.emitLifecycleHooks === true,
        deleteTranscript: options?.deleteTranscript === true,
      },
      timeoutMs: 10_000,
    });
  } catch {
    // Best-effort cleanup only.
  }
}

async function cleanupFailedSpawnBeforeAgentStart(params: {
  childSessionKey: string;
  attachmentAbsDir?: string;
  emitLifecycleHooks?: boolean;
  deleteTranscript?: boolean;
  cleanupProject?: boolean;
}): Promise<void> {
  if (params.attachmentAbsDir) {
    await removeAttachmentsDir(params.attachmentAbsDir);
  }
  await cleanupProvisionalSession(params.childSessionKey, {
    emitLifecycleHooks: params.emitLifecycleHooks,
    deleteTranscript: params.deleteTranscript,
  });
  if (params.cleanupProject) {
    try {
      deleteSessionProjectIds([params.childSessionKey]);
    } catch {
      // Best-effort cleanup so a rolled-back spawn leaves no orphaned session_projects row.
    }
  }
}

function resolveSpawnMode(params: { requestedMode?: SpawnSubagentMode; threadRequested: boolean }): SpawnSubagentMode {
  if (params.requestedMode === "run" || params.requestedMode === "session") {
    return params.requestedMode;
  }
  // Thread-bound spawns should default to persistent sessions.
  return params.threadRequested ? "session" : "run";
}

function summarizeError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  return "error";
}

async function ensureThreadBindingForSubagentSpawn(params: {
  hookRunner: ReturnType<typeof getGlobalHookRunner>;
  childSessionKey: string;
  agentId: string;
  label?: string;
  mode: SpawnSubagentMode;
  requesterSessionKey?: string;
  requester: {
    channel?: string;
    accountId?: string;
    to?: string;
    threadId?: string | number;
  };
}): Promise<{ status: "ok" } | { status: "error"; error: string }> {
  const hookRunner = params.hookRunner;
  if (!hookRunner?.hasHooks("subagent_spawning")) {
    return {
      status: "error",
      error: "thread=true is unavailable because no channel plugin registered subagent_spawning hooks.",
    };
  }

  try {
    const result = await hookRunner.runSubagentSpawning(
      {
        childSessionKey: params.childSessionKey,
        agentId: params.agentId,
        label: params.label,
        mode: params.mode,
        requester: params.requester,
        threadRequested: true,
      },
      {
        childSessionKey: params.childSessionKey,
        requesterSessionKey: params.requesterSessionKey,
      },
    );
    if (result?.status === "error") {
      const error = result.error.trim();
      return {
        status: "error",
        error: error || "Failed to prepare thread binding for this subagent session.",
      };
    }
    if (result?.status !== "ok" || !result.threadBindingReady) {
      return {
        status: "error",
        error:
          "Unable to create or bind a thread for this subagent session. Session mode is unavailable for this target.",
      };
    }
    return { status: "ok" };
  } catch (err) {
    return {
      status: "error",
      error: `Thread bind failed: ${summarizeError(err)}`,
    };
  }
}

/**
 * A helper's first task carries the spawning turn's origin and the scheduled
 * jobs it descends from; an origin its provenance already states is narrowed
 * by it, and jobs it already names are kept beside the turn's.
 */
function firstTaskProvenance(provenance: InputProvenance, spawning: TurnOrigin): InputProvenance {
  const { origin: stated, scheduledJobs: named, scheduledJobMakers: namedMakers, ...rest } = provenance;
  const statedJobs = { scheduledJobs: named, scheduledJobMakers: namedMakers };
  return {
    ...rest,
    ...turnProvenanceStamp(
      stated === undefined
        ? { ...spawning, ...mergeScheduledJobsCarriers(statedJobs, spawning) }
        : narrowStatedOrigin({ origin: stated, passedOn: true, ...statedJobs }, spawning),
    ),
  };
}

export async function spawnSubagentDirect(
  params: SpawnSubagentParams,
  ctx: SpawnSubagentContext,
): Promise<SpawnSubagentResult> {
  const task = params.task;
  const label = params.label?.trim() || "";
  // The chat's name and its one-line description, resolved once here rather
  // than in each caller: the tool, the `/subagents spawn` command and the
  // plugin RPC all land on this function, and all three should produce a
  // titled helper chat.
  const chatTitle = spawnChatTitle({ title: params.title, task });
  const chatDescription = spawnChatDescription(params.description);
  const requestedAgentId = params.agentId?.trim();

  // Reject malformed agentId before normalizeAgentId can mangle it.
  // Without this gate, error-message strings like "Agent not found: xyz" pass
  // through normalizeAgentId and become "agent-not-found--xyz", which later
  // creates ghost workspace directories and triggers cascading cron loops (#31311).
  if (requestedAgentId && !isValidAgentId(requestedAgentId)) {
    return {
      status: "error",
      error: `Invalid agentId "${requestedAgentId}". Agent IDs must match [a-z0-9][a-z0-9_-]{0,63}. Use oc_agents_list to discover valid targets.`,
    };
  }
  const modelOverride = params.model;
  const thinkingOverrideRaw = params.thinking;
  const requestThreadBinding = params.thread === true;
  const sandboxMode = params.sandbox === "require" ? "require" : "inherit";
  const spawnMode = resolveSpawnMode({
    requestedMode: params.mode,
    threadRequested: requestThreadBinding,
  });
  if (spawnMode === "session" && !requestThreadBinding) {
    return {
      status: "error",
      error: 'mode="session" requires thread=true so the subagent can stay bound to a thread.',
    };
  }
  const cleanup =
    spawnMode === "session"
      ? "keep"
      : params.cleanup === "keep" || params.cleanup === "delete"
        ? params.cleanup
        : "keep";
  const expectsCompletionMessage = params.expectsCompletionMessage !== false;
  const requesterOrigin = normalizeDeliveryContext({
    channel: ctx.agentChannel,
    accountId: ctx.agentAccountId,
    to: ctx.agentTo,
    threadId: ctx.agentThreadId,
  });
  const hookRunner = getGlobalHookRunner();
  const cfg = loadConfig();

  // When agent omits runTimeoutSeconds, use the config default.
  // Falls back to 0 (no timeout) if config key is also unset,
  // preserving current behavior for existing deployments.
  const cfgSubagentTimeout =
    typeof cfg?.agents?.defaults?.subagents?.runTimeoutSeconds === "number" &&
    Number.isFinite(cfg.agents.defaults.subagents.runTimeoutSeconds)
      ? Math.max(0, Math.floor(cfg.agents.defaults.subagents.runTimeoutSeconds))
      : 0;
  const runTimeoutSeconds =
    typeof params.runTimeoutSeconds === "number" && Number.isFinite(params.runTimeoutSeconds)
      ? Math.max(0, Math.floor(params.runTimeoutSeconds))
      : cfgSubagentTimeout;
  let modelApplied = false;
  let threadBindingReady = false;
  const { mainKey, alias } = resolveMainSessionAlias(cfg);
  const requesterSessionKey = ctx.agentSessionKey;
  const requesterInternalKey = requesterSessionKey
    ? resolveInternalSessionKey({
        key: requesterSessionKey,
        alias,
        mainKey,
      })
    : alias;
  const requesterEntry = loadSessionEntry(requesterInternalKey).entry;
  if (
    !isAuthorizedSessionAgent({
      cfg,
      sessionKey: requesterInternalKey,
      entry: requesterEntry,
    })
  ) {
    return {
      status: "forbidden",
      error: "The requesting agent is no longer registered and cannot spawn sessions.",
    };
  }
  const requesterDisplayKey = resolveDisplaySessionKey({
    key: requesterInternalKey,
    alias,
    mainKey,
  });
  // Where the spawning turn came from (`sessions/message-origin.ts`): the
  // origin its run holds, or the one its caller already holds. The helper is
  // started with it, and its first task and its announce back carry it.
  // A spawn made outside a known turn carries the requesting session's own
  // origin, as a runtime notice does.
  // An origin the caller states is narrowed by the one its run holds: it
  // may narrow it, never widen it.
  const spawningRunId = ctx.operatorDeviceTurn?.runId ?? ctx.compactionTurn?.runId ?? undefined;
  // A run the caller names must be a live run of the requesting session, as the runtime holds it: a run of another
  // session, or one no longer held, is refused, so no caller borrows another chat's turn (T-inside-rule, item 7).
  if (spawningRunId?.trim() && !isHeldRunOfSession(spawningRunId, requesterInternalKey)) {
    log.info(`evt=spawn-foreign-run-refused caller=${requesterInternalKey}`);
    return {
      status: "forbidden",
      error: "The run this spawn names is not a running turn of the requesting session. Nothing was started.",
    };
  }
  const spawningAnswerTarget = readRunAnswerTarget(ctx.runAnswer, requesterInternalKey);
  const heldSpawningOrigin: TurnOrigin = spawningRunId
    ? readRunTurnOrigin(spawningRunId)
    : noticeTurnForSession(requesterInternalKey);
  const statedSpawningOrigin = ctx.operatorDeviceTurn?.origin;
  const spawningTurnOrigin: TurnOrigin = !statedSpawningOrigin
    ? heldSpawningOrigin
    : spawningRunId
      ? narrowStatedOrigin(statedSpawningOrigin, heldSpawningOrigin)
      : statedSpawningOrigin;
  // What the child costs is decided only by a turn from inside this
  // installation, by the `compaction` tool's rule; refused before anything
  // exists.
  if (params.compaction) {
    const refusal = compactionSettingsTurnRefusal(ctx.compactionTurn);
    if (refusal) {
      log.info(`evt=compaction-settings-refused caller=${requesterInternalKey} reason=${refusal.reason} via=spawn`);
      return { status: "forbidden", error: refusal.message };
    }
  }

  const callerDepth = getSubagentDepthFromSessionStore(requesterInternalKey, {
    cfg,
  });
  const maxSpawnDepth = cfg.agents?.defaults?.subagents?.maxSpawnDepth ?? DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH;
  if (callerDepth >= maxSpawnDepth) {
    return {
      status: "forbidden",
      error: `sessions_spawn is not allowed at this depth (current depth: ${callerDepth}, max: ${maxSpawnDepth})`,
    };
  }

  const maxChildren = cfg.agents?.defaults?.subagents?.maxChildrenPerAgent ?? DEFAULT_SUBAGENT_MAX_CHILDREN_PER_AGENT;
  const activeChildren = countActiveRunsForSession(requesterInternalKey);
  if (activeChildren >= maxChildren) {
    return {
      status: "forbidden",
      error: `sessions_spawn has reached max active children for this session (${activeChildren}/${maxChildren})`,
    };
  }

  // Load-governor admission (#138 Phase 3), checked here in the validation
  // phase so the tool path gets a clean typed refusal before any session
  // mutation. The runtime `agent` handler holds the authoritative gate (seam
  // and loopback spawns bypass this function entirely) and does the dark-mode
  // observation for this path — checking here too would double-count, so this
  // belt only runs when the governor is actually enforcing.
  if (getResourceGovernorStatus().mode === "enforce") {
    const governorAdmission = checkGovernor("subagent-spawn", {
      requesterSessionKey: requesterInternalKey,
    });
    if (!governorAdmission.allow) {
      return {
        status: "forbidden",
        error: governorAdmission.reason ?? "new spawns are paused by the load governor",
      };
    }
  }

  const requesterAgentId = normalizeAgentId(
    ctx.requesterAgentIdOverride ?? parseAgentSessionKey(requesterInternalKey)?.agentId,
  );
  const targetAgentId = requestedAgentId ? normalizeAgentId(requestedAgentId) : requesterAgentId;
  if (isEngramAgentId(targetAgentId)) {
    return {
      status: "forbidden",
      error: "Engram runs are owned by the gateway sleep coordinator.",
    };
  }
  if (targetAgentId !== requesterAgentId) {
    // Mirror the inheritance pattern used by maxSpawnDepth (line ~377) and
    // maxChildrenPerAgent (line ~385) above: per-agent value wins, otherwise
    // fall through to cfg.agents.defaults.subagents.allowAgents. Without
    // this, an agent with no own `subagents` block falls through to `[]`
    // and every sessions_spawn returns `allowed: none` even when defaults
    // declare `allowAgents: ["*"]`.
    const allowAgents =
      resolveAgentConfig(cfg, requesterAgentId)?.subagents?.allowAgents ??
      cfg.agents?.defaults?.subagents?.allowAgents ??
      [];
    const allowAny = allowAgents.some((value) => value.trim() === "*");
    const normalizedTargetId = targetAgentId.toLowerCase();
    const allowSet = new Set(
      allowAgents
        .filter((value) => value.trim() && value.trim() !== "*")
        .map((value) => normalizeAgentId(value).toLowerCase()),
    );
    if (!allowAny && !allowSet.has(normalizedTargetId)) {
      const allowedText = allowSet.size > 0 ? Array.from(allowSet).join(", ") : "none";
      return {
        status: "forbidden",
        error: `agentId is not allowed for sessions_spawn (allowed: ${allowedText})`,
      };
    }
    if (!isRegisteredAgentId(cfg, targetAgentId)) {
      return {
        status: "error",
        error: `Unknown agentId "${targetAgentId}". Use oc_agents_list to discover valid targets.`,
      };
    }
    const scope = (ctx.resolveAgentProjectScope ?? resolveAgentProjectScope)({
      cfg,
      requesterSessionKey: requesterInternalKey,
      requesterAgentId,
    });
    if (!scope.agentIds.has(targetAgentId)) {
      return {
        status: "forbidden",
        error: `Agent "${targetAgentId}" is not available in this Project. Use oc_agents_list to discover valid targets.`,
      };
    }
  }
  // A runtime caller may name a deterministic session key (e.g.
  // job-<id>-<runId>), but the key never selects a different principal or
  // runtime kind than the target that passed registration/Project admission,
  // and never names a session that already exists.
  const requestedChildSessionKey = params.sessionKey?.trim();
  if (requestedChildSessionKey) {
    const parsed = parseAgentSessionKey(requestedChildSessionKey);
    const requiredPrefix = `agent:${targetAgentId}:subagent:`;
    const normalizedKey = requestedChildSessionKey.toLowerCase();
    if (
      parsed?.agentId !== targetAgentId ||
      !normalizedKey.startsWith(requiredPrefix) ||
      normalizedKey.length === requiredPrefix.length
    ) {
      return {
        status: "error",
        error: `sessionKey must be a canonical subagent key for agent "${targetAgentId}".`,
      };
    }
    // Refused before anything is sent, so a row already under the key is
    // never patched and never reaches a cleanup. The first patch's create-only
    // check covers a row made between here and there.
    if (loadSessionEntry(requestedChildSessionKey).entry) {
      return {
        status: "error",
        error: `session already exists: ${requestedChildSessionKey}. A spawn makes a new session; name a key that has none.`,
      };
    }
  }
  const childSessionKey = requestedChildSessionKey ?? `agent:${targetAgentId}:subagent:${crypto.randomUUID()}`;
  const requesterRuntime = resolveSandboxRuntimeStatus({
    cfg,
    sessionKey: requesterInternalKey,
  });
  const childRuntime = resolveSandboxRuntimeStatus({
    cfg,
    sessionKey: childSessionKey,
  });
  if (!childRuntime.sandboxed && (requesterRuntime.sandboxed || sandboxMode === "require")) {
    if (requesterRuntime.sandboxed) {
      return {
        status: "forbidden",
        error:
          "Sandboxed sessions cannot spawn unsandboxed subagents. Set a sandboxed target agent or use the same agent runtime.",
      };
    }
    return {
      status: "forbidden",
      error:
        'sessions_spawn sandbox="require" needs a sandboxed target runtime. Pick a sandboxed agentId or use sandbox="inherit".',
    };
  }
  const childDepth = callerDepth + 1;
  const spawnedByKey = requesterInternalKey;
  const childCapabilities = resolveSubagentCapabilities({
    depth: childDepth,
    maxSpawnDepth,
  });
  // Capability-routed workers (e.g. coding/research): declare a routing SCOPE
  // on the run instead of pinning a model. The model router's built-in
  // capability fallback — or an operator's own scope rule, which OUTRANKS it —
  // then resolves a catalogue-graded, agentic model for that role at run time.
  // No model id is persisted (see resolvedModel below), so the route follows
  // the catalogue and operator rules stay authoritative. The canonical
  // `:subagent:` key is kept (spawn lineage needs it); the scope, not the key,
  // carries the capability. `agentic`/unknown roles are dropped; fail-open, so
  // a routing hint can never block a spawn.
  const requestedRouteRole = params.routeRole?.trim().toLowerCase();
  // Route by a SPECIALISATION role. `agentic` is excluded: it is the generalist
  // master grade nearly every model carries, so it would expand to the whole
  // catalogue rather than a meaningful route.
  const routingScope =
    requestedRouteRole && requestedRouteRole !== "agentic" && isKnownRole(requestedRouteRole)
      ? requestedRouteRole
      : undefined;
  const targetAgentConfig = resolveAgentConfig(cfg, targetAgentId);
  // Which model and effort this child runs on: one resolver
  // (`session-model-authority.ts`), which also holds the reason the bottom
  // tier is an ABSENCE. A child with no pin resolves its chain from the Model
  // Router at run time with the context it holds by then -- agent, taskKind
  // derived from its session key, and the capability scope stored just below.
  // There is no session pin to consult: the child session does not exist yet.
  //
  // On Auto the child's first turn chooses both (agents/auto-model), so
  // nothing is resolved here: the configured `subagents.model` and
  // `subagents.thinking` stand aside, and naming either is refused.
  const startOnAuto = params.autoModel === true;
  if (startOnAuto && (modelOverride?.trim() || thinkingOverrideRaw?.trim())) {
    return {
      status: "error",
      error: "autoModel chooses the model and the effort: name neither beside it.",
    };
  }
  const spawnChoice = resolveSessionModelChoice(
    startOnAuto
      ? { cfg, agentId: targetAgentId, roleDefault: null, roleDefaultEffort: null }
      : {
          cfg,
          agentId: targetAgentId,
          spawn: {
            model: typeof modelOverride === "string" ? modelOverride : undefined,
            effort: thinkingOverrideRaw,
          },
          roleDefaultEffort:
            readStringParam(targetAgentConfig?.subagents ?? {}, "thinking") ??
            readStringParam(cfg.agents?.defaults?.subagents ?? {}, "thinking"),
        },
  );
  const resolvedModel = spawnChoice.model;

  // A level nobody can read is a refusal, not a silent drop to the ladder: the
  // caller meant to change one. The hint is model-aware, so it says what THIS
  // child's model accepts rather than the whole vocabulary.
  const thinkingCandidateRaw = startOnAuto
    ? undefined
    : thinkingOverrideRaw ||
      readStringParam(targetAgentConfig?.subagents ?? {}, "thinking") ||
      readStringParam(cfg.agents?.defaults?.subagents ?? {}, "thinking");
  if (thinkingCandidateRaw && !spawnChoice.effort) {
    const { provider, model } = splitModelRef(resolvedModel);
    const hint = formatThinkingLevels(provider, model);
    return {
      status: "error",
      error: `Invalid thinking level "${thinkingCandidateRaw}". Use one of: ${hint}.`,
    };
  }
  const thinkingOverride = spawnChoice.effort;

  const patchChildSessionAsOperator = async (patch: {
    model?: string;
    thinkingLevel?: string | null;
    accountPinSource?: "spawn";
  }): Promise<{ error: string; sessionExists: boolean; modelNotInPool?: true } | undefined> => {
    try {
      const applied = await applyOperatorSessionPatch({
        key: childSessionKey,
        patch,
        cfg,
      });
      if (!applied.ok) {
        const message = applied.error.message;
        return {
          error:
            typeof patch.model === "string" && /^(invalid model|model not allowed)/.test(message)
              ? modelRefusalFromResolverError(message, patch.model).message
              : message,
          sessionExists: false,
        };
      }
      const refused = applied.modelRefused;
      if (refused) {
        return {
          error: refused.message ?? `The gateway refused the model ${refused.candidate ?? ""}`.trim(),
          sessionExists: false,
          ...(refused.kind === "MODEL_NOT_IN_POOL" ? { modelNotInPool: true as const } : {}),
        };
      }
      return undefined;
    } catch (err) {
      const message = err instanceof Error ? err.message : typeof err === "string" ? err : "error";
      return {
        error:
          typeof patch.model === "string" && /^(invalid model|model not allowed)/.test(message)
            ? modelRefusalFromResolverError(message, patch.model).message
            : message,
        sessionExists: false,
      };
    }
  };

  // `sessionExists` marks the create-only refusal: the key already had a
  // row, so it is not this call's to clean up.
  const patchChildSession = async (
    patch: Record<string, unknown>,
  ): Promise<{ error: string; sessionExists: boolean; modelNotInPool?: true } | undefined> => {
    try {
      const payload = await callGateway<
        { modelRefused?: { kind?: string; message?: string; candidate?: string } } | undefined
      >({
        method: "sessions.patch",
        params: { key: childSessionKey, ...patch },
        timeoutMs: 10_000,
      });
      // A refused pin rides the RESULT rather than throwing (#488 and the
      // agent-catalogue arm beside it), so a spawn that only watched for an
      // exception would report a started child running on a model nobody
      // picked. Treat it as a spawn error, which unwinds the child the same
      // way a thrown patch does.
      const refused = payload?.modelRefused;
      if (refused) {
        return {
          error: refused.message ?? `The gateway refused the model ${refused.candidate ?? ""}`.trim(),
          sessionExists: false,
          ...(refused.kind === "MODEL_NOT_IN_POOL" ? { modelNotInPool: true as const } : {}),
        };
      }
      return undefined;
    } catch (err) {
      const message = err instanceof Error ? err.message : typeof err === "string" ? err : "error";
      // `sessions.patch` refuses an unresolvable model with its own wording;
      // say it the way every other surface says it.
      return {
        error:
          typeof patch.model === "string" && /^(invalid model|model not allowed)/.test(message)
            ? modelRefusalFromResolverError(message, patch.model).message
            : message,
        sessionExists: isSessionExistsRefusal(err),
      };
    }
  };

  // A parent whose inherited pool can't be confirmed (its own starting chat
  // couldn't be read) passes on no pool: the start is refused, never moved.
  const poolRow = starterPoolRow({ sessionKey: requesterInternalKey, row: requesterEntry });
  if (
    childStartBlockedByUnconfirmedPool(
      poolRow,
      (() => {
        try {
          return getSessionProjectId(requesterInternalKey)?.trim();
        } catch {
          return undefined;
        }
      })(),
    )
  ) {
    return {
      status: "error",
      error:
        "The pool of the chat starting this one can't be confirmed right now (its starting chat couldn't be read), so nothing was started. Try again.",
    };
  }
  const requesterProjectId = (() => {
    try {
      return getSessionProjectId(requesterInternalKey)?.trim();
    } catch {
      return undefined;
    }
  })();
  const inheritedPoolId = resolveInheritedPoolIdToStore({
    parentSessionPoolId: poolRow?.poolId,
    parentSessionPoolAssignedBy: poolRow?.poolAssignedBy,
    parentSessionPoolInheritedFromOperator: rowPoolInheritedFromOperator(poolRow) ? (true as const) : undefined,
    parentSessionPoolCoversChildren: poolRow?.poolCoversChildren,
    parentAgentId: requesterAgentId,
    parentProjectId: requesterProjectId,
    // The child is filed in its requester's project below.
    childProjectId: requesterProjectId,
    childAgentId: targetAgentId,
  });
  const initialChildSessionPatch: Record<string, unknown> = {
    // This patch makes the child's row, and only a row that does not exist
    // yet: a key that already has one is refused under the store lock, before
    // anything is written. Every cleanup below deletes a row this call made.
    failIfExists: true,
    spawnDepth: childDepth,
    // Rides the patch that creates the row, so a description never needs a
    // round trip of its own and is unwound with the row if the patch fails.
    ...(chatDescription ? { description: chatDescription } : {}),
    subagentRole: childCapabilities.role === "main" ? null : childCapabilities.role,
    subagentControlScope: childCapabilities.controlScope,
    ...(routingScope ? { subagentRoutingScope: routingScope } : {}),
    // The start flag, written by the one handler that refuses it when no
    // decision model can answer; a refusal unwinds the half-made child below.
    ...(startOnAuto ? { autoModel: true } : {}),
  };

  const initialPatchError = await patchChildSession(initialChildSessionPatch);
  if (initialPatchError) {
    // Take the half-made row with us, exactly as the persist branch below
    // does: a refused pin is applied without its model, which left a row
    // carrying the spawn-depth, role and control-scope fields and nothing
    // else, one per refusal for ever (probe int-11, 2026-09-09).
    //
    // Never when the key already had a row: that row is another session's,
    // and deleting it would stop that session's run and remove it.
    if (!initialPatchError.sessionExists) {
      await deleteHalfMadeChildSession(childSessionKey);
    }
    return {
      status: "error",
      error: initialPatchError.error,
      childSessionKey,
    };
  }

  // Its compaction settings, by the one writer and as the agent's
  // (session-compaction-strategies, task 5.3). Patched before lineage so an
  // explicit opt-out is already on the row when `spawnedBy` evaluates the arc
  // idle-compaction default; refused, the half-made child goes.
  if (params.compaction) {
    const compactionPatchError = await patchChildSession({ compaction: params.compaction, initiatedBy: "agent" });
    if (compactionPatchError) {
      await deleteHalfMadeChildSession(childSessionKey);
      return {
        status: "error",
        error: compactionPatchError.error,
        childSessionKey,
      };
    }
  }

  const toolSpawnMetadata = mapToolContextToSpawnedRunMetadata({
    agentGroupId: ctx.agentGroupId,
    agentGroupChannel: ctx.agentGroupChannel,
    agentGroupSpace: ctx.agentGroupSpace,
    workspaceDir: ctx.workspaceDir,
  });
  const spawnedMetadata = normalizeSpawnedRunMetadata({
    spawnedBy: spawnedByKey,
    ...toolSpawnMetadata,
    workspaceDir: resolveSpawnedWorkspaceInheritance({
      config: cfg,
      targetAgentId,
      // For cross-agent spawns, ignore the caller's inherited workspace;
      // let targetAgentId resolve the correct workspace instead.
      explicitWorkspaceDir: targetAgentId !== requesterAgentId ? undefined : toolSpawnMetadata.workspaceDir,
    }),
  });
  // A child conversation is born in its requester's authoritative Project.
  // Persist that before the lineage + inherited-pool patch and before the
  // model pin so the gateway pool guard, the cooldown availability check, and
  // the child's first tool call all see the child's real Project and inherited
  // pool (#186). Rolled back below if spawn setup fails.
  let projectInherited = false;
  try {
    inheritSessionProjectId(requesterInternalKey, childSessionKey);
    projectInherited = true;
  } catch (err) {
    await cleanupFailedSpawnBeforeAgentStart({
      childSessionKey,
      deleteTranscript: true,
    });
    return {
      status: "error",
      error: `Failed to inherit Project scope: ${summarizeError(err)}`,
      childSessionKey,
    };
  }

  const spawnLineagePatchError = await patchChildSession({
    spawnedBy: spawnedByKey,
    ...(inheritedPoolId
      ? { poolId: inheritedPoolId, poolAssignedBy: "inherited" as const, initiatedBy: "agent" as const }
      : {}),
    // Where the turn that starts it came from, for good: every later turn of
    // the helper is judged by it when it is outside.
    messageOrigin: originToRecord(spawningTurnOrigin),
    // And the scheduled jobs it descends from, for good: every later turn of the helper carries them (G1).
    ...scheduledJobsStamp(spawningTurnOrigin),
    // Its root is left to the patch's one derivation (`stampEntryLineage`), from the spawner's own stored root: a
    // preset from `resolveRootSessionKey` took a spawner whose key is no helper's (a harness chat in an arc) as its
    // own root (A-1125-13, 25 Nov 2026).
    ...(spawnedMetadata.workspaceDir ? { spawnedWorkspaceDir: spawnedMetadata.workspaceDir } : {}),
  });
  if (spawnLineagePatchError) {
    await cleanupFailedSpawnBeforeAgentStart({
      childSessionKey,
      deleteTranscript: true,
      cleanupProject: projectInherited,
    });
    return {
      status: "error",
      error: spawnLineagePatchError.error,
      childSessionKey,
    };
  }

  // A CONFIGURED default this child's account pool can't run never stops the start: nobody picked it for this child, so
  // the child runs on its route, as it did when the pin was written and then passed over on every turn.
  let childModel = resolvedModel;
  if (resolvedModel || thinkingOverride !== undefined) {
    const modelPatch: {
      model?: string;
      thinkingLevel?: string | null;
      initiatedBy?: "agent";
      accountPinSource?: "spawn";
    } = {};
    if (resolvedModel) {
      modelPatch.model = resolvedModel;
      // Say WHO chose, because the one pin writer decides how strict to be from
      // exactly this. `gateway/sessions-patch.ts` refuses a model the catalogue
      // does not carry only for an agent's pin: an operator keeps the latitude to
      // pin ahead of a stale catalogue, and narrowing that is not this work. A
      // model that came from the SPAWN CALL was named by the spawning agent, so
      // it is an agent's pin and is checked as one; `role-default` came from
      // `subagents.model` in the operator's own config and is not.
      //
      // Patched AFTER lineage + inherited pool so pool-scoped availability and
      // cooldown checks evaluate against the pool this child will actually run in.
      if (spawnChoice.source === "spawn" && ctx.modelNamedByOperator !== true) {
        modelPatch.initiatedBy = "agent";
      }
      // An account the model names was inherited from this spawn, not picked in the child: the row stores it as a
      // user pin labeled as the spawn's (`config/sessions/account-pin-source.ts`).
      if (splitTrailingAuthProfile(resolvedModel).profile) {
        modelPatch.accountPinSource = "spawn";
      }
    }
    if (thinkingOverride !== undefined) {
      modelPatch.thinkingLevel = thinkingOverride === "off" ? null : thinkingOverride;
    }
    const modelPatchError =
      resolvedModel && modelPatch.initiatedBy === undefined
        ? await patchChildSessionAsOperator({
            model: modelPatch.model,
            ...(modelPatch.thinkingLevel !== undefined ? { thinkingLevel: modelPatch.thinkingLevel } : {}),
            ...(modelPatch.accountPinSource ? { accountPinSource: modelPatch.accountPinSource } : {}),
          })
        : await patchChildSession(modelPatch);
    if (modelPatchError?.modelNotInPool && spawnChoice.source !== "spawn") {
      childModel = undefined;
    } else if (modelPatchError) {
      await cleanupFailedSpawnBeforeAgentStart({
        childSessionKey,
        deleteTranscript: true,
        cleanupProject: projectInherited,
      });
      return {
        status: "error",
        error: modelPatchError.error,
        childSessionKey,
      };
    }
  }
  if (childModel) {
    const runtimeModelPersistError = await persistInitialChildSessionRuntimeModel({
      cfg,
      childSessionKey,
      resolvedModel: childModel,
    });
    if (runtimeModelPersistError) {
      await cleanupFailedSpawnBeforeAgentStart({
        childSessionKey,
        deleteTranscript: true,
        cleanupProject: projectInherited,
      });
      return {
        status: "error",
        error: runtimeModelPersistError,
        childSessionKey,
      };
    }
    modelApplied = true;
  }
  if (requestThreadBinding) {
    const bindResult = await ensureThreadBindingForSubagentSpawn({
      hookRunner,
      childSessionKey,
      agentId: targetAgentId,
      label: label || undefined,
      mode: spawnMode,
      requesterSessionKey: requesterInternalKey,
      requester: {
        channel: requesterOrigin?.channel,
        accountId: requesterOrigin?.accountId,
        to: requesterOrigin?.to,
        threadId: requesterOrigin?.threadId,
      },
    });
    if (bindResult.status === "error") {
      await cleanupFailedSpawnBeforeAgentStart({
        childSessionKey,
        emitLifecycleHooks: false,
        deleteTranscript: false,
        cleanupProject: projectInherited,
      });
      return {
        status: "error",
        error: bindResult.error,
        childSessionKey,
      };
    }
    threadBindingReady = true;
  }
  const mountPathHint = sanitizeMountPathHint(params.attachMountPath);

  let childSystemPrompt = buildSubagentSystemPrompt({
    requesterSessionKey,
    requesterOrigin,
    childSessionKey,
    label: label || undefined,
    task,
    acpEnabled: cfg.acp?.enabled !== false && !childRuntime.sandboxed,
    childDepth,
    maxSpawnDepth,
    teamChat: params.teamChat?.record,
  });

  let retainOnSessionKeep = false;
  let attachmentsReceipt:
    | {
        count: number;
        totalBytes: number;
        files: SubagentAttachmentReceiptFile[];
        relDir: string;
      }
    | undefined;
  let attachmentAbsDir: string | undefined;
  let attachmentRootDir: string | undefined;
  const materializedAttachments = await materializeSubagentAttachments({
    config: cfg,
    targetAgentId,
    attachments: params.attachments,
    mountPathHint,
  });
  if (materializedAttachments && materializedAttachments.status !== "ok") {
    await cleanupFailedSpawnBeforeAgentStart({
      childSessionKey,
      emitLifecycleHooks: threadBindingReady,
      deleteTranscript: true,
      cleanupProject: projectInherited,
    });
    return {
      status: materializedAttachments.status,
      error: materializedAttachments.error,
    };
  }
  if (materializedAttachments?.status === "ok") {
    retainOnSessionKeep = materializedAttachments.retainOnSessionKeep;
    attachmentsReceipt = materializedAttachments.receipt;
    attachmentAbsDir = materializedAttachments.absDir;
    attachmentRootDir = materializedAttachments.rootDir;
    childSystemPrompt = `${childSystemPrompt}\n\n${materializedAttachments.systemPromptSuffix}`;
  }

  const childTaskMessage = [
    params.teamChat
      ? `[Team Chat Message]: ${task}`
      : `[Subagent Context] You are running as a subagent (depth ${childDepth}/${maxSpawnDepth}). Results auto-announce to your requester; do not busy-poll for status.`,
    !params.teamChat && spawnMode === "session"
      ? "[Subagent Context] This subagent session is persistent and remains available for thread follow-up messages."
      : undefined,
    params.teamChat ? undefined : `[Subagent Task]: ${task}`,
  ]
    .filter((line): line is string => Boolean(line))
    .join("\n\n");

  // The operator's owner flag, when the turn spawning it is the operator's own (`helper-owner-authority.ts`): only a
  // run this session holds says so, never an origin a caller stated without one. Before its first turn, so that turn
  // registers the owner-only tools. A failed write leaves the helper without it, never the spawn undone.
  try {
    const carried = await stampHelperOwnerAuthority({
      helperSessionKey: childSessionKey,
      starter: {
        senderIsOwner: ctx.compactionTurn?.senderIsOwner,
        ownerAuthoritySource: ctx.compactionTurn?.ownerAuthoritySource,
        origin: spawningRunId ? spawningTurnOrigin : undefined,
      },
    });
    if (carried) {
      log.info(`evt=helper-owner-authority-carried session=${childSessionKey} from=${requesterInternalKey}`);
    }
  } catch (err) {
    log.warn(`subagent spawn: owner flag not carried to ${childSessionKey}: ${summarizeError(err)}`);
  }

  // The chat's name, written once the row exists (the title authority answers
  // "session not found" before that) and best effort: a chat whose title did
  // not land is a chat with a worse name, not a spawn to unwind.
  await writeSpawnChatTitle({
    sessionKey: childSessionKey,
    title: chatTitle,
    callGateway,
    onError: (message) => log.warn(`subagent spawn: title not written for ${childSessionKey}: ${message}`),
  });

  // Record this child on the spawner's own session record (forward index), so a
  // session's spawned children can be read in one place -- by the UI tree and
  // by the agent -- without scanning its transcript. Atomic append under the
  // store lock; the subagent registry is the backstop, so a failure here is
  // non-fatal to the spawn.
  try {
    await callGateway({
      method: "sessions.patch",
      params: { key: spawnedByKey, appendChildSessionKey: childSessionKey },
      timeoutMs: 10_000,
    });
  } catch {
    // non-fatal: registry + the child-side spawnedBy still record the link
  }

  const childIdem = crypto.randomUUID();
  let childRunId: string = childIdem;
  try {
    const { spawnedBy: _spawnedBy, workspaceDir: _workspaceDir, ...publicSpawnedMetadata } = spawnedMetadata;
    const response = await callGateway<{ runId: string }>({
      method: "agent",
      params: {
        message: childTaskMessage,
        sessionKey: childSessionKey,
        channel: requesterOrigin?.channel,
        to: requesterOrigin?.to ?? undefined,
        accountId: requesterOrigin?.accountId ?? undefined,
        threadId: requesterOrigin?.threadId != null ? String(requesterOrigin.threadId) : undefined,
        idempotencyKey: childIdem,
        deliver: false,
        lane: AGENT_LANE_SUBAGENT,
        extraSystemPrompt: childSystemPrompt,
        thinking: thinkingOverride,
        timeout: runTimeoutSeconds,
        label: label || undefined,
        // Capability scope (coding/research): the run resolves its model via the
        // router's scope-aware route at run time. Visible to the UI routing
        // scenarios; below operator rules.
        ...(routingScope && { routingScope }),
        // A helper's first task comes from the session that started it. A
        // caller that names nothing (the native tool, the `/subagents spawn`
        // command, a plugin) used to leave it undeclared, and the helper's
        // chat was then recorded as one a person had written in.
        // It carries the spawning turn's origin.
        // An origin the caller's provenance states is narrowed by it, never widened.
        inputProvenance: firstTaskProvenance(
          params.inputProvenance ?? runtimeNoticeInputProvenance(SUBAGENT_SPAWN_SOURCE_TOOL, requesterInternalKey),
          spawningTurnOrigin,
        ),
        teamChat: params.teamChat,
        ...publicSpawnedMetadata,
      },
      timeoutMs: 10_000,
    });
    if (typeof response?.runId === "string" && response.runId) {
      childRunId = response.runId;
    }
  } catch (err) {
    if (attachmentAbsDir) {
      await removeAttachmentsDir(attachmentAbsDir);
    }
    if (threadBindingReady) {
      const hasEndedHook = hookRunner?.hasHooks("subagent_ended") === true;
      let endedHookEmitted = false;
      if (hasEndedHook) {
        try {
          await hookRunner?.runSubagentEnded(
            {
              targetSessionKey: childSessionKey,
              targetKind: "subagent",
              reason: "spawn-failed",
              sendFarewell: true,
              accountId: requesterOrigin?.accountId,
              runId: childRunId,
              outcome: "error",
              error: "Session failed to start",
            },
            {
              runId: childRunId,
              childSessionKey,
              requesterSessionKey: requesterInternalKey,
            },
          );
          endedHookEmitted = true;
        } catch {
          // Spawn should still return an actionable error even if cleanup hooks fail.
        }
      }
      // Always delete the provisional child session after a failed spawn attempt.
      // If we already emitted subagent_ended above, suppress a duplicate lifecycle hook.
      try {
        await callGateway({
          method: "sessions.delete",
          params: {
            key: childSessionKey,
            internalDeleteKind: "ephemeral",
            deleteTranscript: true,
            emitLifecycleHooks: !endedHookEmitted,
          },
          timeoutMs: 10_000,
        });
      } catch {
        // Best-effort only.
      }
    }
    const messageText = summarizeError(err);
    return {
      status: "error",
      error: messageText,
      childSessionKey,
      runId: childRunId,
    };
  }

  try {
    registerSubagentRun({
      runId: childRunId,
      childSessionKey,
      controllerSessionKey: requesterInternalKey,
      requesterSessionKey: requesterInternalKey,
      requesterOrigin,
      answerTarget: spawningAnswerTarget,
      requesterDisplayKey,
      task,
      cleanup,
      label: label || undefined,
      model: childModel,
      workspaceDir: spawnedMetadata.workspaceDir,
      runTimeoutSeconds,
      expectsCompletionMessage,
      suppressCompletionAnnounce: params.suppressCompletionAnnounce,
      spawnMode,
      attachmentsDir: attachmentAbsDir,
      attachmentsRootDir: attachmentRootDir,
      retainAttachmentsOnKeep: retainOnSessionKeep,
    });
  } catch (err) {
    if (attachmentAbsDir) {
      await removeAttachmentsDir(attachmentAbsDir);
    }
    try {
      await callGateway({
        method: "sessions.delete",
        params: {
          key: childSessionKey,
          internalDeleteKind: "ephemeral",
          deleteTranscript: true,
          emitLifecycleHooks: false,
        },
        timeoutMs: 10_000,
      });
    } catch {
      // Best-effort cleanup only.
    }
    return {
      status: "error",
      error: `Failed to register subagent run: ${summarizeError(err)}`,
      childSessionKey,
      runId: childRunId,
    };
  }

  if (hookRunner?.hasHooks("subagent_spawned")) {
    try {
      await hookRunner.runSubagentSpawned(
        {
          runId: childRunId,
          childSessionKey,
          agentId: targetAgentId,
          label: label || undefined,
          requester: {
            channel: requesterOrigin?.channel,
            accountId: requesterOrigin?.accountId,
            to: requesterOrigin?.to,
            threadId: requesterOrigin?.threadId,
          },
          threadRequested: requestThreadBinding,
          mode: spawnMode,
        },
        {
          runId: childRunId,
          childSessionKey,
          requesterSessionKey: requesterInternalKey,
        },
      );
    } catch {
      // Spawn should still return accepted if spawn lifecycle hooks fail.
    }
  }

  // Emit lifecycle event so the runtime can broadcast sessions.changed to SSE subscribers.
  emitSessionLifecycleEvent({
    sessionKey: childSessionKey,
    reason: "create",
    parentSessionKey: requesterInternalKey,
    label: label || undefined,
  });

  // Check if we're in a cron isolated session - don't add "do not poll" note
  // because cron sessions end immediately after the agent produces a response,
  // so the agent needs to wait for subagent results to keep the turn alive.
  const isCronSession = isCronSessionKey(ctx.agentSessionKey);
  let note =
    spawnMode === "session"
      ? SUBAGENT_SPAWN_SESSION_ACCEPTED_NOTE
      : isCronSession
        ? undefined
        : SUBAGENT_SPAWN_ACCEPTED_NOTE;
  // Turn queue expectation-setting (#223): the spawn is accepted and the
  // child will run automatically when a slot frees — nothing is dropped, no
  // retry is needed — but the requester should expect a delayed announce and
  // can watch its position via resource_status or subagents list.
  const queueNote = describeTurnQueueBacklogForSpawn();
  if (queueNote) {
    note = note ? `${queueNote} ${note}` : queueNote;
  }

  return {
    status: "accepted",
    childSessionKey,
    runId: childRunId,
    mode: spawnMode,
    note,
    modelApplied: resolvedModel ? modelApplied : undefined,
    attachments: attachmentsReceipt,
  };
}
