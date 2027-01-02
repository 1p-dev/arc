import { randomUUID } from "node:crypto";
import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { harnessDeliveryOutlook } from "../../acp/harness-steer.js";
import { sessionIndexGet } from "../../chat-catalog/session-index.js";
import type { CompactionSettings } from "../../config/compaction-settings.js";
import type { HarnessChosenBy, SessionEntry } from "../../config/sessions/types.js";
import { callGateway } from "../../gateway/call.js";
import { isSessionHalted } from "../../gateway/session-lifecycle-state.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { JOURNAL_LIMITS } from "../../journal/fields.js";
import { parseHeadlineField } from "../../journal/headline-field.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import {
  deleteSessionProjectIds,
  getProject,
  getSessionProjectId,
  inheritSessionProjectId,
  setSessionProjectId,
} from "../../projects/store.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { findArcTeamLeadInTree, readArcTeamEntryFromStore, writeArcTeam } from "../../sessions/arc-team-store.js";
import { parseArcStart } from "../../sessions/arc-team.js";
import { turnProvenanceStamp, type TurnOrigin } from "../../sessions/message-origin.js";
import { writePairedWith } from "../../sessions/paired-session-store.js";
import { isEmptyHandOver, readSessionHandOver, type SessionHandOver } from "../../sessions/session-hand-over.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import { spawnChatDescription, spawnChatTitle } from "../../sessions/spawn-chat-identity.js";
import {
  isTeamChatPairLimitReached,
  isTeamChatStartLimitReached,
  pairLoopLimitError,
  recordTeamChatPairSend,
  recordTeamChatStart,
  startLoopLimitError,
  teamChatPairCount,
  teamChatStartCount,
  teamChatTurnChain,
} from "../../sessions/team-chat-turn-chain.js";
import type { TeamChatCausalChain, TeamChatMessageDescriptor } from "../../sessions/team-chat.js";
import {
  nextTeamChatWakeChain,
  normalizeTeamChatCausalChain,
  TEAM_CHAT_MAX_CAUSAL_HOPS,
  TEAM_CHAT_SYNC_WAIT_MAX_SECONDS,
} from "../../sessions/team-chat.js";
import { phoneLineCallPool } from "../../voice/phone-line-calls.js";
import type { StartAutoAnswer } from "../agent-harness/auto-before-start.js";
import { placedStartOnArcNote } from "../agent-harness/placed-start-note.js";
import { resolveAgentName } from "../agent-name.js";
import { resolveAgentProjectScope } from "../agent-project-scope.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import {
  decideHarnessTakeOver,
  harnessDriverStamp,
  harnessTakeOnCardLine,
  harnessTakeOnTarget,
  type HarnessTakeOnTarget,
  harnessTakeOverAvailable,
  isHarnessSession,
  readRecentInboundTexts,
  withQuotedText,
} from "../harness-permissions/index.js";
import type { QueuedRunState } from "../pi-embedded-runner/queued-runs.js";
import { findActiveEmbeddedRunForChat } from "../pi-embedded-runner/runs.js";
import { checkCrossPayerPoolAccess, isChildCoveredByParentOperatorPool } from "../routing/active-pool.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  normalizeAccountPoolId,
  readAccountPool,
} from "../routing/pools-store.js";
import { rowPoolInheritedFromOperator } from "../routing/session-pool-rule.js";
import { starterPoolRow } from "../routing/starter-pool-row.js";
import { hasPoolSpawnGrant } from "../routing/store.js";
import { runFailureForChat } from "../run-failure-for-chat.js";
import { applySessionHandOver } from "../session-hand-over-apply.js";
import { noteComputerWaitTold } from "../session-input/computer-wait.js";
import { tryReadSessionInputQueueSummary } from "../session-input/queue-view.js";
import { resolveNamedEffortChoice } from "../session-model-authority.js";
import { resolveSubagentReach } from "../subagent-reach.js";
import { jsonResult, textResult } from "../tools/common.js";
import { compactionSettingsTurnRefusal, readCompactionSettingsParam } from "../tools/compaction-settings-param.js";
import { askForAccess } from "../tools/permission-request-tool.js";
import { OUTSIDE_TURN_ERROR_CODE, OUTSIDE_TURN_REFUSAL_MESSAGE } from "../tools/policy/outside-turn-gate.js";
import { raiseTakeOnApprovalCard, TAKE_ON_CARD_BUSY, takeOnCardWaiting } from "../tools/policy/take-on-card.js";
import {
  diskHoldFields,
  diskHoldOutlook,
  embeddedDeliveryFields,
  embeddedDeliveryOutlook,
} from "./embedded-delivery.js";
import { harnessDeliveryFields, harnessReuseAdviceFor } from "./harness-delivery.js";
import { keepHeadlineHere, postHeadlineWarning } from "./headline-warnings.js";
import { answerHostedPeerSend } from "./hosted-peer-send.js";
import { claimLabelFromHolder } from "./label-claim.js";
import { planLabelTakeover, positionAgentBelow } from "./label-takeover.js";
import { type ResolvedPairTarget, resolvePairWithTarget } from "./pair-with.js";
import {
  carryPositionInputs,
  inheritPositionPins,
  settlePositionTakeOver,
  takePositionInputs,
} from "./position-takeover.js";
import { answerRemoteTeammateAction } from "./remote-teammate.js";
import {
  queueTeamChatPost,
  resolveTeamChatThread,
  senderRedactionFields,
  startTeamChatExchange,
  teamChatThreadStatus,
  type TeamChatRuntimeDeps,
  type TeamChatSessionPin,
} from "./runtime-thread.js";
import { resolveStartPosition } from "./start-position.js";
import { readStartProject } from "./start-project.js";
import { resolveStartTeam, START_TEAM_DEPS, type StartTeam } from "./start-team.js";
import { stopAsMessageRefusal } from "./stop-as-message.js";
import { stoppedTargetFields } from "./stopped-target.js";
import {
  checkAgentChatTargetAccess,
  checkAgentChatRequesterAccess,
  resolveAgentChatToolContext,
  type AgentChatRuntimeOptions,
} from "./target.js";
import { canSeeTargetQueueSummary } from "./teammate-queue.js";
import { findPairTeamChatThread } from "./thread-store.js";
import { trustedOutsideRoute } from "./trusted-contact.js";

const log = createSubsystemLogger("agents/team-chat");

const TEAM_CHAT_ACTIONS = new Set(["start", "send", "post", "wait", "open", "status", "set-label"]);

/**
 * Fields only `action=start` accepts, refused elsewhere with the alternative in
 * the sentence. A flat schema invites an agent to reach for them on every
 * action; a refusal that names the next step is paid once, a silent drop for
 * ever.
 */
const NON_START_FIELD_REFUSALS: Record<
  | "model"
  | "effort"
  | "auto"
  | "compaction"
  | "title"
  | "description"
  | "pinnedFiles"
  | "pinnedText"
  | "skills"
  | "tools"
  | "arcDivision"
  | "arcTeam"
  | "role"
  | "team"
  | "among"
  | "project"
  | "poolId"
  | "pairWith",
  (action: string) => string
> = {
  pinnedFiles: (action) =>
    `${action} does not accept pinnedFiles. Files are pinned by action=start on the session it creates; on a live session, use the pins tool. To change a file's text, edit it and tell the session.`,
  pinnedText: (action) =>
    `${action} does not accept pinnedText. Texts are pinned by action=start on the session it creates; on a live session, use the pins tool.`,
  skills: (action) =>
    `${action} does not accept skills. Skills are handed over by action=start, on the session it creates; on a live session, use the pins tool.`,
  tools: (action) =>
    `${action} does not accept tools. Tools are handed over by action=start, on the session it creates; on a live session, use the pins tool.`,
  model: (action) =>
    `${action} does not accept model. A model is chosen by action=start, on the session it creates; a running session changes its own with models(action=switch).`,
  auto: (action) =>
    `${action} does not accept auto. Auto chooses the model of a chat action=start creates, from its first message; a running session changes its own model with models(action=switch).`,
  effort: (action) =>
    `${action} does not accept effort. An effort level is chosen by action=start, on the session it creates; a running session changes its own with models(action=switch).`,
  compaction: (action) =>
    `${action} does not accept compaction. Compaction settings are given by action=start, for the session it creates.`,
  title: (action) =>
    `${action} does not accept title. A title names the chat action=start creates; rename an existing chat from the dashboard.`,
  description: (action) =>
    `${action} does not accept description. A description says what the chat action=start creates is for.`,
  arcDivision: (action) =>
    `${action} does not accept arcDivision. An arc's division is named by action=start, for the session it creates.`,
  arcTeam: (action) =>
    `${action} does not accept arcTeam, the old name of arcDivision. An arc's division is named by action=start, for the session it creates.`,
  role: (action) => `${action} does not accept role. A role is named by action=start, for the session it creates.`,
  team: (action) =>
    `${action} does not accept team. A team is named by action=start, for the session it creates; an existing chat stays in its team.`,
  among: (action) => `${action} does not accept among. among says whom action=start considers when it names no agent.`,
  project: (action) =>
    `${action} does not accept project. project files the chat action=start creates under a project; a live session stays in its own.`,
  pairWith: (action) =>
    `${action} does not accept pairWith. pairWith pairs a new worker created by action=start with an existing worker below you.`,
  poolId: (action) =>
    `${action} does not accept poolId. An account pool is assigned by action=start or via routing(action=assign_pool).`,
};

// Resolved on first use, never at module scope. `plugins/runtime/index.ts` reaches this
// module through its own imports, so calling createPluginRuntime() while this module is
// being evaluated re-entered that module before its lazy-runtime consts were initialised
// and threw "Cannot access 'loadMediaUnderstandingRuntime' before initialization". The
// binding is process-wide, so caching it keeps the previous single-instance behaviour.
let cachedGatewaySessionInput: ReturnType<typeof createPluginRuntime>["sessionInput"] | null = null;

function gatewaySessionInput(): ReturnType<typeof createPluginRuntime>["sessionInput"] {
  cachedGatewaySessionInput ??= createPluginRuntime({
    allowGatewaySessionInputBinding: true,
  }).sessionInput;
  return cachedGatewaySessionInput;
}
let agentProjectScopeResolver = resolveAgentProjectScope;

function remainingFromCount(count: number): number {
  return Math.max(0, TEAM_CHAT_MAX_CAUSAL_HOPS - count);
}

function chainHopLimitResult(parentChain: TeamChatCausalChain | undefined, threadId: unknown) {
  return jsonResult({
    status: "error",
    code: "team_chat_causal_hop_limit",
    error: `This team-chat chain reached the ${TEAM_CHAT_MAX_CAUSAL_HOPS}-hop loop limit. A new independent turn can continue the conversation.`,
    threadId: typeof threadId === "string" ? threadId.trim() || undefined : undefined,
    chain: parentChain,
    maxHops: TEAM_CHAT_MAX_CAUSAL_HOPS,
    hopsRemaining: 0,
  });
}

function publicResult(payload: Record<string, unknown>, teamChatMessages?: TeamChatMessageDescriptor[]) {
  return textResult(JSON.stringify(payload, null, 2), {
    ...payload,
    ...(teamChatMessages && teamChatMessages.length > 0 ? { teamChatMessages } : {}),
  });
}

function normalizeReplyTo(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const replyTo = [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
  return replyTo.length > 0 ? replyTo : undefined;
}

async function waitForRunStatus(params: {
  deps: TeamChatRuntimeDeps;
  runId: string;
  timeoutMs: number;
  /** The chat whose tool call waits. */
  readerSessionKey: string | undefined;
  sandboxed: boolean | undefined;
  outsideTurn?: boolean;
  senderIsOwner?: boolean;
  callerRunId?: string;
}): Promise<{ status: string; error?: string; endedAt?: number; queued?: QueuedRunState }> {
  try {
    const wait = await params.deps.callGateway<{
      status?: string;
      error?: string;
      endedAt?: number;
      queued?: QueuedRunState;
    }>({
      method: "agent.wait",
      params: { runId: params.runId, timeoutMs: params.timeoutMs },
      timeoutMs: params.timeoutMs + 2_000,
    });
    return {
      status: wait?.status ?? "error",
      error: wait?.status === "error" ? runFailureForChat({ ...params, answered: wait.error }) : wait?.error,
      endedAt: wait?.endedAt,
      // A turn still waiting for a slot says so, and behind how many.
      ...(wait?.queued ? { queued: wait.queued } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: message.includes("gateway timeout") ? "timeout" : "error", error: message };
  }
}

export function createAgentChatRuntime(
  options: AgentChatRuntimeOptions = {},
  overrides?: Partial<TeamChatRuntimeDeps>,
) {
  const deps: TeamChatRuntimeDeps = {
    callGateway: overrides?.callGateway ?? options.callGateway ?? callGateway,
    deliverSessionInput: overrides?.deliverSessionInput ?? ((params) => gatewaySessionInput().deliver(params)),
    inheritSessionProjectId: overrides?.inheritSessionProjectId ?? inheritSessionProjectId,
    setSessionProjectId: overrides?.setSessionProjectId ?? setSessionProjectId,
    deleteSessionProjectId:
      overrides?.deleteSessionProjectId ??
      (overrides?.setSessionProjectId || overrides?.inheritSessionProjectId
        ? undefined
        : (sessionKey) => {
            deleteSessionProjectIds([sessionKey]);
          }),
    ...(overrides?.startProject ? { startProject: overrides.startProject } : {}),
    projectOf: overrides?.projectOf ?? ((sessionKey) => sessionIndexGet(sessionKey)?.projectId),
    resolveAgentProjectScope: overrides?.resolveAgentProjectScope ?? agentProjectScopeResolver,
    applySessionHandOver: overrides?.applySessionHandOver ?? applySessionHandOver,
    labelTakeover: overrides?.labelTakeover ?? {
      plan: planLabelTakeover,
      claim: claimLabelFromHolder,
      positionAgent: positionAgentBelow,
      inheritPins: inheritPositionPins,
      takeInputs: takePositionInputs,
      settle: settlePositionTakeOver,
      carryInputs: carryPositionInputs,
    },
    arcTeams: overrides?.arcTeams ?? {
      read: readArcTeamEntryFromStore,
      write: writeArcTeam,
      findLead: findArcTeamLeadInTree,
      isAbove: (ancestorKey, sessionKey) => isSessionAncestor({ ancestorKey, sessionKey }),
    },
    teams: overrides?.teams ?? START_TEAM_DEPS,
    ...(overrides?.takeOnCard ? { takeOnCard: overrides.takeOnCard } : {}),
    ...(overrides?.stampHelperOwnerAuthority ? { stampHelperOwnerAuthority: overrides.stampHelperOwnerAuthority } : {}),
    pairWith: overrides?.pairWith ?? { write: writePairedWith },
  };
  // `approved` is the operator's yes on a take-on card for this very send (below), and `internal` carries
  // runtime-only start flags (`nativeSessionTarget`), passed only by this runtime: never arguments the agent can give.
  const run = async (
    args: Record<string, unknown>,
    _onUpdate?: AgentToolUpdateCallback<unknown>,
    approved?: ApprovedTakeOn,
    internal?: InternalStart,
  ): Promise<AgentToolResult<unknown>> => {
    // Tool instances live for the whole embedded attempt, but site_admin can
    // change A2A policy during that attempt. Resolve against the current
    // config for every execution so grants and revocations apply immediately.
    let context = resolveAgentChatToolContext(options);
    const requesterAccess = checkAgentChatRequesterAccess(context);
    if (!requesterAccess.ok) {
      return jsonResult({ status: requesterAccess.status, error: requesterAccess.error });
    }
    const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "send";
    if (!TEAM_CHAT_ACTIONS.has(action)) {
      return jsonResult({ status: "error", error: `Unsupported action: ${action}` });
    }
    // The org view's line for a message, held as a journal entry's is (`journal/headline-field.ts`), and
    // checked before any thread is opened, so a refused one leaves nothing behind. Carried on a local start
    // or send. A send to another instance keeps it on this instance's own copy and says it goes no further, and
    // a post has no line for one and says so (`headline-warnings.ts`): a message is never refused for want of
    // a place to put its headline. A harness agent's start never reaches here (`start-harness.ts`).
    const headline = parseHeadlineField(
      action === "start" || action === "send" || action === "post" ? args.headline : undefined,
      JOURNAL_LIMITS.noteInputChars,
    );
    if (!headline.ok) {
      return jsonResult({ status: "error", error: headline.message });
    }
    // The turn's own chain, or further when a teammate message reached the turn since it started (a steer into a
    // busy agent, a harness's turn): the loop limit counts the exchange, not the turn (`team-chat-turn-chain.ts`).
    const parentChain = teamChatTurnChain(
      context.requesterSessionKey,
      normalizeTeamChatCausalChain(options.teamChatChain),
    );
    // Where the sending turn came from (`sessions/message-origin.ts`), read
    // once with the context (`agents/harness-permissions/drive.ts`).
    let senderOrigin: TurnOrigin = context.senderOrigin;
    // A harness send this agent took over from an outside-labelled turn (`harness-permissions/take-over.ts`).
    let takenOverMessage: string | undefined;
    if (action === "send") {
      context = { ...context, sendReplyTo: normalizeReplyTo(args.replyTo) ?? [] };
    }

    // THE REMOTE ARM, BEFORE ANYTHING LOCAL IS LOOKED UP OR PREPARED. An agent
    // that runs on another instance has no local session, so every lookup below
    // -- the pair-thread search, the target probe, the durable thread row, the
    // run mark, the delivery -- is addressed to something that does not exist.
    // `remote-teammate.ts` carries what a team thread IS when one end runs
    // elsewhere; `kind: "local"` is every existing call and changes nothing.
    const remote = await answerRemoteTeammateAction({ action, args, context, parentChain });
    if (remote.kind === "refused") {
      return remote.hopLimit
        ? chainHopLimitResult(parentChain, args.threadId)
        : jsonResult({ status: "error", error: remote.error });
    }
    if (remote.kind === "answered") {
      const kept = keepHeadlineHere(remote, headline.value);
      return publicResult(kept.payload, kept.teamChatMessages);
    }

    // THE SHARING SIDE'S ARM, ABOVE THE SAME LOOKUPS FOR THE SAME REASON. In a
    // chat another instance started, a send to the chat's OWN key is a message
    // to whoever started it; below here that key is refused as the calling
    // session. `kind: "local"` is every other call, in every other chat.
    const hosted = answerHostedPeerSend({ action, args, context, parentChain });
    if (hosted.kind === "refused") {
      return hosted.hopLimit
        ? chainHopLimitResult(parentChain, args.threadId)
        : jsonResult({ status: "error", error: hosted.error });
    }
    if (hosted.kind === "answered") {
      const kept = keepHeadlineHere(hosted, headline.value);
      return publicResult(kept.payload, kept.teamChatMessages);
    }

    // Before any thread is opened, so a refused one leaves nothing behind.
    const stopRefusal = action === "send" ? stopAsMessageRefusal(args.message) : undefined;
    if (stopRefusal) {
      return jsonResult({ status: "error", error: stopRefusal });
    }

    if (action === "status" && typeof args.threadId !== "string") {
      const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
      const thread = agentId
        ? findPairTeamChatThread({
            requesterSessionKey: context.requesterSessionKey,
            targetAgentId: normalizeAgentId(agentId),
          })
        : undefined;
      return thread
        ? publicResult({ status: "ok", thread: teamChatThreadStatus(thread) })
        : jsonResult({ status: "error", error: "Thread not found." });
    }

    let startTeam: StartTeam | undefined;
    // The start named only the label of a session below, whose agent it is then for.
    let agentFromLabel = false;
    // The model and effort `start` named for the session it is about to
    // create. Checked HERE, before anything is created: a refusal that arrives
    // after the session exists leaves a teammate to clean up, and the whole
    // point of the strict pin is that nothing is silently substituted. Only
    // `start` creates a session, so only `start` can carry a pin.
    let pin: TeamChatSessionPin | undefined;
    let handOver: SessionHandOver | undefined;
    // Its compaction settings, checked here by the applier sessions.patch runs
    // and written with its parentage, before its first turn.
    let compaction: CompactionSettings | undefined;
    // The team the new session joins (arc) and its role.
    let arcPlace: { team?: string; role?: string } = {};
    // The project `start` named for its new chat, when it is not the starter's (`start-project.ts`).
    let startProjectId: string | undefined;
    // Explicit account pool `start` named (already cross-payer checked).
    let explicitStartPoolId: string | undefined;
    let explicitStartPoolAssignedBy: "operator" | "agent" | "inherited" = "agent";
    // Optional paired partner (`pairWith`), validated before creating the session.
    let pairWith: ResolvedPairTarget | undefined;
    if (action === "start") {
      if (isTeamChatStartLimitReached(context.requesterSessionKey)) {
        return jsonResult({
          status: "error",
          code: "team_chat_causal_hop_limit",
          error: startLoopLimitError(),
          ...(parentChain ? { chain: parentChain } : {}),
          maxHops: TEAM_CHAT_MAX_CAUSAL_HOPS,
          hopsRemaining: 0,
        });
      }
      // A team and a placement are resolved inside a project, the starter's; refused beside a project of its own.
      if (
        args.project !== undefined &&
        args.project !== null &&
        (args.team !== undefined || args.among !== undefined)
      ) {
        return jsonResult({
          status: "error",
          error:
            "project does not go with team or among yet: they are resolved inside the starter's project. Name the agent, or leave project out. Nothing was started.",
        });
      }
      // The start's own shape, refused before placement asks a model about it.
      const namedModel = typeof args.model === "string" ? args.model.trim() : "";
      const namedEffort = typeof args.effort === "string" ? args.effort.trim() : "";
      if (args.auto === true) {
        // Auto chooses both, from the new chat's first message. The decision
        // model's availability is checked where the start flag is written
        // (sessions.patch), inside the rollback that removes the half-made chat.
        if (namedModel || namedEffort) {
          return jsonResult({
            status: "error",
            error: "auto chooses the model and the effort: name neither beside it, or leave auto off.",
          });
        }
        pin = { auto: true };
      }
      if (namedEffort) {
        const checked = resolveNamedEffortChoice(namedEffort);
        if (!checked.ok) {
          return jsonResult({ status: "error", error: checked.refusal.message });
        }
        pin = { ...pin, effort: checked.effort };
      }
      if (namedModel) {
        // No pre-flight here: the pin is written by `sessions.patch` on the
        // same call that records the parentage, inside the rollback that
        // deletes the half-made session, and that write IS the catalogue
        // check every other pin goes through. Checking twice would mean two
        // catalogues and two vocabularies -- the defect the inventory named.
        pin = { ...pin, model: namedModel };
      }
      const readCompaction = readCompactionSettingsParam(args.compaction);
      if (!readCompaction.ok) {
        return jsonResult({ status: "error", error: readCompaction.message });
      }
      compaction = readCompaction.settings;
      // What the new session costs is decided only by a turn from inside this
      // installation, by the `compaction` tool's rule.
      if (compaction) {
        const refusal = compactionSettingsTurnRefusal(
          context.requesterSessionKey
            ? {
                sessionKey: context.requesterSessionKey,
                sandboxed: options.sandboxed,
                runId: options.runId,
                senderIsOwner: options.senderIsOwner,
                ownerAuthoritySource: options.ownerAuthoritySource,
              }
            : undefined,
        );
        if (refusal) {
          return jsonResult({ status: "forbidden", error: refusal.message });
        }
      }
      // Outside turns cannot attach hand-over pins, skills or tools to a newly
      // started teammate session; inside turns keep full hand-over support.
      const hasRawHandOverArg = [
        args.pinnedFiles,
        args.pinnedText,
        args.skills,
        args.tools,
        args.preCompactionPins,
        args.postCompactionPins,
      ].some((value) => (Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null));
      if (
        hasRawHandOverArg &&
        (context.outsideTurn ||
          context.senderOrigin.sessionRefused === true ||
          context.senderOrigin.unreadable === true)
      ) {
        return jsonResult({
          status: "forbidden",
          code: OUTSIDE_TURN_ERROR_CODE,
          error: OUTSIDE_TURN_REFUSAL_MESSAGE,
        });
      }
      // What the new session is handed, refused here by shape before anything
      // is created; the files and tools themselves are checked once its row
      // exists (`createTeamChatSession`).
      const readHandOver = readSessionHandOver({
        pinnedFiles: args.pinnedFiles,
        pinnedText: args.pinnedText,
        skills: args.skills,
        tools: args.tools,
        preCompactionPins: args.preCompactionPins,
        postCompactionPins: args.postCompactionPins,
      });
      if (!readHandOver.ok) {
        return jsonResult({ status: "error", error: readHandOver.message });
      }
      handOver = isEmptyHandOver(readHandOver.value) ? undefined : readHandOver.value;
      // The team the new session joins (arc) and its role, refused by shape
      // before anything is created, as the hand-over above.
      const arcStart = parseArcStart(args);
      if (!arcStart.ok) {
        return jsonResult({ status: "error", error: arcStart.message });
      }
      arcPlace = arcStart.value;
      // A label a session below holds is a position, so a start that gives it
      // and names no agent is for that session's agent (`start-position.ts`).
      const position = resolveStartPosition({ args, context, deps, options });
      if (!position.ok) {
        return position.result;
      }
      if (position.agentId) {
        agentFromLabel = true;
        args = { ...args, agentId: position.agentId };
      }
      // Where the new chat is filed, refused before anything exists and before the placement model is asked
      // (`start-project.ts`). A project names the agent: placement chooses inside the starter's own project.
      if (args.project !== undefined && args.project !== null) {
        const named = typeof args.agentId === "string" ? args.agentId.trim() : "";
        if (!named) {
          return jsonResult({
            status: "error",
            error:
              "project needs the agent to start: name it with agentId (placement chooses inside the starter's own project). Nothing was started.",
          });
        }
        const filing = readStartProject(
          { raw: args.project, starterKey: context.requesterSessionKey, targetAgentId: named },
          deps.startProject,
        );
        if (!filing.ok) {
          return jsonResult({ status: filing.status, error: filing.error });
        }
        startProjectId = filing.projectId;
      }
      if (typeof args.poolId === "string" && args.poolId.trim()) {
        try {
          explicitStartPoolId = normalizeAccountPoolId(args.poolId);
        } catch {
          return jsonResult({
            status: "error",
            error: `Invalid poolId "${args.poolId}". Nothing was started.`,
          });
        }
        const linePoolId = phoneLineCallPool(context.requesterSessionKey);
        if (linePoolId && linePoolId !== explicitStartPoolId) {
          return jsonResult({
            status: "error",
            error: `This phone call pays from account pool "${linePoolId}", and so does every helper it starts. Leave poolId out. Nothing was started.`,
          });
        }
        const targetPool =
          explicitStartPoolId === DEFAULT_ACCOUNT_POOL_ID
            ? (readAccountPool(DEFAULT_ACCOUNT_POOL_ID) ?? {
                id: DEFAULT_ACCOUNT_POOL_ID,
                name: DEFAULT_ACCOUNT_POOL_NAME,
                isDefault: true,
              })
            : readAccountPool(explicitStartPoolId);
        if (!targetPool) {
          return jsonResult({
            status: "error",
            error: `Account pool "${explicitStartPoolId}" does not exist. Nothing was started.`,
          });
        }
        const readSessionProjectForPool = (key: string): { projectId?: string; unreadable: boolean } => {
          const indexed = deps.projectOf(key)?.trim();
          if (indexed) {
            return { projectId: indexed, unreadable: false };
          }
          try {
            return {
              projectId: (deps.startProject?.sessionProject ?? getSessionProjectId)(key)?.trim() || undefined,
              unreadable: false,
            };
          } catch {
            return { projectId: undefined, unreadable: true };
          }
        };
        const effectiveProjectRead = startProjectId
          ? { projectId: startProjectId, unreadable: false }
          : readSessionProjectForPool(context.requesterSessionKey);
        if (effectiveProjectRead.unreadable) {
          return jsonResult({
            status: "error",
            error: "Could not read this session's project to verify the requested account pool. Nothing was started.",
          });
        }
        const effectiveProjectId = effectiveProjectRead.projectId;
        const project = effectiveProjectId ? getProject(effectiveProjectId) : null;
        const access = checkCrossPayerPoolAccess({ requestedPool: targetPool, project });
        let grantParentKey = context.requesterSessionKey;
        if (
          !access.allowed &&
          typeof args.label === "string" &&
          args.label.trim() &&
          typeof args.agentId === "string" &&
          args.agentId.trim()
        ) {
          const takeoverPlan = await deps.labelTakeover.plan({
            cfg: context.cfg,
            label: args.label.trim(),
            newSessionKey: `agent:${normalizeAgentId(args.agentId)}:subagent:a2a-pool-check`,
            callerSessionKey: context.requesterSessionKey,
            reach: resolveSubagentReach({
              sessionKey: context.requesterSessionKey,
              sandboxed: options.sandboxed,
              runId: options.runId,
              senderIsOwner: options.senderIsOwner,
            }),
          });
          if (takeoverPlan.kind === "refused") {
            return jsonResult({ status: "error", error: takeoverPlan.message });
          }
          if (takeoverPlan.kind === "planned") {
            grantParentKey = takeoverPlan.parentKey;
          }
        }
        const parentEntry = (() => {
          try {
            const { entry } = (options.loadSessionEntry ?? loadSessionEntry)(grantParentKey);
            return starterPoolRow({ sessionKey: grantParentKey, row: entry });
          } catch {
            return undefined;
          }
        })();
        const grantParentProjectRead = readSessionProjectForPool(grantParentKey);
        const alreadyApprovedOnParent = isChildCoveredByParentOperatorPool({
          poolId: explicitStartPoolId,
          parentSessionPoolId: parentEntry?.poolId,
          parentSessionPoolAssignedBy: parentEntry?.poolAssignedBy,
          parentSessionPoolInheritedFromOperator: rowPoolInheritedFromOperator(parentEntry)
            ? (true as const)
            : undefined,
          parentSessionPoolCoversChildren: parentEntry?.poolCoversChildren,
          parentProjectId: grantParentProjectRead.projectId,
          childProjectId: effectiveProjectId,
          parentProjectUnreadable: grantParentProjectRead.unreadable,
          childProjectUnreadable: effectiveProjectRead.unreadable,
        });
        const hasSpawnGrant =
          !alreadyApprovedOnParent &&
          !access.allowed &&
          hasPoolSpawnGrant(grantParentKey, explicitStartPoolId, access.projectId);
        if (alreadyApprovedOnParent) {
          explicitStartPoolAssignedBy = "inherited";
        } else if (hasSpawnGrant) {
          // Redeemed atomically by `sessions.patch` when the new child row is committed;
          // the parent session's own pool stays untouched.
          explicitStartPoolAssignedBy = "operator";
        } else if (!access.allowed) {
          const asked = await askForAccess({
            requesterId: context.requesterAgentId,
            change: {
              kind: "pool-assign",
              poolId: access.requestedPoolId,
              poolName: access.requestedPoolName,
              payerSummary: access.payerSummary,
              targetKind: "spawn",
              targetId: grantParentKey,
              coversChildren: true,
              ...(access.projectId ? { projectId: access.projectId } : {}),
              ...(access.projectName ? { projectName: access.projectName } : {}),
            },
            reason:
              typeof args.reason === "string" && args.reason.trim()
                ? args.reason.trim()
                : `Start a delegated teammate on account pool ${access.requestedPoolName} (${access.payerSummary}); this chat stays as it is.`,
            sessionKey: context.requesterSessionKey,
            operatorDeviceTurn: options.operatorDeviceTurn,
          });
          if (!asked.ok) {
            return jsonResult({
              status: "error",
              error: asked.message,
              requiresConfirmation: true,
              poolId: access.requestedPoolId,
              payerSummary: access.payerSummary,
            });
          }
          return jsonResult({
            status: "pending",
            requiresConfirmation: true,
            requestId: asked.requestId,
            question: asked.question,
            poolId: access.requestedPoolId,
            poolName: access.requestedPoolName,
            payerSummary: access.payerSummary,
            coversChildren: true,
            message: asked.message,
          });
        }
      }
      // The core team the new session works in, and, when the start names no
      // agent, the one placement chooses, which is then started as if named. A chat filed in another project joins
      // no team of the starter's: that team is a team of the starter's project.
      const resolvedTeam = await resolveStartTeam({
        args,
        context,
        deps,
        options,
        ...(startProjectId ? { filedElsewhere: true } : {}),
      });
      if (!resolvedTeam.ok) {
        return resolvedTeam.result;
      }
      startTeam = resolvedTeam.value;
      args = { ...args, agentId: startTeam.agentId };
      const paired = resolvePairWithTarget(
        { raw: args.pairWith, starterKey: context.requesterSessionKey },
        deps.pairWith?.resolve,
      );
      if (!paired.ok) {
        return jsonResult({ status: paired.status, error: paired.error });
      }
      pairWith = paired.pair;
    }

    const resolved = await resolveTeamChatThread({
      args,
      context,
      deps,
      forceNew: action === "start",
      projectChecked: startProjectId !== undefined,
      ...(action === "start" && internal?.nativeSessionTarget ? { nativeSessionTarget: true as const } : {}),
      // A harness send refused for its outside label alone reaches the take-over step below, not a refusal here.
      ...(action === "send" && options.takeOverTool ? { harnessTakeOver: true } : {}),
    });
    if (!resolved.ok) {
      return resolved.result;
    }
    const { oriented } = resolved;

    if ((action === "send" || action === "post") && oriented.senderSessionKey === oriented.recipientSessionKey) {
      return jsonResult({ status: "error", error: "Team chat cannot target the calling session." });
    }

    if (action === "open" || action === "status") {
      return publicResult({
        status: "ok",
        created: action === "open" ? resolved.created : undefined,
        thread: teamChatThreadStatus(oriented.thread),
      });
    }
    if (action === "set-label" || action === "wait" || action === "send" || action === "post") {
      // Resolving by agentId/sessionKey checks access while opening the thread.
      // start already checked agent-level access before creating its new key;
      // an existence-aware session guard cannot validate that key yet.
      // Existing threadIds must be checked again before any remote read or
      // mutation so later A2A revocations take effect within the same attempt.
      if (action === "send" && isHarnessSession(context.cfg, oriented.recipientSessionKey)) {
        const sender = {
          sessionKey: context.requesterSessionKey,
          sandboxed: context.requesterSandboxed,
          origin: senderOrigin,
          // A phone call never reaches a coding harness, whoever placed it: never taken over.
          ...(options.operatorDeviceTurn?.telephonyTurn ? { telephonyTurn: true } : {}),
        };
        // Only a send the inside rule refuses for the turn's outside label alone may be taken over (Frank, 27 Nov).
        if (approved && approved.targetSessionKey === oriented.recipientSessionKey) {
          // The operator said yes on the card for exactly this send: it goes out as the take-over decided.
          senderOrigin = approved.origin;
          context = { ...context, senderOrigin };
          takenOverMessage = approved.message;
        } else if (
          options.takeOverTool &&
          (await harnessTakeOverAvailable({
            cfg: context.cfg,
            targetSessionKey: oriented.recipientSessionKey,
            sender,
          }))
        ) {
          // Rule 2 of D-1127: a harness that can change things waits for the operator's yes, one card at a time.
          const target = harnessTakeOnTarget(oriented.recipientSessionKey, context.cfg);
          if (!target.readOnly && takeOnCardWaiting(context.requesterSessionKey)) {
            return jsonResult({ status: "forbidden", error: "take_on_card_waiting", message: TAKE_ON_CARD_BUSY });
          }
          const decision = await decideHarnessTakeOver(
            {
              // The call as the agent sent it: the runtime's own `__` fields are not part of it.
              confirm: toolCallConfirmOf(
                options.takeOverTool,
                Object.fromEntries(Object.entries(args).filter(([key]) => !key.startsWith("__"))),
              ),
              sender,
              runId: options.runId?.trim() ?? "",
              targetSessionKey: oriented.recipientSessionKey,
              brief: typeof args.message === "string" ? args.message.trim() : "",
              quoted: typeof args.quoted === "string" ? args.quoted : undefined,
            },
            { readRecentInbound: readRecentInboundTexts },
          );
          if (decision.kind === "answer") {
            return jsonResult({ status: "forbidden", error: decision.code, message: decision.message });
          }
          if (!target.readOnly) {
            return askOperatorForTakeOn({
              args,
              target,
              targetSessionKey: oriented.recipientSessionKey,
              decision,
              brief: typeof args.message === "string" ? args.message.trim() : "",
              quoted: typeof args.quoted === "string" ? args.quoted : undefined,
              ...(headline.value.headline ? { headline: headline.value.headline } : {}),
            });
          }
          senderOrigin = decision.origin;
          context = { ...context, senderOrigin };
          takenOverMessage = decision.message;
        }
      }
      const access = await checkAgentChatTargetAccess({
        context,
        targetSessionKey: oriented.recipientSessionKey,
      });
      if (!access.ok) {
        return jsonResult({ status: access.status, error: access.error });
      }
      if (action === "send" && isTeamChatPairLimitReached(oriented.senderSessionKey, oriented.recipientSessionKey)) {
        const trustedOutside = Boolean(
          trustedOutsideRoute(context, oriented.recipientSessionKey, context.sendReplyTo ?? []),
        );
        return jsonResult({
          status: "error",
          code: "team_chat_causal_hop_limit",
          error: pairLoopLimitError(),
          ...(trustedOutside
            ? {}
            : {
                threadId: oriented.thread.threadId,
                ...(parentChain ? { chain: parentChain } : {}),
              }),
          maxHops: TEAM_CHAT_MAX_CAUSAL_HOPS,
          hopsRemaining: 0,
        });
      }
    }
    if (action === "set-label") {
      const label = typeof args.newLabel === "string" ? args.newLabel.trim() : "";
      if (!label) {
        return jsonResult({ status: "error", error: "newLabel is required." });
      }
      try {
        await deps.callGateway({
          method: "sessions.patch",
          params: { key: oriented.recipientSessionKey, label },
          timeoutMs: 10_000,
        });
        return publicResult({
          status: "ok",
          threadId: oriented.thread.threadId,
          sessionKey: oriented.recipientSessionKey,
          label,
        });
      } catch (error) {
        return jsonResult({
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (action === "wait") {
      const requestedRunId = typeof args.runId === "string" ? args.runId.trim() : "";
      const threadRunId = oriented.thread.lastRunId?.trim() || "";
      if (!threadRunId) {
        return jsonResult({ status: "error", error: "Thread has no run to wait for." });
      }
      if (requestedRunId && requestedRunId !== threadRunId) {
        return jsonResult({ status: "error", error: "runId does not belong to this thread." });
      }
      const runId = threadRunId;
      const timeoutSeconds =
        typeof args.timeoutSeconds === "number" && Number.isFinite(args.timeoutSeconds)
          ? Math.min(TEAM_CHAT_SYNC_WAIT_MAX_SECONDS, Math.max(0, args.timeoutSeconds))
          : TEAM_CHAT_SYNC_WAIT_MAX_SECONDS;
      const waited = await waitForRunStatus({
        deps,
        runId,
        timeoutMs: Math.floor(timeoutSeconds * 1_000),
        readerSessionKey: options.agentSessionKey,
        sandboxed: options.sandboxed,
        outsideTurn: context.outsideTurn || options.senderIsOwner === false,
        senderIsOwner: options.senderIsOwner,
        callerRunId: options.operatorDeviceTurn?.runId ?? options.runId,
      });
      return publicResult({
        ...waited,
        runId,
        threadId: oriented.thread.threadId,
        sessionKey: oriented.recipientSessionKey,
      });
    }
    if (action !== "start" && action !== "send" && action !== "post") {
      return jsonResult({ status: "error", error: `Unsupported action: ${action}` });
    }

    const brief = typeof args.message === "string" ? args.message.trim() : "";
    const message = brief ? (takenOverMessage ?? withQuotedText(brief, args.quoted)) : "";
    if (!message) {
      return jsonResult({ status: "error", error: "message is required." });
    }
    if (action === "post") {
      const posted = await queueTeamChatPost({
        oriented,
        message,
        context,
        chain: parentChain,
        readArcTeam: deps.arcTeams.read,
        senderOrigin,
        postId: typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined,
        jobId: typeof args.jobId === "string" ? args.jobId.trim() || undefined : undefined,
        taskId: typeof args.taskId === "string" ? args.taskId.trim() || undefined : undefined,
      });
      if (!posted.ok) {
        return posted.result;
      }
      return publicResult(
        {
          status: "posted",
          postId: posted.postId,
          thread: teamChatThreadStatus(posted.exchange.thread),
          sessionKey: posted.exchange.incoming.toSessionKey,
          ...senderRedactionFields(posted.exchange.redacted),
          // A post's queued message has no line for a headline (`headline-warnings.ts`).
          ...postHeadlineWarning(headline.value),
        },
        [
          {
            message,
            teamChat: posted.exchange.outgoing,
            provenance: {
              kind: "inter_session",
              sourceSessionKey: posted.exchange.outgoing.fromSessionKey,
              sourceTool: "teammate",
              ...turnProvenanceStamp(senderOrigin),
              ...harnessDriverStamp(
                posted.exchange.outgoing.fromSessionKey,
                posted.exchange.incoming.toSessionKey,
                context.cfg,
              ),
            },
          },
        ],
      );
    }
    const jobId = typeof args.jobId === "string" ? args.jobId.trim() || undefined : undefined;
    const taskId = typeof args.taskId === "string" ? args.taskId.trim() || undefined : undefined;
    if (action !== "start") {
      for (const key of [
        "model",
        "effort",
        "auto",
        "compaction",
        "title",
        "description",
        "pinnedFiles",
        "pinnedText",
        "skills",
        "tools",
        "arcDivision",
        "arcTeam",
        "role",
        "team",
        "among",
        "project",
        "poolId",
        "pairWith",
      ] as const) {
        if (args[key] !== undefined) {
          // Named where it cannot apply. Refuse with the alternative in the
          // sentence, the same shape as the `label` refusal on the tool: only
          // `start` creates a session, and a live session's model is the
          // session's own to change.
          return jsonResult({
            status: "error",
            error: NON_START_FIELD_REFUSALS[key](action),
          });
        }
      }
    }
    const chain = nextTeamChatWakeChain(parentChain);
    const started = await startTeamChatExchange({
      ...(startProjectId ? { projectId: startProjectId } : {}),
      ...(explicitStartPoolId ? { poolId: explicitStartPoolId, poolAssignedBy: explicitStartPoolAssignedBy } : {}),
      // What the new chat is called and what it is for, in the starter's own
      // words. Only `start` creates a session, so only `start` carries them;
      // the message's first line names a chat nobody titled.
      identity:
        action === "start"
          ? {
              title: spawnChatTitle({
                title: typeof args.title === "string" ? args.title : undefined,
                task: message,
              }),
              description: spawnChatDescription(typeof args.description === "string" ? args.description : undefined),
              ...(typeof args.label === "string" && args.label.trim() ? { label: args.label.trim() } : {}),
              ...arcPlace,
              ...(startTeam?.coreTeam ? { coreTeam: startTeam.coreTeam } : {}),
              ...(startTeam?.memberRole ? { memberRole: startTeam.memberRole } : {}),
            }
          : undefined,
      handOver,
      oriented,
      message,
      context,
      options,
      deps,
      chain,
      senderOrigin,
      replyTo: normalizeReplyTo(args.replyTo),
      idempotencyKey:
        typeof args.__deliveryIdempotencyKey === "string"
          ? args.__deliveryIdempotencyKey
          : typeof args.idempotencyKey === "string"
            ? args.idempotencyKey
            : undefined,
      jobId,
      taskId,
      ...(headline.value.headline ? { headline: headline.value.headline } : {}),
      pin,
      ...(compaction ? { compaction } : {}),
      ...(pairWith ? { pairWith } : {}),
      ...(internal?.nativeSessionTarget === true
        ? { nativeSessionTarget: true as const, harnessChosenBy: internal.harnessChosenBy }
        : {}),
      ...(internal?.startAuto ? { startAuto: internal.startAuto } : {}),
    });
    if (!started.ok) {
      return started.result;
    }
    const exchange = started.exchange;
    // `TeamChatRecord.toSessionKey` is optional on the shared record type; fall back to the resolved local
    // orientation, and any remaining blank key fails closed inside the counter (never "no limit").
    const senderSessionKey = exchange.outgoing.fromSessionKey || oriented.senderSessionKey;
    const recipientSessionKey = exchange.incoming.toSessionKey || oriented.recipientSessionKey;
    const localCount =
      action === "start"
        ? exchange.duplicate
          ? teamChatStartCount(senderSessionKey)
          : recordTeamChatStart(senderSessionKey, recipientSessionKey)
        : exchange.duplicate
          ? teamChatPairCount(senderSessionKey, recipientSessionKey)
          : recordTeamChatPairSend(senderSessionKey, recipientSessionKey);
    const outgoingDescriptor: TeamChatMessageDescriptor = {
      message,
      teamChat: exchange.outgoing,
      provenance: {
        kind: "inter_session",
        sourceSessionKey: exchange.outgoing.fromSessionKey,
        sourceTool: "teammate",
        ...turnProvenanceStamp(senderOrigin),
        ...harnessDriverStamp(exchange.outgoing.fromSessionKey, exchange.incoming.toSessionKey, context.cfg),
      },
    };

    // A trusted contact's chat is told that the message was taken, and nothing of the operator's chat it went to.
    if (exchange.trustedOutside) {
      return publicResult(
        {
          status: "accepted",
          replyId: exchange.replyId,
          ...senderRedactionFields(exchange.redacted),
          ...(headline.value.warning ? { warning: headline.value.warning } : {}),
        },
        [outgoingDescriptor],
      );
    }

    // A busy coding harness: whether its running turn takes the message or it waits for a turn of its own, so the
    // sender is told which (24 Nov 2026: "accepted" alone read as delivered for half an hour).
    const outlook =
      action === "send" && exchange.incoming.toSessionKey
        ? await harnessDeliveryOutlook({
            cfg: context.cfg,
            sessionKey: exchange.incoming.toSessionKey,
            inputProvenance: outgoingDescriptor.provenance,
          })
        : undefined;
    // A stopped session the sender cannot resume: it has the message but will not run, so the sender is told
    // (A-1125-42), rather than reading "accepted" as on its way.
    const stopped =
      action === "send" && exchange.incoming.toSessionKey
        ? readStoppedTarget(exchange.incoming.toSessionKey, exchange.outgoing.fromSessionKey, {
            messageChars: message.length,
            replyId: exchange.replyId,
          })
        : undefined;
    const waitsForComputer = typeof outlook === "object" && "queued" in outlook && outlook.queued === "computer_away";
    if (waitsForComputer && !stopped) {
      // This answer tells the sender, so the queue does not tell it again.
      noteComputerWaitTold(exchange.deliveryId);
    }
    // An embedded target with a running turn that cannot take this message mid-turn (T-7e2c9a14b5f3): tell the sender
    // it is queued behind the running turn and why (`origin_mismatch` or `busy`), instead of plain "accepted".
    const targetSessionKey = exchange.incoming.toSessionKey;
    const activeTargetRun =
      action === "send" && targetSessionKey ? findActiveEmbeddedRunForChat([targetSessionKey]) : undefined;
    const targetEntry = targetSessionKey ? readTargetEntry(targetSessionKey, options.loadSessionEntry) : undefined;
    const embeddedQueued =
      action === "send" && targetSessionKey && !outlook && !stopped
        ? embeddedDeliveryOutlook({
            sessionKey: targetSessionKey,
            sessionId: activeTargetRun?.sessionId ?? targetEntry?.sessionId,
            inputProvenance: exchange.deliveredProvenance ?? outgoingDescriptor.provenance,
          })
        : undefined;
    // Background turns paused for disk (T-1202): tell the sender immediately when their new turn will wait on a disk hold.
    const diskHold =
      (action === "start" || action === "send") && targetSessionKey && !outlook && !stopped
        ? diskHoldOutlook({
            sessionKey: targetSessionKey,
            entry:
              targetEntry ??
              (action === "start"
                ? { spawnedBy: exchange.outgoing.fromSessionKey, ...(exchange.role ? { role: exchange.role } : {}) }
                : undefined),
            activeRunWillSteer: Boolean(activeTargetRun) && embeddedQueued === undefined,
          })
        : undefined;
    // From the harness's lead, a new turn on a coder carrying a large context: the advice to use a fresh one (R3).
    const reuseAdvice =
      action === "send" && exchange.incoming.toSessionKey && !stopped
        ? harnessReuseAdviceFor({
            outlook,
            sessionKey: exchange.incoming.toSessionKey,
            fromSessionKey: exchange.outgoing.fromSessionKey,
            readEntry: readTargetEntry,
          })
        : undefined;
    // Show the target's waiting queue (count, oldest age, origins) to the sender whenever other rows are already
    // waiting or this send itself is queued behind a running turn, gated on the same reach check as action=queue
    // (T-7e2c9a14b5f3 item 5). Aggregate metadata only; sends themselves are never refused here.
    const rawTargetQueue =
      action === "send" &&
      exchange.incoming.toSessionKey &&
      !stopped &&
      canSeeTargetQueueSummary(context.requesterSessionKey, options)
        ? tryReadSessionInputQueueSummary(exchange.incoming.toSessionKey)
        : undefined;
    // The start named no agent, and placement or the label's holder gave one: it always runs on Arc, also where that
    // agent's first model names a harness.
    const placedOnArc =
      startTeam?.agentId && (startTeam.placement || agentFromLabel)
        ? placedStartOnArcNote(startTeam.agentId, startProjectId ?? getSessionProjectId(context.requesterSessionKey))
        : undefined;
    const warnings = [placedOnArc, headline.value.warning].filter((line): line is string => Boolean(line));
    const harnessQueued = Boolean(outlook && typeof outlook === "object" && "queued" in outlook);
    const targetQueue =
      rawTargetQueue && (rawTargetQueue.count > 1 || Boolean(embeddedQueued) || harnessQueued)
        ? rawTargetQueue
        : undefined;
    return publicResult(
      {
        status: "accepted",
        ...senderRedactionFields(exchange.redacted),
        ...(outlook && !(waitsForComputer && stopped) ? harnessDeliveryFields(outlook) : {}),
        ...(embeddedQueued ? embeddedDeliveryFields(embeddedQueued) : {}),
        ...(diskHold ? diskHoldFields(diskHold) : {}),
        ...(targetQueue ? { targetQueue } : {}),
        ...(reuseAdvice ? { harnessReuseAdvice: reuseAdvice } : {}),
        ...stopped,
        runId: exchange.runId,
        replyId: exchange.replyId,
        deliveryId: exchange.deliveryId,
        hopsRemaining: remainingFromCount(localCount),
        thread: teamChatThreadStatus(exchange.thread),
        sessionKey: exchange.incoming.toSessionKey,
        // The ended session whose position the new one took, under its new label,
        // and what came with the position from it and what did not, counted.
        ...(exchange.replaced ? { replaced: exchange.replaced } : {}),
        ...(exchange.takenOver ? exchange.takenOver : {}),
        // An ended session outside the starter's tree that gave the label up, under its new label.
        ...(exchange.labelReleased ? { labelReleased: exchange.labelReleased } : {}),
        // The start's pins: the 64 KB warning, and a toolset's tools left out.
        ...(exchange.pins ? { pins: exchange.pins } : {}),
        ...(exchange.team ? { arcDivision: exchange.team } : {}),
        ...(exchange.role ? { role: exchange.role } : {}),
        ...(exchange.pairedWith ? { pairedWith: exchange.pairedWith } : {}),
        // The core team it works in, and what placement did when it chose the agent.
        ...(exchange.coreTeam ? { team: exchange.coreTeam } : {}),
        ...(startTeam?.placement ? { placement: startTeam.placement } : {}),
        ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
      },
      [outgoingDescriptor],
    );
  };

  /**
   * A taken-over send to a harness that can change things (rule 2 of D-1127): the operator's card is raised and the
   * agent is answered at once that it waits, so its turn does not block on the card. On the operator's yes the send
   * goes out as the take-over decided; on a no, or no answer in time, nothing is sent. Either way the agent is told in
   * its chat, on the card's own lifecycle (`exec-approval`, by the card's id).
   */
  function askOperatorForTakeOn(params: {
    args: Record<string, unknown>;
    target: HarnessTakeOnTarget;
    targetSessionKey: string;
    decision: { origin: TurnOrigin; message: string; reason: string };
    brief: string;
    quoted?: string;
    headline?: string;
  }): AgentToolResult<unknown> {
    const context = resolveAgentChatToolContext(options);
    const sessionKey = context.requesterSessionKey;
    const id = randomUUID();
    // Names, never ids, in what the operator sees (Frank's rule; the Arc lead, 27 Nov 2026 13:55). Every part as the
    // harness would get it: nothing in it is masked or cut.
    const harness = params.target.agentId ? resolveAgentName(context.cfg, params.target.agentId) : "a coding harness";
    const line = harnessTakeOnCardLine({
      agentName: resolveAgentName(context.cfg, context.requesterAgentId),
      harnessName: harness,
      target: params.target,
      brief: params.brief,
      reason: params.decision.reason,
      ...(params.quoted ? { quoted: params.quoted } : {}),
      ...(params.headline ? { headline: params.headline } : {}),
    });
    const turn = {
      sessionKey,
      ...(options.runId ? { runId: options.runId } : {}),
      ...(options.operatorDeviceTurn?.spawnedBy ? { spawnedBy: options.operatorDeviceTurn.spawnedBy } : {}),
      agentId: context.requesterAgentId,
    };
    const tell = async (event: "completed" | "denied" | "expired", text: string) => {
      try {
        await deps.deliverSessionInput({
          sessionKey,
          idempotencyKey: `take-on-card:${id}`,
          steerMode: "defer",
          input: {
            kind: "system",
            type: "exec-approval",
            text,
            severity: event === "completed" ? "info" : "warn",
            rollupKey: `exec-approval:${id}`,
            modelContextLimit: 1,
            data: { source: "take-on", event, approvalId: id, command: line, host: "gateway" },
          },
          delivery: { deliver: false },
        });
      } catch (error) {
        log.warn(
          `evt=take-on-card-tell-failed session=${sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
        );
      }
    };
    const answered = raiseTakeOnApprovalCard({ id, line, turn, agentId: context.requesterAgentId }, deps.takeOnCard);
    void answered.then(async (answer) => {
      if (answer === "yes") {
        const sent = await run(params.args, undefined, {
          targetSessionKey: params.targetSessionKey,
          origin: params.decision.origin,
          message: params.decision.message,
        }).catch(() => undefined);
        const status = (sent?.details as { status?: unknown } | undefined)?.status;
        await tell(
          "completed",
          status === "accepted"
            ? `The operator said yes on the card, and your message to ${harness} was sent as your own work. Continue the task.`
            : `The operator said yes on the card, but your message to ${harness} could not be sent` +
                (typeof status === "string" ? ` (${status})` : "") +
                ". Nothing was sent. Do not retry it automatically.",
        );
        return;
      }
      await tell(
        answer === "expired" ? "expired" : "denied",
        answer === "expired"
          ? `Nobody answered the card in time, so your message to ${harness} was not sent. Nothing was sent. Continue the task without it.`
          : answer === "busy"
            ? TAKE_ON_CARD_BUSY
            : `The operator said no on the card, so your message to ${harness} was not sent. Nothing was sent. Continue the task without it.`,
      );
    });
    return jsonResult({
      status: "pending",
      error: "take_on_card_pending",
      message:
        `${harness} can change things on the computer it runs on, so taking this work on needs the operator's own yes ` +
        "on a card. The card is raised; nothing has been sent yet. You will be told in this chat when they answer: on " +
        "a yes your message goes out as your own work, on a no or no answer in time nothing is sent. Do not send it " +
        "again meanwhile.",
      approvalId: id,
    });
  }

  return (args: Record<string, unknown>, onUpdate?: AgentToolUpdateCallback<unknown>, internal?: InternalStart) =>
    run(args, onUpdate, undefined, internal);
}

/** What this runtime decided of a start before it runs: never an argument an agent can give. */
type InternalStart = {
  nativeSessionTarget?: true;
  harnessChosenBy?: HarnessChosenBy;
  /** Auto's answer before the chat's place was settled on Arc, for its row. */
  startAuto?: StartAutoAnswer;
};

/** The operator's yes on a take-on card, for one send: where it goes, and as what. */
type ApprovedTakeOn = { targetSessionKey: string; origin: TurnOrigin; message: string };

export const __testing = {
  setAgentProjectScopeResolver(resolver?: typeof resolveAgentProjectScope) {
    agentProjectScopeResolver = resolver ?? resolveAgentProjectScope;
  },
};

/** The stopped-session fields for a send's result (`stopped-target.ts`), from the target's row; none when unread. */
/** The target's row, or undefined when it cannot be read: what reads it only advises. */
function readTargetEntry(
  sessionKey: string,
  loader: typeof loadSessionEntry = loadSessionEntry,
): SessionEntry | undefined {
  try {
    return loader(sessionKey).entry;
  } catch {
    return undefined;
  }
}

function readStoppedTarget(
  toSessionKey: string,
  fromSessionKey: string | undefined,
  message: { messageChars: number; replyId: string | undefined },
): ReturnType<typeof stoppedTargetFields> {
  try {
    return stoppedTargetFields({
      entry: loadSessionEntry(toSessionKey).entry,
      fromSessionKey,
      senderHalted: fromSessionKey ? isSessionHalted(fromSessionKey) : false,
      messageChars: message.messageChars,
      ...(message.replyId ? { replyId: message.replyId } : {}),
    });
  } catch {
    return undefined;
  }
}
