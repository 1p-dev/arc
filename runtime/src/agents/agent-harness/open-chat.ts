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
import { resolveSessionStorePathForAcp } from "../../acp/runtime/session-meta.js";
import type { ChainEntryHarness } from "../../canon/chain-entry.js";
import { harnessDefinition, isHarnessId } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  checkBoundHarnessSessionPoolPolicy,
  checkPoolAllowsHarness,
} from "../../gateway/harness-pool/allowed-harnesses.js";
import {
  resolveEffectiveHarnessPool,
  resolveHarnessScopeForSession,
} from "../../gateway/harness-pool/effective-pool.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAcpSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import { resolveSessionTargetForRowUpdate } from "../../sessions/session-target-start.js";
import { createSessionTarget, readSessionTarget } from "../../sessions/session-target.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { harnessChatModels } from "../harness-chat-model/chat-models.js";
import { chooseHarnessChatSettings } from "../harness-chat-model/write.js";
import { harnessChatOpenRefusal, isAcpEnabledByPolicy } from "../harness-permissions/index.js";
import { boundHarnessTargetConflict } from "./bound-target.js";
import { claimGatewayUnfencedWarning } from "./gateway-unfenced-warning.js";
import {
  hasOrdinaryHarnessComputerConsent,
  logOrdinaryHarnessComputerStart,
  ordinaryHarnessNeedsComputerReach,
} from "./ordinary-computer-consent.js";
import { isOrdinaryAgentAuthorizedForHarnessTarget } from "./ordinary-eligibility.js";
import { readOnlyOnArcRefusal, resolveSessionStartTarget } from "./session-target-decision.js";
import { resolveHarnessAgentTarget } from "./start-target.js";
import { type AgentHarnessRow, getAgentHarness } from "./store.js";

const log = createSubsystemLogger("agent-harness");

export type HarnessChatOpening =
  | { kind: "none" }
  | { kind: "ready" }
  | { kind: "opened"; warning?: string }
  | { kind: "refused"; message: string };

export type OpenHarnessChatDeps = {
  initialize: (params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    agent: string;
    /** None on a paired computer, where the transport picks its folder. */
    cwd?: string;
    model?: string;
    pinModel?: boolean;
    effort?: string;
    effortFromAgentDefault?: true;
    machine?: string;
    signInHome?: string;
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
  /** Optional auth profile store override for tests. */
  store?: AuthProfileStore;
};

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
      mode: "persistent",
      cwd: params.cwd,
      ...(params.model ? { model: params.model } : {}),
      ...(params.pinModel ? { pinModel: true } : {}),
      ...(params.effort ? { effort: params.effort } : {}),
      ...(params.effortFromAgentDefault ? { effortFromAgentDefault: true as const } : {}),
      ...(params.machine ? { machine: params.machine } : {}),
      ...(params.signInHome ? { signInHome: params.signInHome } : {}),
      backendId: params.cfg.acp?.backend,
    });
  },
  models: harnessChatModels,
  stampOperatorOrigin: stampDashboardHarnessOperatorOrigin,
};

/** One opening at a time per chat: two sends at once into a new chat start one harness session. */
const opening = new Map<string, Promise<HarnessChatOpening>>();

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
    /** Operator-selected account pool on the same start request, settled before harness selection. */
    poolId?: string;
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
    const alreadyStarted = Boolean(existing?.acp || existing?.sessionId?.trim() || stored.status === "valid");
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
  const withStartPoolScope = (scope: ReturnType<typeof resolveHarnessScopeForSession>) =>
    params.poolId
      ? { ...scope, agentId, sessionPoolId: params.poolId, sessionPoolAssignedBy: "operator" as const }
      : scope;
  // On every send, so a row that cannot be read costs no chat its turn: the
  // session authority still refuses a harness agent's chat it cannot place.
  let resolved: ReturnType<typeof resolveHarnessAgentTarget>;
  try {
    resolved = resolveHarnessAgentTarget({ agentId });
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
        return { kind: "none" };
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
        const computerName = storedTarget.target.place.name;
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
      const resumeScope = resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId });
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
      });
      if (!allowance.ok) {
        return { kind: "refused", message: allowance.error };
      }
      return { kind: "ready" };
    }
    // An existing native chat (already has a sessionId or native target) never switches mid-chat.
    if (
      existingEntry?.sessionId?.trim() ||
      (storedTarget.status === "valid" && storedTarget.target.kind === "native")
    ) {
      const resumeScope = resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId });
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
      return { kind: "none" };
    }
    const poolScope = withStartPoolScope(resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId }));
    const decision = await resolveSessionStartTarget({
      agentId,
      cfg: params.cfg,
      ...(params.requestedHarness ? { requestedHarness: params.requestedHarness } : {}),
      ...(poolScope ? { poolScope } : {}),
      ...(deps.store ? { store: deps.store } : {}),
    });
    if (decision.kind === "none" || decision.kind === "native") {
      return { kind: "none" };
    }
    if (decision.kind === "refused") {
      return { kind: "refused", message: decision.error };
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
        return {
          kind: "refused",
          message: `${harnessName} has no folder sandbox on ${computer.name}, so ${agentId} will run there without a sandbox and can change anything on ${computer.name}. Nothing was started. Ask another agent in one of your chats to start ${agentId} on ${harnessName}, and approve the access card there once.`,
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
    const picked = params.model?.trim();
    const pickedEffort = params.effort?.trim();
    let model = !picked && target.entryModel ? target.entryModel : undefined;
    let pinned = Boolean(!picked && target.entryModel);
    let effort: string | undefined = !pickedEffort ? target.entryThinking : undefined;
    let effortFromAgentDefault: true | undefined;
    if (picked || pickedEffort) {
      const models = await (deps.models ?? harnessChatModels)({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        harness: target.harness,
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
        return { kind: "refused", message: choice.kind === "refused" ? choice.message : choice.refusal.message };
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
          ...(target.machine === null ? { cwd: target.cwd } : { machine: target.machine.name }),
          ...(model ? { model } : {}),
          ...(pinned ? { pinModel: true } : {}),
          ...(effort ? { effort } : {}),
          ...(effortFromAgentDefault ? { effortFromAgentDefault: true as const } : {}),
          ...(target.signInHome ? { signInHome: target.signInHome } : {}),
        });
        await (deps.stampOperatorOrigin ?? stampDashboardHarnessOperatorOrigin)({
          cfg: params.cfg,
          sessionKey: params.sessionKey,
          stampOwnerAuthority: true,
        });
        const warningClaim = target.gatewayUnfenced
          ? claimGatewayUnfencedWarning({
              agentId,
              harness: target.harness,
              agentKind: "ordinary",
              sessionKey: params.sessionKey,
            })
          : { warnedNow: false as const };
        log.info(
          `evt=harness_agent_chat_opened agent=${agentId} harness=${target.harness} ordinary=true session=${params.sessionKey}`,
        );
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
      const resumeScope = resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId });
      const effectivePool = resolveEffectiveHarnessPool({
        harness: resolved.kind === "target" ? resolved.target.row.harness : "claude",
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
    if (resolved.kind === "target" && !existingEntry?.acp && !existingEntry?.sessionId?.trim()) {
      const poolScope = withStartPoolScope(resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId }));
      const decision = await resolveSessionStartTarget({
        agentId,
        cfg: params.cfg,
        ...(params.requestedHarness ? { requestedHarness: params.requestedHarness } : {}),
        ...(poolScope ? { poolScope } : {}),
        ...(deps.store ? { store: deps.store } : {}),
      });
      if (
        decision.kind === "refused" &&
        (params.requestedHarness === "arc" || decision.code === "harness_read_only_unsupported")
      ) {
        return { kind: "refused", message: decision.error };
      }
      if (decision.kind === "native") {
        if (!params.byPerson) {
          return {
            kind: "refused",
            message: `A chat with ${agentId} is opened by a person writing to it, or started with teammate start. Nothing was started.`,
          };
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
          const baseRow: SessionEntry = current ?? {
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
            updatedAt: Date.now(),
            sessionTarget: checked.target,
            ...(baseRow.messageOrigin === undefined && !baseRow.operatorDeviceDenial
              ? { messageOrigin: "operator" as const }
              : {}),
          };
        });
        if (writeError) {
          return { kind: "refused", message: writeError };
        }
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
  }
  if (existingEntry?.acp) {
    const validHarnessTarget =
      storedTarget.status === "valid" && storedTarget.target.kind === "harness" ? storedTarget.target : undefined;
    const boundHarness =
      validHarnessTarget?.harness ?? (isHarnessId(existingEntry.acp.agent) ? existingEntry.acp.agent : undefined);
    if (boundHarness) {
      const resumeScope = resolveHarnessScopeForSession({ sessionKey: params.sessionKey, agentId });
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
    ...(params.requestedHarness ? { requestedHarness: params.requestedHarness } : {}),
    ...(poolScope ? { poolScope } : {}),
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
    return { kind: "refused", message: decision.error };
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
  const picked = params.model?.trim();
  const pickedEffort = params.effort?.trim();
  let model = target.switched && !picked && target.entryModel ? target.entryModel : (target.row?.model ?? undefined);
  let pinned = Boolean(target.switched && !picked && target.entryModel);
  let effort: string | undefined = target.switched && !pickedEffort ? target.entryThinking : undefined;
  let effortFromAgentDefault: true | undefined;
  // The list is read only when something must be checked against it: a pick, or the agent's default effort.
  if (picked || pickedEffort || (!effort && target.row?.effort)) {
    const models = await (deps.models ?? harnessChatModels)({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      harness: target.harness,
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
      return { kind: "refused", message: choice.kind === "refused" ? choice.message : choice.refusal.message };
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
        ...(effort ? { effort } : {}),
        ...(effortFromAgentDefault ? { effortFromAgentDefault: true as const } : {}),
        ...(target.signInHome ? { signInHome: target.signInHome } : {}),
      });
      await (deps.stampOperatorOrigin ?? stampDashboardHarnessOperatorOrigin)({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
      });
      const warningClaim = target.gatewayUnfenced
        ? claimGatewayUnfencedWarning({
            agentId,
            harness: target.harness,
            agentKind: "harness-folder",
            sessionKey: params.sessionKey,
          })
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
