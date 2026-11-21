import crypto from "node:crypto";
import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import { chooseSessionHarnessModel } from "../acp/control-plane/manager.runtime-controls.js";
import { validateRuntimeCwdInput } from "../acp/control-plane/runtime-options.js";
import { cleanupFailedAcpSpawn, type AcpSpawnRuntimeCloseHandle } from "../acp/control-plane/spawn.js";
import { isAcpEnabledByPolicy, resolveAcpAgentPolicyError } from "../acp/policy.js";
import { resolveAcpSessionCwd, resolveAcpThreadSessionDetailLines } from "../acp/runtime/session-identifiers.js";
import type { AcpRuntimeSessionMode } from "../acp/runtime/types.js";
import { DEFAULT_SENTRY_EVERY } from "../auto-reply/sentry.js";
import { resolveThreadBindingIntroText, resolveThreadBindingThreadName } from "../channels/thread-bindings-messages.js";
import {
  formatThreadBindingDisabledError,
  formatThreadBindingSpawnDisabledError,
  resolveThreadBindingIdleTimeoutMsForChannel,
  resolveThreadBindingMaxAgeMsForChannel,
  resolveThreadBindingSpawnPolicy,
} from "../channels/thread-bindings-policy.js";
import { parseDurationMs } from "../cli/parse-duration.js";
import { loadConfig } from "../config/config.js";
import type { PlayerOneConfig } from "../config/config.js";
import { getSessionEntry, resolveStorePath, SessionStore, type SessionEntry } from "../config/sessions.js";
import { ensureSessionTranscriptHeader, resolveSessionTranscriptFile } from "../config/sessions/transcript.js";
import { callGateway } from "../gateway/call.js";
import { loadSessionEntry } from "../gateway/session-utils.js";
import { resolveConversationIdFromTargets } from "../infra/outbound/conversation-id.js";
import {
  getSessionBindingService,
  isSessionBindingError,
  type SessionBindingRecord,
} from "../infra/outbound/session-binding-service.js";
import { checkGovernor } from "../infra/resource-governor.js";
import { areSentryEnabled } from "../infra/sentry-wake.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { inheritSessionProjectId } from "../projects/store.js";
import { isSubagentSessionKey, normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { runtimeNoticeInputProvenance, stampInputProvenanceOrigin } from "../sessions/input-provenance.js";
import { originToRecord } from "../sessions/message-origin.js";
import { resolveRootSessionKey } from "../sessions/root-session-key.js";
import { parseSessionLabel } from "../sessions/session-label.js";
import { spawnChatDescription, spawnChatTitle, writeSpawnChatTitle } from "../sessions/spawn-chat-identity.js";
import { trashedLabelHolderNote } from "../trash/chat-trash-label.js";
import {
  deliveryContextFromSession,
  formatConversationTarget,
  normalizeDeliveryContext,
  resolveConversationDeliveryTarget,
} from "../utils/delivery-context.js";
import { ensureAcpSpawnCwd } from "./acp-spawn-cwd.js";
import {
  type AcpSpawnParentRelayHandle,
  resolveAcpSpawnStreamLogPath,
  startAcpSpawnParentStreamRelay,
} from "./acp-spawn-parent-stream.js";
import { resolveHarnessAgentTarget } from "./agent-harness/start-target.js";
import { resolveAgentConfig, resolveDefaultAgentId } from "./agent-scope.js";
import { resolveSandboxRuntimeStatus } from "./sandbox/runtime-status.js";
import { isAuthorizedSessionAgent } from "./session-agent-authority.js";
import type { OperatorDeviceTurn } from "./tools/policy/operator-devices.js";
import { resolveInternalSessionKey, resolveMainSessionAlias } from "./tools/sessions-helpers.js";
import { readRunTurnOrigin } from "./turn-origin.js";

const log = createSubsystemLogger("agents/acp-spawn");

/** The `sourceTool` of a harness's first task: the door every ACP spawn comes through. */
const ACP_SPAWN_SOURCE_TOOL = "sessions_spawn";

export const ACP_SPAWN_MODES = ["run", "session"] as const;
export type SpawnAcpMode = (typeof ACP_SPAWN_MODES)[number];
export const ACP_SPAWN_SANDBOX_MODES = ["inherit", "require"] as const;
export type SpawnAcpSandboxMode = (typeof ACP_SPAWN_SANDBOX_MODES)[number];
export const ACP_SPAWN_STREAM_TARGETS = ["parent"] as const;
export type SpawnAcpStreamTarget = (typeof ACP_SPAWN_STREAM_TARGETS)[number];

export type SpawnAcpParams = {
  task: string;
  label?: string;
  /**
   * A few words naming the job, from the spawning agent. Becomes the child
   * chat's title; the first line of `task` is used when none is given. See
   * sessions/spawn-chat-identity.ts.
   */
  title?: string;
  /** One sentence saying what the child chat is for, from the spawner. */
  description?: string;
  agentId?: string;
  resumeSessionId?: string;
  /**
   * The folder it works in: an absolute path, or for a harness agent
   * (`agent-harness/`) a folder inside its home, relative or absolute; left
   * out, a harness agent starts in its home.
   */
  cwd?: string;
  mode?: SpawnAcpMode;
  thread?: boolean;
  sandbox?: SpawnAcpSandboxMode;
  streamTo?: SpawnAcpStreamTarget;
  /**
   * A harness started as a worker in the tree (`teammate` start with
   * `harness`, `team-chat/start-harness.ts`): a persistent chat under its
   * starter, never bound to the starter's channel thread and never delivering
   * to it. Its result reaches the starter by the parent relay, and its
   * reports by `manager_respond`.
   */
  inTree?: boolean;
  /** The model the harness runs on, already checked by the caller; absent, its harness route decides. */
  model?: string;
};

export type SpawnAcpContext = {
  agentSessionKey?: string;
  agentChannel?: string;
  agentAccountId?: string;
  agentTo?: string;
  agentThreadId?: string | number;
  sandboxed?: boolean;
  /**
   * The spawning turn, for whether its coding-harness session may reach the
   * operator's paired devices (`tools/policy/operator-devices.ts`). Absent,
   * the requester's session and channel are judged with no owner verdict.
   */
  operatorDeviceTurn?: OperatorDeviceTurn;
  /**
   * Run once the new session's row exists, before its harness starts and
   * inside the spawn's rollback: a throw removes the session. A start into
   * the tree records the session's place in its team here.
   */
  afterCreate?: (sessionKey: string) => Promise<void>;
};

export type SpawnAcpResult = {
  status: "accepted" | "forbidden" | "error";
  childSessionKey?: string;
  runId?: string;
  mode?: SpawnAcpMode;
  streamLogPath?: string;
  note?: string;
  error?: string;
};

export const ACP_SPAWN_ACCEPTED_NOTE = "initial ACP task queued in an isolated one-shot session.";
export const ACP_SPAWN_SESSION_ACCEPTED_NOTE =
  "persistent ACP session stays active after this task; continue in its linked child session or bound channel thread.";

/**
 * The line the spawner reads first when the harness's CLI does not offer the
 * model Player One would send it (old tracker #852): what was asked for and what the
 * session runs on instead. Read from the agent's advertised list once the
 * session exists; the first turn makes the same choice when it sends the
 * model. Best effort: a failed read is no notice, never a failed spawn.
 */
async function spawnModelNotice(
  cfg: PlayerOneConfig,
  initialized: AcpSpawnInitializedSession,
): Promise<string | undefined> {
  try {
    return (await chooseSessionHarnessModel({ cfg, ...initialized }))?.notice;
  } catch (error) {
    log.warn(`acp spawn: advertised-model check skipped: ${summarizeError(error)}`);
    return undefined;
  }
}

function withModelNotice(note: string, modelNotice: string | undefined): string {
  return modelNotice ? `${note} ${modelNotice}` : note;
}

export function resolveAcpSpawnRuntimePolicyError(params: {
  cfg: PlayerOneConfig;
  requesterSessionKey?: string;
  requesterSandboxed?: boolean;
  sandbox?: SpawnAcpSandboxMode;
}): string | undefined {
  const sandboxMode = params.sandbox === "require" ? "require" : "inherit";
  const requesterRuntime = resolveSandboxRuntimeStatus({
    cfg: params.cfg,
    sessionKey: params.requesterSessionKey,
  });
  const requesterSandboxed = params.requesterSandboxed === true || requesterRuntime.sandboxed;
  if (requesterSandboxed) {
    return 'Sandboxed sessions cannot spawn ACP sessions because runtime="acp" runs on the host. Use runtime="subagent" from sandboxed sessions.';
  }
  if (sandboxMode === "require") {
    return 'sessions_spawn sandbox="require" is unsupported for runtime="acp" because ACP sessions run outside the sandbox. Use runtime="subagent" or sandbox="inherit".';
  }
  return undefined;
}

type PreparedAcpThreadBinding = {
  channel: string;
  accountId: string;
  conversationId: string;
};

type AcpSpawnInitializedSession = Awaited<ReturnType<ReturnType<typeof getAcpSessionManager>["initializeSession"]>>;

type AcpSpawnInitializedRuntime = {
  initialized: AcpSpawnInitializedSession;
  runtimeCloseHandle: AcpSpawnRuntimeCloseHandle;
  sessionId?: string;
  sessionEntry: SessionEntry | undefined;
  sessionStore: Record<string, SessionEntry>;
  storePath: string;
};

type AcpSpawnRequesterState = {
  parentSessionKey?: string;
  isSubagentSession: boolean;
  hasActiveSubagentBinding: boolean;
  hasThreadContext: boolean;
  heartbeatEnabled: boolean;
  heartbeatRelayRouteUsable: boolean;
  origin: ReturnType<typeof normalizeDeliveryContext>;
};

type AcpSpawnStreamPlan = {
  implicitStreamToParent: boolean;
  effectiveStreamToParent: boolean;
};

type AcpSpawnBootstrapDeliveryPlan = {
  useInlineDelivery: boolean;
  channel?: string;
  accountId?: string;
  to?: string;
  threadId?: string;
};

function resolveSpawnMode(params: { requestedMode?: SpawnAcpMode; threadRequested: boolean }): SpawnAcpMode {
  if (params.requestedMode === "run" || params.requestedMode === "session") {
    return params.requestedMode;
  }
  // Thread-bound spawns should default to persistent sessions.
  return params.threadRequested ? "session" : "run";
}

function resolveAcpSessionMode(mode: SpawnAcpMode): AcpRuntimeSessionMode {
  return mode === "session" ? "persistent" : "oneshot";
}

function isHeartbeatEnabledForSessionAgent(params: { cfg: PlayerOneConfig; sessionKey?: string }): boolean {
  if (!areSentryEnabled()) {
    return false;
  }
  const requesterAgentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  if (!requesterAgentId) {
    return true;
  }

  const agentEntries = params.cfg.agents?.list ?? [];
  const hasExplicitSentryAgents = agentEntries.some((entry) => Boolean(entry?.sentry));
  const enabledByPolicy = hasExplicitSentryAgents
    ? agentEntries.some((entry) => Boolean(entry?.sentry) && normalizeAgentId(entry?.id) === requesterAgentId)
    : requesterAgentId === resolveDefaultAgentId(params.cfg);
  if (!enabledByPolicy) {
    return false;
  }

  const heartbeatEvery =
    resolveAgentConfig(params.cfg, requesterAgentId)?.sentry?.every ??
    params.cfg.agents?.defaults?.sentry?.every ??
    DEFAULT_SENTRY_EVERY;
  const trimmedEvery = typeof heartbeatEvery === "string" ? heartbeatEvery.trim() : "";
  if (!trimmedEvery) {
    return false;
  }
  try {
    return parseDurationMs(trimmedEvery, { defaultUnit: "m" }) > 0;
  } catch {
    return false;
  }
}

function resolveHeartbeatConfigForAgent(params: {
  cfg: PlayerOneConfig;
  agentId: string;
}): NonNullable<NonNullable<PlayerOneConfig["agents"]>["defaults"]>["sentry"] {
  const defaults = params.cfg.agents?.defaults?.sentry;
  const overrides = resolveAgentConfig(params.cfg, params.agentId)?.sentry;
  if (!defaults && !overrides) {
    return undefined;
  }
  return {
    ...defaults,
    ...overrides,
  };
}

function hasSessionLocalHeartbeatRelayRoute(params: {
  cfg: PlayerOneConfig;
  parentSessionKey: string;
  requesterAgentId: string;
}): boolean {
  const scope = params.cfg.session?.scope ?? "per-sender";
  if (scope === "global") {
    return false;
  }

  const sentry = resolveHeartbeatConfigForAgent({
    cfg: params.cfg,
    agentId: params.requesterAgentId,
  });
  if ((sentry?.target ?? "none") !== "last") {
    return false;
  }

  // Explicit delivery overrides are not session-local and can route updates
  // to unrelated destinations (for example a pinned ops channel).
  if (typeof sentry?.to === "string" && sentry.to.trim().length > 0) {
    return false;
  }
  if (typeof sentry?.accountId === "string" && sentry.accountId.trim().length > 0) {
    return false;
  }

  const storePath = resolveStorePath(params.cfg.session?.store, {
    agentId: params.requesterAgentId,
  });
  const parentEntry = SessionStore.get(storePath, params.parentSessionKey);
  const parentDeliveryContext = deliveryContextFromSession(parentEntry);
  return Boolean(parentDeliveryContext?.channel && parentDeliveryContext.to);
}

function resolveTargetAcpAgentId(params: {
  requestedAgentId?: string;
  cfg: PlayerOneConfig;
}): { ok: true; agentId: string } | { ok: false; error: string } {
  const requested = normalizeOptionalAgentId(params.requestedAgentId);
  if (requested) {
    return { ok: true, agentId: requested };
  }

  const configuredDefault = normalizeOptionalAgentId(params.cfg.acp?.defaultAgent);
  if (configuredDefault) {
    return { ok: true, agentId: configuredDefault };
  }

  return {
    ok: false,
    error:
      "ACP target agent is not configured. Pass `agentId` in `sessions_spawn` or set `acp.defaultAgent` in config.",
  };
}

function normalizeOptionalAgentId(value: string | undefined | null): string | undefined {
  const trimmed = (value ?? "").trim();
  if (!trimmed) {
    return undefined;
  }
  return normalizeAgentId(trimmed);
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

function resolveRequesterInternalSessionKey(params: { cfg: PlayerOneConfig; requesterSessionKey?: string }): string {
  const { mainKey, alias } = resolveMainSessionAlias(params.cfg);
  const requesterSessionKey = params.requesterSessionKey?.trim();
  return requesterSessionKey
    ? resolveInternalSessionKey({
        key: requesterSessionKey,
        alias,
        mainKey,
      })
    : alias;
}

async function persistAcpSpawnSessionFileBestEffort(params: {
  sessionId: string;
  sessionKey: string;
  sessionEntry: SessionEntry | undefined;
  sessionStore: Record<string, SessionEntry>;
  storePath: string;
  agentId: string;
  threadId?: string | number;
  stage: "spawn" | "thread-bind";
}): Promise<SessionEntry | undefined> {
  try {
    const resolvedSessionFile = await resolveSessionTranscriptFile({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      sessionEntry: params.sessionEntry,
      sessionStore: params.sessionStore,
      storePath: params.storePath,
      agentId: params.agentId,
      threadId: params.threadId,
    });
    return resolvedSessionFile.sessionEntry;
  } catch (error) {
    log.warn(
      `ACP session-file persistence failed during ${params.stage} for ${params.sessionKey}: ${summarizeError(error)}`,
    );
    return params.sessionEntry;
  }
}

function resolveConversationIdForThreadBinding(params: {
  to?: string;
  threadId?: string | number;
}): string | undefined {
  return resolveConversationIdFromTargets({
    threadId: params.threadId,
    targets: [params.to],
  });
}

function prepareAcpThreadBinding(params: {
  cfg: PlayerOneConfig;
  channel?: string;
  accountId?: string;
  to?: string;
  threadId?: string | number;
}): { ok: true; binding: PreparedAcpThreadBinding } | { ok: false; error: string } {
  const channel = params.channel?.trim().toLowerCase();
  if (!channel) {
    return {
      ok: false,
      error: "thread=true for ACP sessions requires a channel context.",
    };
  }

  const accountId = params.accountId?.trim() || "default";
  const policy = resolveThreadBindingSpawnPolicy({
    cfg: params.cfg,
    channel,
    accountId,
    kind: "acp",
  });
  if (!policy.enabled) {
    return {
      ok: false,
      error: formatThreadBindingDisabledError({
        channel: policy.channel,
        accountId: policy.accountId,
        kind: "acp",
      }),
    };
  }
  if (!policy.spawnEnabled) {
    return {
      ok: false,
      error: formatThreadBindingSpawnDisabledError({
        channel: policy.channel,
        accountId: policy.accountId,
        kind: "acp",
      }),
    };
  }
  const bindingService = getSessionBindingService();
  const capabilities = bindingService.getCapabilities({
    channel: policy.channel,
    accountId: policy.accountId,
  });
  if (!capabilities.adapterAvailable) {
    return {
      ok: false,
      error: `Thread bindings are unavailable for ${policy.channel}.`,
    };
  }
  if (!capabilities.bindSupported || !capabilities.placements.includes("child")) {
    return {
      ok: false,
      error: `Thread bindings do not support ACP thread spawn for ${policy.channel}.`,
    };
  }
  const conversationId = resolveConversationIdForThreadBinding({
    to: params.to,
    threadId: params.threadId,
  });
  if (!conversationId) {
    return {
      ok: false,
      error: `Could not resolve a ${policy.channel} conversation for ACP thread spawn.`,
    };
  }

  return {
    ok: true,
    binding: {
      channel: policy.channel,
      accountId: policy.accountId,
      conversationId,
    },
  };
}

function resolveAcpSpawnRequesterState(params: {
  cfg: PlayerOneConfig;
  parentSessionKey?: string;
  ctx: SpawnAcpContext;
}): AcpSpawnRequesterState {
  const bindingService = getSessionBindingService();
  const requesterParsedSession = parseAgentSessionKey(params.parentSessionKey);
  const isSubagentSession = Boolean(requesterParsedSession) && isSubagentSessionKey(params.parentSessionKey);
  const hasActiveSubagentBinding =
    isSubagentSession && params.parentSessionKey
      ? bindingService
          .listBySession(params.parentSessionKey)
          .some((record) => record.targetKind === "subagent" && record.status !== "ended")
      : false;
  const hasThreadContext =
    typeof params.ctx.agentThreadId === "string"
      ? params.ctx.agentThreadId.trim().length > 0
      : params.ctx.agentThreadId != null;
  const requesterAgentId = requesterParsedSession?.agentId;

  return {
    parentSessionKey: params.parentSessionKey,
    isSubagentSession,
    hasActiveSubagentBinding,
    hasThreadContext,
    heartbeatEnabled: isHeartbeatEnabledForSessionAgent({
      cfg: params.cfg,
      sessionKey: params.parentSessionKey,
    }),
    heartbeatRelayRouteUsable:
      params.parentSessionKey && requesterAgentId
        ? hasSessionLocalHeartbeatRelayRoute({
            cfg: params.cfg,
            parentSessionKey: params.parentSessionKey,
            requesterAgentId,
          })
        : false,
    origin: normalizeDeliveryContext({
      channel: params.ctx.agentChannel,
      accountId: params.ctx.agentAccountId,
      to: params.ctx.agentTo,
      threadId: params.ctx.agentThreadId,
    }),
  };
}

function resolveAcpSpawnStreamPlan(params: {
  spawnMode: SpawnAcpMode;
  requestThreadBinding: boolean;
  streamToParentRequested: boolean;
  requester: AcpSpawnRequesterState;
}): AcpSpawnStreamPlan {
  // For mode=run without thread binding, implicitly route output to parent
  // only for spawned subagent orchestrator sessions with sentry enabled
  // AND a session-local sentry delivery route (target=last + usable last route).
  // Skip requester sessions that are thread-bound (or carrying thread context)
  // so user-facing threads do not receive unsolicited ACP progress chatter
  // unless streamTo="parent" is explicitly requested. Use resolved spawnMode
  // (not params.mode) so default mode selection works.
  const implicitStreamToParent =
    !params.streamToParentRequested &&
    params.spawnMode === "run" &&
    !params.requestThreadBinding &&
    params.requester.isSubagentSession &&
    !params.requester.hasActiveSubagentBinding &&
    !params.requester.hasThreadContext &&
    params.requester.heartbeatEnabled &&
    params.requester.heartbeatRelayRouteUsable;

  return {
    implicitStreamToParent,
    effectiveStreamToParent: params.streamToParentRequested || implicitStreamToParent,
  };
}

async function initializeAcpSpawnRuntime(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  /** The key's agent, whose store holds the chat. */
  targetAgentId: string;
  /** The harness it runs on: the key's agent itself, or a harness agent's harness. */
  acpAgentId: string;
  runtimeMode: AcpRuntimeSessionMode;
  resumeSessionId?: string;
  cwd?: string;
  model?: string;
}): Promise<AcpSpawnInitializedRuntime> {
  const storePath = resolveStorePath(params.cfg.session?.store, {
    agentId: params.targetAgentId,
  });
  // Point query, not the whole store (#735). The map is only ever indexed by
  // `params.sessionKey`, and everything downstream of it -- the transcript
  // resolver's `resolveAndPersistSessionFile` -- already falls back to
  // `getSessionEntry(storePath, sessionKey)` when the map misses, so a one-entry
  // map is the same answer with none of the deserialisation.
  let sessionEntry: SessionEntry | undefined = getSessionEntry(storePath, params.sessionKey);
  const sessionStore: Record<string, SessionEntry> = sessionEntry ? { [params.sessionKey]: sessionEntry } : {};
  const sessionId = sessionEntry?.sessionId;
  if (sessionId) {
    sessionEntry = await persistAcpSpawnSessionFileBestEffort({
      sessionId,
      sessionKey: params.sessionKey,
      sessionStore,
      storePath,
      sessionEntry,
      agentId: params.targetAgentId,
      stage: "spawn",
    });
  }

  const initialized = await getAcpSessionManager().initializeSession({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    agent: params.acpAgentId,
    mode: params.runtimeMode,
    resumeSessionId: params.resumeSessionId,
    cwd: params.cwd,
    ...(params.model ? { model: params.model } : {}),
    backendId: params.cfg.acp?.backend,
  });

  // Seed the child transcript header with the session's ACTUAL runtime cwd
  // before any fallback writer (system entries, failed-turn persistence,
  // history reads) creates it with the runtime process cwd. Without this, a
  // child whose first turn fails records cwd=<runtime process cwd>, which
  // reads as "the spawn cwd was ignored" during incident debugging.
  const headerCwd = resolveAcpSessionCwd(initialized.meta) ?? params.cwd;
  if (sessionId && sessionEntry?.sessionFile && headerCwd) {
    try {
      await ensureSessionTranscriptHeader({
        sessionFile: sessionEntry.sessionFile,
        sessionId,
        playerOneSessionVersion: sessionEntry.playerOneSessionVersion,
        cwd: headerCwd,
      });
    } catch (error) {
      log.warn(`ACP transcript header seed failed for ${params.sessionKey}: ${summarizeError(error)}`);
    }
  }

  return {
    initialized,
    runtimeCloseHandle: {
      runtime: initialized.runtime,
      handle: initialized.handle,
    },
    sessionId,
    sessionEntry,
    sessionStore,
    storePath,
  };
}

async function bindPreparedAcpThread(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  targetAgentId: string;
  label?: string;
  preparedBinding: PreparedAcpThreadBinding;
  initializedRuntime: AcpSpawnInitializedRuntime;
}): Promise<{
  binding: SessionBindingRecord;
  sessionEntry: SessionEntry | undefined;
}> {
  const binding = await getSessionBindingService().bind({
    targetSessionKey: params.sessionKey,
    targetKind: "session",
    conversation: {
      channel: params.preparedBinding.channel,
      accountId: params.preparedBinding.accountId,
      conversationId: params.preparedBinding.conversationId,
    },
    placement: "child",
    metadata: {
      threadName: resolveThreadBindingThreadName({
        agentId: params.targetAgentId,
        label: params.label || params.targetAgentId,
      }),
      agentId: params.targetAgentId,
      label: params.label || undefined,
      boundBy: "system",
      introText: resolveThreadBindingIntroText({
        agentId: params.targetAgentId,
        label: params.label || undefined,
        idleTimeoutMs: resolveThreadBindingIdleTimeoutMsForChannel({
          cfg: params.cfg,
          channel: params.preparedBinding.channel,
          accountId: params.preparedBinding.accountId,
        }),
        maxAgeMs: resolveThreadBindingMaxAgeMsForChannel({
          cfg: params.cfg,
          channel: params.preparedBinding.channel,
          accountId: params.preparedBinding.accountId,
        }),
        sessionCwd: resolveAcpSessionCwd(params.initializedRuntime.initialized.meta),
        sessionDetails: resolveAcpThreadSessionDetailLines({
          sessionKey: params.sessionKey,
          meta: params.initializedRuntime.initialized.meta,
        }),
      }),
    },
  });
  if (!binding.conversation.conversationId) {
    throw new Error(`Failed to create and bind a ${params.preparedBinding.channel} thread for this ACP session.`);
  }

  let sessionEntry = params.initializedRuntime.sessionEntry;
  if (params.initializedRuntime.sessionId) {
    const boundThreadId = binding.conversation.conversationId.trim() || undefined;
    if (boundThreadId) {
      sessionEntry = await persistAcpSpawnSessionFileBestEffort({
        sessionId: params.initializedRuntime.sessionId,
        sessionKey: params.sessionKey,
        sessionStore: params.initializedRuntime.sessionStore,
        storePath: params.initializedRuntime.storePath,
        sessionEntry,
        agentId: params.targetAgentId,
        threadId: boundThreadId,
        stage: "thread-bind",
      });
    }
  }

  return { binding, sessionEntry };
}

function resolveAcpSpawnBootstrapDeliveryPlan(params: {
  spawnMode: SpawnAcpMode;
  requestThreadBinding: boolean;
  effectiveStreamToParent: boolean;
  requester: AcpSpawnRequesterState;
  binding: SessionBindingRecord | null;
}): AcpSpawnBootstrapDeliveryPlan {
  // For thread-bound ACP spawns, force bootstrap delivery to the new child thread.
  const boundThreadIdRaw = params.binding?.conversation.conversationId;
  const boundThreadId = boundThreadIdRaw ? boundThreadIdRaw.trim() || undefined : undefined;
  const fallbackThreadIdRaw = params.requester.origin?.threadId;
  const fallbackThreadId = fallbackThreadIdRaw != null ? String(fallbackThreadIdRaw).trim() || undefined : undefined;
  const deliveryThreadId = boundThreadId ?? fallbackThreadId;
  const boundDeliveryTarget = resolveConversationDeliveryTarget({
    channel: params.requester.origin?.channel ?? params.binding?.conversation.channel,
    conversationId: params.binding?.conversation.conversationId,
    parentConversationId: params.binding?.conversation.parentConversationId,
  });
  const inferredDeliveryTo =
    boundDeliveryTarget.to ??
    params.requester.origin?.to?.trim() ??
    formatConversationTarget({
      channel: params.requester.origin?.channel,
      conversationId: deliveryThreadId,
    });
  const resolvedDeliveryThreadId = boundDeliveryTarget.threadId ?? deliveryThreadId;
  const hasDeliveryTarget = Boolean(params.requester.origin?.channel && inferredDeliveryTo);

  // Thread-bound session spawns always deliver inline to their bound thread.
  // Run-mode spawns use stream-to-parent when the requester is a subagent
  // orchestrator with an active sentry relay route. For all other run-mode
  // spawns from non-subagent requester sessions, fall back to inline delivery
  // so the result reaches the originating channel.
  const useInlineDelivery =
    hasDeliveryTarget &&
    !params.effectiveStreamToParent &&
    (params.spawnMode === "session" || (!params.requester.isSubagentSession && !params.requestThreadBinding));

  return {
    useInlineDelivery,
    channel: useInlineDelivery ? params.requester.origin?.channel : undefined,
    accountId: useInlineDelivery ? (params.requester.origin?.accountId ?? undefined) : undefined,
    to: useInlineDelivery ? inferredDeliveryTo : undefined,
    threadId: useInlineDelivery ? resolvedDeliveryThreadId : undefined,
  };
}

export async function spawnAcpDirect(params: SpawnAcpParams, ctx: SpawnAcpContext): Promise<SpawnAcpResult> {
  const cfg = loadConfig();
  const requesterInternalKey = resolveRequesterInternalSessionKey({
    cfg,
    requesterSessionKey: ctx.agentSessionKey,
  });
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
  if (!isAcpEnabledByPolicy(cfg)) {
    return {
      status: "forbidden",
      error: "ACP is disabled by policy (`acp.enabled=false`).",
    };
  }
  const streamToParentRequested = params.streamTo === "parent";
  const parentSessionKey = ctx.agentSessionKey?.trim();
  if (streamToParentRequested && !parentSessionKey) {
    return {
      status: "error",
      error: 'sessions_spawn streamTo="parent" requires an active requester session context.',
    };
  }

  // Load-governor admission (#138 Phase 3). ACP spawns pre-create their
  // session and dispatch the agent method with no lane, so the runtime
  // funnel's spawn predicate never sees them — this validation-phase check is
  // their ONLY gate (runs in dark mode too, for observation). ACP children
  // are heavier than embedded subagents.
  const governorAdmission = checkGovernor("subagent-spawn", {
    requesterSessionKey: requesterInternalKey,
  });
  if (!governorAdmission.allow) {
    return {
      status: "forbidden",
      error: governorAdmission.reason ?? "new spawns are paused by the load governor",
    };
  }

  // A harness in the tree is a persistent chat linked to its starter, as a
  // webchat child is.
  const threadRequested = params.thread === true || params.inTree === true;
  // Webchat already represents the ACP child as a first-class linked session
  // through spawnedBy/childSessionKeys. It has no external channel adapter and
  // therefore must not be sent through the channel thread-binding service.
  const requestThreadBinding =
    threadRequested && params.inTree !== true && ctx.agentChannel?.trim().toLowerCase() !== "webchat";
  const runtimePolicyError = resolveAcpSpawnRuntimePolicyError({
    cfg,
    requesterSessionKey: ctx.agentSessionKey,
    requesterSandboxed: ctx.sandboxed,
    sandbox: params.sandbox,
  });
  if (runtimePolicyError) {
    return {
      status: "forbidden",
      error: runtimePolicyError,
    };
  }

  const spawnMode = resolveSpawnMode({
    requestedMode: params.inTree ? "session" : params.mode,
    threadRequested,
  });
  if (spawnMode === "session" && !threadRequested) {
    return {
      status: "error",
      error:
        'mode="session" requires thread=true so the ACP session can stay linked to a webchat child session or bound channel thread.',
    };
  }

  const requesterState = resolveAcpSpawnRequesterState({
    cfg,
    parentSessionKey,
    ctx,
  });
  const { effectiveStreamToParent } = resolveAcpSpawnStreamPlan({
    spawnMode,
    requestThreadBinding,
    streamToParentRequested,
    requester: requesterState,
  });

  const targetAgentResult = resolveTargetAcpAgentId({
    requestedAgentId: params.agentId,
    cfg,
  });
  if (!targetAgentResult.ok) {
    return {
      status: "error",
      error: targetAgentResult.error,
    };
  }
  const targetAgentId = targetAgentResult.agentId;
  // A harness agent's chat is keyed and stored by its own id, and runs on the
  // harness its row names, in its home (round contract 3; plan
  // `harness-agents`, decisions 2 and 4). Any other id is the harness itself.
  const harnessAgent = resolveHarnessAgentTarget({ agentId: targetAgentId, folder: params.cwd });
  if (harnessAgent.kind === "refused") {
    return {
      status: "error",
      error: harnessAgent.error,
    };
  }
  const acpAgentId = harnessAgent.kind === "target" ? harnessAgent.target.harness : targetAgentId;
  // On a paired computer the folder is the transport's to pick there (lane B):
  // no folder of this installation is made, checked or given for it.
  const requestedCwd =
    harnessAgent.kind !== "target"
      ? params.cwd
      : harnessAgent.target.machine === null
        ? harnessAgent.target.cwd
        : undefined;
  const requestedModel =
    params.model ?? (harnessAgent.kind === "target" ? (harnessAgent.target.row.model ?? undefined) : undefined);
  const agentPolicyError = resolveAcpAgentPolicyError(cfg, acpAgentId);
  if (agentPolicyError) {
    return {
      status: "forbidden",
      error: agentPolicyError.message,
    };
  }

  // Resolve and auto-create the requested working directory BEFORE any session
  // state exists. Player One is the user's own computer: a missing directory is a
  // directory to create, not an error. Anything that still fails here returns
  // a plain error instead of leaking into runtime-principal provisioning,
  // whose "workspace does not exist" failure surfaced as a misleading
  // "ACP agent runtime isolation is unavailable" message.
  let spawnCwd: string | undefined;
  if (typeof requestedCwd === "string" && requestedCwd.trim()) {
    let validatedCwd: string;
    try {
      validatedCwd = validateRuntimeCwdInput(requestedCwd);
    } catch (err) {
      return {
        status: "error",
        error: summarizeError(err),
      };
    }
    const ensuredCwd = await ensureAcpSpawnCwd(validatedCwd);
    if (!ensuredCwd.ok) {
      return {
        status: "error",
        error: ensuredCwd.error,
      };
    }
    spawnCwd = ensuredCwd.cwd;
  }

  // Validate the label BEFORE creating any session state. The authoritative
  // uniqueness check stays inside sessions.patch (it runs under the store
  // write lock); this pre-check turns the common duplicate case into a clean
  // failure with zero side effects instead of a create-then-cleanup cycle.
  if (params.label) {
    const parsedLabel = parseSessionLabel(params.label);
    if (!parsedLabel.ok) {
      return {
        status: "error",
        error: parsedLabel.error,
      };
    }
    const labelStorePath = resolveStorePath(cfg.session?.store, {
      agentId: targetAgentId,
    });
    if (SessionStore.isLabelTaken(labelStorePath, parsedLabel.label)) {
      const inTrash = trashedLabelHolderNote({
        storePath: labelStorePath,
        agentId: targetAgentId,
        label: parsedLabel.label,
      });
      return {
        status: "error",
        error: `label already in use: ${parsedLabel.label}${inTrash ? `. ${inTrash}` : ""}`,
      };
    }
  }

  // The chat's name and its one-line description, resolved the same way the
  // subagent spawn resolves them so the two kinds of helper chat read alike.
  const chatTitle = spawnChatTitle({ title: params.title, task: params.task });
  const chatDescription = spawnChatDescription(params.description);

  const sessionKey = `agent:${targetAgentId}:acp:${crypto.randomUUID()}`;
  const runtimeMode = resolveAcpSessionMode(spawnMode);

  let preparedBinding: PreparedAcpThreadBinding | null = null;
  if (requestThreadBinding) {
    const prepared = prepareAcpThreadBinding({
      cfg,
      channel: ctx.agentChannel,
      accountId: ctx.agentAccountId,
      to: ctx.agentTo,
      threadId: ctx.agentThreadId,
    });
    if (!prepared.ok) {
      return {
        status: "error",
        error: prepared.error,
      };
    }
    preparedBinding = prepared.binding;
  }

  // Where the turn that starts it came from, for good: stamped on the session
  // with its parentage, and on its first task (mirrors subagent-spawn).
  const spawningTurnOrigin =
    ctx.operatorDeviceTurn?.origin ?? readRunTurnOrigin(ctx.operatorDeviceTurn?.runId ?? undefined);
  let binding: SessionBindingRecord | null = null;
  let sessionCreated = false;
  let initializedRuntime: AcpSpawnRuntimeCloseHandle | undefined;
  let modelNotice: string | undefined;
  try {
    await callGateway({
      method: "sessions.patch",
      params: {
        key: sessionKey,
        spawnedBy: requesterInternalKey,
        messageOrigin: originToRecord(spawningTurnOrigin),
        // The team this chat belongs to, stamped at creation so the
        // helper-chat surfaces read a whole team with one indexed query
        // instead of walking the spawn chain (mirrors subagent-spawn).
        rootSessionKey: resolveRootSessionKey(requesterInternalKey) ?? requesterInternalKey,
        ...(params.label ? { label: params.label } : {}),
        // Rides the patch that creates the row (mirrors subagent-spawn).
        ...(chatDescription ? { description: chatDescription } : {}),
      },
      timeoutMs: 10_000,
    });
    sessionCreated = true;
    // The chat's name, once the row exists and best effort: a title that did
    // not land is a worse name, not a spawn to unwind (mirrors subagent-spawn).
    await writeSpawnChatTitle({
      sessionKey,
      title: chatTitle,
      callGateway,
      onError: (message) => log.warn(`acp spawn: title not written for ${sessionKey}: ${message}`),
    });
    // The child lives in the spawner's Project so project-scoped surfaces
    // (sidebar, Workspaces, Memory) show it next to its parent instead of
    // falling back to Default Project (mirrors subagent-spawn).
    inheritSessionProjectId(requesterInternalKey, sessionKey);
    await ctx.afterCreate?.(sessionKey);
    // Forward children index on the spawner's own record (see subagent-spawn).
    // Non-fatal: the registry + child-side spawnedBy still record the link.
    try {
      await callGateway({
        method: "sessions.patch",
        params: {
          key: requesterInternalKey,
          appendChildSessionKey: sessionKey,
        },
        timeoutMs: 10_000,
      });
    } catch {
      // ignore; backstops cover it
    }
    const initializedSession = await initializeAcpSpawnRuntime({
      cfg,
      sessionKey,
      targetAgentId,
      acpAgentId,
      runtimeMode,
      resumeSessionId: params.resumeSessionId,
      cwd: spawnCwd,
      model: requestedModel,
    });
    initializedRuntime = initializedSession.runtimeCloseHandle;
    modelNotice = await spawnModelNotice(cfg, initializedSession.initialized);

    if (preparedBinding) {
      ({ binding } = await bindPreparedAcpThread({
        cfg,
        sessionKey,
        targetAgentId,
        label: params.label,
        preparedBinding,
        initializedRuntime: initializedSession,
      }));
    }
  } catch (err) {
    await cleanupFailedAcpSpawn({
      cfg,
      sessionKey,
      shouldDeleteSession: sessionCreated,
      deleteTranscript: true,
      runtimeCloseHandle: initializedRuntime,
    });
    return {
      status: "error",
      error: isSessionBindingError(err) ? err.message : summarizeError(err),
    };
  }

  // A harness in the tree answers its starter, never the starter's channel.
  const deliveryPlan: AcpSpawnBootstrapDeliveryPlan = params.inTree
    ? { useInlineDelivery: false }
    : resolveAcpSpawnBootstrapDeliveryPlan({
        spawnMode,
        requestThreadBinding,
        effectiveStreamToParent,
        requester: requesterState,
        binding,
      });
  const childIdem = crypto.randomUUID();
  let childRunId: string = childIdem;
  const streamLogPath = parentSessionKey
    ? resolveAcpSpawnStreamLogPath({
        childSessionKey: sessionKey,
      })
    : undefined;
  let parentRelay: AcpSpawnParentRelayHandle | undefined;
  if (parentSessionKey) {
    // Register relay before dispatch so fast lifecycle failures are not missed.
    // Every ACP spawn with a parent gets the completion-return watch (an
    // external harness cannot message back on its own); full progress
    // streaming stays gated on the stream plan.
    parentRelay = startAcpSpawnParentStreamRelay({
      runId: childIdem,
      parentSessionKey,
      childSessionKey: sessionKey,
      agentId: targetAgentId,
      logPath: streamLogPath,
      emitStartNotice: false,
      streamProgress: effectiveStreamToParent,
    });
  }
  try {
    const response = await callGateway<{ runId?: string }>({
      method: "agent",
      params: {
        message: params.task,
        sessionKey,
        channel: deliveryPlan.channel,
        to: deliveryPlan.to,
        accountId: deliveryPlan.accountId,
        threadId: deliveryPlan.threadId,
        idempotencyKey: childIdem,
        deliver: deliveryPlan.useInlineDelivery,
        label: params.label || undefined,
        // The first task is the starting session's, as a helper's is: left
        // undeclared, the `agent` method takes the runtime's own call for a
        // person's, and the harness chat's first bubble read as the operator's.
        // Naming the starter is also what tags it for the harness as its
        // manager's (`acp/harness-manager.ts`).
        inputProvenance: stampInputProvenanceOrigin(
          runtimeNoticeInputProvenance(ACP_SPAWN_SOURCE_TOOL, requesterInternalKey),
          spawningTurnOrigin.origin,
        ),
      },
      timeoutMs: 10_000,
    });
    if (typeof response?.runId === "string" && response.runId.trim()) {
      childRunId = response.runId.trim();
    }
  } catch (err) {
    parentRelay?.dispose();
    await cleanupFailedAcpSpawn({
      cfg,
      sessionKey,
      shouldDeleteSession: true,
      deleteTranscript: true,
    });
    return {
      status: "error",
      error: summarizeError(err),
      childSessionKey: sessionKey,
    };
  }

  if (parentSessionKey) {
    if (parentRelay && childRunId !== childIdem) {
      parentRelay.dispose();
      // Defensive fallback if runtime returns a runId that differs from idempotency key.
      parentRelay = startAcpSpawnParentStreamRelay({
        runId: childRunId,
        parentSessionKey,
        childSessionKey: sessionKey,
        agentId: targetAgentId,
        logPath: streamLogPath,
        emitStartNotice: false,
        streamProgress: effectiveStreamToParent,
      });
    }
    parentRelay?.notifyStarted();
    return {
      status: "accepted",
      childSessionKey: sessionKey,
      runId: childRunId,
      mode: spawnMode,
      ...(effectiveStreamToParent && streamLogPath ? { streamLogPath } : {}),
      note: withModelNotice(
        spawnMode === "session" ? ACP_SPAWN_SESSION_ACCEPTED_NOTE : ACP_SPAWN_ACCEPTED_NOTE,
        modelNotice,
      ),
    };
  }

  return {
    status: "accepted",
    childSessionKey: sessionKey,
    runId: childRunId,
    mode: spawnMode,
    note: withModelNotice(
      spawnMode === "session" ? ACP_SPAWN_SESSION_ACCEPTED_NOTE : ACP_SPAWN_ACCEPTED_NOTE,
      modelNotice,
    ),
  };
}
