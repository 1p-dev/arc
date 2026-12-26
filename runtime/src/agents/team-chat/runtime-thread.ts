import crypto from "node:crypto";
import { resolveSessionStorePathForAcp } from "../../acp/runtime/session-meta.js";
import { isCanonicalSubagentKey, isMailHookSessionKey } from "../../canon/outside-relay-targets.js";
import { sessionIndexGet } from "../../chat-catalog/session-index.js";
import type { CompactionSettings } from "../../config/compaction-settings.js";
import type { HarnessChosenBy, SessionEntry } from "../../config/sessions/types.js";
import type { callGateway } from "../../gateway/call.js";
import {
  extractInlineUserTextForLimit,
  formatAgentInlineUserTurnRejection,
  getInlineUserTurnRejection,
  INLINE_USER_TURN_LIMIT_BYTES,
  InlineUserTurnRejectedError,
} from "../../gateway/inline-user-turn-limit.js";
import { stampReportToLead } from "../../gateway/session-report-stamp.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";
import { resolveSessionStoreKey } from "../../gateway/session-utils.lookup.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { readJobOriginForSession } from "../../jobs/store/job-origin.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PluginRuntime } from "../../plugins/runtime/types.js";
import { getSessionProjectId, inheritSessionProjectId, setSessionProjectId } from "../../projects/store.js";
import { isAcpSessionKey, isSubagentSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import {
  appendReposSearchedLine,
  neutralizeForgedReposSearchedLines,
  reposSearchedFooterBytes,
  shouldAppendReposSearchedLine,
  stripReposSearchedFooter,
} from "../../search/searched-repos-record.js";
import { wrapExternalContent } from "../../security/external-content.js";
import type { findArcTeamLeadInTree, writeArcTeam } from "../../sessions/arc-team-store.js";
import {
  decideArcStartTeam,
  divisionIdTakenRefusal,
  readArcTeamPlace,
  type ArcTeamEntryReader,
} from "../../sessions/arc-team.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import {
  originToRecord,
  turnProvenanceStamp,
  type MessageOrigin,
  type TurnOrigin,
} from "../../sessions/message-origin.js";
import type { writePairedWith } from "../../sessions/paired-session-store.js";
import type { SessionHandOver } from "../../sessions/session-hand-over.js";
import {
  isA2aSessionKeyShape,
  isVoiceSessionKey,
  normalizeSessionKey,
  parseAgentSessionKey,
} from "../../sessions/session-key-utils.js";
import { cleanTagLabel } from "../../sessions/session-label.js";
import { leadKeyOf, starterKeyOf } from "../../sessions/session-lineage.js";
import { originOfSessionRow } from "../../sessions/session-origin.js";
import { writeSessionTarget } from "../../sessions/session-target-store.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import { writeSpawnChatTitle } from "../../sessions/spawn-chat-identity.js";
import type { TeamChatCausalChain, TeamChatRecord, TeamChatRunContext } from "../../sessions/team-chat.js";
import { type ScheduledJobsCarrier, scheduledJobsStamp } from "../../sessions/turn-scheduled-jobs.js";
import type { PlacementAnswer, PlacementRequest, TeamRef } from "../../teams/placement/types.js";
import type { Team } from "../../teams/types.js";
import { phoneLineCallPool } from "../../voice/phone-line-calls.js";
import { keepStartAuto, type StartAutoAnswer } from "../agent-harness/auto-before-start.js";
import { resolveAgentProfileId } from "../agent-profiles/resolve.js";
import { resolveAgentProjectScope } from "../agent-project-scope.js";
import type { HaltedInput } from "../halted-inputs.js";
import { harnessDriverStamp, isAuthorizedAcpSession } from "../harness-permissions/index.js";
import { type HelperStarterAuthority, stampHelperOwnerAuthority } from "../helper-owner-authority.js";
import { neutralizeOutsideText } from "../outside-text.js";
import { childStartBlockedByUnconfirmedPool, resolveInheritedPoolIdToStore } from "../routing/active-pool.js";
import { rowPoolInheritedFromOperator } from "../routing/session-pool-rule.js";
import { starterPoolRow } from "../routing/starter-pool-row.js";
import type { ApplySessionHandOver, HandOverNotes } from "../session-hand-over-apply.js";
import type { SessionInputRunDelivery } from "../session-input/types.js";
import type { HaltedWake } from "../session-wakes.js";
import { resolveSubagentReach, type SubagentReach } from "../subagent-reach.js";
import { jsonResult } from "../tools/common.js";
import { chatIsHosted, isSharedChatKey } from "../tools/policy/inside-session.js";
import type { TakeOnCardDeps } from "../tools/policy/take-on-card.js";
import { createSessionVisibilityGuard } from "../tools/sessions-helpers.js";
import type { claimLabelFromHolder } from "./label-claim.js";
import { LabelHeldError } from "./label-holder.js";
import type { LabelTakeoverPlan, planLabelTakeover, positionAgentBelow } from "./label-takeover.js";
import type { ResolvedPairTarget, ResolvePairWithDeps } from "./pair-with.js";
import {
  type carryPositionInputs,
  type inheritPositionPins,
  type PinsInherited,
  type PositionInputs,
  type PositionTakeOverReport,
  type settlePositionTakeOver,
  type takePositionInputs,
  withCarriedInputs,
} from "./position-takeover.js";
import { decideTeamChatReplyGuidance } from "./reply-guidance.js";
import { readSenderPlace } from "./sender-place.js";
import type { StartProjectDeps } from "./start-project.js";
import {
  isConfiguredOutsideRelayTarget,
  isConfiguredTrustedRelayHook,
  resolveAgentChatTarget,
  type AgentChatRuntimeOptions,
  type AgentChatToolContext,
  OUTSIDE_TEAM_CHAT_TARGET_REFUSAL,
} from "./target.js";
import {
  enqueueTeamChatPost,
  getTeamChatPost,
  getTeamChatThread,
  hasTeamChatThreadFrom,
  openTeamChatThread,
  recordTeamChatRun,
  type TeamChatThread,
  withTeamChatThreadLock,
} from "./thread-store.js";
import {
  isOperatorsOwnChat,
  TRUSTED_PERSON_CHAT_REFUSAL,
  type TrustedRoute,
  trustedPersonChatTakes,
  trustedRouteOf,
} from "./trusted-contact.js";
import {
  claimTrustedQuestion,
  forgetTrustedQuestion,
  recordTrustedQuestion,
  reopenTrustedQuestion,
} from "./trusted-questions.js";

const log = createSubsystemLogger("agents/team-chat");

export type TeamChatRuntimeDeps = {
  callGateway: typeof callGateway;
  /**
   * The operator's answer on a take-on card (`tools/policy/take-on-card.ts`): the exec approval card when left out.
   * Tests answer it here.
   */
  takeOnCard?: TakeOnCardDeps;
  /** Optional `pairWith` target resolution and persistence overrides for tests. */
  pairWith?: { resolve?: ResolvePairWithDeps; write?: typeof writePairedWith };
  deliverSessionInput: PluginRuntime["sessionInput"]["deliver"];
  inheritSessionProjectId: typeof inheritSessionProjectId;
  /** Files a new chat under the project a start named (`start-project.ts`), which it did not inherit. */
  setSessionProjectId: typeof setSessionProjectId;
  /** Removes a child's project assignment when a start rolls back after recording it before `sessions.patch`. */
  deleteSessionProjectId?: (sessionKey: string) => void;
  /** What the start's `project` is read against; the project store's when left out. */
  startProject?: StartProjectDeps;
  /** The project the catalogue holds for a session, or undefined when it holds none (`sessionIndexGet`). */
  projectOf: (sessionKey: string) => string | undefined;
  resolveAgentProjectScope: typeof resolveAgentProjectScope;
  /** Pins and kept skills `start` hands the session it creates (`session-hand-over-apply.ts`). */
  applySessionHandOver: ApplySessionHandOver;
  /** The owner flag a start carries to the chat it creates (`helper-owner-authority.ts`); the store's when left out. */
  stampHelperOwnerAuthority?: typeof stampHelperOwnerAuthority;
  /**
   * A label `start` names, taken from an ended session below the starter
   * (`label-takeover.ts`), and what comes with it (`position-takeover.ts`):
   * the holder's pins before the claim, and the rest after it.
   */
  labelTakeover: {
    plan: typeof planLabelTakeover;
    claim: typeof claimLabelFromHolder;
    positionAgent: typeof positionAgentBelow;
    inheritPins: typeof inheritPositionPins;
    takeInputs: typeof takePositionInputs;
    settle: typeof settlePositionTakeOver;
    carryInputs: typeof carryPositionInputs;
  };
  /** The new session's division, role and the division it leads (`sessions/arc-team-store.ts`). */
  arcTeams: {
    read: ArcTeamEntryReader;
    write: typeof writeArcTeam;
    findLead: typeof findArcTeamLeadInTree;
    /** Is `ancestorKey` strictly above `sessionKey` by the stored links? Left out, no start adds a manager to a division (`decideArcStartTeam`). */
    isAbove?: (ancestorKey: string, sessionKey: string) => boolean;
  };
  /**
   * Core teams on start (`start-team.ts`): the project's teams, the writer of
   * the team a new session works in (`sessions/session-core-team.ts`), and the
   * placement of work a start names no agent for (`teams/placement/`).
   */
  teams: {
    list: (projectId: string) => readonly Team[];
    writeSessionTeam: (params: { sessionKey: string; team: string }) => Promise<boolean>;
    place: (request: PlacementRequest) => Promise<PlacementAnswer>;
  };
};

type OrientedThread = {
  thread: TeamChatThread;
  senderAgentId: string;
  senderSessionKey: string;
  recipientAgentId: string;
  recipientSessionKey: string;
  firstContact: boolean;
};

/**
 * Whether sending to `targetSessionKey` is an answer to it: the session wrote to this one (it opened a team chat thread
 * to it) and could still write to it, or it is this session's lead. The project rule is for first contact: an answer
 * reaches only a session that already reached this one, whatever project it sits in, so a chat in a project that
 * links neither of its senders' agents can still answer them (A-1125-63). A thread is no standing licence: the first
 * contact's own rule is asked again at each answer, so a session whose project has since stopped linking this one's
 * agent is no longer answered, as it could no longer write. The lead covers what opens no thread: a harness start and
 * the `manager_respond` relay. A lead the session's starter chose answers whatever project it sits in; a manager a
 * move gave it is answered only inside one project the catalogue knows for both, as a move itself requires
 * (`decideArcMove`), since a move is not the session's own placement.
 */
function answersSender(params: {
  targetSessionKey?: string;
  context: AgentChatToolContext;
  deps: TeamChatRuntimeDeps;
}): boolean {
  const target = params.targetSessionKey?.trim();
  const mine = params.context.requesterSessionKey;
  if (!target) {
    return false;
  }
  const entry = params.context.loadSessionEntry(mine).entry;
  if (hasTeamChatThreadFrom(target, mine) && couldStillWriteToMe({ target, mine, entry, ...params })) {
    return true;
  }
  if (leadKeyOf(entry) !== target) {
    return false;
  }
  if (starterKeyOf(entry) === target) {
    return true;
  }
  const mineProject = params.deps.projectOf(mine);
  return mineProject !== undefined && mineProject === params.deps.projectOf(target);
}

/** The first contact's own rule, from the other side: would `target`'s project still link this session's agent. */
function couldStillWriteToMe(params: {
  target: string;
  mine: string;
  entry: SessionEntry | undefined;
  context: AgentChatToolContext;
  deps: TeamChatRuntimeDeps;
}): boolean {
  // A coding harness chat is reachable as such (`isAuthorizedAcpSession`), as `rejectUnavailableProjectAgent` has it.
  if (isAcpSessionKey(params.mine) && isAuthorizedAcpSession(params.mine, params.entry)) {
    return true;
  }
  const scope = params.deps.resolveAgentProjectScope({
    cfg: params.context.cfg,
    requesterSessionKey: params.target,
    requesterAgentId: resolveAgentIdFromSessionKey(params.target),
  });
  return scope.agentIds.has(params.context.requesterAgentId);
}

function rejectUnavailableProjectAgent(params: {
  targetAgentId: string;
  targetSessionKey?: string;
  /** A first message (a start) is never an answer, whatever the target wrote before. */
  firstContact?: boolean;
  context: AgentChatToolContext;
  deps: TeamChatRuntimeDeps;
}): ReturnType<typeof jsonResult> | undefined {
  if (params.targetSessionKey && isAcpSessionKey(params.targetSessionKey)) {
    const loaded = params.context.loadSessionEntry(params.targetSessionKey);
    if (isAuthorizedAcpSession(loaded.canonicalKey, loaded.entry)) {
      return undefined;
    }
  }
  if (!params.firstContact && answersSender(params)) {
    return undefined;
  }
  const scope = params.deps.resolveAgentProjectScope({
    cfg: params.context.cfg,
    requesterSessionKey: params.context.requesterSessionKey,
    requesterAgentId: params.context.requesterAgentId,
  });
  if (scope.agentIds.has(params.targetAgentId)) {
    return undefined;
  }
  return jsonResult({
    status: "forbidden",
    error: `Agent "${params.targetAgentId}" is not available in this Project. Use oc_agents_list to discover valid targets.`,
  });
}

/**
 * The sender's own copy of a delivered record: the same, as outgoing, without
 * the place the receiver reads of the sender (`fromPlace`), which the sender
 * has no use for.
 */
function outgoingCopy(incoming: TeamChatRecord): TeamChatRecord {
  return { ...incoming, direction: "outgoing", fromPlace: undefined, fromContact: undefined };
}

export type StartedTeamChatExchange = {
  thread: TeamChatThread;
  runId: string;
  replyId: string;
  deliveryId: string;
  outgoing: TeamChatRecord;
  incoming: TeamChatRecord;
  /** The ended session whose label (position) the new one took, and the label it keeps now. */
  replaced?: { sessionKey: string; label: string };
  /** What came with the position from that session, and what did not, counted. */
  takenOver?: PositionTakeOverReport;
  /** An ended session outside the starter's tree that gave the label up, and the label it keeps now. */
  labelReleased?: { sessionKey: string; label: string };
  /** What the start's hand-over says: the 64 KB warning, and a toolset's tools left out. */
  pins?: HandOverNotes;
  /** The new session's team, when it has one (arc), and its role. */
  team?: string;
  role?: string;
  /** The team the new session works in (core teams), when it has one. */
  coreTeam?: TeamRef;
  /** Paired partner session key when started with `pairWith`. */
  pairedWith?: string;
  /** The send took a trusted contact's own path into one of the operator's chats (`trusted-contact.ts`). */
  trustedOutside?: true;
  /** The provenance actually delivered to the target session (differs from sender's only on approved hook relays). */
  deliveredProvenance?: InputProvenance;
};

const EXTERNAL_CONTENT_MARKER_ID_RE = /(<<<(?:END_)?EXTERNAL_UNTRUSTED_CONTENT id=")[0-9a-f]{16}(">>>)/gu;

function normalizeWrappedRelayForCompare(text: string): string {
  return text.replace(EXTERNAL_CONTENT_MARKER_ID_RE, "$1<id>$2");
}

/**
 * Whether `targetSessionKey` is positively an operator-originated local subagent session
 * that may keep its own rights when receiving an operator-approved webhook relay (T-1210).
 * Fails closed (`false`) on any missing, outside, hosted, shared, ACP, or unreadable record.
 */
function targetSessionIsPositivelyOperator(params: {
  targetSessionKey: string;
  loadSessionEntry: typeof loadSessionEntry;
}): boolean {
  const key = normalizeSessionKey(params.targetSessionKey);
  if (!isCanonicalSubagentKey(key) || isA2aSessionKeyShape(key) || isVoiceSessionKey(key) || isSharedChatKey(key)) {
    return false;
  }
  let entry: SessionEntry | undefined;
  try {
    entry = params.loadSessionEntry(key).entry;
  } catch {
    return false;
  }
  if (!entry || entry.acp) {
    return false;
  }
  const chatType = entry.chatType ?? entry.origin?.chatType;
  if (chatType === "group" || chatType === "channel") {
    return false;
  }
  if (originOfSessionRow(key, entry) !== "operator") {
    return false;
  }
  const spawnedBy = typeof entry.spawnedBy === "string" ? entry.spawnedBy.trim() : undefined;
  const rootKey = typeof entry.rootSessionKey === "string" ? entry.rootSessionKey.trim() : undefined;
  if (
    (spawnedBy && (isSharedChatKey(spawnedBy) || isA2aSessionKeyShape(spawnedBy))) ||
    (rootKey && (isSharedChatKey(rootKey) || isA2aSessionKeyShape(rootKey)))
  ) {
    return false;
  }
  try {
    if (
      chatIsHosted({ sessionKey: key, spawnedBy }) ||
      (rootKey && chatIsHosted({ sessionKey: key, spawnedBy: rootKey }))
    ) {
      return false;
    }
    const jobOrigin = readJobOriginForSession(key);
    if (jobOrigin !== undefined && jobOrigin !== "operator") {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

/**
 * Whether the sending session itself is a hook ingress session for `expectedHookSourceId`, read from stored state
 * (T-1210 F2 + Mai ruling b):
 * - session key is an agent `hook:*` ingress session (never `main`, `*:sentry`, `:subagent:`, `:acp:`, or a channel DM);
 * - stored session row exists and records `originOfSessionRow(key, entry) === "hook"` (stamped at the producer by
 *   `resolveCronSession` on hook dispatch);
 * - stored session row's producer-stamped `hookSourceId` matches the sending turn's own `expectedHookSourceId`.
 *
 * Prevents a non-hook turn carrying a merged `"hook"` origin (e.g. `resolvePendingWakeOutsideOrigin` merging a
 * `/hooks/wake` event with an `api` wake in `main` or `main:sentry`), a hook-spawned child session, or a different
 * hook firing concurrently into the same ingress session from triggering approved hook relay rights. Fails closed.
 */
function requesterSessionIsHookIngress(params: {
  requesterSessionKey: string;
  expectedHookSourceId: string;
  loadSessionEntry: typeof loadSessionEntry;
}): boolean {
  const key = normalizeSessionKey(params.requesterSessionKey);
  if (isSubagentSessionKey(key) || isAcpSessionKey(key)) {
    return false;
  }
  const parsed = parseAgentSessionKey(key);
  if (!parsed || !parsed.rest.startsWith("hook:") || isMailHookSessionKey(key)) {
    return false;
  }
  let entry: SessionEntry | undefined;
  try {
    entry = params.loadSessionEntry(key).entry;
  } catch {
    return false;
  }
  if (!entry) {
    return false;
  }
  const storedHookSourceId = typeof entry.hookSourceId === "string" ? entry.hookSourceId.trim() : "";
  return originOfSessionRow(key, entry) === "hook" && storedHookSourceId === params.expectedHookSourceId;
}

/**
 * Approved webhook relay (T-1210, Mai ruling b): strictly when a clean `hook` turn in a stored
 * `hook:*` ingress session whose producer-stamped `hookSourceId` is operator-named in per-agent
 * `trustedRelayHooks` sends to an operator-configured `outsideRelayTargets` session whose own
 * immutable origin is positively `"operator"`, the target turn keeps its own `"operator"` rights
 * and the relayed text is fenced as quoted untrusted webhook content (`wrapExternalContent`).
 * Unnamed hooks, the built-in `gmail` preset, direct `/hooks/agent` calls, contact relays, merged
 * sentry wake turns, non-approved targets, new child starts, and non-operator targets remain outside.
 */
function shouldKeepOperatorRightsForApprovedHookRelay(params: {
  senderOrigin: TurnOrigin | undefined;
  context: AgentChatToolContext;
  targetSessionKey: string;
  shouldCreateSession?: boolean;
}): boolean {
  if (params.shouldCreateSession === true) {
    return false;
  }
  const sender = params.senderOrigin;
  if (
    !sender ||
    sender.origin !== "hook" ||
    sender.unreadable === true ||
    sender.doorDefault === true ||
    sender.sessionRefused === true ||
    sender.unverifiedReason !== undefined ||
    (sender.scheduledJobs && sender.scheduledJobs.length > 0)
  ) {
    return false;
  }
  const senderHookSourceId = typeof sender.hookSourceId === "string" ? sender.hookSourceId.trim() : "";
  if (!senderHookSourceId) {
    return false;
  }
  if (
    !requesterSessionIsHookIngress({
      requesterSessionKey: params.context.requesterSessionKey,
      expectedHookSourceId: senderHookSourceId,
      loadSessionEntry: params.context.loadSessionEntry,
    })
  ) {
    return false;
  }
  if (!isConfiguredTrustedRelayHook(params.context.cfg, params.context.requesterAgentId, senderHookSourceId)) {
    return false;
  }
  if (!isConfiguredOutsideRelayTarget(params.context.cfg, params.context.requesterAgentId, params.targetSessionKey)) {
    return false;
  }
  return targetSessionIsPositivelyOperator({
    targetSessionKey: params.targetSessionKey,
    loadSessionEntry: params.context.loadSessionEntry,
  });
}

function wrapRelayedWebhookMessage(redactedMessage: string, senderSessionKey: string): string {
  return wrapExternalContent(redactedMessage, {
    source: "webhook",
    sender: senderSessionKey,
    includeWarning: true,
  });
}

/**
 * A trusted contact's words as the operator's chat keeps them: fenced as somebody else's in the stored message itself,
 * so every later reader of the chat sees the fence, not only the turn they start.
 */
function wrapTrustedContactMessage(redactedMessage: string, name: string): string {
  return wrapExternalContent(neutralizeOutsideText(redactedMessage), {
    source: "chat",
    sender: name,
    includeWarning: true,
  });
}

/** Where the turn a trusted path starts sends its reply: a question's to the person themselves, any other nowhere. */
function trustedDelivery(route: TrustedRoute): SessionInputRunDelivery {
  return route.kind === "question"
    ? {
        deliver: true,
        channel: route.trust.channel,
        to: route.trust.address,
        ...(route.trust.account ? { accountId: route.trust.account } : {}),
      }
    : { deliver: false };
}

/** What a trusted path adds to the record of its message (`TeamChatRecord`). */
function trustedRecordFields(route: TrustedRoute | undefined): Pick<TeamChatRecord, "fromContact" | "toContact"> {
  if (!route) {
    return {};
  }
  const contact = { id: route.trust.contactId, name: cleanTagLabel(route.trust.displayName) || "Contact" };
  return route.kind === "question" ? { toContact: contact } : { fromContact: contact };
}

export function teamChatThreadStatus(thread: TeamChatThread) {
  return {
    threadId: thread.threadId,
    requesterAgentId: thread.requesterAgentId,
    requesterSessionKey: thread.requesterSessionKey,
    targetAgentId: thread.targetAgentId,
    targetSessionKey: thread.targetSessionKey,
    lastRunId: thread.lastRunId,
  };
}

function orientThread(thread: TeamChatThread, context: AgentChatToolContext): OrientedThread | undefined {
  if (context.requesterSessionKey === thread.requesterSessionKey) {
    return {
      thread,
      senderAgentId: thread.requesterAgentId,
      senderSessionKey: thread.requesterSessionKey,
      recipientAgentId: thread.targetAgentId,
      recipientSessionKey: thread.targetSessionKey,
      firstContact: thread.kind === "pair" && !thread.lastRunId,
    };
  }
  if (context.requesterSessionKey === thread.targetSessionKey) {
    return {
      thread,
      senderAgentId: thread.targetAgentId,
      senderSessionKey: thread.targetSessionKey,
      recipientAgentId: thread.requesterAgentId,
      recipientSessionKey: thread.requesterSessionKey,
      firstContact: false,
    };
  }
  return undefined;
}

export async function resolveTeamChatThread(params: {
  args: Record<string, unknown>;
  context: AgentChatToolContext;
  deps: TeamChatRuntimeDeps;
  forceNew?: boolean;
  /**
   * A start that files its new chat in another project than the starter's: that project's roster (the starter's agent
   * and the new session's agent both in it) was checked by `readStartProject`, so the starter's own project's roster,
   * which the chat will not live in, is not asked again.
   */
  projectChecked?: boolean;
  /**
   * A send that offers a harness take-over: the target's harness refusal is left to the caller's take-over step
   * (`checkAgentChatTargetAccess`), which asks the check again with the origin the message goes out with.
   */
  harnessTakeOver?: boolean;
  /** True when a harness agent is starting natively on Arc (`harness=arc`). */
  nativeSessionTarget?: true;
}): Promise<
  { ok: true; oriented: OrientedThread; created: boolean } | { ok: false; result: ReturnType<typeof jsonResult> }
> {
  const threadId = typeof params.args.threadId === "string" ? params.args.threadId.trim() : "";
  const agentId = typeof params.args.agentId === "string" ? params.args.agentId.trim() : "";
  if (params.forceNew) {
    // A `label` here names the session start creates (its position), never a
    // target: start always creates (`createTeamChatSession`).
    if (!agentId || threadId) {
      return {
        ok: false,
        result: jsonResult({
          status: "error",
          error: "start requires agentId and does not accept threadId.",
        }),
      };
    }
    const target = await resolveAgentChatTarget({
      context: params.context,
      agentId,
      callGateway: params.deps.callGateway,
      isProspectiveNewChild: true,
      ...(params.nativeSessionTarget ? { nativeSessionTarget: true as const } : {}),
    });
    if (!target.ok) {
      return {
        ok: false,
        result: jsonResult({ status: target.status, error: target.error }),
      };
    }
    const projectError = params.projectChecked
      ? undefined
      : rejectUnavailableProjectAgent({
          targetAgentId: target.target.targetAgentId,
          targetSessionKey: target.target.targetSessionKey,
          firstContact: true,
          context: params.context,
          deps: params.deps,
        });
    if (projectError) {
      return { ok: false, result: projectError };
    }
    const requestedSessionKey = typeof params.args.sessionKey === "string" ? params.args.sessionKey.trim() : "";
    if (requestedSessionKey && !isSubagentSessionKey(requestedSessionKey)) {
      return {
        ok: false,
        result: jsonResult({
          status: "error",
          error: "The requested new sessionKey must be a canonical agent subagent key.",
        }),
      };
    }
    if (requestedSessionKey && resolveAgentIdFromSessionKey(requestedSessionKey) !== target.target.targetAgentId) {
      return {
        ok: false,
        result: jsonResult({
          status: "error",
          error: "The requested new sessionKey belongs to a different agent.",
        }),
      };
    }
    if (requestedSessionKey && loadSessionEntry(requestedSessionKey).entry?.sessionId) {
      return {
        ok: false,
        result: jsonResult({
          status: "error",
          error: "start requires a new sessionKey; use send for an existing chat.",
        }),
      };
    }
    const targetSessionKey =
      requestedSessionKey || `agent:${target.target.targetAgentId}:subagent:a2a-${crypto.randomUUID()}`;
    const opened = openTeamChatThread({
      kind: "explicit",
      requesterAgentId: params.context.requesterAgentId,
      requesterSessionKey: params.context.requesterSessionKey,
      targetAgentId: target.target.targetAgentId,
      targetSessionKey,
      createdBy: params.context.requesterSessionKey,
    });
    const oriented = orientThread(opened.thread, params.context);
    if (!oriented) {
      return {
        ok: false,
        result: jsonResult({ status: "error", error: "Could not orient the new thread." }),
      };
    }
    return { ok: true, oriented: { ...oriented, firstContact: true }, created: true };
  }
  if (threadId) {
    const thread = getTeamChatThread(threadId);
    if (!thread) {
      return { ok: false, result: jsonResult({ status: "error", error: "Thread not found." }) };
    }
    const oriented = orientThread(thread, params.context);
    if (!oriented) {
      return {
        ok: false,
        result: jsonResult({
          status: "forbidden",
          error: "This session is not a thread participant.",
        }),
      };
    }
    const projectError = rejectUnavailableProjectAgent({
      targetAgentId: oriented.recipientAgentId,
      targetSessionKey: oriented.recipientSessionKey,
      context: params.context,
      deps: params.deps,
    });
    if (projectError) {
      return { ok: false, result: projectError };
    }
    return { ok: true, oriented, created: false };
  }

  const target = await resolveAgentChatTarget({
    context: params.context,
    sessionKey: typeof params.args.sessionKey === "string" ? params.args.sessionKey : undefined,
    label: typeof params.args.label === "string" ? params.args.label : undefined,
    agentId: typeof params.args.agentId === "string" ? params.args.agentId : undefined,
    callGateway: params.deps.callGateway,
    ...(params.harnessTakeOver ? { harnessTakeOver: true } : {}),
  });
  if (!target.ok) {
    return {
      ok: false,
      result: jsonResult({
        status: target.status,
        error: target.error,
        sessionKey: target.sessionKey,
      }),
    };
  }
  const projectError = rejectUnavailableProjectAgent({
    targetAgentId: target.target.targetAgentId,
    targetSessionKey: target.target.targetSessionKey,
    context: params.context,
    deps: params.deps,
  });
  if (projectError) {
    return { ok: false, result: projectError };
  }
  const opened = openTeamChatThread({
    kind: target.target.kind,
    requesterAgentId: params.context.requesterAgentId,
    requesterSessionKey: params.context.requesterSessionKey,
    targetAgentId: target.target.targetAgentId,
    targetSessionKey: target.target.targetSessionKey,
    createdBy: params.context.requesterSessionKey,
  });
  const oriented = orientThread(opened.thread, params.context);
  if (!oriented) {
    return {
      ok: false,
      result: jsonResult({ status: "error", error: "Could not orient the new thread." }),
    };
  }
  return { ok: true, oriented, created: opened.created };
}

/**
 * A teammate's words, with anything secret-shaped masked.
 *
 * The 0.3.197 shakedown, abnormality 14: a planted `CONTROL-TOKEN sk-…` came
 * back from `oc_sessions_history` under a "sensitive content redacted" notice
 * and arrived over TEAM CHAT complete and unredacted. Same string, two ways
 * into another agent's context, two behaviours.
 *
 * The record decides it. `sessions_history` redacts because of the reason in
 * its own code -- "prevents sensitive data leakage via sessions_history"
 * (OC-07) -- and `logging.redactSensitive` describes the mode as masking
 * "sensitive tool/config payload fields ... in shared logs". Both are about one
 * thing: content crossing out of the session that wrote it into somewhere else
 * that reads it. A teammate delivery is exactly that crossing, and it is the
 * cheaper one to make: the recipient did not ask for a transcript, it was
 * handed one. So both redact.
 *
 * Nothing legitimate is lost. Credentials on this platform travel as vault
 * references (`vault:{id}`) precisely so they are never message text, so a
 * secret-shaped literal in a teammate message is a mistake in every case the
 * platform supports.
 */
export function redactTeamChatMessage(message: string): { text: string; redacted: boolean } {
  const sanitized = redactSensitiveText(message);
  if (sanitized === message) {
    return { text: message, redacted: false };
  }
  // Said in the message rather than beside it: the recipient reads the message,
  // and a masked token with no explanation reads as the sender's own typo.
  return {
    text: `${sanitized}\n\n[Notice: sensitive content redacted before delivery.]`,
    redacted: true,
  };
}

function buildRunContext(record: TeamChatRecord): TeamChatRunContext {
  return { record };
}

async function createTeamChatSession(params: {
  oriented: OrientedThread;
  deps: TeamChatRuntimeDeps;
  /** Where the turn that starts this chat came from: the chat keeps it for good; none when it has none. */
  origin: MessageOrigin | undefined;
  /** The scheduled jobs the starting turn descends from, with their maker stamps, recorded beside its origin (G1). */
  scheduledJobs?: ScheduledJobsCarrier;
  /** The starting run's owner authority and origin: the new chat carries the owner flag when they are the operator's. */
  starterAuthority: HelperStarterAuthority;
  /** The model and effort `action=start` named for this new session, already checked. */
  pin?: TeamChatSessionPin;
  /** Its own compaction settings, already checked; written as the agent's with its parentage. */
  compaction?: CompactionSettings;
  /** What the starter called this chat and what it said it is for, already trimmed. */
  identity?: TeamChatSessionIdentity;
  /** The files, texts, skills and tools `start` named, already validated; pinned to the new session below. */
  handOver?: SessionHandOver;
  /** The project the start named, already checked (`start-project.ts`); left out, the new chat takes the starter's. */
  projectId?: string;
  /** Explicit account pool assigned on start (already cross-payer checked); omitted inherits parent pool. */
  poolId?: string;
  poolAssignedBy?: "operator" | "agent" | "inherited";
  /** Optional paired partner session (`pairWith`), already validated. */
  pairWith?: ResolvedPairTarget;
  /** True when a harness agent is starting natively on Arc (`harness=arc`): stamps native sessionTarget. */
  nativeSessionTarget?: true;
  /** What chose Arc for it, recorded with that target. */
  harnessChosenBy?: HarnessChosenBy;
  /** Auto's answer before the chat's place was settled on Arc, for its row (`agent-harness/auto-before-start.ts`). */
  startAuto?: StartAutoAnswer;
  loadSessionEntry?: AgentChatToolContext["loadSessionEntry"];
  cfg: AgentChatToolContext["cfg"];
  /** How far the starter reaches below it: whether it may take a label from an ended session there. */
  reach: SubagentReach;
  /** Whether the starter may act on, and be told of, a session outside its tree that holds the label. */
  mayReachOutside?: (holderKey: string) => Promise<boolean>;
}): Promise<{
  replaced?: { sessionKey: string; label: string };
  /** An ended session outside the starter's tree that gave the label up, and the label it keeps now. */
  labelReleased?: { sessionKey: string; label: string };
  takenOver?: PositionTakeOverReport;
  /** The messages written to the position, to deliver to the new session once its first message is. */
  inputsToCarry?: HaltedInput[];
  pins?: HandOverNotes;
  team?: string;
  role?: string;
  coreTeam?: TeamRef;
  /** Its member's role in `coreTeam`, when that is the role it took. */
  coreTeamRole?: string;
}> {
  // The starter's label is the session's position (arc), unique like every
  // label: one another session holds refuses the start before a row exists,
  // unless that session has ended, below the starter, when the new session is
  // created under a claiming label and takes the position as the start's last
  // step, the old one keeping `<label>~<id>` (`label-takeover.ts`), or outside
  // its tree, when the old one only gives the label up (`label-outside-tree.ts`).
  const label =
    params.identity?.label ??
    `team-chat-${params.oriented.senderAgentId}-${params.oriented.thread.threadId.slice(0, 8)}`;
  const takeover: LabelTakeoverPlan = params.identity?.label
    ? await params.deps.labelTakeover.plan({
        cfg: params.cfg,
        label,
        newSessionKey: params.oriented.recipientSessionKey,
        callerSessionKey: params.oriented.senderSessionKey,
        reach: params.reach,
        ...(params.mayReachOutside ? { deps: { mayReachOutside: params.mayReachOutside } } : {}),
      })
    : { kind: "none" };
  if (takeover.kind === "refused") {
    throw new LabelHeldError(takeover.message, takeover.holderKey);
  }
  // A take-over passes a position; a release only frees a label an ended
  // session outside the tree held (`label-outside-tree.ts`).
  const takesOver = takeover.kind === "planned" && takeover.mode === "take-over";
  // A position passes its todos, wakes, pins and held inputs to the new session: from a session in the starter's
  // project to one filed in another it would move them across the project line, which no start decided. Refused
  // before anything exists, with the holder left where it is (A-1125-54).
  if (takesOver && params.projectId) {
    throw new LabelHeldError(
      `The label ${label} is a position another session holds, and a start filed in another project cannot take a position over from this project. Start it in this project, or give it another label. Nothing was started.`,
      takeover.holderKey,
    );
  }
  // A replacement goes where its position is, under the holder's own manager;
  // any other new session goes under its starter.
  const starterKey = params.oriented.senderSessionKey;
  const plannedParentKey = takeover.kind === "planned" ? takeover.parentKey : starterKey;
  const onLinePool = phoneLineCallPool(starterKey) !== undefined;
  // A call's chat starts helpers under its bare key, and the holder's row names it by the canonical one.
  const parentKey =
    onLinePool && plannedParentKey === resolveSessionStoreKey({ cfg: params.cfg, sessionKey: starterKey })
      ? starterKey
      : plannedParentKey;
  // What a phone line's call starts is paid by the call's pool. Under another manager it would take that one's.
  if (takesOver && onLinePool && parentKey !== starterKey) {
    throw new LabelHeldError(
      `The label ${label} is a position under another manager, and a helper started during this phone call is paid by the call's own account pool. Give it another label. Nothing was started.`,
      takeover.holderKey,
    );
  }
  // Its division and role (arc): named, else its position's, else the division
  // its manager leads or, leading none, belongs to. A new id founds a division
  // the new session leads, as its manager, or, from a session above a division
  // that exists, the manager it adds to it (`decideArcStartTeam`). Refused
  // before anything exists, as is a founding with an id another division in
  // this tree has.
  const leadsFound = new Map<string, string | null>();
  const leadOf = (team: string): string | null => {
    if (!leadsFound.has(team)) {
      leadsFound.set(team, params.deps.arcTeams.findLead({ sessionKey: parentKey, team }));
    }
    return leadsFound.get(team) ?? null;
  };
  const isAbove = params.deps.arcTeams.isAbove;
  const decided = decideArcStartTeam({
    team: params.identity?.team,
    role: params.identity?.role,
    position: takesOver ? takeover.position : undefined,
    manager: params.deps.arcTeams.read(parentKey) ?? undefined,
    managerInATeam: () => Boolean(readArcTeamPlace(parentKey, params.deps.arcTeams.read)?.team),
    leadOf,
    ...(isAbove ? { reaches: (lead: string) => isAbove(parentKey, lead) } : {}),
  });
  if (!decided.ok) {
    throw new Error(decided.message);
  }
  const { founds, ...placed } = decided.value;
  // Outside an arc, a session started into a core team takes its member's
  // role there when the start named none; inside one the role is Arc's: the
  // start's, else its position's, else worker (the teams plan, "Team and role
  // on a chat").
  const memberRole = params.identity?.memberRole;
  if (!placed.team && !placed.role && memberRole) {
    placed.role = memberRole;
  }
  // The role the new chat is told it has in its core team: only its member's
  // role there. An arc's role, or another the start named, is not a role in
  // that team, so the chat is told only the team.
  const coreTeam = params.identity?.coreTeam;
  const coreTeamRole = !placed.team && memberRole && placed.role === memberRole ? memberRole : undefined;
  const lead = founds && placed.team ? leadOf(placed.team) : null;
  if (lead && lead !== parentKey) {
    throw new Error(`${divisionIdTakenRefusal(placed.team ?? "", lead)} No session was created.`);
  }
  const readProjectOf = (sessionKey: string): { projectId?: string; unreadable: boolean } => {
    try {
      return { projectId: getSessionProjectId(sessionKey)?.trim() || undefined, unreadable: false };
    } catch {
      return { unreadable: true };
    }
  };
  const parentProject = readProjectOf(parentKey);
  // The new chat is filed in its starter's project below, which on a take-over needn't be its parent's.
  const childProject = params.projectId
    ? { projectId: params.projectId, unreadable: false }
    : readProjectOf(params.oriented.senderSessionKey);
  const startsInAnotherProject =
    !parentProject.unreadable && !childProject.unreadable && parentProject.projectId !== childProject.projectId;
  // A parent whose inherited pool can't be confirmed (its own starting chat
  // couldn't be read) passes on no pool: the start is refused before
  // `sessions.create`, never moved to another payer. A chat filed in another
  // project takes no pool from its parent, so there is nothing to confirm.
  if (!params.poolId && !startsInAnotherProject) {
    const startParent = (() => {
      try {
        const { entry } = (params.loadSessionEntry ?? loadSessionEntry)(parentKey);
        return starterPoolRow({ sessionKey: parentKey, row: entry });
      } catch {
        return undefined;
      }
    })();
    if (childStartBlockedByUnconfirmedPool(startParent, parentProject.projectId)) {
      throw new Error(
        "The pool of the chat starting this one can't be confirmed right now (its starting chat couldn't be read), so nothing was started. Try again.",
      );
    }
  }
  let created = false;
  let projectRecorded = false;
  let pins: HandOverNotes | undefined;
  let inherited: PinsInherited | undefined;
  let todosMoved = 0;
  let wakesTaken: HaltedWake[] = [];
  let inputsHalted: HaltedInput[] = [];
  try {
    await params.deps.callGateway({
      method: "sessions.create",
      params: {
        key: params.oriented.recipientSessionKey,
        agentId: params.oriented.recipientAgentId,
        parentSessionKey: parentKey,
        label: takeover.kind === "planned" ? takeover.claimLabel : label,
        failIfExists: true,
        // On the row from the start: `sessions.patch` below judges the chat by it.
        ...(params.nativeSessionTarget ? { nativeTarget: true } : {}),
      },
      timeoutMs: 10_000,
    });
    created = true;
    // Its team, role and the team its position led on its own row, inside the
    // rollback like everything after it.
    if (
      (placed.team || placed.role || placed.teamsLed?.length) &&
      !(await params.deps.arcTeams.write({ sessionKey: params.oriented.recipientSessionKey, ...placed }))
    ) {
      throw new Error(
        "The new session's division could not be recorded: the session store has no row for it. No session was created.",
      );
    }
    // The core team it works in, on its row and inside the same rollback.
    if (
      coreTeam &&
      !(await params.deps.teams.writeSessionTeam({
        sessionKey: params.oriented.recipientSessionKey,
        team: coreTeam.id,
      }))
    ) {
      throw new Error(
        `The new session's team ${coreTeam.name} could not be recorded: the session store has no row for it. No session was created.`,
      );
    }
    if (
      params.pairWith &&
      params.deps.pairWith?.write &&
      !(await params.deps.pairWith.write({
        sessionKey: params.oriented.recipientSessionKey,
        partnerSessionKey: params.pairWith.sessionKey,
        pairedBy: params.oriented.senderSessionKey,
      }))
    ) {
      throw new Error(
        "The new session's pairing could not be recorded: the session store has no row for it. No session was created.",
      );
    }
    const parentEntry = (() => {
      try {
        const { entry } = (params.loadSessionEntry ?? loadSessionEntry)(parentKey);
        return starterPoolRow({ sessionKey: parentKey, row: entry });
      } catch {
        return undefined;
      }
    })();
    const childPoolId =
      params.poolId ??
      resolveInheritedPoolIdToStore({
        parentSessionPoolId: parentEntry?.poolId,
        parentSessionPoolAssignedBy: parentEntry?.poolAssignedBy,
        parentSessionPoolInheritedFromOperator: rowPoolInheritedFromOperator(parentEntry) ? (true as const) : undefined,
        parentSessionPoolCoversChildren: parentEntry?.poolCoversChildren,
        parentAgentId: params.oriented.senderAgentId,
        parentProjectId: parentProject.projectId,
        childProjectId: childProject.projectId,
        parentProjectUnreadable: parentProject.unreadable,
        childProjectUnreadable: childProject.unreadable,
        childAgentId: params.oriented.recipientAgentId,
      });
    const childPoolAssignedBy = params.poolId
      ? (params.poolAssignedBy ?? "agent")
      : childPoolId
        ? "inherited"
        : undefined;
    // Record the child's project before `sessions.patch` so the gateway's
    // defense-in-depth cross-payer pool guard reads the child's real project
    // (`allowedPools`) instead of falling back to Default Project. Rolled back
    // below if `sessions.patch` or any later setup step fails.
    if (params.projectId) {
      params.deps.setSessionProjectId(params.oriented.recipientSessionKey, params.projectId);
    } else {
      params.deps.inheritSessionProjectId(params.oriented.senderSessionKey, params.oriented.recipientSessionKey);
    }
    projectRecorded = true;
    const patched = await params.deps.callGateway<
      { modelRefused?: { message?: string; candidate?: string } } | undefined
    >({
      method: "sessions.patch",
      params: {
        key: params.oriented.recipientSessionKey,
        spawnedBy: parentKey,
        ...(childPoolId ? { poolId: childPoolId, poolAssignedBy: childPoolAssignedBy, initiatedBy: "agent" } : {}),
        // Where the turn that starts it came from, with its parentage, so every
        // later turn of the new chat is judged by it, not only the one this
        // message wakes.
        messageOrigin: params.origin,
        // And the jobs it descends from, so every later turn of the new chat carries them too (G1).
        ...scheduledJobsStamp(params.scheduledJobs),
        // The starter's model and effort, written as a session pin on the
        // same call that records the parentage -- the SAME field and the same
        // handler the dashboard picker writes (`gateway/sessions-patch.ts`),
        // so the new teammate is pinned exactly as an operator would have
        // pinned it. `initiatedBy` says the agent chose it, which is what the
        // transcript divider and the composer chip read to say so. Inside the
        // existing try, so a refused pin rolls the session back rather than
        // leaving a teammate running on a model nobody picked.
        ...(params.pin?.model ? { model: params.pin.model, initiatedBy: "agent" } : {}),
        ...(params.pin?.effort ? { thinkingLevel: params.pin.effort, initiatedBy: "agent" } : {}),
        // Or Auto: the first turn asks the decision model and pins its answer.
        // Refused (and so rolled back) while no decision model can answer.
        ...(params.pin?.auto ? { autoModel: true } : {}),
        // Its compaction settings, as the agent's, by the one writer
        // (session-compaction-strategies, task 5.3): a manager's long-lived
        // worker can start with idle on. Written before its first message, and
        // a refusal rolls the session back with the rest.
        ...(params.compaction ? { compaction: params.compaction, initiatedBy: "agent" } : {}),
        // What this chat is for, on the same call that records the parentage,
        // so it is unwound with the session if anything here is refused.
        ...(params.identity?.description ? { description: params.identity.description } : {}),
      },
      timeoutMs: 10_000,
    });
    // A refused pin rides the RESULT rather than throwing, so without this the
    // teammate would start on a model nobody picked and the starter would be
    // told it worked. Throwing lands in the rollback below.
    const refused = patched?.modelRefused;
    if (refused) {
      throw new Error(refused.message ?? `The gateway refused the model ${refused.candidate ?? ""}`.trim());
    }
    if (params.nativeSessionTarget) {
      const createdRow = (params.loadSessionEntry ?? loadSessionEntry)(params.oriented.recipientSessionKey).entry;
      const expectedSessionId = typeof createdRow?.sessionId === "string" ? createdRow.sessionId.trim() : "";
      const nativeTarget = createSessionTarget({
        sessionKey: params.oriented.recipientSessionKey,
        agentId: params.oriented.recipientAgentId,
        kind: "native",
        harness: "arc",
      });
      if (!nativeTarget.ok) {
        throw new Error(nativeTarget.error);
      }
      if (!expectedSessionId) {
        throw new Error("The new native Arc chat's session row was not found; nothing was started.");
      }
      const written = await writeSessionTarget({
        sessionKey: params.oriented.recipientSessionKey,
        expectedSessionId,
        target: nativeTarget.target,
        ...(params.harnessChosenBy ? { harnessChosenBy: params.harnessChosenBy } : {}),
        cfg: params.cfg,
      });
      if (!written.ok) {
        throw new Error(written.error);
      }
    }
    if (params.startAuto) {
      await keepStartAuto({
        storePath: resolveSessionStorePathForAcp({ cfg: params.cfg, sessionKey: params.oriented.recipientSessionKey })
          .storePath,
        sessionKey: params.oriented.recipientSessionKey,
        answer: params.startAuto,
      });
    }
    // The operator's owner flag, when the turn starting it is the operator's own (`helper-owner-authority.ts`):
    // before its tools are handed over, so the hand-over and its first turn both see it. A harness agent running
    // natively on Arc never inherits owner authority. A failed write leaves the new chat without it, never the start undone.
    if (!params.nativeSessionTarget) {
      try {
        const carried = await (params.deps.stampHelperOwnerAuthority ?? stampHelperOwnerAuthority)({
          helperSessionKey: params.oriented.recipientSessionKey,
          starter: params.starterAuthority,
        });
        if (carried) {
          log.info(
            `evt=helper-owner-authority-carried session=${params.oriented.recipientSessionKey} from=${params.oriented.senderSessionKey}`,
          );
        }
      } catch (error) {
        log.warn(
          `team chat: owner flag not carried to ${params.oriented.recipientSessionKey}: ${formatErrorMessage(error)}`,
        );
      }
    }
    // Its files, texts, skills and tools, once its row and project exist, so
    // every file is checked against the workspace it will be read from and
    // every tool against its agent's policy. A refusal rolls the session back
    // below.
    if (params.handOver) {
      const applied = await params.deps.applySessionHandOver({
        cfg: params.cfg,
        sessionKey: params.oriented.recipientSessionKey,
        handOver: params.handOver,
        pinnedBy: params.oriented.senderSessionKey,
        caller: "team-chat:start",
      });
      if (!applied.ok) {
        throw new Error(applied.message);
      }
      const { ok: _ok, ...notes } = applied;
      pins = Object.keys(notes).length > 0 ? notes : undefined;
    }
    // A replacement's pins from its position's last holder, after its own so
    // its own win. A copy, never refused: one that cannot be added is named.
    if (takesOver) {
      inherited = await params.deps.labelTakeover.inheritPins({
        cfg: params.cfg,
        plan: takeover,
        newSessionKey: params.oriented.recipientSessionKey,
      });
    }
    // The chat's name, once the row exists and best effort: a title that did
    // not land is a worse name, not a start to unwind (mirrors the spawns).
    await writeSpawnChatTitle({
      sessionKey: params.oriented.recipientSessionKey,
      title: params.identity?.title,
      callGateway: params.deps.callGateway,
      onError: (message) =>
        log.warn(`team chat: title not written for ${params.oriented.recipientSessionKey}: ${message}`),
    });
    // Last, so a refusal anywhere above leaves the holder in its position: the
    // label passes in one write under the store's lock, or not at all.
    if (takeover.kind === "planned") {
      const claimed = await params.deps.labelTakeover.claim({
        cfg: params.cfg,
        plan: takeover,
        newSessionKey: params.oriented.recipientSessionKey,
      });
      if (!claimed.ok) {
        throw new Error(claimed.message);
      }
      todosMoved = claimed.todos;
      wakesTaken = claimed.wakes;
      inputsHalted = claimed.inputs;
    }
  } catch (error) {
    if (created) {
      try {
        await params.deps.callGateway({
          method: "sessions.delete",
          params: {
            key: params.oriented.recipientSessionKey,
            internalDeleteKind: "ephemeral",
            deleteTranscript: true,
            emitLifecycleHooks: false,
          },
          timeoutMs: 10_000,
        });
      } catch {
        // Best-effort rollback of a session that never received its first input.
      }
    }
    if (projectRecorded) {
      try {
        params.deps.deleteSessionProjectId?.(params.oriented.recipientSessionKey);
      } catch {
        // Best-effort rollback so a refused start leaves no orphaned session_projects row.
      }
    }
    // The holder's label moves only in the claim, the last step, so a start
    // refused anywhere leaves it where it was: nothing to give back.
    throw error;
  }
  // The position has passed: what else comes with it, and the entry telling
  // the new session, before its first message. Best effort from here, since
  // undoing the start now would leave the position empty.
  let takenOver: PositionTakeOverReport | undefined;
  let positionInputs: PositionInputs | undefined;
  if (takeover.kind === "planned" && takesOver) {
    try {
      // The messages written to the position that nobody read, taken now so the
      // old holder never starts on them; they are delivered after the first one.
      positionInputs = await params.deps.labelTakeover.takeInputs({ plan: takeover, halted: inputsHalted });
      takenOver = await params.deps.labelTakeover.settle({
        plan: takeover,
        newSessionKey: params.oriented.recipientSessionKey,
        todos: todosMoved,
        pins: inherited ?? { carried: 0, notCarried: [] },
        wakes: wakesTaken,
        inputs: positionInputs,
      });
    } catch (error) {
      // What moved still moved: the result says so, from what this start knows.
      takenOver = {
        tookOver: { todos: todosMoved, pins: inherited?.carried ?? 0, timers: 0, reports: 0 },
        ...(wakesTaken.length > 0 ? { notMoved: { timers: wakesTaken.length } } : {}),
        ...(positionInputs && positionInputs.notDelivered.length + (positionInputs.held?.length ?? 0) > 0
          ? { notDelivered: [...positionInputs.notDelivered, ...(positionInputs.held ?? [])] }
          : {}),
      };
      log.warn("team chat: a take-over was not settled", {
        evt: "position-takeover-not-settled",
        newSession: params.oriented.recipientSessionKey,
        error: formatErrorMessage(error),
      });
    }
  }
  try {
    await params.deps.callGateway({
      method: "sessions.patch",
      params: {
        key: parentKey,
        appendChildSessionKey: params.oriented.recipientSessionKey,
      },
      timeoutMs: 10_000,
    });
  } catch {
    // parentSessionKey + spawnedBy remain authoritative if the forward index fails.
  }
  return {
    ...(takeover.kind === "planned" && takesOver
      ? { replaced: { sessionKey: takeover.holderKey, label: takeover.movedTo } }
      : {}),
    ...(takeover.kind === "planned" && !takesOver
      ? { labelReleased: { sessionKey: takeover.holderKey, label: takeover.movedTo } }
      : {}),
    ...(takenOver ? { takenOver } : {}),
    ...(positionInputs && positionInputs.carry.length > 0 ? { inputsToCarry: positionInputs.carry } : {}),
    ...(pins ? { pins } : {}),
    ...(placed.team ? { team: placed.team } : {}),
    ...(placed.role ? { role: placed.role } : {}),
    ...(coreTeam ? { coreTeam } : {}),
    ...(coreTeamRole ? { coreTeamRole } : {}),
  };
}

/** What `teammate action=start` may pin on the session it creates. */
export type TeamChatSessionPin = {
  model?: string;
  effort?: string;
  /** Start on Auto: never beside `model` or `effort`. */
  auto?: true;
};

/**
 * What `teammate action=start` calls the session it creates.
 *
 * Both already resolved and trimmed by `sessions/spawn-chat-identity.ts`, the
 * same module the subagent and ACP spawns use, so a chat started by a teammate
 * is named exactly as a chat spawned any other way.
 */
export type TeamChatSessionIdentity = {
  title?: string;
  description?: string;
  /** The unique label the starter gave the new session, trimmed; absent gets the generated one. */
  label?: string;
  /** The team it joins (arc) and its role, already parsed; the rest is `decideArcStartTeam`. */
  team?: string;
  role?: string;
  /** The core team it works in (`start-team.ts`), and its member's role there: the role outside an arc when none is named. */
  coreTeam?: TeamRef;
  memberRole?: string;
};

/**
 * May the starter act on, and be told of, `holderKey`, a session outside its
 * tree: in the starter's own project, and allowed by its session visibility,
 * as a send to it would be (`target.ts`). Closed when either project is
 * unknown.
 */
async function mayReachSession(params: {
  context: AgentChatToolContext;
  callerKey: string;
  holderKey: string;
}): Promise<boolean> {
  const project = sessionIndexGet(params.callerKey)?.projectId;
  if (!project || project !== sessionIndexGet(params.holderKey)?.projectId) {
    return false;
  }
  const guard = await createSessionVisibilityGuard({
    action: "send",
    requesterSessionKey: params.context.requesterSessionKey,
    visibility: params.context.visibility,
    a2aPolicy: params.context.a2aPolicy,
  });
  return guard.check(params.holderKey).allowed;
}

/**
 * When a worker reports to its own lead (`leadKeyOf`), return the searched
 * repository list to append on dedicated coder sessions (harness/ACP or
 * `coding`/`harness` profile, never managers) and on any session that actually
 * searched a repository space. Managers and non-coding workers that never
 * touched a repo get `null` (no line).
 */
function resolveTeamChatReposReport(params: {
  senderSessionKey: string;
  senderAgentId: string;
  recipientSessionKey: string;
  loadSessionEntry: AgentChatToolContext["loadSessionEntry"];
}): { repos: string[] } | null {
  let senderEntry: SessionEntry | undefined;
  try {
    senderEntry = params.loadSessionEntry(params.senderSessionKey).entry;
  } catch {
    return null;
  }
  const lead = leadKeyOf(senderEntry);
  if (!lead || lead.trim().toLowerCase() !== params.recipientSessionKey.trim().toLowerCase()) {
    return null;
  }
  let profileId: string | undefined;
  try {
    profileId = resolveAgentProfileId(params.senderAgentId);
  } catch {
    profileId = undefined;
  }
  if (
    !shouldAppendReposSearchedLine({
      sessionKey: params.senderSessionKey,
      entry: senderEntry,
      profileId,
    })
  ) {
    return null;
  }
  return {
    repos: Array.isArray(senderEntry?.searchedRepos) ? [...senderEntry.searchedRepos] : [],
  };
}

export async function startTeamChatExchange(params: {
  oriented: OrientedThread;
  /** The project a start named for its new chat (`start-project.ts`), already checked. */
  projectId?: string;
  /** Explicit account pool assigned on start (already cross-payer checked); omitted inherits parent pool. */
  poolId?: string;
  poolAssignedBy?: "operator" | "agent" | "inherited";
  /** True when a harness agent is starting natively on Arc (`harness=arc`). */
  nativeSessionTarget?: true;
  harnessChosenBy?: HarnessChosenBy;
  /** Auto's answer before the chat's place was settled on Arc, for its row (`agent-harness/auto-before-start.ts`). */
  startAuto?: StartAutoAnswer;
  message: string;
  context: AgentChatToolContext;
  options: AgentChatRuntimeOptions;
  deps: TeamChatRuntimeDeps;
  chain: TeamChatCausalChain;
  /** Where the sending turn came from: the message carries it, and a session it starts keeps it. */
  senderOrigin: TurnOrigin;
  replyTo?: string[];
  idempotencyKey?: string;
  jobId?: string;
  taskId?: string;
  /** The message's headline, already normalized; absent when none. */
  headline?: string;
  /** Only read on first contact, which is the call that creates the session. */
  pin?: TeamChatSessionPin;
  /** Only read on first contact, for the same reason as `pin`. */
  compaction?: CompactionSettings;
  /** Only read on first contact, for the same reason as `pin`. */
  identity?: TeamChatSessionIdentity;
  /** Only read on first contact, for the same reason as `pin`. */
  handOver?: SessionHandOver;
  /** Only read on first contact: paired partner for one job (`pairWith`). */
  pairWith?: ResolvedPairTarget;
}): Promise<{ ok: true; exchange: StartedTeamChatExchange } | { ok: false; result: ReturnType<typeof jsonResult> }> {
  // `start` creates an explicit thread, so orienting the persisted thread
  // again inside the lock cannot infer first contact from `kind`. Preserve the
  // start decision made before the lock and create the target session once.
  const shouldCreateSession = params.oriented.firstContact;
  return await withTeamChatThreadLock(params.oriented.thread.threadId, async () => {
    const current = getTeamChatThread(params.oriented.thread.threadId);
    if (!current) {
      return { ok: false, result: jsonResult({ status: "error", error: "Thread not found." }) };
    }
    const oriented = orientThread(current, params.context);
    if (!oriented) {
      return {
        ok: false,
        result: jsonResult({ status: "forbidden", error: "This session is not a participant." }),
      };
    }
    // Read again here, under the thread's lock: the card may have changed since the send was allowed.
    const trustedRoute = shouldCreateSession
      ? undefined
      : trustedRouteOf(params.context, oriented.recipientSessionKey, params.replyTo ?? []);
    const trustedOutside = trustedRoute?.kind === "message" || trustedRoute?.kind === "answer";
    const refusedTrusted = () => ({
      ok: false as const,
      result: jsonResult({ status: "forbidden", error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL }),
    });
    if (
      !shouldCreateSession &&
      !trustedOutside &&
      params.context.outsideTurn &&
      isOperatorsOwnChat(oriented.recipientSessionKey, params.context)
    ) {
      return refusedTrusted();
    }
    if (!shouldCreateSession && !trustedPersonChatTakes(params.context, oriented.recipientSessionKey)) {
      return { ok: false, result: jsonResult({ status: "forbidden", error: TRUSTED_PERSON_CHAT_REFUSAL }) };
    }
    // A trusted path is a person's words, never a job's task: its guidance is its own.
    const { jobId, taskId } = trustedRoute ? {} : params;
    // Carry only the matched question id on a trusted contact's answer, and none on a new message.
    const replyTo =
      trustedRoute?.kind === "answer" ? [trustedRoute.question.replyId] : trustedOutside ? undefined : params.replyTo;
    const replyId = crypto.randomUUID();
    const idempotencyKey = params.idempotencyKey?.trim() || crypto.randomUUID();
    const senderPlace = readSenderPlace(oriented.senderSessionKey, params.deps.arcTeams.read);
    const incoming: TeamChatRecord = {
      threadId: current.threadId,
      replyGuidance: decideTeamChatReplyGuidance({
        threadId: current.threadId,
        threadKind: current.kind,
        recipientSessionKey: oriented.recipientSessionKey,
        jobId,
        taskId,
      }),
      replyId,
      replyTo,
      fromAgentId: oriented.senderAgentId,
      fromSessionKey: oriented.senderSessionKey,
      // Where the sender sits, so the receiver knows who is writing and where.
      ...(senderPlace ? { fromPlace: senderPlace } : {}),
      toAgentId: oriented.recipientAgentId,
      toSessionKey: oriented.recipientSessionKey,
      deliveryMode: "wake",
      direction: "incoming",
      jobId,
      taskId,
      // Masked as the message is (`redactTeamChatMessage`), so the record, the delivery and a take-on card agree.
      ...(params.headline ? { headline: redactSensitiveText(params.headline) } : {}),
      ...(shouldCreateSession && params.pairWith
        ? {
            replyTargetSessionKey: params.pairWith.sessionKey,
            ...(params.pairWith.label ? { replyTargetLabel: params.pairWith.label } : {}),
          }
        : {}),
      ...trustedRecordFields(trustedRoute),
      chain: params.chain,
    };
    const approvedHookRelay = shouldKeepOperatorRightsForApprovedHookRelay({
      senderOrigin: params.senderOrigin,
      context: params.context,
      targetSessionKey: oriented.recipientSessionKey,
      shouldCreateSession,
    });
    const deliveredOriginStamp = approvedHookRelay
      ? { origin: "operator" as const }
      : trustedOutside
        ? { origin: "trusted" as const }
        : turnProvenanceStamp(params.senderOrigin);
    const provenance: InputProvenance = {
      kind: "inter_session" as const,
      sourceSessionKey: oriented.senderSessionKey,
      sourceChannel: params.options.agentChannel,
      sourceTool: "teammate",
      ...deliveredOriginStamp,
      ...harnessDriverStamp(oriented.senderSessionKey, oriented.recipientSessionKey, params.context.cfg),
    };
    const redactedMessage = redactTeamChatMessage(params.message).text;
    const baseMessageText = approvedHookRelay
      ? wrapRelayedWebhookMessage(redactedMessage, oriented.senderSessionKey)
      : trustedOutside
        ? wrapTrustedContactMessage(redactedMessage, incoming.fromContact?.name ?? "Contact")
        : redactedMessage;
    const reposReport =
      !shouldCreateSession && !approvedHookRelay && !trustedOutside
        ? resolveTeamChatReposReport({
            senderSessionKey: oriented.senderSessionKey,
            senderAgentId: oriented.senderAgentId,
            recipientSessionKey: oriented.recipientSessionKey,
            loadSessionEntry: params.context.loadSessionEntry,
          })
        : null;
    let deliveredMessageText = baseMessageText;
    if (reposReport) {
      const neutralizedBody = neutralizeForgedReposSearchedLines(baseMessageText).trimEnd();
      const effectiveLimitBytes = Math.max(
        1,
        INLINE_USER_TURN_LIMIT_BYTES - reposSearchedFooterBytes(reposReport.repos),
      );
      const inlineBytes = Buffer.byteLength(extractInlineUserTextForLimit(neutralizedBody), "utf8");
      if (inlineBytes > effectiveLimitBytes) {
        return {
          ok: false,
          result: jsonResult({
            status: "error",
            error: formatAgentInlineUserTurnRejection({
              attemptedBytes: inlineBytes,
              limitBytes: effectiveLimitBytes,
            }),
            threadId: current.threadId,
            sessionKey: oriented.recipientSessionKey,
          }),
        };
      }
      deliveredMessageText = appendReposSearchedLine(neutralizedBody, reposReport.repos);
    } else {
      const inlineRejection = getInlineUserTurnRejection(baseMessageText, {
        stripAttachmentManifests: true,
      });
      if (inlineRejection) {
        return {
          ok: false,
          result: jsonResult({
            status: "error",
            error: formatAgentInlineUserTurnRejection(inlineRejection),
            ...(!trustedOutside ? { threadId: current.threadId } : {}),
            ...(!shouldCreateSession && !trustedOutside ? { sessionKey: oriented.recipientSessionKey } : {}),
          }),
        };
      }
    }

    // An answer uses its question up before it is delivered, so two at once never both go; a failed one gives it back.
    const claimed = trustedRoute?.kind === "answer" ? trustedRoute.question.replyId : undefined;
    if (claimed && !claimTrustedQuestion(claimed)) {
      return refusedTrusted();
    }

    // Set once the new session is created and kept: a failure after it (its
    // first message not delivered) still names it.
    let kept = false;
    // The messages written to a position this start took over, until they are delivered: a first message that fails still names them.
    let awaitingCarry: HaltedInput[] = [];
    try {
      const created = shouldCreateSession
        ? await createTeamChatSession({
            oriented,
            deps: params.deps,
            pin: params.pin,
            ...(params.compaction ? { compaction: params.compaction } : {}),
            identity: params.identity,
            handOver: params.handOver,
            ...(params.projectId ? { projectId: params.projectId } : {}),
            ...(params.poolId ? { poolId: params.poolId, poolAssignedBy: params.poolAssignedBy } : {}),
            ...(params.pairWith ? { pairWith: params.pairWith } : {}),
            ...(params.nativeSessionTarget
              ? { nativeSessionTarget: true as const, harnessChosenBy: params.harnessChosenBy }
              : {}),
            ...(params.startAuto ? { startAuto: params.startAuto } : {}),
            loadSessionEntry: params.context.loadSessionEntry,
            cfg: params.context.cfg,
            origin: originToRecord(params.senderOrigin),
            scheduledJobs: params.senderOrigin,
            // Only a run the starter holds speaks for the origin, never its session's latest turn alone.
            starterAuthority: {
              senderIsOwner: params.options.senderIsOwner,
              ownerAuthoritySource: params.options.ownerAuthoritySource,
              origin: (params.options.operatorDeviceTurn?.runId ?? params.options.runId)?.trim()
                ? params.senderOrigin
                : undefined,
            },
            reach: resolveSubagentReach({
              sessionKey: oriented.senderSessionKey,
              sandboxed: params.options.sandboxed,
              runId: params.options.runId,
              senderIsOwner: params.options.senderIsOwner,
            }),
            mayReachOutside: (holderKey) =>
              mayReachSession({ context: params.context, callerKey: oriented.senderSessionKey, holderKey }),
          })
        : undefined;
      kept = created !== undefined;
      awaitingCarry = created?.inputsToCarry ?? [];
      // A chat started into a core team is told it, and its role there, on
      // this first message's guidance and nowhere else.
      const delivered: TeamChatRecord = created?.coreTeam
        ? {
            ...incoming,
            team: { ...created.coreTeam, ...(created.coreTeamRole ? { role: created.coreTeamRole } : {}) },
          }
        : incoming;
      if (trustedRoute?.kind === "question") {
        // Before it is delivered: the turn it starts reads the question back.
        recordTrustedQuestion({
          replyId,
          askerSessionKey: oriented.senderSessionKey,
          contactSessionKey: oriented.recipientSessionKey,
          askedAt: Date.now(),
        });
      }
      const delivery = await params.deps.deliverSessionInput({
        sessionKey: oriented.recipientSessionKey,
        idempotencyKey,
        input: {
          kind: "user",
          text: deliveredMessageText,
          inputProvenance: provenance,
          teamChat: buildRunContext(delivered),
        },
        // OPERATOR RULING 2026-09-06: a teammate's reply reaches a busy receiver
        // on its CURRENT turn, not after it goes idle. The durable queue's head
        // rule holds a row until every earlier row for that chat has settled, so
        // a reply behind other deliveries is not looked at until the receiver is
        // idle again -- the 0.3.197 shakedown's B2, where it landed as turn 4 of
        // 4. Steer-first claims it by id, offers it to the running turn and arms
        // it for the next one when there is no steerable run yet; a reply that
        // cannot be steered is released back into FIFO order and takes its own
        // turn exactly where it would have.
        // A trusted path never joins a running turn: each message takes one of its own. A question's goes out to the
        // person on their channel; the other two stay in the operator's chat.
        steerMode: trustedRoute ? "defer" : "interrupt",
        ...(trustedRoute ? { delivery: trustedDelivery(trustedRoute) } : {}),
      });
      if (delivery.status === "dropped") {
        throw new Error("Team chat target input was dropped before it could start.");
      }
      // A message to its own lead is a report: the end of the sender's run
      // then wakes nobody for it (`agents/session-end-notice.ts`).
      await stampReportToLead({
        senderKey: oriented.senderSessionKey,
        recipientKey: oriented.recipientSessionKey,
      });
      // What was written to the position it took over follows its first message.
      const carried = created?.inputsToCarry
        ? await params.deps.labelTakeover.carryInputs({
            newSessionKey: oriented.recipientSessionKey,
            carry: created.inputsToCarry,
            deliver: params.deps.deliverSessionInput,
          })
        : undefined;
      const takenOver =
        created?.takenOver && carried ? withCarriedInputs(created.takenOver, carried) : created?.takenOver;
      awaitingCarry = [];

      const updated = recordTeamChatRun(current.threadId, replyId) ?? current;
      return {
        ok: true,
        exchange: {
          thread: updated,
          runId: replyId,
          replyId,
          deliveryId: delivery.deliveryId,
          incoming,
          outgoing: outgoingCopy(incoming),
          ...(created?.replaced ? { replaced: created.replaced } : {}),
          ...(takenOver ? { takenOver } : {}),
          ...(created?.labelReleased ? { labelReleased: created.labelReleased } : {}),
          ...(created?.pins ? { pins: created.pins } : {}),
          ...(created?.team ? { team: created.team } : {}),
          ...(created?.role ? { role: created.role } : {}),
          ...(created?.coreTeam ? { coreTeam: created.coreTeam } : {}),
          ...(shouldCreateSession && params.pairWith ? { pairedWith: params.pairWith.sessionKey } : {}),
          ...(trustedOutside ? { trustedOutside: true as const } : {}),
          deliveredProvenance: provenance,
        },
      };
    } catch (error) {
      if (claimed) {
        reopenTrustedQuestion(claimed);
      } else if (trustedRoute?.kind === "question") {
        forgetTrustedQuestion(replyId);
      }
      // A refused start never kept its new session, so its key names nothing:
      // the result names the session holding the label when the refusal is
      // over one, and no session otherwise (protocol test 5b). A send, and a
      // start whose session was kept before the failure, name that session.
      const holderKey = error instanceof LabelHeldError ? error.holderKey : undefined;
      const sessionKey = holderKey ?? (shouldCreateSession && !kept ? undefined : oriented.recipientSessionKey);
      // The claim took them off the old holder, so they are named here and in the log, since no copy is left.
      const notDelivered = awaitingCarry.map(({ from, preview }) => ({ from, preview }));
      if (notDelivered.length > 0) {
        log.warn("messages for a position were not delivered: the start's first message failed", {
          evt: "position-inputs-not-delivered",
          newSession: oriented.recipientSessionKey,
          count: notDelivered.length,
        });
      }
      if (trustedOutside) {
        return {
          ok: false,
          result: jsonResult({
            status: "error",
            error: "The message to the operator was not delivered.",
          }),
        };
      }
      return {
        ok: false,
        result: jsonResult({
          status: "error",
          error:
            error instanceof InlineUserTurnRejectedError
              ? formatAgentInlineUserTurnRejection(error.details)
              : error instanceof Error
                ? error.message
                : String(error),
          threadId: current.threadId,
          ...(sessionKey ? { sessionKey } : {}),
          ...(holderKey ? { heldBy: holderKey } : {}),
          ...(notDelivered.length > 0 ? { notDelivered } : {}),
        }),
      };
    }
  });
}

export async function queueTeamChatPost(params: {
  oriented: OrientedThread;
  message: string;
  context: AgentChatToolContext;
  postId?: string;
  chain?: TeamChatCausalChain;
  /** Reads the sender's own row, for the place the queued message carries (`sender-place.ts`). */
  readArcTeam: ArcTeamEntryReader;
  /** Where the sending turn came from: the queued message carries it. */
  senderOrigin?: TurnOrigin;
  jobId?: string;
  taskId?: string;
}): Promise<
  { ok: true; exchange: StartedTeamChatExchange; postId: string } | { ok: false; result: ReturnType<typeof jsonResult> }
> {
  return await withTeamChatThreadLock(params.oriented.thread.threadId, async () => {
    const current = getTeamChatThread(params.oriented.thread.threadId);
    if (!current) {
      return { ok: false, result: jsonResult({ status: "error", error: "Thread not found." }) };
    }
    const oriented = orientThread(current, params.context);
    if (!oriented) {
      return {
        ok: false,
        result: jsonResult({ status: "forbidden", error: "This session is not a participant." }),
      };
    }
    if (oriented.firstContact) {
      return {
        ok: false,
        result: jsonResult({
          status: "error",
          error: "Use send for first contact so the target agent is spawned and briefed.",
        }),
      };
    }
    // Only an embedded run drains the post queue (`post-delivery.ts`); a harness's turns never read it, so a post to one
    // answered "posted" and was never delivered (23 Nov 2026). It is refused, and the sender told to send.
    if (isAcpSessionKey(oriented.recipientSessionKey)) {
      return {
        ok: false,
        result: jsonResult({
          status: "error",
          error: "A coding harness does not take posts, so this would never reach it. Use send. Nothing was sent.",
        }),
      };
    }
    const approvedHookRelay = shouldKeepOperatorRightsForApprovedHookRelay({
      senderOrigin: params.senderOrigin,
      context: params.context,
      targetSessionKey: oriented.recipientSessionKey,
    });
    const redactedMessage = redactTeamChatMessage(params.message).text;
    const basePostText = approvedHookRelay
      ? wrapRelayedWebhookMessage(redactedMessage, oriented.senderSessionKey)
      : redactedMessage;
    const reposReport = !approvedHookRelay
      ? resolveTeamChatReposReport({
          senderSessionKey: oriented.senderSessionKey,
          senderAgentId: oriented.senderAgentId,
          recipientSessionKey: oriented.recipientSessionKey,
          loadSessionEntry: params.context.loadSessionEntry,
        })
      : null;
    let deliveredPostText = basePostText;
    if (reposReport) {
      const neutralizedBody = neutralizeForgedReposSearchedLines(basePostText).trimEnd();
      const effectiveLimitBytes = Math.max(
        1,
        INLINE_USER_TURN_LIMIT_BYTES - reposSearchedFooterBytes(reposReport.repos),
      );
      const inlineBytes = Buffer.byteLength(extractInlineUserTextForLimit(neutralizedBody), "utf8");
      if (inlineBytes > effectiveLimitBytes) {
        return {
          ok: false,
          result: jsonResult({
            status: "error",
            error: formatAgentInlineUserTurnRejection({
              attemptedBytes: inlineBytes,
              limitBytes: effectiveLimitBytes,
            }),
          }),
        };
      }
      deliveredPostText = appendReposSearchedLine(neutralizedBody, reposReport.repos);
    } else {
      const postInlineRejection = getInlineUserTurnRejection(basePostText, {
        stripAttachmentManifests: true,
      });
      if (postInlineRejection) {
        return {
          ok: false,
          result: jsonResult({
            status: "error",
            error: formatAgentInlineUserTurnRejection(postInlineRejection),
          }),
        };
      }
    }
    const postMessagesMatch = (storedMessage: string): boolean => {
      if (approvedHookRelay) {
        return normalizeWrappedRelayForCompare(storedMessage) === normalizeWrappedRelayForCompare(deliveredPostText);
      }
      if (reposReport) {
        return (
          storedMessage === deliveredPostText ||
          stripReposSearchedFooter(storedMessage) === stripReposSearchedFooter(deliveredPostText)
        );
      }
      return storedMessage === deliveredPostText;
    };
    if (params.postId) {
      const existing = getTeamChatPost(params.postId);
      if (existing) {
        const samePost =
          existing.threadId === current.threadId &&
          existing.targetSessionKey === oriented.recipientSessionKey &&
          postMessagesMatch(existing.descriptor.message) &&
          (!params.jobId || existing.descriptor.teamChat.jobId === params.jobId) &&
          (!params.taskId || existing.descriptor.teamChat.taskId === params.taskId);
        if (!samePost) {
          return {
            ok: false,
            result: jsonResult({
              status: "error",
              error: "This idempotency key is already used by a different team-chat post.",
            }),
          };
        }
        const incoming = existing.descriptor.teamChat;
        return {
          ok: true,
          postId: existing.postId,
          exchange: {
            thread: current,
            runId: existing.postId,
            replyId: incoming.replyId ?? existing.postId,
            deliveryId: existing.postId,
            incoming,
            outgoing: outgoingCopy(incoming),
          },
        };
      }
    }
    const postId = params.postId?.trim() || crypto.randomUUID();
    const senderPlace = readSenderPlace(oriented.senderSessionKey, params.readArcTeam);
    const incoming: TeamChatRecord = {
      threadId: current.threadId,
      replyGuidance: decideTeamChatReplyGuidance({
        threadId: current.threadId,
        threadKind: current.kind,
        recipientSessionKey: oriented.recipientSessionKey,
        jobId: params.jobId,
        taskId: params.taskId,
      }),
      replyId: crypto.randomUUID(),
      fromAgentId: oriented.senderAgentId,
      fromSessionKey: oriented.senderSessionKey,
      ...(senderPlace ? { fromPlace: senderPlace } : {}),
      toAgentId: oriented.recipientAgentId,
      toSessionKey: oriented.recipientSessionKey,
      deliveryMode: "next-turn",
      direction: "incoming",
      runId: postId,
      jobId: params.jobId,
      taskId: params.taskId,
      chain: params.chain,
    };
    try {
      const deliveredOriginStamp = approvedHookRelay
        ? { origin: "operator" as const }
        : turnProvenanceStamp(params.senderOrigin);
      const stored = enqueueTeamChatPost({
        postId,
        threadId: current.threadId,
        targetSessionKey: oriented.recipientSessionKey,
        descriptor: {
          // Stored already masked (and fenced on approved webhook relays), so
          // the queued path and the wake path hand the recipient the same bytes.
          message: deliveredPostText,
          teamChat: incoming,
          provenance: {
            kind: "inter_session",
            sourceSessionKey: oriented.senderSessionKey,
            sourceTool: "teammate",
            ...deliveredOriginStamp,
            ...harnessDriverStamp(oriented.senderSessionKey, oriented.recipientSessionKey, params.context.cfg),
          },
        },
      });
      if (
        stored.threadId !== current.threadId ||
        stored.targetSessionKey !== oriented.recipientSessionKey ||
        !postMessagesMatch(stored.descriptor.message)
      ) {
        throw new Error("This idempotency key is already used by a different team-chat post.");
      }
      // A post to its own lead is a report too, however late it is read.
      await stampReportToLead({
        senderKey: oriented.senderSessionKey,
        recipientKey: oriented.recipientSessionKey,
      });
    } catch (error) {
      return {
        ok: false,
        result: jsonResult({
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        }),
      };
    }
    return {
      ok: true,
      postId,
      exchange: {
        thread: current,
        runId: postId,
        replyId: incoming.replyId ?? postId,
        deliveryId: postId,
        incoming,
        outgoing: outgoingCopy(incoming),
      },
    };
  });
}
