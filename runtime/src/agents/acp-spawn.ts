/**
 * The start of a harness agent's session (plan `harness-agents`), asked only by
 * `teammate` start (`team-chat/start-harness.ts`). The session is a persistent
 * chat under its starter, linked to it as a webchat child is (`spawnedBy`, the
 * starter's `childSessionKeys`), in the starter's project, and never bound to
 * the starter's channel thread or delivering to it: it reports by
 * `manager_respond`, and the parent relay (`acp-spawn-parent-stream.ts`) tells
 * the starter only of a failure or a timeout.
 *
 * Who may start one is the harness rules' (`harness-permissions/`): the
 * requester is still registered and not sandboxed, ACP is on, and the harness
 * the agent's row names is allowed. Its folder is its home or one inside it
 * (`agent-harness/start-target.ts`).
 *
 * This is all the spawn is since lane G of the harness agents round (21
 * November 2026) removed `sessions_spawn`'s ACP route and `/acp spawn`, and
 * with them a one-shot run, a resumed session, a channel thread bound to the
 * new session, progress streamed to the parent and `sandbox: "require"`.
 */

import crypto from "node:crypto";
import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import {
  chooseSessionHarnessModel,
  verifyOwnSignInPinnedModel,
} from "../acp/control-plane/manager.runtime-controls.js";
import { validateRuntimeCwdInput } from "../acp/control-plane/runtime-options.js";
import {
  cleanupFailedAcpSpawn,
  readFirstDispatchStart,
  scheduleUnconfirmedDispatchRecheck,
  type AcpSpawnRuntimeCloseHandle,
} from "../acp/control-plane/spawn.js";
import type { HarnessSeatWaitInfo } from "../acp/harness-seat.js";
import { resolveAcpSessionCwd } from "../acp/runtime/session-identifiers.js";
import type { HarnessId } from "../canon/harnesses/index.js";
import { loadConfig } from "../config/config.js";
import type { PlayerOneConfig } from "../config/config.js";
import { getSessionEntry, resolveStorePath, SessionStore, type SessionEntry } from "../config/sessions.js";
import { ensureSessionTranscriptHeader, resolveSessionTranscriptFile } from "../config/sessions/transcript.js";
import type { HarnessChosenBy, IgnoredRuleModel, ModelInitiatedBy, ModelRule } from "../config/sessions/types.js";
import { callGateway } from "../gateway/call.js";
import { loadSessionEntry } from "../gateway/session-utils.js";
import { checkGovernor } from "../infra/resource-governor.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  deleteSessionProjectIds,
  getSessionProjectId,
  inheritSessionProjectId,
  setSessionProjectId,
} from "../projects/store.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { runtimeNoticeInputProvenance, stampInputProvenanceOrigin } from "../sessions/input-provenance.js";
import { originToRecord } from "../sessions/message-origin.js";
import { parseSessionLabel } from "../sessions/session-label.js";
import { spawnChatDescription, spawnChatTitle, writeSpawnChatTitle } from "../sessions/spawn-chat-identity.js";
import { queueTeamChatChainForNextTurn } from "../sessions/team-chat-turn-chain.js";
import type { TeamChatCausalChain } from "../sessions/team-chat.js";
import { scheduledJobsStamp } from "../sessions/turn-scheduled-jobs.js";
import { trashedLabelHolderNote } from "../trash/chat-trash-label.js";
import { ensureAcpSpawnCwd } from "./acp-spawn-cwd.js";
import { resolveAcpSpawnStreamLogPath, startAcpSpawnParentStreamRelay } from "./acp-spawn-parent-stream.js";
import { claimGatewayUnfencedWarning } from "./agent-harness/gateway-unfenced-warning.js";
import { type HarnessCandidateDiagnostic, resolveSessionStartTarget } from "./agent-harness/session-target-decision.js";
import { harnessChatModels } from "./harness-chat-model/chat-models.js";
import { ignoredRuleModelLine, keepIgnoredRuleModel } from "./harness-chat-model/ignored-rule-model.js";
import { harnessStartModelRef } from "./harness-chat-model/own-chat-models.js";
import {
  harnessSpawnRequesterRefusal,
  isAcpEnabledByPolicy,
  resolveAcpAgentPolicyError,
} from "./harness-permissions/index.js";
import { stampHelperOwnerAuthority } from "./helper-owner-authority.js";
import { isChildCoveredByParentOperatorPool, resolveInheritedPoolIdForChild } from "./routing/active-pool.js";
import { starterPoolRow } from "./routing/starter-pool-row.js";
import { isAuthorizedSessionAgent } from "./session-agent-authority.js";
import type { SessionOwnerAuthoritySource } from "./session-owner-authority.js";
import type { OperatorDeviceTurn } from "./tools/policy/operator-devices.js";
import { isOutsideTurnForGate } from "./tools/policy/outside-turn-gate.js";
import { resolveInternalSessionKey, resolveMainSessionAlias } from "./tools/sessions-helpers.js";
import { readRunTurnOrigin } from "./turn-origin.js";

const log = createSubsystemLogger("agents/acp-spawn");

/**
 * The `sourceTool` of a harness's first task. It keeps the name of the spawn's
 * first door, which the first tasks already stored carry.
 */
const ACP_SPAWN_SOURCE_TOOL = "sessions_spawn";

export type SpawnAcpParams = {
  task: string;
  /** The harness agent (`agent-harness/`): its chat is keyed by this id, and runs on the harness decided at start. */
  agentId: string;
  /** Internal target harness override already decided by a start door; not exposed on tools or RPCs. */
  harness?: HarnessId;
  /** `harness` comes from a routing entry, not a pick: who pays is not judged, as no other entry is tried here. */
  harnessFromRouting?: true;
  /** What chose `harness`, as that door's decision says; absent where it has no answer. */
  harnessChosenBy?: HarnessChosenBy;
  /** The start asked for Auto by name: what chose the harness when `harness` is left out and no rule decides. */
  askedAuto?: true;
  label?: string;
  /**
   * A few words naming the job, from the spawning agent. Becomes the child
   * chat's title; the first line of `task` is used when none is given. See
   * sessions/spawn-chat-identity.ts.
   */
  title?: string;
  /** One sentence saying what the child chat is for, from the spawner. */
  description?: string;
  /** A folder inside the agent's home, relative to it or absolute; left out, it starts in its home. */
  cwd?: string;
  /** The model the harness runs on, already checked by the caller; absent, its row's or its harness route's. */
  model?: string;
  /** `model` is a routing entry's, or Auto's choice among them, not the starter's pick. */
  modelInitiatedBy?: "rule" | "auto";
  /** The rule that entry is from; absent for a routing profile's. */
  modelRule?: ModelRule;
  /** The effort it runs at, already checked by the caller; absent, its harness's own. */
  effort?: string;
  /** The rule's model that door's decision found not used: with `harness` named, no rule is read again here. */
  ignoredRuleModel?: IgnoredRuleModel;
  /** True when `effort` was seeded from the agent's `harness.effort` default rather than picked explicitly. */
  effortFromAgentDefault?: true;
  /**
   * The project to file the child chat under, already checked by the caller (`team-chat/start-project.ts`); absent,
   * it lives in the starter's, as it always did.
   */
  projectId?: string;
};

export type SpawnAcpContext = {
  /** The starter: the session the harness works under, and the one its last message returns to. */
  agentSessionKey?: string;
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
  /**
   * The teammate chain the start continues, one hop on from the starting turn's (`startHarnessTeammate`): the
   * harness's first task answers it, and the start relay's wake of the starter is the next hop, so a loop of starts
   * and answers is counted to the limit as any exchange is (security review of lane J, M2).
   */
  teamChatChain?: TeamChatCausalChain;
  /** Starter's owner authority facts, carried only to ordinary trusted agents' harness chats. */
  senderIsOwner?: boolean;
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
};

export type SpawnAcpResult = {
  status: "accepted" | "forbidden" | "error";
  childSessionKey?: string;
  runId?: string;
  note?: string;
  warning?: string;
  waiting?: HarnessSeatWaitInfo;
  error?: string;
  diagnostics?: HarnessCandidateDiagnostic[];
};

export const ACP_SPAWN_SESSION_ACCEPTED_NOTE =
  "persistent ACP session stays active after this task; continue in its linked child session.";

/** The first task's dispatch went unanswered, but the gateway had taken it. */
export const ACP_SPAWN_SLOW_CONFIRM_NOTE = "Started, but Arc was slow to confirm; the reply may be late.";

/**
 * The gateway answered the dispatch with a refusal: its run did not start.
 * Anything else (a client timeout, a dropped connection) leaves it unknown.
 */
function isGatewayAnsweredRefusal(err: unknown): boolean {
  return err instanceof Error && err.name === "GatewayClientRequestError";
}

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

/** The line the new chat's first reply will carry, for the starter's note; none when the model isn't known yet. */
async function spawnIgnoredRuleModelNotice(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  ignored: IgnoredRuleModel;
}): Promise<string | undefined> {
  try {
    const models = await harnessChatModels({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      entry: loadSessionEntry(params.sessionKey).entry,
      harness: params.ignored.harness,
    });
    const answering = models?.running ?? models?.agentDefault;
    return answering ? ignoredRuleModelLine(params.ignored, answering) : undefined;
  } catch (error) {
    log.warn(`acp spawn: routing rule model note skipped: ${summarizeError(error)}`);
    return undefined;
  }
}

function withStartNotices(note: string, ...notices: Array<string | undefined>): string {
  return [note, ...notices].filter(Boolean).join(" ");
}

type AcpSpawnInitializedSession = Awaited<ReturnType<ReturnType<typeof getAcpSessionManager>["initializeSession"]>>;

type AcpSpawnInitializedRuntime = {
  initialized: AcpSpawnInitializedSession;
  runtimeCloseHandle: AcpSpawnRuntimeCloseHandle;
};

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
}): Promise<SessionEntry | undefined> {
  try {
    const resolvedSessionFile = await resolveSessionTranscriptFile({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      sessionEntry: params.sessionEntry,
      sessionStore: params.sessionStore,
      storePath: params.storePath,
      agentId: params.agentId,
    });
    return resolvedSessionFile.sessionEntry;
  } catch (error) {
    log.warn(`ACP session-file persistence failed during spawn for ${params.sessionKey}: ${summarizeError(error)}`);
    return params.sessionEntry;
  }
}

async function initializeAcpSpawnRuntime(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  /** The key's agent, whose store holds the chat. */
  targetAgentId: string;
  /** The harness it runs on, the one the agent's row names. */
  acpAgentId: string;
  cwd?: string;
  model?: string;
  pinModel?: boolean;
  modelInitiatedBy?: ModelInitiatedBy;
  modelRule?: ModelRule;
  effort?: string;
  effortFromAgentDefault?: true;
  machine?: string;
  signInHome?: string;
  harnessChosenBy?: HarnessChosenBy;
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
    });
  }

  const initialized = await getAcpSessionManager().initializeSession({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    agent: params.acpAgentId,
    mode: "persistent",
    cwd: params.cwd,
    ...(params.model ? { model: params.model } : {}),
    ...(params.pinModel ? { pinModel: true } : {}),
    ...(params.modelInitiatedBy ? { modelInitiatedBy: params.modelInitiatedBy } : {}),
    ...(params.modelRule ? { modelRule: params.modelRule } : {}),
    ...(params.effort ? { effort: params.effort } : {}),
    ...(params.effortFromAgentDefault ? { effortFromAgentDefault: true as const } : {}),
    ...(params.machine ? { machine: params.machine } : {}),
    ...(params.signInHome ? { signInHome: params.signInHome } : {}),
    ...(params.harnessChosenBy ? { harnessChosenBy: params.harnessChosenBy } : {}),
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
  const parentSessionKey = ctx.agentSessionKey?.trim();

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

  const runtimePolicyError = harnessSpawnRequesterRefusal({
    cfg,
    requesterSessionKey: ctx.agentSessionKey,
    requesterSandboxed: ctx.sandboxed,
  });
  if (runtimePolicyError) {
    return {
      status: "forbidden",
      error: runtimePolicyError,
    };
  }

  // A harness agent's chat is keyed and stored by its own id, and runs on the
  // harness decided for this start, in its home.
  const targetAgentId = normalizeAgentId(params.agentId);
  let starterProjectUnreadable = false;
  const starterProjectId = (() => {
    try {
      return getSessionProjectId(requesterInternalKey)?.trim() || undefined;
    } catch {
      starterProjectUnreadable = true;
      return undefined;
    }
  })();
  const targetProjectId = params.projectId?.trim() || starterProjectId;
  const poolRow = starterPoolRow({ sessionKey: requesterInternalKey, row: requesterEntry });
  const inheritedPoolId = resolveInheritedPoolIdForChild({
    parentSessionPoolId: poolRow?.poolId,
    parentSessionPoolAssignedBy: poolRow?.poolAssignedBy,
    parentSessionPoolInheritedFromOperator: poolRow?.poolInheritedFromOperator,
    parentSessionPoolCoversChildren: poolRow?.poolCoversChildren,
    parentAgentId: resolveAgentIdFromSessionKey(requesterInternalKey),
    parentProjectId: starterProjectId,
    ...(targetProjectId ? { childProjectId: targetProjectId } : {}),
    parentProjectUnreadable: starterProjectUnreadable,
  });
  const inheritedFromOperator = isChildCoveredByParentOperatorPool({
    poolId: inheritedPoolId,
    parentSessionPoolId: poolRow?.poolId,
    parentSessionPoolAssignedBy: poolRow?.poolAssignedBy,
    parentSessionPoolInheritedFromOperator: poolRow?.poolInheritedFromOperator,
    parentSessionPoolCoversChildren: poolRow?.poolCoversChildren,
    parentProjectId: starterProjectId,
    childProjectId: targetProjectId,
    parentProjectUnreadable: starterProjectUnreadable,
  });
  const redactSignInLocations =
    ctx.sandboxed === true ||
    ctx.senderIsOwner === false ||
    Boolean(ctx.operatorDeviceTurn && isOutsideTurnForGate({ turnOrigin: ctx.operatorDeviceTurn.origin }));
  const harnessDecision = await resolveSessionStartTarget({
    agentId: targetAgentId,
    cfg,
    // Who pays is not judged here for a child that takes over a pool the operator picked for its starter.
    ...(inheritedFromOperator || params.harnessFromRouting ? {} : { judgeModel: { picked: params.model } }),
    folder: params.cwd,
    ...(params.harness ? { requestedHarness: params.harness } : {}),
    ...(params.model?.trim() ? { requestedModel: params.model.trim() } : {}),
    ...(params.askedAuto ? { askedAuto: true } : {}),
    poolScope: {
      agentId: targetAgentId,
      ...(targetProjectId ? { projectId: targetProjectId } : {}),
      ...(inheritedPoolId
        ? {
            sessionPoolId: inheritedPoolId,
            sessionPoolAssignedBy: "inherited" as const,
            ...(inheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
          }
        : {}),
    },
    forAgent: true,
    ...(redactSignInLocations ? { redactSignInLocations: true } : {}),
  });
  if (harnessDecision.kind === "none") {
    return {
      status: "error",
      error: `${targetAgentId} runs on no coding harness, so no harness session is started for it.`,
    };
  }
  if (harnessDecision.kind === "native") {
    return {
      status: "error",
      error: `${targetAgentId} is routed to run natively on Arc for this start, not on an external coding harness.`,
    };
  }
  if (harnessDecision.kind === "refused") {
    return {
      status:
        harnessDecision.code === "acp_disabled" || harnessDecision.code === "acp_harness_not_allowed"
          ? "forbidden"
          : "error",
      error: harnessDecision.error,
      ...(harnessDecision.diagnostics?.length ? { diagnostics: harnessDecision.diagnostics } : {}),
    };
  }
  const { target } = harnessDecision;
  const acpAgentId = target.harness;
  const harnessChosenBy = params.harness ? params.harnessChosenBy : target.harnessChosenBy;
  // On a paired computer the folder is the transport's to pick there (lane B):
  // no folder of this installation is made, checked or given for it.
  const requestedCwd = target.machine === null ? target.cwd : undefined;
  const namedModel = params.model?.trim() || (target.switched ? target.entryModel : undefined) || undefined;
  const explicitModel = namedModel && harnessStartModelRef(acpAgentId, namedModel);
  const modelRule = params.model?.trim() ? params.modelRule : target.entryRule;
  const modelChosenBy =
    params.modelInitiatedBy === "auto"
      ? { modelInitiatedBy: "auto" as const }
      : params.modelInitiatedBy === "rule" || !params.model?.trim()
        ? { modelInitiatedBy: "rule" as const, ...(modelRule ? { modelRule } : {}) }
        : { modelInitiatedBy: "agent" as const };
  const agentModel = target.row?.model ? harnessStartModelRef(acpAgentId, target.row.model) : undefined;
  const requestedModel = explicitModel ?? agentModel;
  const requestedEffort = params.effort ?? (target.switched ? target.entryThinking : undefined);
  const agentPolicyError = resolveAcpAgentPolicyError(cfg, acpAgentId);
  if (agentPolicyError) {
    return {
      status: "forbidden",
      error: agentPolicyError.message,
    };
  }

  // Resolve and auto-create the working directory BEFORE any session state
  // exists. Player One is the user's own computer: a missing directory is a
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

  // Where the turn that starts it came from, for good: stamped on the session
  // with its parentage, and on its first task (mirrors subagent-spawn).
  const spawningTurnOrigin =
    ctx.operatorDeviceTurn?.origin ?? readRunTurnOrigin(ctx.operatorDeviceTurn?.runId ?? undefined);
  let sessionPatchAttempted = false;
  let sessionCreated = false;
  let projectRecorded = false;
  let initializedRuntime: AcpSpawnRuntimeCloseHandle | undefined;
  let modelNotice: string | undefined;
  let seatWait: HarnessSeatWaitInfo | undefined;
  try {
    // Record the child's project before `sessions.patch` so the pool guard reads the child's real project
    // instead of falling back to Default Project; rolled back below if creation fails.
    if (params.projectId) {
      setSessionProjectId(sessionKey, params.projectId);
    } else {
      inheritSessionProjectId(requesterInternalKey, sessionKey);
    }
    projectRecorded = true;
    sessionPatchAttempted = true;
    await callGateway({
      method: "sessions.patch",
      params: {
        key: sessionKey,
        failIfExists: true,
        initiatedBy: "agent",
        spawnedBy: requesterInternalKey,
        ...(inheritedPoolId ? { poolId: inheritedPoolId, poolAssignedBy: "inherited" as const } : {}),
        messageOrigin: originToRecord(spawningTurnOrigin),
        // And the scheduled jobs it descends from: every later turn of the harness session carries them (G1).
        ...scheduledJobsStamp(spawningTurnOrigin),
        // Its root is left to the patch's one derivation (`stampEntryLineage`), from the requester's own stored root:
        // a preset from `resolveRootSessionKey` took a requester whose key is no helper's (a harness chat in an arc)
        // as its own root (A-1125-13, 25 Nov 2026).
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
    if (target.ordinaryAgent) {
      await stampHelperOwnerAuthority({
        helperSessionKey: sessionKey,
        starter: {
          senderIsOwner: ctx.senderIsOwner,
          ownerAuthoritySource: ctx.ownerAuthoritySource,
          origin: spawningTurnOrigin,
        },
      }).catch((err) => {
        log.warn(`acp spawn: owner authority stamp failed for ${sessionKey}: ${summarizeError(err)}`);
      });
    }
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
      cwd: spawnCwd,
      model: requestedModel,
      ...(explicitModel ? { pinModel: true, ...modelChosenBy } : {}),
      ...(requestedEffort ? { effort: requestedEffort } : {}),
      ...(params.effortFromAgentDefault ? { effortFromAgentDefault: true as const } : {}),
      ...(target.ordinaryAgent && target.machine !== null ? { machine: target.machine.name } : {}),
      ...(target.signInHome ? { signInHome: target.signInHome } : {}),
      ...(harnessChosenBy ? { harnessChosenBy } : {}),
    });
    initializedRuntime = initializedSession.runtimeCloseHandle;
    seatWait = initializedSession.initialized.seatWait;
    // Skip eager live-model verification while queued for a machine seat so `teammate start` returns `waiting`
    // immediately; `applyManagerRuntimeControls` enforces `verifyOwnSignInPinnedModel` once the first turn claims its seat.
    if (explicitModel && !seatWait) {
      await verifyOwnSignInPinnedModel({
        ...initializedSession.initialized,
        sessionKey,
      });
    }
    modelNotice = await spawnModelNotice(cfg, initializedSession.initialized);
    const ignored = params.harness ? params.ignoredRuleModel : target.ignoredRuleModel;
    if (ignored && !explicitModel) {
      await keepIgnoredRuleModel({ cfg, sessionKey, ignored });
      const line = await spawnIgnoredRuleModelNotice({ cfg, sessionKey, ignored });
      modelNotice = [modelNotice, line].filter(Boolean).join(" ") || undefined;
    }
  } catch (err) {
    await cleanupFailedAcpSpawn({
      cfg,
      sessionKey,
      shouldDeleteSession: sessionPatchAttempted,
      sessionCreated,
      expectedSpawnedBy: requesterInternalKey,
      deleteTranscript: true,
      runtimeCloseHandle: initializedRuntime,
    });
    if (projectRecorded) {
      try {
        deleteSessionProjectIds([sessionKey]);
      } catch {
        // Best-effort rollback so a refused spawn leaves no orphaned session_projects row.
      }
    }
    return {
      status: "error",
      error: summarizeError(err),
    };
  }

  const childIdem = crypto.randomUUID();
  let childRunId: string = childIdem;
  const streamLogPath = parentSessionKey ? resolveAcpSpawnStreamLogPath({ childSessionKey: sessionKey }) : undefined;
  // What the runtime tells the starter of the first task: a failure or a
  // timeout; the harness answers for itself on Arc's MCP. Registered before
  // the dispatch so a fast end is not missed.
  const startParentRelay = (runId: string) =>
    parentSessionKey
      ? startAcpSpawnParentStreamRelay({
          runId,
          parentSessionKey,
          childSessionKey: sessionKey,
          agentId: targetAgentId,
          logPath: streamLogPath,
          ...(ctx.teamChatChain ? { teamChatChain: ctx.teamChatChain } : {}),
        })
      : undefined;
  if (ctx.teamChatChain) {
    queueTeamChatChainForNextTurn(sessionKey, ctx.teamChatChain);
  }
  const parentRelay = startParentRelay(childIdem);
  try {
    const response = await callGateway<{ runId?: string }>({
      method: "agent",
      params: {
        message: params.task,
        sessionKey,
        idempotencyKey: childIdem,
        // It answers its starter, never the starter's channel.
        deliver: false,
        label: params.label || undefined,
        // The first task is the starting session's, as a helper's is: left
        // undeclared, the `agent` method takes the runtime's own call for a
        // person's, and the harness chat's first bubble read as the operator's.
        // Naming the starter is also what tags it for the harness as its
        // manager's (`acp/harness-manager.ts`).
        inputProvenance: {
          ...stampInputProvenanceOrigin(
            runtimeNoticeInputProvenance(ACP_SPAWN_SOURCE_TOOL, requesterInternalKey),
            spawningTurnOrigin.origin,
          ),
          // The scheduled jobs the starting turn descends from: the harness's first task is judged by their makers.
          ...scheduledJobsStamp(spawningTurnOrigin),
        },
      },
      timeoutMs: 10_000,
    });
    if (typeof response?.runId === "string" && response.runId.trim()) {
      childRunId = response.runId.trim();
    }
  } catch (err) {
    if (isGatewayAnsweredRefusal(err)) {
      parentRelay?.dispose();
      await cleanupFailedAcpSpawn({
        cfg,
        sessionKey,
        shouldDeleteSession: true,
        sessionCreated: true,
        expectedSpawnedBy: requesterInternalKey,
        deleteTranscript: true,
        runtimeCloseHandle: initializedRuntime,
      });
      if (projectRecorded) {
        try {
          deleteSessionProjectIds([sessionKey]);
        } catch {
          // Best-effort rollback so a refused dispatch leaves no orphaned session_projects row.
        }
      }
      return {
        status: "error",
        error: summarizeError(err),
        childSessionKey: sessionKey,
      };
    }
    // Unanswered (timed out or cut off): the gateway may have taken the run
    // all the same, and a session whose run started is never removed.
    const start = await readFirstDispatchStart({
      storePath: resolveStorePath(cfg.session?.store, { agentId: targetAgentId }),
      agentId: targetAgentId,
      sessionKey,
      idempotencyKey: childIdem,
    });
    if (start.state === "started" && start.source === "transcript") {
      // In the session, but with no receipt to show for it: never "accepted"
      // on that alone, and never removed either.
      log.warn(`acp spawn: first dispatch for ${sessionKey} unconfirmed, in its transcript without a receipt: kept`);
      parentRelay?.dispose();
      return {
        status: "error",
        error: `${summarizeError(err)}. Arc could not confirm the start, but the session holds the task and is kept: look at it before starting another.`,
        childSessionKey: sessionKey,
      };
    }
    if (start.state === "started") {
      log.warn(`acp spawn: first dispatch for ${sessionKey} unconfirmed but started (${start.source}): kept`);
      // The relay watches childIdem, the run's id, and stays.
      const slowNote = `${ACP_SPAWN_SLOW_CONFIRM_NOTE} ${ACP_SPAWN_SESSION_ACCEPTED_NOTE}`;
      return {
        status: "accepted",
        childSessionKey: sessionKey,
        runId: childIdem,
        note: withStartNotices(
          seatWait ? `${seatWait.message}. ${slowNote}` : slowNote,
          target.passedOverNote,
          modelNotice,
        ),
        ...(seatWait ? { waiting: seatWait } : {}),
      };
    }
    parentRelay?.dispose();
    scheduleUnconfirmedDispatchRecheck({
      cfg,
      sessionKey,
      idempotencyKey: childIdem,
      expectedSpawnedBy: requesterInternalKey,
      runtimeCloseHandle: initializedRuntime,
    });
    return {
      status: "error",
      error:
        start.state === "unknown"
          ? `${summarizeError(err)}. Arc could not check whether its run started and will look again in about 30 seconds; the session is kept unless that look shows it never started.`
          : `${summarizeError(err)}. Its run shows no sign of starting; the session is removed in about 30 seconds unless it starts by then.`,
      childSessionKey: sessionKey,
    };
  }

  if (parentRelay && childRunId !== childIdem) {
    // Defensive: a runtime that answers with a runId other than the idempotency key.
    parentRelay.dispose();
    startParentRelay(childRunId);
  }
  const warningClaim = target.gatewayUnfenced
    ? claimGatewayUnfencedWarning({
        agentId: targetAgentId,
        harness: acpAgentId,
        agentKind: target.ordinaryAgent ? "ordinary" : "harness-folder",
        sessionKey,
      })
    : { warnedNow: false as const };
  const baseNote = seatWait
    ? `${seatWait.message}. ${ACP_SPAWN_SESSION_ACCEPTED_NOTE}`
    : ACP_SPAWN_SESSION_ACCEPTED_NOTE;
  return {
    status: "accepted",
    childSessionKey: sessionKey,
    runId: childRunId,
    note: withStartNotices(baseNote, target.passedOverNote, modelNotice),
    ...(seatWait ? { waiting: seatWait } : {}),
    ...(warningClaim.warnedNow ? { warning: warningClaim.warning } : {}),
  };
}
