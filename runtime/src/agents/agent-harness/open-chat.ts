/**
 * Opening a chat with a harness agent (plan `harness-agents`, part 3): a person
 * writing into a new chat of its gives the chat its ACP metadata before
 * anything reads the session, as `initializeAcpSpawnRuntime` does for a start
 * (`agents/acp-spawn.ts`). From then on the chat routes into its harness
 * through both turn doors unchanged (`chat.send` and the `agent` RPC, which
 * read `entry.acp`).
 *
 * The chat's key is `agent:<agentId>:acp:<uuid>` and `acp.agent` is the
 * harness its row names (round contract 3); it starts in the agent's home.
 * Only a person's own words open one: a message relayed from another session,
 * a contact, a peer or a job carries provenance and is refused here, so
 * nothing but a person, or a `teammate` start with its own gates
 * (`team-chat/start-harness.ts`), starts a harness process for an agent. A
 * harness agent's key that is no ACP chat is refused with what its chats are,
 * since its turns never run on Arc's own runner (`session-agent-authority.ts`).
 *
 * Its first session runs the model the person picked for the new chat, when
 * they picked one from its list (`harness-chat-model/chat-models.ts`), else
 * the agent's default: the session's route is decided as it starts, by that
 * model's provider (`acp/control-plane/harness-endpoint.ts`). It runs at the
 * effort they picked, checked against the levels that model takes, else at the
 * agent's default effort where the model takes it, else at its harness's own
 * (`harness-chat-model/write.ts` `chooseHarnessChatSettings`, the check every
 * change of a harness chat's model and effort passes).
 */

import crypto from "node:crypto";
import { type PickedSessionPool, resolveSessionStorePathForAcp } from "../../acp/runtime/session-meta.js";
import type { ChainEntryHarness } from "../../canon/chain-entry.js";
import { harnessDefinition, isHarnessId } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import type { HarnessChosenBy, ModelInitiatedBy, ModelRule, SessionEntry } from "../../config/sessions/types.js";
import {
  checkBoundHarnessSessionPoolPolicy,
  checkPoolAllowsHarness,
} from "../../gateway/harness-pool/allowed-harnesses.js";
import {
  resolveEffectiveHarnessPool,
  resolveHarnessScopeForSession,
} from "../../gateway/harness-pool/effective-pool.js";
import { appendSystemEntryMakingTranscript } from "../../gateway/system-entry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAcpSessionKey, normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { chatRowHasStarted } from "../../sessions/chat-started.js";
import { pickedModelRefusedDetails } from "../../sessions/picked-model-refused.js";
import { resolveSessionTargetForRowUpdate } from "../../sessions/session-target-start.js";
import { createSessionTarget, readSessionTarget } from "../../sessions/session-target.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { harnessChatEffortRefusal } from "../harness-chat-model/chat-efforts.js";
import { harnessChatModels } from "../harness-chat-model/chat-models.js";
import { keepIgnoredRuleModel } from "../harness-chat-model/ignored-rule-model.js";
import { harnessStartModelRef } from "../harness-chat-model/own-chat-models.js";
import { chooseHarnessChatSettings } from "../harness-chat-model/write.js";
import { harnessChatOpenRefusal, isAcpEnabledByPolicy } from "../harness-permissions/index.js";
import { normalizeAccountPoolId } from "../routing/pools-store.js";
import { askAutoAtStart, keepStartAuto, type StartAutoAnswer, withoutAutoPick } from "./auto-before-start.js";
import { olderChatPlaceRefusal } from "./bound-older-chat.js";
import { boundHarnessTargetConflict } from "./bound-target.js";
import { showGatewayUnfencedWarning } from "./gateway-unfenced-notice.js";
import {
  hasOrdinaryHarnessComputerConsent,
  logOrdinaryHarnessComputerStart,
  ordinaryHarnessNeedsComputerReach,
} from "./ordinary-computer-consent.js";
import { isOrdinaryAgentAuthorizedForHarnessTarget } from "./ordinary-eligibility.js";
import { noticePassedOverHarness } from "./passed-over-harness-notice.js";
import {
  type HarnessCandidateDiagnostic,
  readOnlyOnArcRefusal,
  type ResolvedSessionStartTarget,
  resolveSessionStartTarget,
} from "./session-target-decision.js";
import { resolveHarnessAgentTarget } from "./start-target.js";
import { type AgentHarnessRow, getAgentHarness } from "./store.js";

const log = createSubsystemLogger("agent-harness");

export type HarnessChatOpening =
  /** `passedOverHarnessNote` is for the caller to write once the chat's row is saved (`noticePassedOverHarness`). */
  | {
      kind: "none";
      passedOverHarnessNote?: string;
      /** Auto was asked before the place was settled: the caller writes its answer on the chat's row, and asks no more. */
      auto?: StartAutoAnswer;
    }
  | { kind: "ready" }
  /** `warning` is the line the new chat was given, when it was given one; the caller has nothing to show. */
  /** `auto` as above; the start has written it, so it only says that Auto was asked. */
  | { kind: "opened"; warning?: string; auto?: StartAutoAnswer }
  | {
      kind: "refused";
      message: string;
      diagnostics?: HarnessCandidateDiagnostic[];
      /** What the sender's page tells this refusal apart by (`error.details`). */
      details?: Record<string, unknown>;
    };

export type OpenHarnessChatDeps = {
  initialize: (params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    agent: string;
    /** The chat has no session: refused if it gained one while the harness started. */
    expectNoSession?: true;
    /** None on a paired computer, where the transport picks its folder. */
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
    /** The account pool picked for the chat. */
    pickedPool?: PickedSessionPool;
    /** True only when a verified operator start opened this chat. */
    forOperator?: boolean;
  }) => Promise<void>;
  /** The models the new chat may use; `harnessChatModels` when none is given. */
  models?: typeof harnessChatModels;
  /**
   * Record `messageOrigin: "operator"` (and `ownerAuthority: true` for ordinary
   * trusted agents) on the newly opened dashboard harness session row.
   */
  stampOperatorOrigin?: (params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    stampOwnerAuthority?: boolean;
  }) => Promise<void>;
  /** Writes a line into the new chat, before its first turn. */
  appendNotice?: typeof appendSystemEntryMakingTranscript;
  /** Optional auth profile store override for tests. */
  store?: AuthProfileStore;
};

/** The pool picked for a harness agent's chat on Arc, on its row from the start as a harness start records its own. */
function pickedPoolFields(
  picked: PickedSessionPool | undefined,
): Pick<SessionEntry, "poolId" | "poolAssignedBy" | "poolCoversChildren"> {
  return picked
    ? {
        poolId: picked.poolId,
        poolAssignedBy: "operator",
        ...(picked.coversChildren !== undefined ? { poolCoversChildren: picked.coversChildren } : {}),
      }
    : {};
}

async function stampDashboardHarnessOperatorOrigin(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  stampOwnerAuthority?: boolean;
}): Promise<void> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return;
  }
  const { storePath } = resolveSessionStorePathForAcp({ cfg: params.cfg, sessionKey });
  await SessionStore.mutate(storePath, sessionKey, (current) => {
    if (!current) {
      return undefined;
    }
    const stampOrigin = current.messageOrigin === undefined && !current.operatorDeviceDenial;
    const stampOwner =
      params.stampOwnerAuthority === true && current.ownerAuthority !== true && !current.operatorDeviceDenial;
    if (!stampOrigin && !stampOwner) {
      return undefined;
    }
    return {
      ...current,
      ...(stampOrigin ? { messageOrigin: "operator" as const } : {}),
      ...(stampOwner ? { ownerAuthority: true as const } : {}),
    };
  });
}

const DEFAULT_DEPS: OpenHarnessChatDeps = {
  initialize: async (params) => {
    const { getAcpSessionManager } = await import("../../acp/control-plane/manager.js");
    await getAcpSessionManager().initializeSession({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      agent: params.agent,
      ...(params.expectNoSession ? { expectNoSession: true as const } : {}),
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
      ...(params.pickedPool ? { pickedPool: params.pickedPool } : {}),
      ...(params.forOperator === true ? { forOperator: true } : {}),
      backendId: params.cfg.acp?.backend,
    });
  },
  models: harnessChatModels,
  stampOperatorOrigin: stampDashboardHarnessOperatorOrigin,
};

/** Tell the new chat which sign-in it runs on when an earlier one was passed over. Never costs the chat its start. */
async function noticePassedOverSignIn(
  params: { sessionKey: string; note: string | undefined },
  append: typeof appendSystemEntryMakingTranscript = appendSystemEntryMakingTranscript,
): Promise<void> {
  if (!params.note) {
    return;
  }
  try {
    const written = await append({
      sessionKey: params.sessionKey,
      type: "system-notice",
      severity: "info",
      text: params.note,
      // The chat page draws a system notice only for a source it lists (`ui/src/lib/system-entry-visibility.ts`).
      data: { source: "account-pools", event: "sign-in-passed-over" },
    });
    if (!written.ok) {
      log.warn(
        `evt=passed-over-sign-in-notice-failed session=${params.sessionKey} error=${written.error ?? "unknown"}`,
      );
    }
  } catch (error) {
    log.warn(`evt=passed-over-sign-in-notice-failed session=${params.sessionKey} error=${formatErrorMessage(error)}`);
  }
}

/** One opening at a time per chat: two sends at once into a new chat start one harness session. */
const opening = new Map<string, Promise<HarnessChatOpening>>();

/** The mark of a model that a routing entry chose, not the person who opened the chat. */
function modelFromRouting(target: ResolvedSessionStartTarget): { modelInitiatedBy: "rule"; modelRule?: ModelRule } {
  return { modelInitiatedBy: "rule", ...(target.entryRule ? { modelRule: target.entryRule } : {}) };
}

export async function openHarnessAgentChat(
  params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    readEntry: () => SessionEntry | undefined;
    /** The request is a person's own words in this chat, with no provenance of another sender. */
    byPerson: boolean;
    /** The model picked for the new chat (`sessionOverrides.model`), as `provider/model`. */
    model?: string;
    /** The effort picked for it (`sessionOverrides.thinkingLevel`), in its harness's own words. */
    effort?: string;
    /** Start-time-only explicit harness pick for a new chat; refused on an already-started chat. */
    requestedHarness?: ChainEntryHarness;
    /** The new chat was asked for on Auto by name. */
    askedAuto?: boolean;
    /** The new chat was started on Auto from its model picker. */
    startedOnAuto?: boolean;
    /** The chat's first message, for Auto to choose from before the place is settled. */
    prompt?: string;
    /** Operator-selected account pool on the same start request, settled before harness selection. */
    poolId?: string;
    /** Whether the chats this one starts take that pool over (`sessionOverrides.poolCoversChildren`). */
    poolCoversChildren?: boolean;
    /** Asked before a new chat starts on Arc, with nothing written yet: an answer refuses the start. */
    refuseStartOnArc?: () => Promise<{ message: string; details?: Record<string, unknown> } | undefined>;
  },
  deps: OpenHarnessChatDeps = DEFAULT_DEPS,
): Promise<HarnessChatOpening> {
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  if (!agentId) {
    if (params.requestedHarness) {
      return {
        kind: "refused",
        message: "runOn can only be used on an agent chat session. Nothing was started.",
      };
    }
    return { kind: "none" };
  }
  const midChatMoveRefusal = (
    existing: SessionEntry | undefined,
    stored: ReturnType<typeof readSessionTarget>,
  ): string | undefined => {
    if (!params.requestedHarness) {
      return undefined;
    }
    const alreadyStarted = chatRowHasStarted(existing) || stored.status === "valid";
    if (!alreadyStarted) {
      return undefined;
    }
    const currentHarness =
      stored.status === "valid" ? stored.target.harness : existing?.acp?.agent?.trim().toLowerCase() || "arc";
    if (params.requestedHarness !== currentHarness) {
      return "A running chat cannot change where it runs; start a new chat instead.";
    }
    return undefined;
  };
  const refusedOnArc = async (): Promise<Extract<HarnessChatOpening, { kind: "refused" }> | undefined> => {
    const refusal = await params.refuseStartOnArc?.();
    return refusal ? { kind: "refused", ...refusal } : undefined;
  };
  // The pool this request puts on the chat. A harness start records it with the chat's session, so everything the
  // start checks, and every turn after it, reads the same pool, and a harness agent's chat on Arc has it on its new row;
  // any other chat gets it when the request is applied.
  let pickedPool: PickedSessionPool | undefined;
  if (params.poolId) {
    try {
      pickedPool = {
        poolId: normalizeAccountPoolId(params.poolId),
        ...(params.poolCoversChildren !== undefined ? { coversChildren: params.poolCoversChildren } : {}),
      };
    } catch {
      return { kind: "refused", message: "The account pool picked for this chat is not a valid pool id." };
    }
  }
  const withStartPoolScope = (scope: ReturnType<typeof resolveHarnessScopeForSession>) =>
    pickedPool
      ? { ...scope, agentId, sessionPoolId: pickedPool.poolId, sessionPoolAssignedBy: "operator" as const }
      : scope;
  // Anyone other than the operator on their own connection (`byPerson: false`) gets no computer or home names.
  const redactSignInLocations = !params.byPerson;
  // On every send, so a row that cannot be read costs no chat its turn: the
  // session authority still refuses a harness agent's chat it cannot place.
  let resolved: ReturnType<typeof resolveHarnessAgentTarget>;
  try {
    resolved = resolveHarnessAgentTarget({
      agentId,
      ...(redactSignInLocations ? { redactLocations: true } : {}),
    });
  } catch (error) {
    log.warn(`evt=harness_agent_chat_unreadable agent=${agentId} error=${formatErrorMessage(error)}`);
    if (params.requestedHarness) {
      return {
        kind: "refused",
        message: `Could not read ${agentId}'s harness settings, so runOn could not be applied. Nothing was started.`,
      };
    }
    return { kind: "none" };
  }
  if (resolved.kind === "none") {
    const existingEntry = params.readEntry();
    const storedTarget = readSessionTarget({ sessionKey: params.sessionKey, entry: existingEntry });
    if (storedTarget.status === "invalid") {
      log.warn(
        `evt=harness_agent_chat_target_invalid agent=${agentId} session=${params.sessionKey} error=${storedTarget.error}`,
      );
      return {
        kind: "refused",
        message: "This chat's recorded run place can't be read; open a new chat.",
      };
    }
    const moveRefusal = midChatMoveRefusal(existingEntry, storedTarget);
    if (moveRefusal) {
      return { kind: "refused", message: moveRefusal };
    }
    if (existingEntry?.acp) {
      if (storedTarget.status !== "valid" || storedTarget.target.kind !== "harness") {
        const legacyHarnessNamed =
          storedTarget.status === "absent" &&
          isAcpSessionKey(params.sessionKey) &&
          typeof existingEntry.acp.agent === "string" &&
          normalizeAgentId(agentId) === normalizeAgentId(existingEntry.acp.agent);
        if (legacyHarnessNamed) {
          return { kind: "none" };
        }
        return {
          kind: "refused",
          message:
            storedTarget.status === "valid"
              ? "This chat's recorded run place conflicts with its harness session state; open a new chat."
              : "This chat has harness session metadata without a recorded run place; open a new chat.",
        };
      }
      if (
        storedTarget.target.place.kind === "sidekick" &&
        ordinaryHarnessNeedsComputerReach(storedTarget.target.harness) &&
        !hasOrdinaryHarnessComputerConsent({
          agentId,
          nodeId: storedTarget.target.place.nodeId,
        })
      ) {
        const harnessName = harnessDefinition(storedTarget.target.harness).displayName;
        const computerName = redactSignInLocations ? "this computer" : storedTarget.target.place.name;
        return {
          kind: "refused",
          message: `${harnessName} has no folder sandbox on ${computerName}, so ${agentId} runs there without a sandbox and can change anything on ${computerName}. Operator approval for ${agentId} on ${computerName} is missing or was revoked. Ask another agent in one of your chats to start ${agentId} on ${harnessName}, and approve the access card there once.`,
        };
      }
      if (
        !isOrdinaryAgentAuthorizedForHarnessTarget({
          agentId,
          harness: storedTarget.target.harness,
          placeKind: storedTarget.target.place.kind,
          ...(storedTarget.target.place.kind === "sidekick" ? { nodeId: storedTarget.target.place.nodeId } : {}),
          cfg: params.cfg,
        })
      ) {
        return {
          kind: "refused",
          message: `${agentId} is no longer allowed to run this chat on ${harnessDefinition(storedTarget.target.harness).displayName}. Open a new chat instead.`,
        };
      }
      const resumeScope = withStartPoolScope(resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId }));
      const effectivePool = resolveEffectiveHarnessPool({
        harness: storedTarget.target.harness,
        poolHarness: "arc",
        ...(resumeScope ? { scope: resumeScope } : {}),
        ...(deps.store ? { store: deps.store } : {}),
        cfg: params.cfg,
      });
      const allowance = checkBoundHarnessSessionPoolPolicy({
        effectivePool,
        harness: storedTarget.target.harness,
        boundTarget: storedTarget.target,
        ...(redactSignInLocations ? { redactLocations: true } : {}),
      });
      if (!allowance.ok) {
        return { kind: "refused", message: allowance.error };
      }
      return { kind: "ready" };
    }
    // An existing native chat (started, or with a native target) never switches mid-chat.
    if (
      chatRowHasStarted(existingEntry) ||
      (storedTarget.status === "valid" && storedTarget.target.kind === "native")
    ) {
      const resumeScope = withStartPoolScope(resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId }));
      const effectivePool = resolveEffectiveHarnessPool({
        harness: "claude",
        poolHarness: "arc",
        ...(resumeScope ? { scope: resumeScope } : {}),
        ...(deps.store ? { store: deps.store } : {}),
        cfg: params.cfg,
      });
      const allowance = checkPoolAllowsHarness(effectivePool, "arc");
      if (!allowance.ok) {
        return { kind: "refused", message: allowance.error };
      }
      return { kind: "none" };
    }
    // Non-person first messages (hooks, queued internal sends) cannot open a harness chat for an
    // ordinary agent; unless an explicit runOn pick was requested, keep them running natively on Arc.
    if (!params.byPerson && !params.requestedHarness) {
      const startScope = withStartPoolScope(resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId }));
      const effectivePool = resolveEffectiveHarnessPool({
        harness: "claude",
        poolHarness: "arc",
        ...(startScope ? { scope: startScope } : {}),
        ...(deps.store ? { store: deps.store } : {}),
        cfg: params.cfg,
      });
      const allowance = checkPoolAllowsHarness(effectivePool, "arc");
      if (!allowance.ok) {
        return { kind: "refused", message: allowance.error };
      }
      return (await refusedOnArc()) ?? { kind: "none" };
    }
    const poolScope = withStartPoolScope(resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId }));
    // A place or a model picked for the chat leaves Auto nothing to decide.
    const answer =
      params.requestedHarness || params.model?.trim()
        ? undefined
        : await askAutoAtStart({
            cfg: params.cfg,
            agentId,
            sessionKey: params.sessionKey,
            ...(existingEntry ? { entry: existingEntry } : {}),
            ...(params.startedOnAuto ? { startedOnAuto: true } : {}),
            ...(params.prompt ? { prompt: params.prompt } : {}),
            ...(params.effort ? { effort: params.effort } : {}),
            ...(poolScope ? { poolScope } : {}),
          });
    const requestedModel = params.model?.trim() || answer?.model;
    const decision = await resolveSessionStartTarget({
      agentId,
      cfg: params.cfg,
      ...(params.requestedHarness ? { requestedHarness: params.requestedHarness } : {}),
      ...(requestedModel ? { requestedModel } : {}),
      ...(answer?.model ? { modelByAuto: true } : {}),
      ...(params.askedAuto ? { askedAuto: true } : {}),
      ...(poolScope ? { poolScope } : {}),
      ...(redactSignInLocations ? { redactSignInLocations: true } : {}),
      ...(deps.store ? { store: deps.store } : {}),
    });
    const auto = "autoPickPassedOver" in decision ? withoutAutoPick(answer) : answer;
    if (decision.kind === "none" || decision.kind === "native") {
      const refusedPick = await refusedOnArc();
      if (refusedPick) {
        return refusedPick;
      }
      const { passedOverHarnessNote } = decision;
      return {
        kind: "none",
        ...(passedOverHarnessNote ? { passedOverHarnessNote } : {}),
        ...(auto ? { auto } : {}),
      };
    }
    if (decision.kind === "refused") {
      return {
        kind: "refused",
        message: decision.error,
        ...(decision.diagnostics?.length ? { diagnostics: decision.diagnostics } : {}),
      };
    }
    const { target } = decision;
    const refusal = harnessChatOpenRefusal({
      cfg: params.cfg,
      agentId,
      harness: target.harness,
      byPerson: params.byPerson,
    });
    if (refusal) {
      return { kind: "refused", message: refusal };
    }
    if (target.ordinaryAgent && target.machine && ordinaryHarnessNeedsComputerReach(target.harness)) {
      const computer = target.machine;
      const harnessName = harnessDefinition(target.harness).displayName;
      if (!hasOrdinaryHarnessComputerConsent({ agentId, nodeId: computer.nodeId })) {
        const computerName = redactSignInLocations ? "this computer" : computer.name;
        return {
          kind: "refused",
          message: `${harnessName} has no folder sandbox on ${computerName}, so ${agentId} will run there without a sandbox and can change anything on ${computerName}. Nothing was started. Ask another agent in one of your chats to start ${agentId} on ${harnessName}, and approve the access card there once.`,
        };
      }
      logOrdinaryHarnessComputerStart({
        agentId,
        harness: target.harness,
        machine: computer.name,
        nodeId: computer.nodeId,
        sessionKey: params.sessionKey,
      });
    }
    const picked = params.model && harnessStartModelRef(target.harness, params.model.trim());
    const pickedEffort = params.effort?.trim();
    let model = !picked && target.entryModel ? target.entryModel : undefined;
    const byRule = Boolean(!picked && target.entryModel);
    let pinned = byRule;
    // What Auto picked is the model of the entry the start took, as its own pick and not the rule's.
    const byAuto = byRule && auto?.model !== undefined;
    let effort: string | undefined = !pickedEffort ? (auto?.thinking ?? target.entryThinking) : undefined;
    let effortFromAgentDefault: true | undefined;
    if (effort && effort === auto?.thinking) {
      // As a start by an agent does: a level the model doesn't take on this harness is left out, for its default. A turn
      // drops one only when it can read the model's levels, and fails on one the harness then refuses.
      const models = await (deps.models ?? harnessChatModels)({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        harness: target.harness,
        ...(pickedPool && poolScope ? { poolScope } : {}),
      });
      if (!models || harnessChatEffortRefusal(models, effort, model)) {
        effort = undefined;
      }
    }
    if (picked || pickedEffort) {
      const models = await (deps.models ?? harnessChatModels)({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        harness: target.harness,
        ...(pickedPool && poolScope ? { poolScope } : {}),
      });
      if (!models) {
        return {
          kind: "refused",
          message: `${harnessDefinition(target.harness).displayName} was not started: the models this chat can use cannot be read now. Try again in a moment.`,
        };
      }
      const choice = chooseHarnessChatSettings({
        models,
        ...(picked ? { model: picked } : {}),
        effort: pickedEffort || null,
      });
      if (choice.kind !== "chosen") {
        return {
          kind: "refused",
          message: choice.kind === "refused" ? choice.message : choice.refusal.message,
          ...(picked ? { details: pickedModelRefusedDetails(picked) } : {}),
        };
      }
      if (typeof choice.ref === "string") {
        model = choice.ref;
        pinned = true;
      }
      effort = choice.effort ?? undefined;
      effortFromAgentDefault = choice.effortFromAgentDefault;
    }
    const key = params.sessionKey.trim().toLowerCase();
    const inFlight = opening.get(key);
    if (inFlight) {
      return await inFlight;
    }
    const run = (async (): Promise<HarnessChatOpening> => {
      try {
        await deps.initialize({
          cfg: params.cfg,
          sessionKey: params.sessionKey,
          agent: target.harness,
          // A message sent meanwhile may have started the chat on Arc; a harness chat's own key cannot start there.
          ...(isAcpSessionKey(params.sessionKey) ? {} : { expectNoSession: true as const }),
          ...(target.machine === null ? { cwd: target.cwd } : { machine: target.machine.name }),
          ...(model ? { model } : {}),
          ...(pinned ? { pinModel: true } : {}),
          ...(byAuto ? { modelInitiatedBy: "auto" as const } : byRule ? modelFromRouting(target) : {}),
          ...(effort ? { effort } : {}),
          ...(effortFromAgentDefault ? { effortFromAgentDefault: true as const } : {}),
          ...(target.signInHome ? { signInHome: target.signInHome } : {}),
          ...(target.harnessChosenBy ? { harnessChosenBy: target.harnessChosenBy } : {}),
          ...(pickedPool ? { pickedPool } : {}),
          ...(params.byPerson === true ? { forOperator: true } : {}),
        });
        await (deps.stampOperatorOrigin ?? stampDashboardHarnessOperatorOrigin)({
          cfg: params.cfg,
          sessionKey: params.sessionKey,
          stampOwnerAuthority: true,
        });
        await keepStartAuto({
          storePath: resolveSessionStorePathForAcp({ cfg: params.cfg, sessionKey: params.sessionKey }).storePath,
          sessionKey: params.sessionKey,
          answer: auto,
          onHarness: true,
        });
        await noticePassedOverHarness(
          { sessionKey: params.sessionKey, note: target.passedOverHarnessNote },
          deps.appendNotice,
        );
        await noticePassedOverSignIn({ sessionKey: params.sessionKey, note: target.passedOverNote }, deps.appendNotice);
        const warningClaim = target.gatewayUnfenced
          ? await showGatewayUnfencedWarning(
              {
                agentId,
                harness: target.harness,
                agentKind: "ordinary",
                sessionKey: params.sessionKey,
              },
              deps.appendNotice,
            )
          : { warnedNow: false as const };
        log.info(
          `evt=harness_agent_chat_opened agent=${agentId} harness=${target.harness} ordinary=true session=${params.sessionKey}`,
        );
        return {
          kind: "opened",
          ...(warningClaim.warnedNow ? { warning: warningClaim.warning } : {}),
          ...(auto ? { auto } : {}),
        };
      } catch (error) {
        const reason = formatErrorMessage(error);
        log.warn(`evt=harness_agent_chat_open_failed agent=${agentId} session=${params.sessionKey} error=${reason}`);
        return {
          kind: "refused",
          message: `${harnessDefinition(target.harness).displayName} could not be started for this chat: ${reason}`,
        };
      }
    })();
    opening.set(key, run);
    try {
      return await run;
    } finally {
      opening.delete(key);
    }
  }
  // Whatever the chat's key, an agent whose harness Arc no longer runs starts nothing, and is told why.
  if (resolved.kind === "refused" && resolved.unavailable) {
    return { kind: "refused", message: resolved.error };
  }
  if (!isAcpSessionKey(params.sessionKey)) {
    const existingEntry = params.readEntry();
    const storedTarget = readSessionTarget({ sessionKey: params.sessionKey, entry: existingEntry });
    if (storedTarget.status === "invalid") {
      log.warn(
        `evt=harness_agent_chat_target_invalid agent=${agentId} session=${params.sessionKey} error=${storedTarget.error}`,
      );
      return {
        kind: "refused",
        message: "This chat's recorded run place can't be read; open a new chat.",
      };
    }
    const moveRefusal = midChatMoveRefusal(existingEntry, storedTarget);
    if (moveRefusal) {
      return { kind: "refused", message: moveRefusal };
    }
    if (storedTarget.status === "valid" && storedTarget.target.kind === "native") {
      let readOnlyRow: AgentHarnessRow | undefined;
      if (resolved.kind === "target") {
        readOnlyRow = resolved.target.row.readOnly ? resolved.target.row : undefined;
      } else {
        try {
          const stored = getAgentHarness(agentId);
          if (stored?.readOnly) {
            readOnlyRow = stored;
          }
        } catch {
          return {
            kind: "refused",
            message: `Could not read ${agentId}'s harness settings.`,
          };
        }
      }
      if (readOnlyRow) {
        return {
          kind: "refused",
          message: readOnlyOnArcRefusal(agentId, readOnlyRow.harness, { tail: "Open a new chat." }),
        };
      }
      const resumeScope = withStartPoolScope(resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId }));
      const effectivePool = resolveEffectiveHarnessPool({
        harness: resolved.kind === "target" ? resolved.target.row.harness : "claude",
        poolHarness: "arc",
        ...(resumeScope ? { scope: resumeScope } : {}),
        ...(deps.store ? { store: deps.store } : {}),
        cfg: params.cfg,
      });
      const allowance = checkPoolAllowsHarness(effectivePool, "arc");
      if (!allowance.ok) {
        return { kind: "refused", message: allowance.error };
      }
      return { kind: "none" };
    }
    if (resolved.kind === "target" && !chatRowHasStarted(existingEntry)) {
      const poolScope = withStartPoolScope(resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId }));
      const decision = await resolveSessionStartTarget({
        agentId,
        cfg: params.cfg,
        judgeModel: { picked: params.model },
        ...(params.requestedHarness ? { requestedHarness: params.requestedHarness } : {}),
        ...(params.model?.trim() ? { requestedModel: params.model.trim() } : {}),
        ...(params.askedAuto ? { askedAuto: true } : {}),
        ...(poolScope ? { poolScope } : {}),
        ...(redactSignInLocations ? { redactSignInLocations: true } : {}),
        ...(deps.store ? { store: deps.store } : {}),
      });
      if (decision.kind === "refused") {
        return {
          kind: "refused",
          message: decision.error,
          ...(decision.diagnostics?.length ? { diagnostics: decision.diagnostics } : {}),
        };
      }
      if (decision.kind === "native") {
        if (!params.byPerson) {
          return {
            kind: "refused",
            message: `A chat with ${agentId} is opened by a person writing to it, or started with teammate start. Nothing was started.`,
          };
        }
        const refusedPick = await refusedOnArc();
        if (refusedPick) {
          return refusedPick;
        }
        const created = createSessionTarget({
          sessionKey: params.sessionKey,
          agentId,
          kind: "native",
          harness: "arc",
        });
        if (!created.ok) {
          return { kind: "refused", message: created.error };
        }
        const { storePath } = resolveSessionStorePathForAcp({ cfg: params.cfg, sessionKey: params.sessionKey });
        let writeError: string | undefined;
        await SessionStore.mutate(storePath, params.sessionKey.trim().toLowerCase(), (current) => {
          const { startRefused: _startsNow, ...baseRow }: SessionEntry = current ?? {
            sessionId: crypto.randomUUID(),
            updatedAt: Date.now(),
          };
          const checked = resolveSessionTargetForRowUpdate({
            sessionKey: params.sessionKey,
            candidateTarget: created.target,
            currentEntry: current,
            nextEntry: baseRow,
            ...(current?.sessionId ? { expectedSessionId: current.sessionId } : {}),
          });
          if (!checked.ok) {
            writeError = checked.error;
            return undefined;
          }
          return {
            ...baseRow,
            ...pickedPoolFields(pickedPool),
            updatedAt: Date.now(),
            sessionTarget: checked.target,
            ...(current?.sessionTarget === undefined && decision.harnessChosenBy
              ? { harnessChosenBy: decision.harnessChosenBy }
              : {}),
            ...(baseRow.messageOrigin === undefined && !baseRow.operatorDeviceDenial
              ? { messageOrigin: "operator" as const }
              : {}),
          };
        });
        if (writeError) {
          return { kind: "refused", message: writeError };
        }
        await noticePassedOverHarness(
          { sessionKey: params.sessionKey, note: decision.passedOverHarnessNote },
          deps.appendNotice,
        );
        log.info(`evt=harness_agent_native_chat_opened agent=${agentId} session=${params.sessionKey}`);
        return { kind: "opened" };
      }
    }
    return {
      kind: "refused",
      message: `${agentId} runs on a coding harness, so its chats are harness chats (agent:${agentId}:acp:<id>), and this one is not. Open a new chat with it.`,
    };
  }
  const existingEntry = params.readEntry();
  const storedTarget = readSessionTarget({ sessionKey: params.sessionKey, entry: existingEntry });
  if (storedTarget.status === "invalid") {
    log.warn(
      `evt=harness_agent_chat_target_invalid agent=${agentId} session=${params.sessionKey} error=${storedTarget.error}`,
    );
    return {
      kind: "refused",
      message: "This chat's recorded run place can't be read; open a new chat.",
    };
  }
  if (storedTarget.status === "valid") {
    if (storedTarget.target.kind !== "harness") {
      return {
        kind: "refused",
        message:
          "This chat is bound to native Arc execution and cannot run as a harness chat. Open a new chat instead.",
      };
    }
    const acpMoveRefusal = midChatMoveRefusal(existingEntry, storedTarget);
    if (acpMoveRefusal) {
      return { kind: "refused", message: acpMoveRefusal };
    }
    if (resolved.kind === "refused") {
      return { kind: "refused", message: resolved.error };
    }
    const conflict = boundHarnessTargetConflict({
      bound: storedTarget.target,
      resolved: resolved.target,
      agentId,
      ...(redactSignInLocations ? { redactLocations: true } : {}),
    });
    if (conflict) {
      return {
        kind: "refused",
        message: `This chat is ${conflict}. Open a new chat instead.`,
      };
    }
  } else {
    const acpMoveRefusal = midChatMoveRefusal(existingEntry, storedTarget);
    if (acpMoveRefusal) {
      return { kind: "refused", message: acpMoveRefusal };
    }
    const placeRefusal =
      resolved.kind === "target"
        ? olderChatPlaceRefusal({ entry: existingEntry, resolved: resolved.target })
        : undefined;
    if (placeRefusal) {
      return { kind: "refused", message: placeRefusal };
    }
  }
  if (existingEntry?.acp) {
    const validHarnessTarget =
      storedTarget.status === "valid" && storedTarget.target.kind === "harness" ? storedTarget.target : undefined;
    const boundHarness =
      validHarnessTarget?.harness ?? (isHarnessId(existingEntry.acp.agent) ? existingEntry.acp.agent : undefined);
    if (boundHarness) {
      const resumeScope = withStartPoolScope(resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId }));
      const effectivePool = resolveEffectiveHarnessPool({
        harness: boundHarness,
        ...(resumeScope ? { scope: resumeScope } : {}),
        ...(deps.store ? { store: deps.store } : {}),
        cfg: params.cfg,
      });
      const allowance = checkBoundHarnessSessionPoolPolicy({
        effectivePool,
        harness: boundHarness,
        ...(validHarnessTarget ? { boundTarget: validHarnessTarget } : {}),
        ...(resolved.kind === "target" ? { rowHarness: resolved.target.row.harness } : {}),
        ...(redactSignInLocations ? { redactLocations: true } : {}),
      });
      if (!allowance.ok) {
        return { kind: "refused", message: allowance.error };
      }
    }
    return { kind: "ready" };
  }
  if (resolved.kind === "refused") {
    return { kind: "refused", message: resolved.error };
  }
  if (!params.byPerson || !isAcpEnabledByPolicy(params.cfg)) {
    const preRefusal = harnessChatOpenRefusal({
      cfg: params.cfg,
      agentId,
      harness: resolved.target.harness,
      byPerson: params.byPerson,
    });
    if (preRefusal) {
      return { kind: "refused", message: preRefusal };
    }
  }
  const poolScope = withStartPoolScope(resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId }));
  const decision = await resolveSessionStartTarget({
    agentId,
    cfg: params.cfg,
    judgeModel: { picked: params.model },
    ...(params.requestedHarness ? { requestedHarness: params.requestedHarness } : {}),
    ...(params.model?.trim() ? { requestedModel: params.model.trim() } : {}),
    ...(params.askedAuto ? { askedAuto: true } : {}),
    ...(poolScope ? { poolScope } : {}),
    ...(redactSignInLocations ? { redactSignInLocations: true } : {}),
    ...(deps.store ? { store: deps.store } : {}),
  });
  if (decision.kind === "none") {
    return { kind: "none" };
  }
  if (decision.kind === "native") {
    return {
      kind: "refused",
      message: `${agentId} is routed to run natively on Arc for this chat, which cannot run on a harness chat key. Open a regular chat instead.`,
    };
  }
  if (decision.kind === "refused") {
    return {
      kind: "refused",
      message: decision.error,
      ...(decision.diagnostics?.length ? { diagnostics: decision.diagnostics } : {}),
    };
  }
  const { target } = decision;
  // Who may open one is the harness rules' (`harness-permissions/start.ts`).
  const refusal = harnessChatOpenRefusal({
    cfg: params.cfg,
    agentId,
    harness: target.harness,
    byPerson: params.byPerson,
  });
  if (refusal) {
    return { kind: "refused", message: refusal };
  }
  const picked = params.model && harnessStartModelRef(target.harness, params.model.trim());
  const pickedEffort = params.effort?.trim();
  const agentModel = target.row?.model ? harnessStartModelRef(target.harness, target.row.model) : undefined;
  let model = target.switched && !picked && target.entryModel ? target.entryModel : agentModel;
  const byRule = Boolean(target.switched && !picked && target.entryModel);
  let pinned = byRule;
  let effort: string | undefined = target.switched && !pickedEffort ? target.entryThinking : undefined;
  let effortFromAgentDefault: true | undefined;
  // The list is read only when something must be checked against it: a pick, or the agent's default effort.
  if (picked || pickedEffort || (!effort && target.row?.effort)) {
    const models = await (deps.models ?? harnessChatModels)({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      harness: target.harness,
      ...(pickedPool && poolScope ? { poolScope } : {}),
    });
    if (!models) {
      // Its row could not be read again: the pick is not taken on trust.
      return {
        kind: "refused",
        message: `${harnessDefinition(target.harness).displayName} was not started: the models this chat can use cannot be read now. Try again in a moment.`,
      };
    }
    const choice = chooseHarnessChatSettings({
      models,
      ...(picked ? { model: picked } : {}),
      // Nothing picked: the agent's default effort, where the model takes it.
      effort: pickedEffort || null,
    });
    if (choice.kind !== "chosen") {
      return {
        kind: "refused",
        message: choice.kind === "refused" ? choice.message : choice.refusal.message,
        ...(picked ? { details: pickedModelRefusedDetails(picked) } : {}),
      };
    }
    if (typeof choice.ref === "string") {
      model = choice.ref;
      pinned = true;
    }
    effort = choice.effort ?? undefined;
    effortFromAgentDefault = choice.effortFromAgentDefault;
  }
  const key = params.sessionKey.trim().toLowerCase();
  const inFlight = opening.get(key);
  if (inFlight) {
    return await inFlight;
  }
  const run = (async (): Promise<HarnessChatOpening> => {
    try {
      await deps.initialize({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        agent: target.harness,
        ...(target.machine === null ? { cwd: target.cwd } : {}),
        ...(model ? { model } : {}),
        ...(pinned ? { pinModel: true } : {}),
        ...(byRule ? modelFromRouting(target) : {}),
        ...(effort ? { effort } : {}),
        ...(effortFromAgentDefault ? { effortFromAgentDefault: true as const } : {}),
        ...(target.signInHome ? { signInHome: target.signInHome } : {}),
        ...(target.harnessChosenBy ? { harnessChosenBy: target.harnessChosenBy } : {}),
        ...(pickedPool ? { pickedPool } : {}),
        ...(params.byPerson === true ? { forOperator: true } : {}),
      });
      await (deps.stampOperatorOrigin ?? stampDashboardHarnessOperatorOrigin)({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
      });
      await noticePassedOverHarness(
        { sessionKey: params.sessionKey, note: target.passedOverHarnessNote },
        deps.appendNotice,
      );
      await noticePassedOverSignIn({ sessionKey: params.sessionKey, note: target.passedOverNote }, deps.appendNotice);
      if (target.ignoredRuleModel && !picked) {
        await keepIgnoredRuleModel({
          cfg: params.cfg,
          sessionKey: params.sessionKey,
          ignored: target.ignoredRuleModel,
        });
      }
      const warningClaim = target.gatewayUnfenced
        ? await showGatewayUnfencedWarning(
            {
              agentId,
              harness: target.harness,
              agentKind: "harness-folder",
              sessionKey: params.sessionKey,
            },
            deps.appendNotice,
          )
        : { warnedNow: false as const };
      log.info(`evt=harness_agent_chat_opened agent=${agentId} harness=${target.harness} session=${params.sessionKey}`);
      return warningClaim.warnedNow ? { kind: "opened", warning: warningClaim.warning } : { kind: "opened" };
    } catch (error) {
      const reason = formatErrorMessage(error);
      log.warn(`evt=harness_agent_chat_open_failed agent=${agentId} session=${params.sessionKey} error=${reason}`);
      return {
        kind: "refused",
        message: `${harnessDefinition(target.harness).displayName} could not be started for this chat: ${reason}`,
      };
    }
  })();
  opening.set(key, run);
  try {
    return await run;
  } finally {
    opening.delete(key);
  }
}
