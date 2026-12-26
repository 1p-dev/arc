import { describeA2aExecutionRefusal, resolveA2aExecution } from "../../a2a/dispatch/remote-execution.js";
import {
  describeTrustedRelayHookPolicyRefusal,
  isCanonicalSubagentKey,
  normalizeTrustedRelayHookId,
} from "../../canon/outside-relay-targets.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { callGateway } from "../../gateway/call.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  isAcpSessionKey,
  isValidAgentId,
  normalizeAgentId,
  resolveAgentIdFromSessionKey,
} from "../../routing/session-key.js";
import type { TurnOrigin } from "../../sessions/message-origin.js";
import { normalizeSessionKey } from "../../sessions/session-key-utils.js";
import { leadKeyOf } from "../../sessions/session-lineage.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import type { TeamChatCausalChain } from "../../sessions/team-chat.js";
import type { GatewayMessageChannel } from "../../utils/message-channel.js";
import { getVoiceSession } from "../../voice/sessions.js";
import {
  isUnconfirmedPinTelephonyMetadata,
  readTelephonyCallMetadata,
  UNCONFIRMED_TELEPHONY_TEAM_CHAT_REFUSAL,
} from "../../voice/telephony/entries.js";
import { isRegisteredAgentId, resolveAgentConfig } from "../agent-scope.js";
import { harnessTakeOverAvailable, harnessTargetRefusal } from "../harness-permissions/index.js";
import { systemAgentDispatchBlock } from "../policy/system-agents.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import { isAuthorizedSessionAgent } from "../session-agent-authority.js";
import type { SessionOwnerAuthoritySource } from "../session-owner-authority.js";
import type { OperatorDeviceTurn } from "../tools/policy/operator-devices.js";
import { isOutsideTurnForGate } from "../tools/policy/outside-turn-gate.js";
import {
  createAgentToAgentPolicy,
  createSessionVisibilityGuard,
  resolveEffectiveSessionToolsVisibility,
} from "../tools/sessions-access.js";
import {
  resolveSessionReference,
  resolveSessionToolContext,
  resolveVisibleSessionReference,
} from "../tools/sessions-helpers.js";
import { isHeldHostedOwnerTurn, readHeldRunTurnUseContext } from "../turn-origin.js";
import { API_TURN_TEAM_CHAT_TREE_REFUSAL, isWithinApiTurnSessionTree } from "./api-turn-tree.js";
import { resolveSenderTurnOrigin } from "./sender-turn-origin.js";
import { hasTeamChatThreadOpenedBy } from "./thread-store.js";
import { TRUSTED_PERSON_CHAT_REFUSAL, trustedOutsideRoute, trustedPersonChatTakes } from "./trusted-contact.js";

const log = createSubsystemLogger("agents/team-chat");

export type AgentChatTarget = {
  kind: "pair" | "explicit";
  targetAgentId: string;
  targetSessionKey?: string;
  displayKey?: string;
};

export type AgentChatToolContext = {
  cfg: PlayerOneConfig;
  requesterAgentId: string;
  requesterSessionKey: string;
  a2aPolicy: ReturnType<typeof createAgentToAgentPolicy>;
  visibility: ReturnType<typeof resolveEffectiveSessionToolsVisibility>;
  restrictToSpawned: boolean;
  mainKey: string;
  alias: string;
  mainSessionKey: string;
  loadSessionEntry: typeof loadSessionEntry;
  /** Whether the sending session runs sandboxed, as its caller states it (the sandbox status is read too). */
  requesterSandboxed: boolean;
  /** Where the sending turn came from (`resolveSenderTurnOrigin`), read once for the send. */
  senderOrigin: TurnOrigin;
  /** Whether the sending turn was positively resolved as outside (has turn/row origin without owner flag). */
  outsideTurn: boolean;
  /**
   * True when this outside turn runs on a live telephony call awaiting phone
   * PIN confirmation (`ownerNumber: true`, `ownerAuthority !== true`): fences
   * `teammate` / `teammate_send` strictly to the session's own tree (P2-2).
   */
  unconfirmedPinTelephony: boolean;
  /** A person's own message started the sending turn (`turnUseContext`, held by its run); false when no run holds one. */
  startedByPerson: boolean;
  /** The owner's own turn in this chat, which another instance opened (`isHeldHostedOwnerTurn`). */
  hostedOwnerTurn: boolean;
  /**
   * Set for a waking send alone, with the message ids it says it answers: only a send may take a trusted contact's
   * two paths (`trusted-contact.ts`), never a post, a wait or a relabel.
   */
  sendReplyTo?: readonly string[];
};

export const OUTSIDE_TEAM_CHAT_TARGET_REFUSAL =
  "Outside turns may only message their own session tree or a chat on this agent's list of chats that outside messages can reach. Use operator_notify or operator_ask to reach the operator.";

function resolveConfiguredOutsideRelayTargets(cfg: PlayerOneConfig, requesterAgentId: string): Set<string> {
  const rawTargets =
    resolveAgentConfig(cfg, requesterAgentId)?.outsideRelayTargets ?? cfg.agents?.defaults?.outsideRelayTargets ?? [];
  const allowed = new Set<string>();
  for (const entry of rawTargets) {
    if (typeof entry !== "string" || !isCanonicalSubagentKey(entry)) {
      continue;
    }
    allowed.add(normalizeSessionKey(entry));
  }
  return allowed;
}

/** Whether `targetSessionKey` is explicitly listed in the requester's configured `outsideRelayTargets`. */
export function isConfiguredOutsideRelayTarget(
  cfg: PlayerOneConfig,
  requesterAgentId: string,
  targetSessionKey: string,
): boolean {
  const targetKey = normalizeSessionKey(targetSessionKey);
  if (!isCanonicalSubagentKey(targetKey)) {
    return false;
  }
  return resolveConfiguredOutsideRelayTargets(cfg, requesterAgentId).has(targetKey);
}

/**
 * Whether `hookSourceId` (a producer-stamped namespaced ID: `webhook:whk_...`
 * or `mapping:<explicitId>`) is explicitly named in the requester agent's
 * per-agent `trustedRelayHooks` setting (T-1210, Mai ruling b + D1). Strictly
 * per-agent; never falls back to `agents.defaults`.
 */
export function isConfiguredTrustedRelayHook(
  cfg: PlayerOneConfig,
  requesterAgentId: string,
  hookSourceId: string | undefined,
): boolean {
  const canonicalSource = normalizeTrustedRelayHookId(hookSourceId);
  if (!canonicalSource) {
    return false;
  }
  if (describeTrustedRelayHookPolicyRefusal(canonicalSource, cfg) !== null) {
    return false;
  }
  const rawHooks = resolveAgentConfig(cfg, requesterAgentId)?.trustedRelayHooks;
  if (!Array.isArray(rawHooks)) {
    return false;
  }
  return rawHooks.some((entry) => typeof entry === "string" && normalizeTrustedRelayHookId(entry) === canonicalSource);
}

/**
 * Whether an outside turn may target `targetSessionKey` via team chat.
 *
 * Allowed strictly when:
 * 1. `isProspectiveNewChild` is set (`action=start` creates a fresh child stamped with the outside origin);
 * 2. `harnessTakeOverPassed` is set (`harnessTakeOver` passed `harnessTakeOverAvailable` for this `:acp:` send,
 *    which then requires confirm / operator approval card before delivery);
 * 3. `targetSessionKey` is a descendant in the requester's own session tree (`isSessionAncestor`);
 * 4. `targetSessionKey` is the requester's own `:subagent:` lead (`leadKeyOf`, never an operator chat);
 * 5. `targetSessionKey` is the canonical `:subagent:` session that opened a team-chat thread to the
 *    requester's own chat (checked from the runtime's thread store, never from caller input);
 * 6. `targetSessionKey` is explicitly listed in the requester's `outsideRelayTargets` (per-agent or defaults); or
 * 7. the send is a trusted contact's own, to the operator's chat named on their card or to the one whose question it
 *    answers (`trustedOutsideRoute`).
 */
function isAllowedOutsideTeamChatTarget(params: {
  context: AgentChatToolContext;
  targetSessionKey: string;
  isProspectiveNewChild?: boolean;
  harnessTakeOverPassed?: boolean;
}): boolean {
  if (params.isProspectiveNewChild === true || params.harnessTakeOverPassed === true) {
    return true;
  }
  if (
    isSessionAncestor({
      ancestorKey: params.context.requesterSessionKey,
      sessionKey: params.targetSessionKey,
      read: (key) => params.context.loadSessionEntry(key).entry,
    })
  ) {
    return true;
  }
  const targetKey = normalizeSessionKey(params.targetSessionKey);
  if (!isCanonicalSubagentKey(targetKey)) {
    const replyTo = params.context.sendReplyTo;
    return replyTo !== undefined && trustedOutsideRoute(params.context, targetKey, replyTo) !== undefined;
  }
  const requesterKey = normalizeSessionKey(params.context.requesterSessionKey);
  const requesterLead = leadKeyOf(params.context.loadSessionEntry(params.context.requesterSessionKey).entry);
  if (requesterLead && isCanonicalSubagentKey(requesterLead) && normalizeSessionKey(requesterLead) === targetKey) {
    return true;
  }
  if (hasTeamChatThreadOpenedBy(targetKey, requesterKey)) {
    return true;
  }
  return resolveConfiguredOutsideRelayTargets(params.context.cfg, params.context.requesterAgentId).has(targetKey);
}

type GatewayCaller = typeof callGateway;

export function resolveAgentChatToolContext(opts?: {
  agentSessionKey?: string;
  sandboxed?: boolean;
  runId?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
  fenceOutsideTurnToTree?: boolean;
  config?: PlayerOneConfig;
  loadConfig?: () => PlayerOneConfig;
  loadSessionEntry?: typeof loadSessionEntry;
}): AgentChatToolContext {
  const sessionContext = resolveSessionToolContext({
    agentSessionKey: opts?.agentSessionKey,
    sandboxed: opts?.sandboxed,
    config: opts?.loadConfig?.() ?? opts?.config,
  });
  const cfg = sessionContext.cfg;
  const requesterSessionKey = sessionContext.effectiveRequesterKey;
  const senderOrigin = resolveSenderTurnOrigin({
    agentSessionKey: opts?.agentSessionKey,
    runId: opts?.runId,
    operatorDeviceTurn: opts?.operatorDeviceTurn,
  });
  const hasTurnContext = Boolean(
    (opts?.operatorDeviceTurn?.runId ?? opts?.runId)?.trim() || opts?.operatorDeviceTurn?.origin,
  );
  const outsideTurn =
    (hasTurnContext || senderOrigin.origin !== undefined) && isOutsideTurnForGate({ turnOrigin: senderOrigin });
  const liveVoiceSession = getVoiceSession({ sessionKey: requesterSessionKey });
  const unconfirmedPinTelephony =
    outsideTurn &&
    isUnconfirmedPinTelephonyMetadata(liveVoiceSession ? readTelephonyCallMetadata(liveVoiceSession) : undefined);
  const fenceToTree = outsideTurn && (opts?.fenceOutsideTurnToTree === true || unconfirmedPinTelephony);
  return {
    cfg,
    requesterAgentId: resolveAgentIdFromSessionKey(requesterSessionKey),
    requesterSessionKey,
    a2aPolicy: createAgentToAgentPolicy(cfg, {
      requesterSandboxed: opts?.sandboxed === true,
      outsideTurn: fenceToTree,
    }),
    visibility: resolveEffectiveSessionToolsVisibility({
      cfg,
      sandboxed: opts?.sandboxed === true,
      outsideTurn: fenceToTree,
    }),
    restrictToSpawned: sessionContext.restrictToSpawned,
    mainKey: sessionContext.mainKey,
    alias: sessionContext.alias,
    mainSessionKey: sessionContext.mainSessionKey,
    loadSessionEntry: opts?.loadSessionEntry ?? loadSessionEntry,
    requesterSandboxed: opts?.sandboxed === true,
    senderOrigin,
    outsideTurn,
    unconfirmedPinTelephony,
    startedByPerson: readHeldRunTurnUseContext(opts?.operatorDeviceTurn?.runId ?? opts?.runId)?.unattended === false,
    hostedOwnerTurn: isHeldHostedOwnerTurn(opts?.operatorDeviceTurn?.runId ?? opts?.runId, requesterSessionKey),
  };
}

export function checkAgentChatRequesterAccess(
  context: AgentChatToolContext,
): { ok: true } | { ok: false; status: string; error: string } {
  const loaded = context.loadSessionEntry(context.requesterSessionKey);
  if (
    isAuthorizedSessionAgent({
      cfg: context.cfg,
      sessionKey: loaded.canonicalKey,
      entry: loaded.entry,
    })
  ) {
    return { ok: true };
  }
  return {
    ok: false,
    status: "forbidden",
    error: "This agent is no longer registered and cannot use team chat.",
  };
}

/**
 * The refusal for a target no local session can be started for. An agent the
 * roster lists is never called unknown: `agents_list` shows it with
 * `dispatchable: false`, and a refusal sending the caller back to that roster
 * is a loop (v0.3.280 shakedown). It is named as listed, with the roster's own
 * reason.
 */
function describeUnreachableTarget(cfg: PlayerOneConfig, targetAgentId: string): string {
  const systemReason = systemAgentDispatchBlock(targetAgentId);
  if (!systemReason && !isRegisteredAgentId(cfg, targetAgentId)) {
    return `Unknown agent "${targetAgentId}". Use oc_agents_list to discover valid targets.`;
  }
  const reason = systemReason ?? "No local session can be started for it on this instance.";
  return `Agent "${targetAgentId}" is on the roster but cannot take team chat messages. ${reason}`;
}

export async function checkAgentChatTargetAccess(params: {
  context: AgentChatToolContext;
  targetSessionKey: string;
  /**
   * A send whose caller offers the take-over of a harness send refused for its outside label alone (`runtime.ts`).
   * Such a refusal is left to it, when the take-over is open (`harnessTakeOverAvailable`). The caller asks this check
   * again before anything is sent, with the origin the message then goes out with.
   */
  harnessTakeOver?: boolean;
  /** True only when `action=start` probes a prospective brand-new child session under the requester. */
  isProspectiveNewChild?: boolean;
  /** True only when a harness agent is starting natively on Arc (`harness=arc`) as a prospective new child. */
  nativeSessionTarget?: true;
}): Promise<{ ok: true } | { ok: false; status: string; error: string }> {
  const targetAgentId = resolveAgentIdFromSessionKey(params.targetSessionKey);
  // EVERY ARGUMENT FORM REACHES THIS. The `agentId` form asks the same resolver
  // earlier, above any local preparation, which is where the architecture
  // requires the branch to be; `sessionKey`, `label` and a thread arrive here,
  // and without this they fell through to `isAuthorizedSessionAgent` and were
  // told `Unknown agent "<id>"` about an agent the roster plainly shows. Same
  // resolver, so the two call sites cannot disagree about which side of the
  // boundary an agent is on, and the caller gets the connection's real reason
  // whichever way it addressed the target.
  const a2aExecution = resolveA2aExecution(targetAgentId);
  if (a2aExecution.kind !== "local") {
    // `direct_chat_only` and not `no_transport`: after the flip the connection
    // carries a direct chat perfectly well, and what is missing is the teammate
    // arm -- everything past here addresses a LOCAL target session, which an
    // imported agent does not have.
    const reason = a2aExecution.kind === "refused" ? a2aExecution.reason : ("direct_chat_only" as const);
    return { ok: false, status: "error", error: describeA2aExecutionRefusal(reason, targetAgentId) };
  }
  const loaded = params.context.loadSessionEntry(params.targetSessionKey);
  let authorityEntry = loaded.entry;
  if (!authorityEntry && params.isProspectiveNewChild && params.nativeSessionTarget) {
    const prospective = createSessionTarget({
      sessionKey: params.targetSessionKey,
      agentId: targetAgentId,
      kind: "native",
      harness: "arc",
    });
    if (prospective.ok) {
      authorityEntry = { sessionId: "prospective", updatedAt: 0, sessionTarget: prospective.target };
    }
  }
  if (
    !isAuthorizedSessionAgent({
      cfg: params.context.cfg,
      sessionKey: params.targetSessionKey,
      entry: authorityEntry,
    })
  ) {
    return {
      ok: false,
      status: "error",
      error: isAcpSessionKey(params.targetSessionKey)
        ? "ACP session is unavailable."
        : describeUnreachableTarget(params.context.cfg, targetAgentId),
    };
  }
  // A coding harness meets the guards its start meets (`harness-permissions/drive.ts`).
  const harnessSender = {
    sessionKey: params.context.requesterSessionKey,
    sandboxed: params.context.requesterSandboxed,
    origin: params.context.senderOrigin,
  };
  const harnessRefusal = await harnessTargetRefusal({
    cfg: params.context.cfg,
    targetSessionKey: params.targetSessionKey,
    sender: harnessSender,
  });
  const harnessTakeOverPassed = Boolean(
    harnessRefusal &&
    params.harnessTakeOver === true &&
    (await harnessTakeOverAvailable({
      cfg: params.context.cfg,
      targetSessionKey: params.targetSessionKey,
      sender: harnessSender,
    })),
  );
  if (harnessRefusal && !harnessTakeOverPassed) {
    return { ok: false, status: "forbidden", error: harnessRefusal };
  }
  const sandbox = resolveSandboxRuntimeStatus({
    cfg: params.context.cfg,
    sessionKey: params.targetSessionKey,
  });
  if (sandbox.sandboxed) {
    return {
      ok: false,
      status: "forbidden",
      error: `Target agent "${sandbox.agentId}" is sandboxed and cannot receive team chat. Choose a non-sandboxed agent or contact this agent through its assigned channel.`,
    };
  }
  const isOutsideSender = isOutsideTurnForGate({ turnOrigin: params.context.senderOrigin });
  if (
    params.context.unconfirmedPinTelephony &&
    !params.isProspectiveNewChild &&
    !isSessionAncestor({
      ancestorKey: params.context.requesterSessionKey,
      sessionKey: params.targetSessionKey,
      read: (key) => params.context.loadSessionEntry(key).entry,
    })
  ) {
    return { ok: false, status: "forbidden", error: UNCONFIRMED_TELEPHONY_TEAM_CHAT_REFUSAL };
  }
  if (
    isOutsideSender &&
    params.context.senderOrigin?.origin === "api" &&
    !params.isProspectiveNewChild &&
    !isWithinApiTurnSessionTree({
      requesterSessionKey: params.context.requesterSessionKey,
      targetSessionKey: params.targetSessionKey,
      loadSessionEntry: params.context.loadSessionEntry,
    })
  ) {
    return { ok: false, status: "forbidden", error: API_TURN_TEAM_CHAT_TREE_REFUSAL };
  }
  const guard = await createSessionVisibilityGuard({
    action: "send",
    requesterSessionKey: params.context.requesterSessionKey,
    visibility: params.context.visibility,
    a2aPolicy: params.context.a2aPolicy,
  });
  const access = guard.check(params.targetSessionKey);
  if (!access.allowed) {
    return { ok: false, status: access.status, error: access.error };
  }
  if (!params.isProspectiveNewChild && !trustedPersonChatTakes(params.context, params.targetSessionKey)) {
    return { ok: false, status: "forbidden", error: TRUSTED_PERSON_CHAT_REFUSAL };
  }
  if (
    params.context.senderOrigin?.origin !== "api" &&
    params.context.outsideTurn &&
    isOutsideSender &&
    !isAllowedOutsideTeamChatTarget({
      context: params.context,
      targetSessionKey: params.targetSessionKey,
      isProspectiveNewChild: params.isProspectiveNewChild,
      harnessTakeOverPassed,
    })
  ) {
    if (params.context.senderOrigin?.origin === undefined) {
      log.warn(
        `outside team-chat fence refused send (no origin stamp, treated as outside): session=${JSON.stringify(params.context.requesterSessionKey)} target=${JSON.stringify(params.targetSessionKey)}`,
      );
    }
    return {
      ok: false,
      status: "forbidden",
      error: OUTSIDE_TEAM_CHAT_TARGET_REFUSAL,
    };
  }
  return { ok: true };
}

export async function resolveAgentChatTarget(params: {
  context: AgentChatToolContext;
  sessionKey?: string;
  label?: string;
  agentId?: string;
  callGateway?: GatewayCaller;
  /** A send that offers a harness take-over (`checkAgentChatTargetAccess`). */
  harnessTakeOver?: boolean;
  /** True only when `action=start` probes a prospective brand-new child session under the requester. */
  isProspectiveNewChild?: boolean;
  /** True only when a harness agent is starting natively on Arc (`harness=arc`) as a prospective new child. */
  nativeSessionTarget?: true;
}): Promise<{ ok: true; target: AgentChatTarget } | { ok: false; status: string; error: string; sessionKey?: string }> {
  const gatewayCall = params.callGateway ?? callGateway;
  const sessionKeyParam = params.sessionKey?.trim();
  const labelParam = params.label?.trim();
  const agentIdParam = params.agentId?.trim();
  if (sessionKeyParam && labelParam) {
    return { ok: false, status: "error", error: "Provide either sessionKey or label, not both." };
  }
  if (sessionKeyParam && agentIdParam) {
    return { ok: false, status: "error", error: "Provide either sessionKey or agentId, not both." };
  }

  if (agentIdParam && !labelParam) {
    if (!isValidAgentId(agentIdParam)) {
      return {
        ok: false,
        status: "error",
        error: `Invalid agentId "${agentIdParam}". Use oc_agents_list to discover valid targets.`,
      };
    }
    const targetAgentId = normalizeAgentId(agentIdParam);
    // THE REMOTE BRANCH for an explicit teammate call, before anything local is
    // prepared: before the target check probes a prospective session key, before
    // a durable thread is opened and before any delivery. An imported agent runs
    // on the instance that published it, so a teammate message addressed to one
    // goes to that host rather than to a local session that does not exist.
    //
    // Chunk C replaces this refusal with the send, and it is not one call site:
    // everything past here addresses a LOCAL target session -- the project
    // check, a durable thread row keyed on a `targetSessionKey`, the run mark,
    // the delivery -- and an imported agent has none. Until then the refusal
    // names the real cause, where the session-authority check below would
    // answer "unknown agent" for an agent the roster plainly shows.
    const a2aExecution = resolveA2aExecution(targetAgentId);
    if (a2aExecution.kind !== "local") {
      // `direct_chat_only` and not `no_transport`: after the flip the
      // connection carries a direct chat perfectly well, and what is missing
      // is this arm.
      const reason = a2aExecution.kind === "refused" ? a2aExecution.reason : ("direct_chat_only" as const);
      return { ok: false, status: "error", error: describeA2aExecutionRefusal(reason, targetAgentId) };
    }
    const access = await checkAgentChatTargetAccess({
      context: params.context,
      // First contact always creates a target subagent session. Probe that
      // prospective shape so mode=non-main is classified correctly.
      targetSessionKey: `agent:${targetAgentId}:subagent:team-chat-target-check`,
      ...(params.isProspectiveNewChild ? { isProspectiveNewChild: true } : {}),
      ...(params.isProspectiveNewChild && params.nativeSessionTarget ? { nativeSessionTarget: true as const } : {}),
    });
    if (!access.ok) {
      return access;
    }
    return { ok: true, target: { kind: "pair", targetAgentId } };
  }

  const labelOnlyOutsideLookup =
    params.context.outsideTurn &&
    isOutsideTurnForGate({ turnOrigin: params.context.senderOrigin }) &&
    !sessionKeyParam &&
    Boolean(labelParam);
  const outsideLabelRefusal = params.context.unconfirmedPinTelephony
    ? UNCONFIRMED_TELEPHONY_TEAM_CHAT_REFUSAL
    : params.context.senderOrigin?.origin === "api"
      ? API_TURN_TEAM_CHAT_TREE_REFUSAL
      : OUTSIDE_TEAM_CHAT_TARGET_REFUSAL;

  let requestedKey = sessionKeyParam;
  if (!requestedKey && labelParam) {
    try {
      const resolved = await gatewayCall<{ key?: string }>({
        method: "sessions.resolve",
        params: {
          label: labelParam,
          ...(agentIdParam ? { agentId: normalizeAgentId(agentIdParam) } : {}),
          ...(params.context.restrictToSpawned ? { spawnedBy: params.context.requesterSessionKey } : {}),
        },
        timeoutMs: 10_000,
      });
      requestedKey = resolved?.key?.trim();
    } catch (error) {
      if (labelOnlyOutsideLookup) {
        return { ok: false, status: "forbidden", error: outsideLabelRefusal };
      }
      return {
        ok: false,
        status: params.context.restrictToSpawned ? "forbidden" : "error",
        error: params.context.restrictToSpawned
          ? "Session not visible from this sandboxed agent session."
          : error instanceof Error
            ? error.message
            : String(error),
      };
    }
  }
  if (!requestedKey) {
    if (labelOnlyOutsideLookup) {
      return { ok: false, status: "forbidden", error: outsideLabelRefusal };
    }
    return {
      ok: false,
      status: "error",
      error: "Provide threadId, agentId, sessionKey, or label.",
    };
  }

  const resolved = await resolveSessionReference({
    sessionKey: requestedKey,
    alias: params.context.alias,
    mainKey: params.context.mainKey,
    requesterInternalKey: params.context.requesterSessionKey,
    restrictToSpawned: params.context.restrictToSpawned,
    mainTargetKey: params.context.mainSessionKey,
  });
  if (!resolved.ok) {
    if (labelOnlyOutsideLookup) {
      return { ok: false, status: "forbidden", error: outsideLabelRefusal };
    }
    return { ok: false, status: resolved.status, error: resolved.error };
  }
  const visible = await resolveVisibleSessionReference({
    resolvedSession: resolved,
    requesterSessionKey: params.context.requesterSessionKey,
    restrictToSpawned: params.context.restrictToSpawned,
    visibilitySessionKey: requestedKey,
  });
  if (!visible.ok) {
    if (labelOnlyOutsideLookup) {
      return { ok: false, status: "forbidden", error: outsideLabelRefusal };
    }
    return {
      ok: false,
      status: visible.status,
      error: visible.error,
      sessionKey: visible.displayKey,
    };
  }
  if (visible.key === params.context.requesterSessionKey) {
    return {
      ok: false,
      status: "error",
      error: "Team chat cannot target the calling session.",
      sessionKey: visible.displayKey,
    };
  }
  const access = await checkAgentChatTargetAccess({
    context: params.context,
    targetSessionKey: visible.key,
    ...(params.harnessTakeOver ? { harnessTakeOver: true } : {}),
  });
  if (!access.ok) {
    if (labelOnlyOutsideLookup) {
      return { ok: false, status: "forbidden", error: outsideLabelRefusal };
    }
    return { ...access, sessionKey: visible.displayKey };
  }
  return {
    ok: true,
    target: {
      kind: "explicit",
      targetAgentId: resolveAgentIdFromSessionKey(visible.key),
      targetSessionKey: visible.key,
      displayKey: visible.displayKey,
    },
  };
}

export type AgentChatRuntimeOptions = {
  agentSessionKey?: string;
  agentChannel?: GatewayMessageChannel;
  agentAccountId?: string;
  agentTo?: string;
  agentThreadId?: string | number;
  agentGroupId?: string | null;
  agentGroupChannel?: string | null;
  agentGroupSpace?: string | null;
  workspaceDir?: string;
  /** Trusted causal context supplied by the current run, never by tool arguments. */
  teamChatChain?: TeamChatCausalChain;
  /**
   * The sending turn, for whether what it sends may lead a local agent to the
   * operator's paired devices (`tools/policy/operator-devices.ts`). Absent,
   * the session, channel and chain above are judged with no owner verdict.
   */
  operatorDeviceTurn?: OperatorDeviceTurn;
  sandboxed?: boolean;
  /**
   * The run and whether its sender is the owner: with `sandboxed`, how far the
   * turn reaches below its session (`agents/subagent-reach.ts`), for pin and a
   * start that takes over an ended session's label (arc lane D). Absent, the
   * turn keeps the narrow reach.
   */
  runId?: string;
  /**
   * The tool these calls come through, when it takes `confirm`, `reason` and `quoted`: a harness send the inside rule
   * refuses for the turn's outside label alone is then offered as a take-over (`harness-permissions/take-over.ts`).
   * Absent (the deprecated `sessions_send`), the refusal stands as it is.
   */
  takeOverTool?: "teammate" | "teammate_send" | "agent_chat";
  senderIsOwner?: boolean;
  /** Which arm made the turn the owner's: with the above, whether a start may set compaction settings. */
  ownerAuthoritySource?: SessionOwnerAuthoritySource;
  /**
   * The calling agent's directory and the model its turn runs on: the account
   * the model that places work is chosen on, as search ranking's is
   * (`teams/placement/`). Absent, the agent's own route is read unattended.
   */
  agentDir?: string;
  modelProvider?: string;
  modelId?: string;
  /** Defence in depth for `sessions_send`: clamp outside turns strictly to the requester's own session tree. */
  fenceOutsideTurnToTree?: boolean;
  config?: PlayerOneConfig;
  loadConfig?: () => PlayerOneConfig;
  loadSessionEntry?: typeof loadSessionEntry;
  callGateway?: GatewayCaller;
};
