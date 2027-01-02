import { makeAbortReason } from "../../agents/abort-reason.js";
import { readHarnessAgentState } from "../../agents/agent-harness/execution-kind.js";
import { personNamedModelAccount } from "../../agents/agent-harness/model-account-source.js";
import {
  hasOrdinaryHarnessComputerConsent,
  ordinaryHarnessNeedsComputerReach,
} from "../../agents/agent-harness/ordinary-computer-consent.js";
import { getAgentHarness } from "../../agents/agent-harness/store.js";
import { resolveSessionAgentIds } from "../../agents/agent-scope.js";
import { checkDiskSafeguardAdmission } from "../../agents/disk-safeguard.js";
import { harnessSavedModelRef } from "../../agents/harness-chat-model/own-chat-models.js";
import { machineSignInAnchorEmail } from "../../agents/harnesses/machine-sign-in-account.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { haltedRowRule } from "../../agents/session-input/halted-row.js";
import type { SessionInputStreamGate } from "../../agents/session-input/types.js";
import { resolveAgentTimeoutMs } from "../../agents/timeout.js";
import {
  HARNESS_EFFORT_CATEGORY,
  type HarnessId,
  harnessDefinitionOf,
  harnessKeyFileDelivery,
  harnessUsesOwnProcess,
  isHarnessId,
} from "../../canon/harnesses/index.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import type { HarnessChosenBy, SessionTarget } from "../../config/sessions/types.js";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { isSidekickStreamLimitError, NodeProcessStreamError } from "../../infra/node-process-stream-call.js";
import {
  previewNodeProcessStreamWait,
  releaseNodeProcessStreamSlotReservation,
  waitForNodeProcessStreamSlot,
} from "../../infra/node-process-streams.js";
import { SIDEKICK_STREAM_LIMIT } from "../../infra/sidekick-process-stream.js";
import { withTimeout } from "../../infra/timeout.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readMachine } from "../../machines/store.js";
import { harnessSessionStarter } from "../../mcp-server/harness-session/standing.js";
import { prependHostRules } from "../../plugins/operator-extensions/first-prompt.js";
import { getOperatorExtensions } from "../../plugins/operator-extensions/state.js";
import {
  CommandLaneWithdrawnError,
  GatewayDrainingError,
  isGatewayDraining,
  isGatewayDrainingError,
} from "../../process/command-queue.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import type { SeatKeyEndReason } from "../../seat-keys/types.js";
import { isAcpSessionKey } from "../../sessions/session-key-utils.js";
import { buildHarnessSessionTargetForStart } from "../../sessions/session-target-start.js";
import { readSessionTarget } from "../../sessions/session-target.js";
import { everyLiveHarnessKeyFile, liveHarnessKeyFiles } from "../../vault/harness-key-file-registry.js";
import {
  hasHarnessKeyFileSink,
  remoteHarnessKeyFileSinkSupportsOpenKeys,
} from "../../vault/harness-key-files-remote.js";
import { ensureHarnessKeyFiles, releaseHarnessKeyFiles } from "../../vault/harness-key-files.js";
import { readHarnessKeyRefs, type HarnessKeyRef } from "../../vault/harness-key-refs.js";
import { decodeHarnessHandle } from "../harness-client/handle.js";
import { harnessResumeStillDue, type HarnessResumeOf } from "../harness-heartbeat.js";
import { harnessManagerName } from "../harness-manager.js";
import {
  acquireHarnessSeatForProcess,
  claimHarnessSeatForStart,
  currentHarnessSeatGeneration,
  type HarnessSeatWaitInfo,
  releaseHarnessSeat,
  resolveAgentHarnessSeatWaitMs,
  setHarnessSessionStreamWaiting,
  startSeatedGrants,
} from "../harness-seat.js";
import { buildHarnessWait, carryHarnessWait } from "../harness-wait.js";
import { carryModelAccount, modelAccountRecordOf } from "../model-account-record.js";
import { requireAcpBackendWhenReady } from "../runtime/backend-startup.js";
import { AcpRuntimeError, toAcpRuntimeError, withAcpRuntimeErrorBoundary } from "../runtime/errors.js";
import { getAcpRuntimeBackend, type AcpRuntimeBackend } from "../runtime/registry.js";
import { resumeHeldError } from "../runtime/resume-held.js";
import { resolveAcpSessionCwd } from "../runtime/session-identifiers.js";
import {
  applySessionIdentityReconcile,
  createIdentityFromEnsure,
  identityEquals,
  isSessionIdentityPending,
  mergeSessionIdentity,
  resolveRuntimeResumeSessionId,
  resolveRuntimeHandleIdentifiersFromIdentity,
  resolveSessionIdentityFromMeta,
  resolveSessionIdentityReconcile,
} from "../runtime/session-identity.js";
import {
  type AcpSessionModelPin,
  type PickedSessionPool,
  resolveSessionStorePathForAcp,
} from "../runtime/session-meta.js";
import type {
  AcpRuntime,
  AcpRuntimeCapabilities,
  AcpRuntimeHandle,
  AcpRuntimeSessionMode,
  AcpRuntimeStatus,
  AcpSteerOutcome,
} from "../runtime/types.js";
import { type AbsentComputer, decideAbsentComputerWait } from "./absent-computer-wait.js";
import { routeHarnessSession } from "./harness-endpoint.js";
import {
  connectHarnessSessionMcp,
  disconnectHarnessSessionMcp,
  withHarnessFirstPromptBrief,
  withKeyFileNotice,
} from "./harness-mcp.js";
import {
  ACP_IDENTITY_RECONCILE_SUMMARY_KEY_LIMIT,
  type AcpIdentityReconcileFailureGroup,
  type AcpIdentityReconcileReason,
  classifyAcpIdentityReconcileFailure,
  resolveAcpIdentityLastActiveAt,
  resolveAcpIdentityReconcileOutcome,
} from "./identity-reconcile-policy.js";
import {
  carryHandOver,
  HAND_OVER_RESENT_LEAD,
  handOverLead,
  handOverOnOpen,
  type HarnessSessionStart,
  harnessEnsureInputs,
} from "./manager.hand-over-meta.js";
import { reconcileManagerRuntimeSessionIdentifiers } from "./manager.identity-reconcile.js";
import { metaWithOpenedSession } from "./manager.opened-session.js";
import {
  applyManagerRuntimeControls,
  harnessSessionModelId,
  resolveManagerRuntimeCapabilities,
} from "./manager.runtime-controls.js";
import {
  type AcpCloseSessionInput,
  type AcpCloseSessionResult,
  type AcpInitializeSessionInput,
  type AcpManagerObservabilitySnapshot,
  type AcpRunTurnInput,
  type AcpSessionManagerDeps,
  type AcpSessionResolution,
  type AcpSessionRuntimeOptions,
  type AcpSessionStatus,
  type AcpStartupIdentityReconcileResult,
  type ActiveTurnState,
  DEFAULT_DEPS,
  type HarnessAgentRouting,
  type ReportedSessionModels,
  type SessionAcpIdentityReconcile,
  type SessionAcpMeta,
  type SessionEntry,
  type TurnLatencyStats,
} from "./manager.types.js";
import {
  canonicalizeAcpSessionKey,
  createUnsupportedControlError,
  hasLegacyAcpIdentityProjection,
  acpErrorFromTurnEvent,
  normalizeAcpErrorCode,
  normalizeActorKey,
  requireReadySessionMeta,
  resolveAcpAgentFromSessionKey,
  resolveAcpSessionResolutionError,
  resolveMissingMetaError,
  resolveRuntimeIdleTtlMs,
} from "./manager.utils.js";
import {
  carryOperatorPromptPending,
  operatorPromptOnEnsure,
  operatorPromptOnInit,
  operatorPromptPendingAfterTurn,
  operatorPromptPendingField,
} from "./operator-prompt.js";
import { startedAsOf } from "./own-sign-in-restart.js";
import { CachedRuntimeState, RuntimeCache } from "./runtime-cache.js";
import {
  inferRuntimeOptionPatchFromConfigOption,
  mergeRuntimeOptions,
  normalizeRuntimeOptions,
  normalizeText,
  resolveRuntimeOptionsFromMeta,
  runtimeOptionsEqual,
  validateRuntimeConfigOptionInput,
  validateRuntimeModeInput,
  validateRuntimeOptionPatch,
} from "./runtime-options.js";
import { SessionActorQueue } from "./session-actor-queue.js";
import { TurnMessages } from "./turn-messages.js";

const log = createSubsystemLogger("acp");

type SyncComputerParams = {
  cfg: PlayerOneConfig;
  sessionKey: string;
  entry?: SessionEntry;
  meta?: SessionAcpMeta;
};

type ManagerHandOverModule = typeof import("./manager.hand-over.js");
type HarnessEffortsRuntimeModule = typeof import("./harness-efforts.runtime.js");

let managerHandOverPromise: Promise<ManagerHandOverModule> | null = null;
let harnessEffortsRuntimePromise: Promise<HarnessEffortsRuntimeModule> | null = null;

function loadManagerHandOver(): Promise<ManagerHandOverModule> {
  managerHandOverPromise ??= import("./manager.hand-over.js").catch((err: unknown) => {
    managerHandOverPromise = null;
    throw err;
  });
  return managerHandOverPromise;
}

function loadHarnessEffortsRuntime(): Promise<HarnessEffortsRuntimeModule> {
  harnessEffortsRuntimePromise ??= import("./harness-efforts.runtime.js").catch((err: unknown) => {
    harnessEffortsRuntimePromise = null;
    throw err;
  });
  return harnessEffortsRuntimePromise;
}

const ACP_TURN_TIMEOUT_GRACE_MS = 1_000;
const ACP_TURN_TIMEOUT_CLEANUP_GRACE_MS = 2_000;
const ACP_TURN_TIMEOUT_REASON = "turn-timeout";
/**
 * How long a turn that has been told to stop (a newer message, Stop, its
 * caller's abort) may take to end. A harness that does not answer its cancel
 * would otherwise hold the session's actor queue until the turn's own
 * timeout, and every later message would wait behind it with nothing in the
 * chat to say why (Codex chat on mai, 2026-11-13: "died after my second
 * reply"). Past this the turn is let go as a cancelled one and the next
 * message runs.
 */
export const ACP_STOPPED_TURN_GRACE_MS = 15_000;

const ACP_POST_TURN_GRACE_MS = 10_000;

/** The value, or undefined when it has not arrived within the post-turn grace (the call keeps going). */
async function withPostTurnGrace<T>(promise: Promise<T>): Promise<T | undefined> {
  let deadline: AbortSignal | undefined;
  try {
    return await withTimeout(
      (signal) => {
        deadline = signal;
        return promise;
      },
      { timeoutMs: ACP_POST_TURN_GRACE_MS, label: "ACP post-turn status" },
    );
  } catch (error) {
    if (deadline?.aborted && error === deadline.reason) {
      return undefined;
    }
    throw error;
  }
}

/** Run a caller's turn hook; one that throws is logged and never fails the turn. */
async function runTurnHook(sessionKey: string, which: string, hook: () => Promise<void> | void): Promise<void> {
  try {
    await hook();
  } catch (error) {
    logVerbose(`acp-manager: turn ${which} hook failed: session=${sessionKey} error=${String(error)}`);
  }
}

export class AcpSessionManager {
  private readonly actorQueue = new SessionActorQueue();
  private readonly actorTailBySession = this.actorQueue.getTailMapForTesting();
  private readonly runtimeCache = new RuntimeCache();
  private readonly activeTurnBySession = new Map<string, ActiveTurnState>();
  /** Abort controllers for turns currently queued waiting on a machine seat before opening their process. */
  private readonly seatWaitAbortBySession = new Map<string, AbortController>();
  private readonly workEndsBySession = new Map<string, number>();
  /** In-flight ordinary-agent unsandboxed paired-computer initializations, tracked before runtimeCache is populated. */
  private readonly pendingOrdinaryComputerInitBySession = new Map<
    string,
    { sessionKey: string; agentId: string; harness: HarnessId; nodeId: string; computerName: string }
  >();
  /** The messages waiting to join each session's turn, and whether that turn is still being set up. */
  private readonly turnMessages = new TurnMessages();

  cancelActiveNonMainTurns(params: { cfg: PlayerOneConfig; defaultAgentId?: string }): number {
    const defaultAgentId = params.defaultAgentId ?? resolveSessionAgentIds({ config: params.cfg }).defaultAgentId;
    let cancelled = 0;
    for (const [sessionKey, activeTurn] of this.activeTurnBySession) {
      const { sessionAgentId } = resolveSessionAgentIds({
        config: params.cfg,
        sessionKey,
      });
      if (sessionAgentId === defaultAgentId) {
        continue;
      }
      if (!activeTurn.abortController.signal.aborted) {
        activeTurn.abortController.abort(makeAbortReason("disk_safeguard"));
        cancelled += 1;
      }
    }
    return cancelled;
  }

  /**
   * The sessions open now on a paired computer's sign-in home: each live runtime whose handle runs on that computer in
   * that home. Reads only the open runtimes in memory, never the stored sessions.
   */
  liveHarnessSessionsOn(target: { nodeId: string; home: string }): string[] {
    const keys: string[] = [];
    for (const { state } of this.runtimeCache.snapshot()) {
      const computer = decodeHarnessHandle(state.handle.runtimeSessionName)?.computer;
      if (computer?.nodeId === target.nodeId && computer.home === target.home) {
        keys.push(state.handle.sessionKey);
      }
    }
    return keys;
  }

  /**
   * Ends the open sessions of a harness agent whose settings were tightened (read-only on, computer reach dropped,
   * another machine, a server taken away): a running turn is cut, and each session's runtime closes, so its next turn
   * opens it again with the new settings and resumes it, its chat kept (orchestrator's ruling on the security review
   * of `arc/ha-int` 60122f12a3, M8). Answers how many it ended. Never throws.
   */
  async endHarnessAgentSessions(params: { agentId: string; reason: string }): Promise<number> {
    const agentId = params.agentId.trim().toLowerCase();
    const matched = new Map<string, { sessionKey: string; hadActiveOrWait: boolean }>();
    for (const { actorKey, state } of this.runtimeCache.snapshot()) {
      if (parseAgentSessionKey(state.handle.sessionKey)?.agentId?.toLowerCase() === agentId) {
        matched.set(actorKey, { sessionKey: state.handle.sessionKey, hadActiveOrWait: false });
      }
    }
    for (const [actorKey, activeTurn] of this.activeTurnBySession.entries()) {
      if (parseAgentSessionKey(activeTurn.handle.sessionKey)?.agentId?.toLowerCase() === agentId) {
        matched.set(actorKey, { sessionKey: activeTurn.handle.sessionKey, hadActiveOrWait: true });
      }
    }
    for (const actorKey of this.seatWaitAbortBySession.keys()) {
      if (parseAgentSessionKey(actorKey)?.agentId?.toLowerCase() === agentId) {
        const existing = matched.get(actorKey);
        matched.set(actorKey, {
          sessionKey: existing?.sessionKey ?? actorKey,
          hadActiveOrWait: true,
        });
      }
    }
    let ended = 0;
    for (const [actorKey, { sessionKey, hadActiveOrWait }] of matched.entries()) {
      this.workEndsBySession.set(actorKey, this.workEndCount(actorKey) + 1);
      this.endHarnessSessionCredentials(sessionKey, params.reason);
      this.endHarnessEndpointKey(sessionKey, "session-gone");
      const seatWaitAbort = this.seatWaitAbortBySession.get(actorKey);
      if (seatWaitAbort && !seatWaitAbort.signal.aborted) {
        seatWaitAbort.abort(makeAbortReason("manager_stop", "its settings were tightened"));
      }
      const activeTurn = this.activeTurnBySession.get(actorKey);
      if (activeTurn && !activeTurn.abortController.signal.aborted) {
        if (activeTurn.cancelState) {
          activeTurn.cancelState.cancelled = true;
        }
        activeTurn.abortController.abort(makeAbortReason("manager_stop", "its settings were tightened"));
      }
      let closed = false;
      await this.actorQueue.run(actorKey, async () => {
        const cached = this.runtimeCache.peek(actorKey);
        this.runtimeCache.clear(actorKey);
        const targetKey = cached?.handle.sessionKey ?? sessionKey;
        this.endHarnessSessionCredentials(targetKey, params.reason);
        if (cached) {
          try {
            await cached.runtime.close({ handle: cached.handle, reason: params.reason });
          } catch (error) {
            logVerbose(
              `acp-manager: close after a tightening failed for ${cached.handle.sessionKey}: ${String(error)}`,
            );
          } finally {
            this.endHarnessEndpointKey(cached.handle.sessionKey, "session-gone");
          }
          closed = true;
        } else {
          this.endHarnessEndpointKey(sessionKey, "session-gone");
        }
        await releaseHarnessSeat({ sessionKey: targetKey, why: params.reason });
      });
      if (closed || hadActiveOrWait) {
        ended += 1;
      }
    }
    if (ended > 0) {
      log.info(`evt=harness-agent-sessions-ended agent=${agentId} reason=${params.reason} sessions=${ended}`);
    }
    return ended;
  }

  private resolveOrdinarySidekickConsentTarget(params: {
    sessionKey: string;
    handle?: AcpRuntimeHandle;
    entry?: SessionEntry;
    cfg?: PlayerOneConfig;
  }): { agentId: string; harness: HarnessId; nodeId: string; computerName: string } | null {
    const rawAgentId = parseAgentSessionKey(params.sessionKey)?.agentId;
    if (!rawAgentId) {
      return null;
    }
    const agentId = normalizeAgentId(rawAgentId);
    if (readHarnessAgentState(agentId) !== "ordinary") {
      return null;
    }
    const entry =
      params.entry ??
      (() => {
        try {
          return this.deps.readSessionEntry({
            cfg: params.cfg ?? loadConfig(),
            sessionKey: params.sessionKey,
          })?.entry;
        } catch {
          return undefined;
        }
      })();
    const storedTarget = readSessionTarget({ sessionKey: params.sessionKey, entry });
    if (storedTarget.status === "valid" && storedTarget.target.kind === "harness") {
      if (storedTarget.target.place.kind !== "sidekick") {
        return null;
      }
      if (!ordinaryHarnessNeedsComputerReach(storedTarget.target.harness)) {
        return null;
      }
      return {
        agentId,
        harness: storedTarget.target.harness,
        nodeId: storedTarget.target.place.nodeId,
        computerName: storedTarget.target.place.name,
      };
    }
    const decoded = params.handle ? decodeHarnessHandle(params.handle.runtimeSessionName) : undefined;
    if (decoded?.computer && isHarnessId(decoded.agent) && ordinaryHarnessNeedsComputerReach(decoded.agent)) {
      return {
        agentId,
        harness: decoded.agent,
        nodeId: decoded.computer.nodeId,
        computerName: decoded.computer.name,
      };
    }
    return null;
  }

  /**
   * Ends live and in-flight sessions of ordinary trusted agents running
   * unsandboxed harnesses on a paired computer whose consent was revoked or
   * whose computer was unpaired/removed. Immediately increments
   * `workEndsBySession`, revokes MCP credentials and endpoint keys, aborts any
   * pending seat/stream wait or active turn, closes the runtime handle, and
   * releases any held seat. Folder-sandboxed harnesses (such as Claude Code)
   * are left untouched. Answers how many sessions were ended. Never throws.
   */
  async endOrdinaryHarnessSessionsOnComputer(params: {
    agentId?: string;
    nodeId?: string;
    reason: string;
  }): Promise<number> {
    const filterAgentId = params.agentId?.trim() ? normalizeAgentId(params.agentId) : undefined;
    const filterNodeId = params.nodeId?.trim() || undefined;
    const matchesTarget = (target: { agentId: string; nodeId: string } | null): boolean => {
      if (!target) {
        return false;
      }
      if (filterAgentId && target.agentId !== filterAgentId) {
        return false;
      }
      if (filterNodeId && target.nodeId !== filterNodeId) {
        return false;
      }
      return true;
    };

    const matched = new Map<string, { sessionKey: string; hadActiveOrPending: boolean }>();
    for (const { actorKey, state } of this.runtimeCache.snapshot()) {
      const target = this.resolveOrdinarySidekickConsentTarget({
        sessionKey: state.handle.sessionKey,
        handle: state.handle,
      });
      if (matchesTarget(target)) {
        matched.set(actorKey, { sessionKey: state.handle.sessionKey, hadActiveOrPending: false });
      }
    }
    for (const [actorKey, pending] of this.pendingOrdinaryComputerInitBySession.entries()) {
      if (matchesTarget(pending)) {
        matched.set(actorKey, { sessionKey: pending.sessionKey, hadActiveOrPending: true });
      }
    }
    for (const [actorKey, activeTurn] of this.activeTurnBySession.entries()) {
      const existing = matched.get(actorKey);
      if (existing) {
        existing.hadActiveOrPending = true;
        continue;
      }
      const target = this.resolveOrdinarySidekickConsentTarget({
        sessionKey: activeTurn.handle.sessionKey,
        handle: activeTurn.handle,
      });
      if (matchesTarget(target)) {
        matched.set(actorKey, { sessionKey: activeTurn.handle.sessionKey, hadActiveOrPending: true });
      }
    }
    for (const actorKey of this.seatWaitAbortBySession.keys()) {
      const existing = matched.get(actorKey);
      if (existing) {
        existing.hadActiveOrPending = true;
        continue;
      }
      const target = this.resolveOrdinarySidekickConsentTarget({ sessionKey: actorKey });
      if (matchesTarget(target)) {
        matched.set(actorKey, { sessionKey: actorKey, hadActiveOrPending: true });
      }
    }

    let ended = 0;
    for (const [actorKey, { sessionKey, hadActiveOrPending }] of matched.entries()) {
      this.workEndsBySession.set(actorKey, this.workEndCount(actorKey) + 1);
      this.endHarnessSessionCredentials(sessionKey, params.reason);
      this.endHarnessEndpointKey(sessionKey, "session-gone");
      const seatWaitAbort = this.seatWaitAbortBySession.get(actorKey);
      if (seatWaitAbort && !seatWaitAbort.signal.aborted) {
        seatWaitAbort.abort(makeAbortReason("manager_stop", "its paired computer approval was revoked"));
      }
      const activeTurn = this.activeTurnBySession.get(actorKey);
      if (activeTurn && !activeTurn.abortController.signal.aborted) {
        if (activeTurn.cancelState) {
          activeTurn.cancelState.cancelled = true;
        }
        activeTurn.abortController.abort(makeAbortReason("manager_stop", "its paired computer approval was revoked"));
      }
      let closed = false;
      await this.actorQueue.run(actorKey, async () => {
        const cached = this.runtimeCache.peek(actorKey);
        this.runtimeCache.clear(actorKey);
        const targetKey = cached?.handle.sessionKey ?? sessionKey;
        this.endHarnessSessionCredentials(targetKey, params.reason);
        if (cached) {
          try {
            await cached.runtime.close({ handle: cached.handle, reason: params.reason });
          } catch (error) {
            logVerbose(
              `acp-manager: close after computer consent revocation failed for ${cached.handle.sessionKey}: ${String(error)}`,
            );
          } finally {
            this.endHarnessEndpointKey(cached.handle.sessionKey, "session-gone");
          }
          closed = true;
        } else {
          this.endHarnessEndpointKey(sessionKey, "session-gone");
        }
        await releaseHarnessSeat({ sessionKey: targetKey, why: params.reason });
      });
      if (closed || hadActiveOrPending) {
        ended += 1;
      }
    }
    if (ended > 0) {
      log.info(
        `evt=ordinary-harness-computer-sessions-ended${filterAgentId ? ` agent=${filterAgentId}` : ""}${filterNodeId ? ` node=${filterNodeId}` : ""} reason=${params.reason} sessions=${ended}`,
      );
    }
    return ended;
  }

  /** Is a turn of this harness session running now (not one already cancelled)? */
  hasActiveTurn(sessionKey: string): boolean {
    const activeTurn = this.activeTurnBySession.get(normalizeActorKey(sessionKey));
    return Boolean(activeTurn && !activeTurn.abortController.signal.aborted);
  }

  /**
   * A stop from a session above it (arc): the session's running turn is cut,
   * as a new prompt cuts it (`cancelTurnForNewPrompt`), and the harness keeps
   * its session and context, so its manager's next message resumes it. The
   * turn's abort is the cancel the backend sends its harness. False when no
   * turn was running.
   */
  cancelTurnForStop(sessionKey: string): boolean {
    // A stop or a halt ends the work, so the harness's key files go with it, between turns as well; its manager's next message writes them again.
    this.releaseKeyFiles(sessionKey, "stopped");
    const actorKey = normalizeActorKey(sessionKey);
    const seatGen = currentHarnessSeatGeneration(sessionKey);
    const seatWaitAbort = this.seatWaitAbortBySession.get(actorKey);
    if (seatWaitAbort && !seatWaitAbort.signal.aborted) {
      seatWaitAbort.abort(makeAbortReason("manager_stop"));
      if (seatGen !== undefined) {
        void releaseHarnessSeat({ sessionKey, why: "stopped", expectedGeneration: seatGen });
      }
      return true;
    }
    const activeTurn = this.activeTurnBySession.get(actorKey);
    if (!activeTurn || activeTurn.abortController.signal.aborted) {
      // Between turns its adapter process goes too, as the cut of a running turn ends it (`turn.ts`).
      // Release any idle/unstarted seat inside the actor queue fenced by `seatGen` so a halt never races a re-brief (F2).
      if (!this.endSessionProcesses(sessionKey, "stopped", seatGen) && seatGen !== undefined) {
        void this.actorQueue
          .run(actorKey, async () => {
            if (this.activeTurnBySession.has(actorKey)) {
              return;
            }
            await releaseHarnessSeat({ sessionKey, why: "stopped", expectedGeneration: seatGen });
          })
          .catch(() => {});
      }
      return false;
    }
    if (activeTurn.cancelState) {
      activeTurn.cancelState.cancelled = true;
    }
    activeTurn.abortController.abort(makeAbortReason("manager_stop"));
    return true;
  }

  /**
   * A stop or a halt of a session with no turn running (`cancelTurnForStop`, the branch halt): the processes its
   * runtime keeps between turns end, its own adapter process included, and it keeps its handle and ACP session, so
   * its manager's next message opens it again, resumed. Without this a halted or killed harness on a paired computer
   * kept its process stream, and the computer's cap of 16 filled with sessions nobody would use again (mai, 1 Dec
   * 2026). Queued behind any turn of the session, which ends its own processes when it is cut. False when this
   * process holds no runtime for it.
   */
  endSessionProcesses(sessionKey: string, why: string, expectedSeatGeneration?: number): boolean {
    const actorKey = normalizeActorKey(sessionKey);
    if (!this.runtimeCache.has(actorKey)) {
      return false;
    }
    void this.actorQueue
      .run(actorKey, async () => {
        const cached = this.runtimeCache.peek(actorKey);
        if (!cached?.runtime.endProcesses || this.activeTurnBySession.has(actorKey)) {
          return;
        }
        const ended = await cached.runtime.endProcesses({ handle: cached.handle, reason: why });
        if (!ended && expectedSeatGeneration !== undefined) {
          await releaseHarnessSeat({ sessionKey, why, expectedGeneration: expectedSeatGeneration });
        }
        // A session busy with a turn of the harness's own keeps its process: said so, not logged as ended.
        log.info(`evt=acp-session-processes-${ended ? "ended" : "kept"} session=${sessionKey} why=${why}`);
      })
      .catch((error: unknown) => {
        log.warn(`evt=acp-session-processes-end-failed session=${sessionKey} why=${why} error=${String(error)}`);
      });
    return true;
  }

  /**
   * Marks an idle own-process harness session as done (turn ended with no wait set) so its adapter process is reaped
   * after `acp.runtime.doneProcessIdleSeconds`, freeing its machine seat while keeping the session resumable.
   */
  markSessionDoneIdle(sessionKey: string): boolean {
    const actorKey = normalizeActorKey(sessionKey);
    if (this.activeTurnBySession.has(actorKey) || this.seatWaitAbortBySession.has(actorKey)) {
      return false;
    }
    const cached = this.runtimeCache.peek(actorKey);
    if (!cached?.runtime.markSessionDoneIdle) {
      return false;
    }
    return cached.runtime.markSessionDoneIdle({ handle: cached.handle });
  }

  /**
   * The session's chat is no longer a place to work: it was moved to the Trash,
   * or its agent was removed (`gateway/chat-work-end.ts`). It ends as a stop
   * ends it: the running turn is cut, which the backend answers by ending every
   * process the turn started, and the key files go, with the Player One MCP
   * credential and the endpoint key, because nothing else would let them go
   * where idle eviction is off (roll 118 on mai). A turn waiting behind it, or starting, does not run
   * (`runTurn`). Once the turn has gone, the session's runtime closes and its handle goes: Arc's client keeps a
   * harness's adapter process open between turns, so a deleted agent's or a trashed chat's process, and its
   * credential file, outlived the work until the gateway stopped (live check, 21 Nov 2026). A chat restored
   * from the Trash resumes the harness's session with its next message, from the session id its metadata keeps, which
   * writes the key files and mints the credential again. Undefined when this process held nothing for it.
   */
  endSessionWork(sessionKey: string, why: string): { turnCut: boolean } | undefined {
    const actorKey = normalizeActorKey(sessionKey);
    const activeTurn = this.activeTurnBySession.get(actorKey);
    const seatWaitAbort = this.seatWaitAbortBySession.get(actorKey);
    const queued = this.actorQueue.getPendingCountForSession(actorKey);
    const keyFiles = liveHarnessKeyFiles(sessionKey)?.size ?? 0;
    if (!activeTurn && !seatWaitAbort && queued === 0 && !this.runtimeCache.has(actorKey) && keyFiles === 0) {
      const seatGen = currentHarnessSeatGeneration(sessionKey);
      if (seatGen !== undefined) {
        void releaseHarnessSeat({ sessionKey, why, expectedGeneration: seatGen });
      }
      return undefined;
    }
    this.workEndsBySession.set(actorKey, this.workEndCount(actorKey) + 1);
    this.endHarnessSessionCredentials(sessionKey, why);
    this.endHarnessEndpointKey(sessionKey, "session-gone");
    if (seatWaitAbort && !seatWaitAbort.signal.aborted) {
      seatWaitAbort.abort(makeAbortReason("manager_stop"));
    }
    const turnCut = activeTurn !== undefined && !activeTurn.abortController.signal.aborted;
    if (activeTurn && turnCut) {
      if (activeTurn.cancelState) {
        activeTurn.cancelState.cancelled = true;
      }
      activeTurn.abortController.abort(makeAbortReason("manager_stop"));
    }
    // Behind every turn that held or waited for the session: what a turn that
    // was starting set up before it saw the end goes too.
    void this.actorQueue
      .run(actorKey, async () => {
        this.endHarnessSessionCredentials(sessionKey, why);
        this.endHarnessEndpointKey(sessionKey, "session-gone");
        await this.closeRuntimeForWorkEnd(actorKey, why);
        await releaseHarnessSeat({ sessionKey, why });
      })
      .catch((error: unknown) => {
        log.warn(`evt=acp-session-end-failed session=${sessionKey} why=${why} error=${String(error)}`);
      });
    const turn = turnCut ? "cut" : queued > 0 ? "starting" : "idle";
    log.info(`evt=acp-session-ended session=${sessionKey} why=${why} turn=${turn} keyFiles=${keyFiles}`);
    return { turnCut };
  }

  /**
   * The session's runtime closes and its handle goes, for work that ended (`endSessionWork`). Never throws. A close
   * that fails leaves the harness's adapter running until the runtime stops with the gateway, which ends every adapter
   * it holds, so it is a warning, said with its session (review N3).
   */
  private async closeRuntimeForWorkEnd(actorKey: string, why: string): Promise<void> {
    const cached = this.runtimeCache.peek(actorKey);
    if (!cached) {
      return;
    }
    this.runtimeCache.clear(actorKey);
    try {
      await cached.runtime.close({ handle: cached.handle, reason: why });
    } catch (error) {
      log.warn(
        `evt=acp-session-close-failed session=${cached.handle.sessionKey} why=${why} error=${JSON.stringify(formatErrorMessage(error))}`,
      );
    }
  }

  /** How many times the session's work was ended (`endSessionWork`): a turn compares it with the count it was queued under. */
  private workEndCount(actorKey: string): number {
    return this.workEndsBySession.get(actorKey) ?? 0;
  }

  /** The sessions this process holds anything for: a turn, a runtime handle or key files. Lower-cased keys. */
  liveSessionKeys(): string[] {
    return [
      ...new Set(
        [
          ...this.activeTurnBySession.keys(),
          ...this.runtimeCache.snapshot().map((cached) => cached.actorKey),
          ...everyLiveHarnessKeyFile().map((file) => file.sessionKey),
        ].map(normalizeActorKey),
      ),
    ];
  }

  /** Whether a turn of the session runs now and has not been cut: one a message may be steered into (`steerTurn`). */
  hasRunningTurn(sessionKey: string): boolean {
    const activeTurn = this.activeTurnBySession.get(normalizeActorKey(sessionKey));
    return activeTurn !== undefined && !activeTurn.abortController.signal.aborted;
  }

  /** Whether a turn holds the session whose prompt has not gone to the harness yet: it takes messages once it has. */
  isSettingUpTurn(sessionKey: string): boolean {
    return this.turnMessages.isSettingUp(normalizeActorKey(sessionKey));
  }

  /** Whether the session's running turn can take a steered message: its harness offers steering. */
  runningTurnOffersSteering(sessionKey: string): boolean {
    const activeTurn = this.activeTurnBySession.get(normalizeActorKey(sessionKey));
    return Boolean(
      activeTurn &&
      !activeTurn.abortController.signal.aborted &&
      activeTurn.runtime.steer &&
      activeTurn.runtime.offersSteering?.({ handle: activeTurn.handle }),
    );
  }

  /**
   * Does this process hold a turn for the session: one running now, or one
   * waiting in its queue to start? A row that says `running` while this is
   * false has lost its turn (a crash, a kill, a restart that resumed nothing);
   * the heartbeat reads that (`gateway/harness-heartbeat.ts`). It only reads:
   * a live turn is never cut or resumed on the strength of this.
   */
  hasLiveTurn(sessionKey: string): boolean {
    const actorKey = normalizeActorKey(sessionKey);
    return (
      this.activeTurnBySession.has(actorKey) ||
      this.seatWaitAbortBySession.has(actorKey) ||
      this.actorQueue.getPendingCountForSession(actorKey) > 0
    );
  }

  /**
   * The models the session's harness offers and the one it runs now, by Arc's names, as its open handle reports them:
   * the model the client set, or the one the harness said. Undefined when this process holds no handle for it or the
   * read fails. It takes no turn's place and starts nothing, so a turn may ask it while it runs (the reply's model).
   */
  async reportedSessionModels(sessionKey: string): Promise<ReportedSessionModels | undefined> {
    const cached = this.runtimeCache.peek(normalizeActorKey(sessionKey));
    if (!cached?.runtime.getStatus) {
      return undefined;
    }
    try {
      const status = await cached.runtime.getStatus({ handle: cached.handle });
      return {
        available: status.availableModels ?? [],
        ...(status.currentModel ? { current: status.currentModel } : {}),
        ...(status.modelNames ? { names: status.modelNames } : {}),
        ...(status.availableEfforts
          ? {
              efforts: {
                available: status.availableEfforts,
                ...(status.currentEffort ? { current: status.currentEffort } : {}),
              },
            }
          : {}),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Record that the session waits for an account to reset (`acp/harness-wait.ts`),
   * beside the state its cut turn left. False when the session has no ACP
   * record. The next turn to start drops it, or a cancel.
   */
  async recordWait(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    until: number;
    now?: number;
  }): Promise<boolean> {
    const waiting = buildHarnessWait({ until: params.until, now: params.now ?? Date.now() });
    // Whether the mutate wrote, not what the store returns: the store returns the row as it stands for "no change"
    // too, and `null` from a mutate means "drop the block and persist the row", which would rewrite a row with no
    // `acp` block and read as recorded.
    let recorded = false;
    const written = await this.writeSessionMeta({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      mutate: (current, entry) => {
        const base = current ?? entry?.acp;
        if (!entry || !base) {
          return undefined;
        }
        recorded = true;
        return { ...base, waiting };
      },
    });
    // A write that failed is logged by `writeSessionMeta` and answers null.
    return recorded && written !== null;
  }

  /**
   * The heartbeat gave a cut-off session up (`gateway/harness-heartbeat.ts`):
   * it will not be sent on, and its row is made to say so, so that no later
   * beat, and no later process, finds it cut off again. An orphan's `running`
   * becomes `error`; a wait's record goes. Only while no turn is live and the
   * row is still cut off as the heartbeat read it; false otherwise.
   */
  async giveUpCutOff(params: { cfg: PlayerOneConfig; sessionKey: string; of: HarnessResumeOf }): Promise<boolean> {
    if (this.hasLiveTurn(params.sessionKey)) {
      return false;
    }
    // In the session's queue, so no turn starts between the read and the write.
    return await this.withSessionActor(params.sessionKey, async () => {
      let givenUp = false;
      await this.writeSessionMeta({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        mutate: (current, entry) => {
          const base = current ?? entry?.acp;
          if (!base || !harnessResumeStillDue(params.of, base)) {
            return undefined;
          }
          givenUp = true;
          const next: SessionAcpMeta = { ...base };
          if (params.of.kind === "reset") {
            delete next.waiting;
            return next;
          }
          next.state = "error";
          next.lastActivityAt = Date.now();
          next.lastError = "The turn was cut off, and it was not resumed.";
          return next;
        },
      });
      return givenUp;
    });
  }

  /**
   * End the session's wait without a turn starting: the model endpoint served its key again (`gateway/harness-pool`),
   * so the harness carried on inside the turn that met the limit and there is nothing to resume. `until` names the
   * wait the caller saw: one recorded since, for a later reset, is left. Writes nothing when there is none to end.
   */
  async clearWait(params: { cfg: PlayerOneConfig; sessionKey: string; until?: number }): Promise<void> {
    await this.writeSessionMeta({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      mutate: (current, entry) => {
        const base = current ?? entry?.acp;
        if (!entry || !base?.waiting || (params.until !== undefined && base.waiting.until !== params.until)) {
          return undefined;
        }
        const { waiting: _served, ...rest } = base;
        return rest;
      },
    });
  }
  private readonly turnLatencyStats: TurnLatencyStats = {
    completed: 0,
    failed: 0,
    totalMs: 0,
    maxMs: 0,
  };
  private readonly errorCountsByCode = new Map<string, number>();
  private evictedRuntimeCount = 0;
  private lastEvictedAt: number | undefined;

  constructor(private readonly deps: AcpSessionManagerDeps = DEFAULT_DEPS) {}

  resolveSession(params: { cfg: PlayerOneConfig; sessionKey: string }): AcpSessionResolution {
    const sessionKey = canonicalizeAcpSessionKey(params);
    if (!sessionKey) {
      return {
        kind: "none",
        sessionKey,
      };
    }
    const entry = this.deps.readSessionEntry({
      cfg: params.cfg,
      sessionKey,
    })?.entry;
    const target = readSessionTarget({ sessionKey, entry });
    if (target.status === "invalid") {
      log.warn(`evt=acp_session_target_invalid session=${sessionKey} error=${target.error}`);
      return {
        kind: "stale",
        sessionKey,
        error: new AcpRuntimeError(
          "ACP_SESSION_INIT_FAILED",
          "This chat's recorded run place can't be read; open a new chat.",
        ),
      };
    }
    if (target.status === "valid" && target.target.kind === "native") {
      return {
        kind: "native",
        sessionKey,
        error: new AcpRuntimeError(
          "ACP_SESSION_INIT_FAILED",
          `Session ${sessionKey} is bound to native Arc execution and cannot run as an ACP session.`,
        ),
      };
    }
    const acp = entry?.acp;
    if (acp) {
      return {
        kind: "ready",
        sessionKey,
        meta: acp,
        ...(entry ? { entry } : {}),
      };
    }
    if (isAcpSessionKey(sessionKey)) {
      return {
        kind: "stale",
        sessionKey,
        error: resolveMissingMetaError(sessionKey),
      };
    }
    return {
      kind: "none",
      sessionKey,
    };
  }

  getObservabilitySnapshot(cfg: PlayerOneConfig): AcpManagerObservabilitySnapshot {
    const completedTurns = this.turnLatencyStats.completed + this.turnLatencyStats.failed;
    const averageLatencyMs = completedTurns > 0 ? Math.round(this.turnLatencyStats.totalMs / completedTurns) : 0;
    return {
      runtimeCache: {
        activeSessions: this.runtimeCache.size(),
        idleTtlMs: resolveRuntimeIdleTtlMs(cfg),
        evictedTotal: this.evictedRuntimeCount,
        ...(this.lastEvictedAt ? { lastEvictedAt: this.lastEvictedAt } : {}),
      },
      turns: {
        active: this.activeTurnBySession.size,
        queueDepth: this.actorQueue.getTotalPendingCount(),
        completed: this.turnLatencyStats.completed,
        failed: this.turnLatencyStats.failed,
        averageLatencyMs,
        maxLatencyMs: this.turnLatencyStats.maxMs,
      },
      errorsByCode: Object.fromEntries(
        [...this.errorCountsByCode.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
      ),
    };
  }

  /**
   * Walk every ACP session whose identity is still pending and try to resolve it
   * against its runtime. Two things beyond the walk matter here: every failure
   * carries a named reason into the result (the boot log used to say `failed=11`
   * and nothing else), and an identity the sweep has given up on is skipped
   * rather than re-attempted forever. Giving up is startup-only bookkeeping --
   * the identity stays `pending`, so a real turn still resolves the session.
   */
  async reconcilePendingSessionIdentities(params: {
    cfg: PlayerOneConfig;
  }): Promise<AcpStartupIdentityReconcileResult> {
    const now = Date.now();
    const result: AcpStartupIdentityReconcileResult = {
      checked: 0,
      resolved: 0,
      failed: 0,
      unresolved: 0,
      abandoned: 0,
      skipped: 0,
      failures: [],
      pendingByAgent: {},
    };
    const failuresByReason = new Map<AcpIdentityReconcileReason, AcpIdentityReconcileFailureGroup>();
    const noteFailure = (reason: AcpIdentityReconcileReason, sessionKey?: string) => {
      const group = failuresByReason.get(reason) ?? { reason, count: 0, sessionKeys: [] };
      group.count += 1;
      if (sessionKey && group.sessionKeys.length < ACP_IDENTITY_RECONCILE_SUMMARY_KEY_LIMIT) {
        group.sessionKeys.push(sessionKey);
      }
      failuresByReason.set(reason, group);
    };
    const finish = (): AcpStartupIdentityReconcileResult => ({
      ...result,
      failures: [...failuresByReason.values()].toSorted((a, b) => a.reason.localeCompare(b.reason)),
    });

    let acpSessions: Awaited<ReturnType<AcpSessionManagerDeps["listAcpSessions"]>>;
    try {
      acpSessions = await this.deps.listAcpSessions({
        cfg: params.cfg,
      });
    } catch (error) {
      const reason = classifyAcpIdentityReconcileFailure(error);
      logVerbose(`acp-manager: startup identity scan failed (${reason}): ${String(error)}`);
      result.failed += 1;
      noteFailure(reason);
      return finish();
    }

    for (const session of acpSessions) {
      if (!session.acp || !session.sessionKey) {
        continue;
      }
      const meta = session.acp;
      const currentIdentity = resolveSessionIdentityFromMeta(meta);
      if (!isSessionIdentityPending(currentIdentity)) {
        continue;
      }

      result.checked += 1;
      const agent = meta.agent?.trim() || resolveAcpAgentFromSessionKey(session.sessionKey, "main");
      result.pendingByAgent[agent] = (result.pendingByAgent[agent] ?? 0) + 1;
      const lastActiveAt = resolveAcpIdentityLastActiveAt(meta);
      if (
        lastActiveAt !== undefined &&
        (result.oldestPendingAt === undefined || lastActiveAt < result.oldestPendingAt)
      ) {
        result.oldestPendingAt = lastActiveAt;
      }

      const previous = resolveSessionIdentityReconcile(currentIdentity);
      if (previous?.abandonedAt !== undefined) {
        // Given up on by an earlier boot: no runtime is spawned for it again.
        result.skipped += 1;
        continue;
      }

      let reason: AcpIdentityReconcileReason | null = null;
      try {
        const attempt = await this.withSessionActor(
          session.sessionKey,
          async (): Promise<{ resolved: boolean; reason?: AcpIdentityReconcileReason }> => {
            const resolution = this.resolveSession({
              cfg: params.cfg,
              sessionKey: session.sessionKey,
            });
            if (resolution.kind !== "ready") {
              return { resolved: false, reason: "session_meta_missing" };
            }
            const {
              runtime,
              handle,
              meta: ensuredMeta,
            } = await this.ensureRuntimeHandle({
              cfg: params.cfg,
              sessionKey: session.sessionKey,
              meta: resolution.meta,
              entry: resolution.entry,
            });
            const reconciled = await this.reconcileRuntimeSessionIdentifiers({
              cfg: params.cfg,
              sessionKey: session.sessionKey,
              runtime,
              handle,
              meta: ensuredMeta,
              failOnStatusError: false,
            });
            if (!isSessionIdentityPending(resolveSessionIdentityFromMeta(reconciled.meta))) {
              return { resolved: true };
            }
            return { resolved: false, reason: "runtime_unresolved" };
          },
        );
        if (attempt.resolved) {
          result.resolved += 1;
        } else {
          result.unresolved += 1;
          reason = attempt.reason ?? "runtime_unresolved";
        }
      } catch (error) {
        result.failed += 1;
        reason = classifyAcpIdentityReconcileFailure(error);
        logVerbose(
          `acp-manager: startup identity reconcile failed for ${session.sessionKey} (${reason}): ${String(error)}`,
        );
      }

      if (!reason) {
        continue;
      }
      noteFailure(reason, session.sessionKey);
      const outcome = resolveAcpIdentityReconcileOutcome({
        reason,
        previous,
        lastActiveAt,
        now,
      });
      if (outcome.abandonedBy) {
        result.abandoned += 1;
        logVerbose(
          `acp-manager: startup identity reconcile abandoned ${session.sessionKey} (${reason}, by ${outcome.abandonedBy})`,
        );
      }
      await this.persistIdentityReconcileRecord({
        cfg: params.cfg,
        sessionKey: session.sessionKey,
        record: outcome.record,
        now,
      });
    }

    return finish();
  }

  /**
   * Persist the sweep's bookkeeping and nothing else: the rest of the metadata
   * is spread through untouched so `lastActivityAt` -- the idle clock the
   * give-up rule reads -- is not bumped by a failed attempt.
   */
  private async persistIdentityReconcileRecord(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    record: SessionAcpIdentityReconcile;
    now: number;
  }): Promise<void> {
    await this.writeSessionMeta({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      mutate: (current, entry) => {
        const base = current ?? entry?.acp;
        if (!base) {
          return undefined;
        }
        const identity = resolveSessionIdentityFromMeta(base);
        if (!isSessionIdentityPending(identity)) {
          // Resolved between the attempt and this write; leave it alone.
          return undefined;
        }
        return {
          ...base,
          identity: applySessionIdentityReconcile({
            identity,
            reconcile: params.record,
            now: params.now,
          }),
        };
      },
    });
  }

  async initializeSession(input: AcpInitializeSessionInput): Promise<{
    runtime: AcpRuntime;
    handle: AcpRuntimeHandle;
    meta: SessionAcpMeta;
    seatWait?: HarnessSeatWaitInfo;
  }> {
    const sessionKey = canonicalizeAcpSessionKey({
      cfg: input.cfg,
      sessionKey: input.sessionKey,
    });
    if (!sessionKey) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "ACP session key is required.");
    }
    if (input.signal?.aborted) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "ACP operation aborted.");
    }
    const actorKey = normalizeActorKey(sessionKey);
    const agent = normalizeAgentId(input.agent);
    const explicitResumeId = input.resumeSessionId?.trim() || undefined;
    await this.evictIdleRuntimeHandles({ cfg: input.cfg });
    return await this.withSessionActor(sessionKey, async () => {
      if (input.signal?.aborted) {
        throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "ACP operation aborted.");
      }
      const backend = await this.requireBackend(input.backendId || input.cfg.acp?.backend, sessionKey, {});
      const runtime = backend.runtime;
      const initialRuntimeOptions = validateRuntimeOptionPatch({
        cwd: input.cwd,
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { backendExtras: { [HARNESS_EFFORT_CATEGORY]: input.effort } } : {}),
      });
      const requestedCwd = initialRuntimeOptions.cwd;
      this.enforceConcurrentSessionLimit({
        cfg: input.cfg,
        sessionKey,
      });
      const seatClaim = await claimHarnessSeatForStart({ sessionKey });
      if (seatClaim.status === "busy") {
        throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", seatClaim.error);
      }
      let seatWait = seatClaim.status === "queued" ? seatClaim.wait : undefined;
      let initSeatGeneration =
        seatClaim.status === "held" || seatClaim.status === "queued" ? seatClaim.generation : undefined;
      const releaseInitSeat = async (why: string) => {
        if (initSeatGeneration !== undefined) {
          await releaseHarnessSeat({ sessionKey, why, expectedGeneration: initSeatGeneration });
        }
      };
      // The credential exists before the runtime does, so every process the
      // backend starts for the session is handed it. So does the endpoint key:
      // a harness reads its endpoint settings as its session starts.
      this.connectPlayerOneMcp({ cfg: input.cfg, sessionKey, agent, runtime });
      const initialEntry = this.deps.readSessionEntry({ cfg: input.cfg, sessionKey })?.entry;
      const modelAccount = this.decideModelAccount({
        cfg: input.cfg,
        sessionKey,
        entry: initialEntry,
        model: initialRuntimeOptions.model,
        ...(input.pinModel ? { startPick: input.modelInitiatedBy ? ("other" as const) : ("person" as const) } : {}),
      });
      try {
        await this.routeHarnessEndpoint({
          cfg: input.cfg,
          sessionKey,
          agent,
          runtime,
          entry: initialEntry,
          // The route is decided here, as the session starts, and kept for its life (`harness-endpoint.ts`).
          starting: true,
          ...(input.forOperator === true ? { forOperator: true } : {}),
          ...(input.pickedPool ? { pickedPoolId: input.pickedPool.poolId } : {}),
          ...(initialRuntimeOptions.model ? { pinnedModel: initialRuntimeOptions.model } : {}),
          ...(modelAccount ? { modelAccount } : {}),
          ...(input.machine ? { machine: input.machine } : {}),
          ...(input.signInHome ? { signInHome: input.signInHome } : {}),
        });
      } catch (error) {
        // A harness agent on Arc's account that cannot go through Arc: nothing of the session is left behind.
        disconnectHarnessSessionMcp(sessionKey);
        this.endHarnessEndpointKey(sessionKey);
        await releaseInitSeat("init-failed");
        throw error;
      }
      let handle: AcpRuntimeHandle;
      let start: HarnessSessionStart;
      let sessionTarget: SessionTarget | undefined;
      let ordinaryConsentCheck:
        | { sessionKey: string; agentId: string; harness: HarnessId; nodeId: string; computerName: string }
        | undefined;
      const clearPendingOrdinaryInit = () => {
        if (ordinaryConsentCheck && this.pendingOrdinaryComputerInitBySession.get(actorKey) === ordinaryConsentCheck) {
          this.pendingOrdinaryComputerInitBySession.delete(actorKey);
        }
      };
      const assertOrdinaryComputerConsentStillValid = () => {
        if (!ordinaryConsentCheck) {
          return;
        }
        if (
          !hasOrdinaryHarnessComputerConsent({
            agentId: ordinaryConsentCheck.agentId,
            nodeId: ordinaryConsentCheck.nodeId,
          })
        ) {
          const harnessName =
            harnessDefinitionOf(ordinaryConsentCheck.harness)?.displayName ?? ordinaryConsentCheck.harness;
          log.warn(
            `evt=ordinary-computer-consent-missing session=${sessionKey} agent=${ordinaryConsentCheck.agentId} computer=${ordinaryConsentCheck.computerName}`,
          );
          throw new AcpRuntimeError(
            "ACP_SESSION_INIT_FAILED",
            `${harnessName} has no folder sandbox on this chat's computer, so ${ordinaryConsentCheck.agentId} runs there without a sandbox and can change anything on it. Operator approval for ${ordinaryConsentCheck.agentId} on that computer is missing or was revoked. Ask another agent in one of your chats to start ${ordinaryConsentCheck.agentId} on ${harnessName}, and approve the access card there once.`,
          );
        }
      };
      const delivered = runtime.deliversSystemPrompt?.({ agent }) === true;
      const isFreshStart = !initialEntry?.acp && !explicitResumeId;
      const agentDef = harnessDefinitionOf(agent);
      try {
        start = await this.harnessSessionStart({
          cfg: input.cfg,
          sessionKey,
          cwd: requestedCwd,
          entry: initialEntry,
          ...(isHarnessId(agent) ? { harness: agent } : {}),
          ...(input.machine ? { machine: input.machine } : {}),
          ...(input.signInHome ? { signInHome: input.signInHome } : {}),
        });
        if (start.computer?.ordinaryAgent && isHarnessId(agent) && ordinaryHarnessNeedsComputerReach(agent)) {
          const rawSessionAgentId = parseAgentSessionKey(sessionKey)?.agentId;
          if (rawSessionAgentId) {
            ordinaryConsentCheck = {
              sessionKey,
              agentId: normalizeAgentId(rawSessionAgentId),
              harness: agent,
              nodeId: start.computer.nodeId,
              computerName: start.computer.name,
            };
            this.pendingOrdinaryComputerInitBySession.set(actorKey, ordinaryConsentCheck);
          }
        }
        if (isFreshStart) {
          // The sign-in's identity anchor now: a resume on another account is refused, never moved onto it.
          const expectedEmail = start.computer
            ? machineSignInAnchorEmail({
                harness: agent,
                nodeId: start.computer.nodeId,
                ...(start.computer.home ? { home: start.computer.home } : {}),
              })
            : undefined;
          const builtTarget = buildHarnessSessionTargetForStart({
            sessionKey,
            harness: agent,
            computer: start.computer,
            ...(expectedEmail ? { expectedEmail } : {}),
          });
          if (builtTarget.kind === "error") {
            throw new AcpRuntimeError(
              "ACP_SESSION_INIT_FAILED",
              `Could not build session target for ${sessionKey}: ${builtTarget.error}`,
            );
          }
          if (builtTarget.kind === "ok") {
            sessionTarget = builtTarget.target;
          }
        }
        const explicitResumeStreamTarget =
          explicitResumeId &&
          start.computer &&
          agentDef &&
          harnessUsesOwnProcess(agentDef) &&
          !runtime.hasLiveSessionStream?.({ sessionKey })
            ? {
                nodeId: start.computer.nodeId,
                computerName: start.computer.name,
                ...(runtime.streamLimitCap ? { cap: runtime.streamLimitCap(start.computer.nodeId) } : {}),
                isConnected: () =>
                  runtime.isComputerConnected ? runtime.isComputerConnected(start.computer!.nodeId) : true,
              }
            : undefined;
        if (explicitResumeStreamTarget) {
          // An explicit-resume initializeSession opens the remote process inside runtime.ensureSession without going
          // through session-input or runTurnInActor. Queue it through the same per-computer FIFO and wait budget so it
          // surfaces the waiting shape instead of getting an immediate cap refusal.
          const initWaitAbortController = new AbortController();
          const onCallerAbortInitWait = () => {
            initWaitAbortController.abort();
          };
          if (input.signal?.aborted) {
            initWaitAbortController.abort();
          } else if (input.signal) {
            input.signal.addEventListener("abort", onCallerAbortInitWait, { once: true });
          }
          this.seatWaitAbortBySession.set(actorKey, initWaitAbortController);
          let initWaitStatusLine: string | undefined;
          let streamReclaimed = false;
          const initWaitBudgetMs = resolveAgentHarnessSeatWaitMs(sessionKey, this.deps.streamSlotWaitMs);
          const initWaitDeadlineAt = Date.now() + initWaitBudgetMs;
          const awaitInitStreamSlot = async (opts: { forceQueue: boolean; waitMs: number }) => {
            let markedStreamWaiting = false;
            const markStreamWaiting = (waiting: boolean) => {
              if (waiting === markedStreamWaiting) {
                return;
              }
              markedStreamWaiting = waiting;
              setHarnessSessionStreamWaiting(sessionKey, waiting);
            };
            try {
              const result = await waitForNodeProcessStreamSlot({
                nodeId: explicitResumeStreamTarget.nodeId,
                computerName: explicitResumeStreamTarget.computerName,
                owner: sessionKey,
                waitMs: opts.waitMs,
                ...(explicitResumeStreamTarget.cap !== undefined ? { cap: explicitResumeStreamTarget.cap } : {}),
                ...(opts.forceQueue ? { forceQueue: true } : {}),
                alreadyReclaimed: streamReclaimed,
                connected: explicitResumeStreamTarget.isConnected,
                signal: initWaitAbortController.signal,
                ...(this.deps.streamSlotPollMs !== undefined ? { pollMs: this.deps.streamSlotPollMs } : {}),
                onWaiting: async (info) => {
                  markStreamWaiting(true);
                  const waitInfo: HarnessSeatWaitInfo = {
                    resource: `stream:${explicitResumeStreamTarget.nodeId}`,
                    seats: info.cap,
                    held: info.held,
                    position: info.position,
                    ahead: info.ahead,
                    message: info.message,
                  };
                  initWaitStatusLine = waitInfo.message;
                  await this.writeSeatWaitRowStatus({
                    cfg: input.cfg,
                    sessionKey,
                    status: "waiting",
                    statusLine: waitInfo.message,
                  });
                  if (input.onWaiting) {
                    await input.onWaiting(waitInfo);
                  }
                },
                onGranted: async () => {
                  markStreamWaiting(false);
                  const prev = initWaitStatusLine;
                  initWaitStatusLine = undefined;
                  await this.clearSeatWaitRowStatus({
                    cfg: input.cfg,
                    sessionKey,
                    previousStatusLine: prev,
                  });
                },
              });
              if (result.granted) {
                if (result.reclaimed) {
                  streamReclaimed = true;
                }
                return;
              }
              if (result.reason === "timeout") {
                throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", result.message, {
                  cause: new NodeProcessStreamError(SIDEKICK_STREAM_LIMIT, result.message),
                });
              }
              throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", result.message);
            } finally {
              markStreamWaiting(false);
            }
          };
          try {
            if (seatClaim.status === "queued") {
              const acquired = await acquireHarnessSeatForProcess({
                sessionKey,
                signal: initWaitAbortController.signal,
                onWaiting: async (wait) => {
                  initWaitStatusLine = wait.message;
                  await this.writeSeatWaitRowStatus({
                    cfg: input.cfg,
                    sessionKey,
                    status: "waiting",
                    statusLine: wait.message,
                  });
                  if (input.onWaiting) {
                    await input.onWaiting(wait);
                  }
                },
                onGranted: async () => {
                  seatWait = undefined;
                  const prev = initWaitStatusLine;
                  initWaitStatusLine = undefined;
                  await this.clearSeatWaitRowStatus({
                    cfg: input.cfg,
                    sessionKey,
                    previousStatusLine: prev,
                  });
                },
              });
              if (acquired.generation !== undefined) {
                initSeatGeneration = acquired.generation;
              }
              seatWait = undefined;
            }
            assertOrdinaryComputerConsentStillValid();
            await awaitInitStreamSlot({
              forceQueue: false,
              waitMs: Math.max(0, initWaitDeadlineAt - Date.now()),
            });
            for (;;) {
              assertOrdinaryComputerConsentStillValid();
              try {
                handle = await withAcpRuntimeErrorBoundary({
                  run: async () =>
                    await runtime.ensureSession({
                      sessionKey,
                      agent,
                      mode: input.mode,
                      resumeSessionId: input.resumeSessionId,
                      waitForComputer: { maxWaitMs: 0, signal: initWaitAbortController.signal },
                      ...harnessEnsureInputs({ start, cwd: requestedCwd, delivered }),
                    }),
                  fallbackCode: "ACP_SESSION_INIT_FAILED",
                  fallbackMessage: "Could not initialize ACP session runtime.",
                });
                break;
              } catch (ensureError) {
                if (
                  isSidekickStreamLimitError(ensureError) &&
                  !initWaitAbortController.signal.aborted &&
                  explicitResumeStreamTarget.isConnected() &&
                  Date.now() < initWaitDeadlineAt
                ) {
                  releaseNodeProcessStreamSlotReservation(explicitResumeStreamTarget.nodeId, sessionKey);
                  await awaitInitStreamSlot({
                    forceQueue: true,
                    waitMs: Math.max(0, initWaitDeadlineAt - Date.now()),
                  });
                  continue;
                }
                throw ensureError;
              }
            }
          } finally {
            releaseNodeProcessStreamSlotReservation(explicitResumeStreamTarget.nodeId, sessionKey);
            if (input.signal) {
              input.signal.removeEventListener("abort", onCallerAbortInitWait);
            }
            if (this.seatWaitAbortBySession.get(actorKey) === initWaitAbortController) {
              this.seatWaitAbortBySession.delete(actorKey);
            }
            if (initWaitStatusLine) {
              const prev = initWaitStatusLine;
              initWaitStatusLine = undefined;
              await this.clearSeatWaitRowStatus({
                cfg: input.cfg,
                sessionKey,
                previousStatusLine: prev,
              });
            }
          }
        } else {
          assertOrdinaryComputerConsentStillValid();
          handle = await withAcpRuntimeErrorBoundary({
            run: async () =>
              await runtime.ensureSession({
                sessionKey,
                agent,
                mode: input.mode,
                resumeSessionId: input.resumeSessionId,
                ...harnessEnsureInputs({ start, cwd: requestedCwd, delivered }),
              }),
            fallbackCode: "ACP_SESSION_INIT_FAILED",
            fallbackMessage: "Could not initialize ACP session runtime.",
          });
        }
        if (
          ordinaryConsentCheck &&
          !hasOrdinaryHarnessComputerConsent({
            agentId: ordinaryConsentCheck.agentId,
            nodeId: ordinaryConsentCheck.nodeId,
          })
        ) {
          await runtime
            .close({
              handle,
              reason: "ordinary-computer-consent-revoked",
            })
            .catch((closeError) => {
              logVerbose(
                `acp-manager: cleanup close failed after in-flight consent revocation for ${sessionKey}: ${String(closeError)}`,
              );
            });
          assertOrdinaryComputerConsentStillValid();
        }
      } catch (error) {
        clearPendingOrdinaryInit();
        disconnectHarnessSessionMcp(sessionKey);
        const consentRevoked = Boolean(
          ordinaryConsentCheck &&
          !hasOrdinaryHarnessComputerConsent({
            agentId: ordinaryConsentCheck.agentId,
            nodeId: ordinaryConsentCheck.nodeId,
          }),
        );
        this.endHarnessEndpointKey(sessionKey, consentRevoked ? "session-gone" : "released");
        await releaseInitSeat("init-failed");
        throw error;
      }
      const effectiveCwd = normalizeText(handle.cwd) ?? requestedCwd ?? start.cwd;
      const effectiveRuntimeOptions = normalizeRuntimeOptions({
        ...initialRuntimeOptions,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      });

      const identityNow = Date.now();
      const initializedIdentity =
        mergeSessionIdentity({
          current: undefined,
          incoming: createIdentityFromEnsure({
            handle,
            now: identityNow,
          }),
          now: identityNow,
        }) ??
        ({
          state: "pending",
          source: "ensure",
          lastUpdatedAt: identityNow,
        } as const);
      const meta: SessionAcpMeta = {
        backend: handle.backend || backend.id,
        agent,
        runtimeSessionName: handle.runtimeSessionName,
        identity: initializedIdentity,
        mode: input.mode,
        ...(Object.keys(effectiveRuntimeOptions).length > 0 ? { runtimeOptions: effectiveRuntimeOptions } : {}),
        ...(input.pinModel && effectiveRuntimeOptions.model ? { modelPinned: true as const } : {}),
        ...(input.effort && input.effortFromAgentDefault ? { effortFromAgentDefault: true as const } : {}),
        ...(modelAccount ? { modelAccount } : {}),
        cwd: effectiveCwd,
        state: "idle",
        lastActivityAt: Date.now(),
        // A harness agent's hand-over carries the host rules and the session's brief itself.
        ...(start.handOver
          ? handOverOnOpen({
              start,
              delivered,
              resumed: Boolean(input.resumeSessionId?.trim()),
              previous: undefined,
            })
          : operatorPromptOnInit({
              resumed: Boolean(input.resumeSessionId?.trim()),
              packages: getOperatorExtensions().packages,
            })),
      };
      // When the start named an explicit model, write the session's pin beside
      // `acp.runtimeOptions.model` in the same row update so whoami and the
      // composer read the started model immediately (T-adc7af567858).
      const modelPin: AcpSessionModelPin | undefined =
        input.pinModel && effectiveRuntimeOptions.model
          ? {
              ref: effectiveRuntimeOptions.model,
              ...(input.modelInitiatedBy ? { initiatedBy: input.modelInitiatedBy } : {}),
              ...(input.modelRule ? { modelRule: input.modelRule } : {}),
            }
          : undefined;
      try {
        const persisted = await this.writeSessionMeta({
          cfg: input.cfg,
          sessionKey,
          mutate: () => meta,
          ...(input.expectNoSession ? { expectNoSession: true as const } : {}),
          ...(modelPin ? { modelPin } : {}),
          ...(input.pickedPool ? { pickedPool: input.pickedPool } : {}),
          ...(sessionTarget
            ? {
                sessionTarget,
                ...(input.harnessChosenBy ? { harnessChosenBy: input.harnessChosenBy } : {}),
                ...(initialEntry?.sessionId ? { expectedSessionId: initialEntry.sessionId } : {}),
              }
            : {}),
          failOnError: true,
        });
        if (!persisted?.acp) {
          throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", `Could not persist ACP metadata for ${sessionKey}.`);
        }
        assertOrdinaryComputerConsentStillValid();
      } catch (error) {
        clearPendingOrdinaryInit();
        disconnectHarnessSessionMcp(sessionKey);
        const consentRevoked = Boolean(
          ordinaryConsentCheck &&
          !hasOrdinaryHarnessComputerConsent({
            agentId: ordinaryConsentCheck.agentId,
            nodeId: ordinaryConsentCheck.nodeId,
          }),
        );
        this.endHarnessEndpointKey(sessionKey, consentRevoked ? "session-gone" : "released");
        await releaseInitSeat("init-meta-failed");
        const closeReason = consentRevoked ? "ordinary-computer-consent-revoked" : "init-meta-failed";
        await runtime
          .close({
            handle,
            reason: closeReason,
          })
          .catch((closeError) => {
            logVerbose(
              `acp-manager: cleanup close failed after metadata write error for ${sessionKey}: ${String(closeError)}`,
            );
          });
        throw error;
      }
      if (!explicitResumeId && !seatWait && start.computer && agentDef && harnessUsesOwnProcess(agentDef)) {
        const streamPreview = previewNodeProcessStreamWait({
          nodeId: start.computer.nodeId,
          computerName: start.computer.name,
          owner: sessionKey,
          cap: runtime.streamLimitCap?.(start.computer.nodeId),
        });
        if (streamPreview.waiting) {
          seatWait = {
            resource: `stream:${start.computer.nodeId}`,
            seats: streamPreview.info.cap,
            held: streamPreview.info.held,
            position: streamPreview.info.position,
            ahead: streamPreview.info.ahead,
            message: streamPreview.info.message,
          };
        }
      }
      if (seatWait) {
        try {
          await this.writeSeatWaitRowStatus({
            cfg: input.cfg,
            sessionKey,
            status: "waiting",
            statusLine: seatWait.message,
          });
        } catch (error) {
          clearPendingOrdinaryInit();
          throw error;
        }
      }
      this.setCachedRuntimeState(sessionKey, {
        runtime,
        handle,
        backend: handle.backend || backend.id,
        agent,
        mode: input.mode,
        cwd: effectiveCwd,
      });
      clearPendingOrdinaryInit();
      if (start.handOver && delivered && !input.resumeSessionId?.trim()) {
        this.logHarnessHandOver({ sessionKey, via: "systemPrompt", handOver: start.handOver });
      }
      return {
        runtime,
        handle,
        meta,
        ...(seatWait ? { seatWait } : {}),
      };
    });
  }

  async getSessionStatus(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    signal?: AbortSignal;
  }): Promise<AcpSessionStatus> {
    const sessionKey = canonicalizeAcpSessionKey(params);
    if (!sessionKey) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "ACP session key is required.");
    }
    this.throwIfAborted(params.signal);
    await this.evictIdleRuntimeHandles({ cfg: params.cfg });
    return await this.withSessionActor(
      sessionKey,
      async () => {
        this.throwIfAborted(params.signal);
        const resolution = this.resolveSession({
          cfg: params.cfg,
          sessionKey,
        });
        const resolvedMeta = requireReadySessionMeta(resolution);
        const resolvedEntry = resolution.kind === "ready" ? resolution.entry : undefined;
        const {
          runtime,
          handle: ensuredHandle,
          meta: ensuredMeta,
        } = await this.ensureRuntimeHandle({
          cfg: params.cfg,
          sessionKey,
          meta: resolvedMeta,
          entry: resolvedEntry,
        });
        let handle = ensuredHandle;
        let meta = ensuredMeta;
        const capabilities = await this.resolveRuntimeCapabilities({ runtime, handle });
        let runtimeStatus: AcpRuntimeStatus | undefined;
        if (runtime.getStatus) {
          runtimeStatus = await withAcpRuntimeErrorBoundary({
            run: async () => {
              this.throwIfAborted(params.signal);
              const status = await runtime.getStatus!({
                handle,
                ...(params.signal ? { signal: params.signal } : {}),
              });
              this.throwIfAborted(params.signal);
              return status;
            },
            fallbackCode: "ACP_TURN_FAILED",
            fallbackMessage: "Could not read ACP runtime status.",
          });
        }
        ({ handle, meta, runtimeStatus } = await this.reconcileRuntimeSessionIdentifiers({
          cfg: params.cfg,
          sessionKey,
          runtime,
          handle,
          meta,
          runtimeStatus,
          failOnStatusError: true,
        }));
        const identity = resolveSessionIdentityFromMeta(meta);
        return {
          sessionKey,
          backend: handle.backend || meta.backend,
          agent: meta.agent,
          ...(identity ? { identity } : {}),
          state: meta.state,
          mode: meta.mode,
          runtimeOptions: resolveRuntimeOptionsFromMeta(meta),
          capabilities,
          runtimeStatus,
          lastActivityAt: meta.lastActivityAt,
          lastError: meta.lastError,
        };
      },
      params.signal,
    );
  }

  async setSessionRuntimeMode(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    runtimeMode: string;
  }): Promise<AcpSessionRuntimeOptions> {
    const sessionKey = canonicalizeAcpSessionKey(params);
    if (!sessionKey) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "ACP session key is required.");
    }
    const runtimeMode = validateRuntimeModeInput(params.runtimeMode);

    await this.evictIdleRuntimeHandles({ cfg: params.cfg });
    return await this.withSessionActor(sessionKey, async () => {
      const resolution = this.resolveSession({
        cfg: params.cfg,
        sessionKey,
      });
      const resolvedMeta = requireReadySessionMeta(resolution);
      const { runtime, handle, meta } = await this.ensureRuntimeHandle({
        cfg: params.cfg,
        sessionKey,
        meta: resolvedMeta,
        entry: resolution.kind === "ready" ? resolution.entry : undefined,
      });
      const capabilities = await this.resolveRuntimeCapabilities({ runtime, handle });
      if (!capabilities.controls.includes("session/set_mode") || !runtime.setMode) {
        throw createUnsupportedControlError({
          backend: handle.backend || meta.backend,
          control: "session/set_mode",
        });
      }

      await withAcpRuntimeErrorBoundary({
        run: async () =>
          await runtime.setMode!({
            handle,
            mode: runtimeMode,
          }),
        fallbackCode: "ACP_TURN_FAILED",
        fallbackMessage: "Could not update ACP runtime mode.",
      });

      const nextOptions = mergeRuntimeOptions({
        current: resolveRuntimeOptionsFromMeta(meta),
        patch: { runtimeMode },
      });
      await this.persistRuntimeOptions({
        cfg: params.cfg,
        sessionKey,
        options: nextOptions,
      });
      return nextOptions;
    });
  }

  async setSessionConfigOption(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    key: string;
    value: string;
  }): Promise<AcpSessionRuntimeOptions> {
    const sessionKey = canonicalizeAcpSessionKey(params);
    if (!sessionKey) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "ACP session key is required.");
    }
    const normalizedOption = validateRuntimeConfigOptionInput(params.key, params.value);
    const key = normalizedOption.key;
    const value = normalizedOption.value;

    await this.evictIdleRuntimeHandles({ cfg: params.cfg });
    return await this.withSessionActor(sessionKey, async () => {
      const resolution = this.resolveSession({
        cfg: params.cfg,
        sessionKey,
      });
      const resolvedMeta = requireReadySessionMeta(resolution);
      const { runtime, handle, meta } = await this.ensureRuntimeHandle({
        cfg: params.cfg,
        sessionKey,
        meta: resolvedMeta,
        entry: resolution.kind === "ready" ? resolution.entry : undefined,
      });
      const typedPatch = inferRuntimeOptionPatchFromConfigOption(key, value);
      const inferredPatch = typedPatch.model
        ? { ...typedPatch, model: harnessSavedModelRef(meta.agent, typedPatch.model) }
        : typedPatch;
      const capabilities = await this.resolveRuntimeCapabilities({ runtime, handle });
      if (!capabilities.controls.includes("session/set_config_option") || !runtime.setConfigOption) {
        throw createUnsupportedControlError({
          backend: handle.backend || meta.backend,
          control: "session/set_config_option",
        });
      }

      const advertisedKeys = new Set(
        (capabilities.configOptionKeys ?? []).map((entry) => normalizeText(entry)).filter(Boolean) as string[],
      );
      if (advertisedKeys.size > 0 && !advertisedKeys.has(key)) {
        throw new AcpRuntimeError(
          "ACP_BACKEND_UNSUPPORTED_CONTROL",
          `ACP backend "${handle.backend || meta.backend}" does not accept config key "${key}".`,
        );
      }

      // Translate a model id into the harness CLI's own namespace (curated single
      // source). Other config keys pass through unchanged.
      const runtimeValue = key === "model" ? harnessSessionModelId(meta.agent, sessionKey, value) : value;
      await withAcpRuntimeErrorBoundary({
        run: async () =>
          await runtime.setConfigOption!({
            handle,
            key,
            value: runtimeValue,
          }),
        fallbackCode: "ACP_TURN_FAILED",
        fallbackMessage: "Could not update ACP runtime config option.",
      });

      const nextOptions = mergeRuntimeOptions({
        current: resolveRuntimeOptionsFromMeta(meta),
        patch: inferredPatch,
      });
      await this.persistRuntimeOptions({
        cfg: params.cfg,
        sessionKey,
        options: nextOptions,
        clearEffortDefault: ["thought_level", "reasoning_effort", "effort"].some((effortKey) =>
          Boolean(inferredPatch.backendExtras?.[effortKey]),
        ),
        ...(inferredPatch.model ? { modelPin: { ref: inferredPatch.model, clearIfUnqualified: true } } : {}),
      });
      return nextOptions;
    });
  }

  async updateSessionRuntimeOptions(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    patch: Partial<AcpSessionRuntimeOptions>;
    /** Who named the account in `patch.model`, for a session put back on the model it had (`model-account-record.ts`). */
    modelAccount?: SessionAcpMeta["modelAccount"];
  }): Promise<AcpSessionRuntimeOptions> {
    const sessionKey = canonicalizeAcpSessionKey(params);
    const validatedPatch = validateRuntimeOptionPatch(params.patch);
    if (!sessionKey) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "ACP session key is required.");
    }

    await this.evictIdleRuntimeHandles({ cfg: params.cfg });
    return await this.withSessionActor(sessionKey, async () => {
      const resolution = this.resolveSession({
        cfg: params.cfg,
        sessionKey,
      });
      const resolvedMeta = requireReadySessionMeta(resolution);
      const nextOptions = mergeRuntimeOptions({
        current: resolveRuntimeOptionsFromMeta(resolvedMeta),
        patch: validatedPatch.model
          ? { ...validatedPatch, model: harnessSavedModelRef(resolvedMeta.agent, validatedPatch.model) }
          : validatedPatch,
      });
      await this.persistRuntimeOptions({
        cfg: params.cfg,
        sessionKey,
        options: nextOptions,
        clearEffortDefault: validatedPatch.backendExtras !== undefined,
        ...(validatedPatch.model ? { pinModel: true } : {}),
        ...(params.modelAccount ? { modelAccount: params.modelAccount } : {}),
      });
      return nextOptions;
    });
  }

  async resetSessionRuntimeOptions(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
  }): Promise<AcpSessionRuntimeOptions> {
    const sessionKey = canonicalizeAcpSessionKey(params);
    if (!sessionKey) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "ACP session key is required.");
    }
    await this.evictIdleRuntimeHandles({ cfg: params.cfg });
    return await this.withSessionActor(sessionKey, async () => {
      const resolution = this.resolveSession({
        cfg: params.cfg,
        sessionKey,
      });
      const resolvedMeta = requireReadySessionMeta(resolution);
      const { runtime, handle } = await this.resolveRuntimeHandleForClose({
        cfg: params.cfg,
        sessionKey,
        meta: resolvedMeta,
      });
      await withAcpRuntimeErrorBoundary({
        run: async () =>
          await runtime.close({
            handle,
            reason: "reset-runtime-options",
          }),
        fallbackCode: "ACP_TURN_FAILED",
        fallbackMessage: "Could not reset ACP runtime options.",
      });
      this.clearCachedRuntimeState(sessionKey);
      await this.persistRuntimeOptions({
        cfg: params.cfg,
        sessionKey,
        options: {},
        clearEffortDefault: true,
        modelPin: { clear: true },
      });
      return {};
    });
  }

  async runTurn(input: AcpRunTurnInput): Promise<void> {
    const sessionKey = canonicalizeAcpSessionKey({
      cfg: input.cfg,
      sessionKey: input.sessionKey,
    });
    if (!sessionKey) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "ACP session key is required.");
    }
    if (input.withdrawSignal?.aborted && !input.signal?.aborted) {
      throw new CommandLaneWithdrawnError(`session:${sessionKey}`);
    }
    // A turn queued, or starting, when the session's work is ended does not run
    // (`endSessionWork`); one sent after, such as a restored chat's next message,
    // does. Read before anything this call waits for.
    const actorKey = normalizeActorKey(sessionKey);
    const workEnds = this.workEndCount(actorKey);
    const stillWanted = () => this.workEndCount(actorKey) === workEnds;
    await this.evictIdleRuntimeHandles({ cfg: input.cfg });
    if (input.withdrawSignal?.aborted && !input.signal?.aborted) {
      throw new CommandLaneWithdrawnError(`session:${sessionKey}`);
    }
    const cutRunningTurn = () => this.cancelTurnForNewPrompt(input.cfg, sessionKey, input.sentBy, input.queuedAt);
    const sendsPrompt = input.mode === "prompt" && !input.signal?.aborted;
    const waiting =
      sendsPrompt && input.joinRunningTurn
        ? this.turnMessages.wait(
            actorKey,
            input.joinRunningTurn,
            this.hasRunningTurn(sessionKey) ? cutRunningTurn : undefined,
          )
        : undefined;
    if (sendsPrompt && !waiting) {
      cutRunningTurn();
    }
    const turn = this.withSessionActor(
      sessionKey,
      async () => {
        if (waiting && !(await waiting.takeTurn())) {
          return;
        }
        if (input.skipTurn?.()) {
          return;
        }
        if (!stillWanted()) {
          log.info(`evt=acp-turn-not-run session=${sessionKey} why=session-work-ended`);
          await runTurnHook(sessionKey, "settled", () => input.onTurnSettled?.({ failed: false, cancelled: true }));
          return;
        }
        if (input.withdrawSignal?.aborted && !input.signal?.aborted) {
          throw new CommandLaneWithdrawnError(`session:${sessionKey}`);
        }
        await runTurnHook(sessionKey, "start", () => input.onTurnStart?.());
        let failed = true;
        const cancelState: { cancelled: boolean; supersededBy?: string } = { cancelled: false };
        try {
          await this.runTurnInActor(input, sessionKey, cancelState, stillWanted);
          failed = false;
        } finally {
          const cancelled = cancelState.cancelled || input.signal?.aborted === true;
          const supersededBy = cancelState.supersededBy;
          await runTurnHook(sessionKey, "settled", () =>
            input.onTurnSettled?.({ failed, cancelled, ...(supersededBy ? { supersededBy } : {}) }),
          );
        }
      },
      input.signal,
      input.withdrawSignal,
    );
    try {
      await (waiting ? Promise.race([turn, waiting.joined]) : turn);
    } finally {
      waiting?.leave();
    }
  }

  /** One turn, run while it holds the session's actor queue. */
  private async runTurnInActor(
    input: AcpRunTurnInput,
    sessionKey: string,
    cancelState: { cancelled: boolean; supersededBy?: string },
    stillWanted: () => boolean,
  ): Promise<void> {
    const diskAdmission = checkDiskSafeguardAdmission({
      config: input.cfg,
      sessionKey,
    });
    if (!diskAdmission.allowed) {
      logVerbose(
        `ACP turn blocked by disk safeguard: session=${sessionKey} agent=${diskAdmission.sessionAgentId} episode=${diskAdmission.status.episodeId ?? "unknown"}`,
      );
      return;
    }
    const turnStartedAt = Date.now();
    const actorKey = normalizeActorKey(sessionKey);
    const resolution = this.resolveSession({
      cfg: input.cfg,
      sessionKey,
    });
    const resolvedMeta = requireReadySessionMeta(resolution);
    const resolvedEntry = resolution.kind === "ready" ? resolution.entry : undefined;
    const operatorPackages = getOperatorExtensions().packages;
    let carriesOperatorPrompt = false;
    let handOverPending = false;
    let handOverDelivered: string | undefined;
    let connectedToPlayerOneMcp = false;
    let keyFileNotice: string | undefined;
    let runtime: AcpRuntime | undefined;
    let handle: AcpRuntimeHandle | undefined;
    let meta: SessionAcpMeta | undefined;
    let activeTurn: ActiveTurnState | undefined;
    let internalAbortController: AbortController | undefined;
    let onCallerAbort: (() => void) | undefined;
    let activeTurnStarted = false;
    let sawTurnOutput = false;
    let sawRuntimeEvent = false;
    let skipPostTurnCleanup = false;
    let resumedSession = false;
    let releaseTurnHold: (() => void) | undefined;
    let acquiredSeatGen: number | undefined;
    let seatWaitAbortController: AbortController | undefined;
    let onCallerAbortSeatWait: (() => void) | undefined;
    let seatWaitStatusLine: string | undefined;
    let streamTarget:
      | {
          nodeId: string;
          computerName: string;
          cap?: number;
          isConnected: () => boolean;
        }
      | undefined;
    const turnMessages = this.turnMessages.beginTurn(actorKey);
    try {
      // Claim (or await queue promotion for) the agent's configured machine seat and, for paired-computer own-process
      // harnesses, a Sidekick stream slot in per-computer FIFO order before opening/reopening any process, key-file
      // stream, or runtime control. A queued start or resume stays visible as `waiting` until a slot opens.
      seatWaitAbortController = new AbortController();
      onCallerAbortSeatWait = () => {
        seatWaitAbortController?.abort();
      };
      if (input.signal?.aborted) {
        seatWaitAbortController.abort();
      } else if (input.signal) {
        input.signal.addEventListener("abort", onCallerAbortSeatWait, { once: true });
      }
      this.seatWaitAbortBySession.set(actorKey, seatWaitAbortController);
      try {
        streamTarget = this.resolveSyncComputerStreamTarget({
          cfg: input.cfg,
          sessionKey,
          meta: resolvedMeta,
          entry: resolvedEntry,
        });
        const turnWaitBudgetMs = resolveAgentHarnessSeatWaitMs(sessionKey, this.deps.streamSlotWaitMs);
        const turnWaitDeadlineAt = Date.now() + turnWaitBudgetMs;
        const acquired = await acquireHarnessSeatForProcess({
          sessionKey,
          signal: seatWaitAbortController.signal,
          onWaiting: async (wait) => {
            // If `session-input`'s pre-claim stream gate granted a short handoff reservation before this turn
            // entered a machine-seat wait, release it immediately so a seated waiter can use the stream slot.
            if (streamTarget) {
              releaseNodeProcessStreamSlotReservation(streamTarget.nodeId, sessionKey);
            }
            seatWaitStatusLine = wait.message;
            await this.writeSeatWaitRowStatus({
              cfg: input.cfg,
              sessionKey,
              status: "waiting",
              statusLine: wait.message,
            });
            if (input.onEvent) {
              await input.onEvent({ type: "status", text: wait.message, waitingForPlace: true });
            }
          },
          onGranted: async () => {
            const prev = seatWaitStatusLine;
            seatWaitStatusLine = undefined;
            await this.clearSeatWaitRowStatus({
              cfg: input.cfg,
              sessionKey,
              previousStatusLine: prev,
              nextStatus: "running",
            });
          },
        });
        acquiredSeatGen = acquired.generation;

        let streamReclaimed = false;
        const awaitStreamSlot = async (opts: { forceQueue: boolean; waitMs: number }) => {
          if (!streamTarget) {
            return;
          }
          let markedStreamWaiting = false;
          const markStreamWaiting = (waiting: boolean) => {
            if (waiting === markedStreamWaiting) {
              return;
            }
            markedStreamWaiting = waiting;
            setHarnessSessionStreamWaiting(sessionKey, waiting);
          };
          try {
            const result = await waitForNodeProcessStreamSlot({
              nodeId: streamTarget.nodeId,
              computerName: streamTarget.computerName,
              owner: sessionKey,
              waitMs: opts.waitMs,
              ...(streamTarget.cap !== undefined ? { cap: streamTarget.cap } : {}),
              ...(opts.forceQueue ? { forceQueue: true } : {}),
              alreadyReclaimed: streamReclaimed,
              connected: streamTarget.isConnected,
              signal: seatWaitAbortController!.signal,
              ...(this.deps.streamSlotPollMs !== undefined ? { pollMs: this.deps.streamSlotPollMs } : {}),
              onWaiting: async (info) => {
                markStreamWaiting(true);
                seatWaitStatusLine = info.message;
                await this.writeSeatWaitRowStatus({
                  cfg: input.cfg,
                  sessionKey,
                  status: "waiting",
                  statusLine: info.message,
                });
                if (input.onEvent) {
                  await input.onEvent({ type: "status", text: info.message, waitingForPlace: true });
                }
              },
              onGranted: async () => {
                markStreamWaiting(false);
                const prev = seatWaitStatusLine;
                seatWaitStatusLine = undefined;
                await this.clearSeatWaitRowStatus({
                  cfg: input.cfg,
                  sessionKey,
                  previousStatusLine: prev,
                  nextStatus: "running",
                });
              },
            });
            if (result.granted) {
              if (result.reclaimed) {
                streamReclaimed = true;
              }
              return;
            }
            if (result.reason === "timeout") {
              throw new AcpRuntimeError("ACP_TURN_FAILED", result.message, {
                cause: new NodeProcessStreamError(SIDEKICK_STREAM_LIMIT, result.message),
              });
            }
            throw new AcpRuntimeError("ACP_TURN_FAILED", result.message);
          } finally {
            markStreamWaiting(false);
          }
        };

        if (streamTarget && streamTarget.isConnected() && !isGatewayDraining()) {
          await awaitStreamSlot({
            forceQueue: false,
            waitMs: Math.max(0, turnWaitDeadlineAt - Date.now()),
          });
        }
        if (isGatewayDraining()) {
          throw new GatewayDrainingError();
        }
        const preCached = this.runtimeCache.peek(actorKey);
        // Both waits are over: a lock grant gone stale in them is not run, and one that holds starts to count.
        if (input.skipTurn?.()) {
          if (streamTarget) {
            releaseNodeProcessStreamSlotReservation(streamTarget.nodeId, sessionKey);
          }
          // A program still running from an earlier turn held its seat before this turn: only a seat taken here goes back.
          const earlier = preCached
            ? await preCached.runtime.getStatus?.({ handle: preCached.handle }).catch(() => undefined)
            : undefined;
          if (earlier?.details?.status !== "alive") {
            await releaseHarnessSeat({ sessionKey, why: "turn-skipped", expectedGeneration: acquiredSeatGen });
          }
          return;
        }
        await startSeatedGrants(sessionKey);

        // Hold any already-cached runtime session in use immediately after acquiring the seat/stream slot so a
        // periodic seat sweep cannot mistake a reaped-but-resuming session for a dead process before
        // `ensureRuntimeHandle` finishes (F1).
        if (preCached?.runtime.holdForTurn) {
          releaseTurnHold = preCached.runtime.holdForTurn({ handle: preCached.handle });
        }
        let ensured: Awaited<ReturnType<AcpSessionManager["ensureRuntimeHandle"]>>;
        for (;;) {
          try {
            ensured = await this.ensureRuntimeHandle({
              cfg: input.cfg,
              sessionKey,
              meta: resolvedMeta,
              entry: resolvedEntry,
              backendWait: { signal: seatWaitAbortController.signal },
            });
            break;
          } catch (ensureError) {
            if (
              streamTarget &&
              isSidekickStreamLimitError(ensureError) &&
              !seatWaitAbortController.signal.aborted &&
              streamTarget.isConnected() &&
              Date.now() < turnWaitDeadlineAt
            ) {
              releaseNodeProcessStreamSlotReservation(streamTarget.nodeId, sessionKey);
              await awaitStreamSlot({
                forceQueue: true,
                waitMs: Math.max(0, turnWaitDeadlineAt - Date.now()),
              });
              continue;
            }
            throw ensureError;
          }
        }
        runtime = ensured.runtime;
        handle = ensured.handle;
        meta = ensured.meta;
        resumedSession = ensured.resumed;
        if (streamTarget) {
          // Consumed already when a new Sidekick stream registered; clear any leftover reservation if an existing
          // stream was reused or the transport did not register one.
          releaseNodeProcessStreamSlotReservation(streamTarget.nodeId, sessionKey);
        }
        // From here the session is in use: its key files, its controls and its prompt go to its process, which a paired
        // computer's full cap must not let go of meanwhile (`ArcHarnessRuntime.holdForTurn`).
        if (!releaseTurnHold || preCached?.runtime !== runtime || preCached?.handle !== handle) {
          releaseTurnHold?.();
          releaseTurnHold = runtime.holdForTurn?.({ handle });
        }
      } finally {
        if (input.signal && onCallerAbortSeatWait) {
          input.signal.removeEventListener("abort", onCallerAbortSeatWait);
        }
        if (this.seatWaitAbortBySession.get(actorKey) === seatWaitAbortController) {
          this.seatWaitAbortBySession.delete(actorKey);
        }
        if (seatWaitStatusLine) {
          const prev = seatWaitStatusLine;
          seatWaitStatusLine = undefined;
          await this.clearSeatWaitRowStatus({
            cfg: input.cfg,
            sessionKey,
            previousStatusLine: prev,
          });
        }
      }
      if (!stillWanted()) {
        cancelState.cancelled = true;
        skipPostTurnCleanup = true;
        if (acquiredSeatGen !== undefined) {
          await releaseHarnessSeat({ sessionKey, why: "session-work-ended", expectedGeneration: acquiredSeatGen });
        }
        log.info(`evt=acp-turn-not-run session=${sessionKey} why=session-work-ended`);
        return;
      }
      // A fresh harness session's first turn leads with the install's
      // host rules; its own history carries them from then on. Read
      // after the ensure, which marks a resume that fell back to another
      // harness session.
      carriesOperatorPrompt = meta.operatorPromptPending === true;
      handOverPending = meta.handOverPending === true;
      // A connected session's first turn is also told how to report to
      // whoever started it (`harness-mcp.ts`).
      const credentials = await this.beginHarnessSessionCredentials({
        cfg: input.cfg,
        sessionKey,
        harness: meta.agent?.trim() || resolveAcpAgentFromSessionKey(sessionKey, "main"),
        runtime,
        entry: resolvedEntry,
        cwd: resolveAcpSessionCwd(meta),
        ...(resolveRuntimeOptionsFromMeta(meta).model
          ? { pinnedModel: resolveRuntimeOptionsFromMeta(meta).model }
          : {}),
      });
      // Holding a credential is not having the MCP: a session its backend could not bridge (a paired computer whose
      // Sidekick cannot carry the bridge's relay) has none, and is told none.
      connectedToPlayerOneMcp = credentials.connected && runtime.sessionHasPlayerOneMcp?.({ handle }) !== false;
      keyFileNotice = credentials.keyFileNotice;
      let modelNotice: string | undefined;
      if (stillWanted()) {
        const applied = await this.applyRuntimeControls({
          cfg: input.cfg,
          sessionKey,
          runtime,
          handle,
          meta,
        });
        modelNotice = applied.modelNotice;
        if (applied.currentModel && applied.currentModel !== meta.currentModel) {
          meta = { ...meta, currentModel: applied.currentModel };
          await this.recordCurrentModel({ cfg: input.cfg, sessionKey, currentModel: applied.currentModel });
        }
      }

      await this.setSessionState({
        cfg: input.cfg,
        sessionKey,
        state: "running",
        ownChatTurn: input.ownChatTurn === true,
        clearLastError: true,
      });

      internalAbortController = new AbortController();
      onCallerAbort = () => {
        internalAbortController?.abort();
      };
      if (input.signal?.aborted) {
        internalAbortController.abort();
      } else if (input.signal) {
        input.signal.addEventListener("abort", onCallerAbort, { once: true });
      }

      activeTurn = {
        runtime,
        handle,
        abortController: internalAbortController,
        cancelState,
        startedAt: Date.now(),
        ...(input.onSteered ? { onSteered: input.onSteered } : {}),
      };
      this.activeTurnBySession.set(actorKey, activeTurn);
      activeTurnStarted = true;
      if (!stillWanted()) {
        // The session's work was ended while this turn started: it is cut as that end cuts a running one.
        cancelState.cancelled = true;
        internalAbortController.abort(makeAbortReason("manager_stop"));
      }

      let streamError: AcpRuntimeError | null = null;
      const combinedSignal =
        input.signal && typeof AbortSignal.any === "function"
          ? AbortSignal.any([input.signal, internalAbortController.signal])
          : internalAbortController.signal;
      const eventGate = { open: true };
      const turnPromise = (async () => {
        // The turn's first status line names a model the harness does not
        // offer, and the one it runs on instead (old tracker #852).
        if (modelNotice && input.onEvent) {
          await input.onEvent({ type: "status", text: modelNotice, modelNotice: true });
        }
        const task = withKeyFileNotice(input.text, keyFileNotice);
        // A harness agent's hand-over that has not reached it, or changed since, leads the turn; it carries the
        // host rules and the session's brief itself, so the older first-prompt brief is for other sessions only.
        const handOver = handOverPending
          ? (
              await this.harnessSessionStart({
                cfg: input.cfg,
                sessionKey,
                cwd: resolveAcpSessionCwd(meta),
              })
            ).handOver
          : undefined;
        handOverDelivered = handOver?.hash;
        if (handOver) {
          this.logHarnessHandOver({ sessionKey, via: "first-prompt", handOver });
        }
        // A hand-over carries the skill itself, so it is loaded here only for the first-prompt brief.
        const arcSkill =
          carriesOperatorPrompt && !handOver ? await this.harnessArcSkillOf(sessionKey, connectedToPlayerOneMcp) : {};
        // The last step before the harness may read the prompt: the queue's proof of delivery waits for it
        // (`session-input/store.ts` `markHarnessPromptPending`). A runtime that opens its session inside the turn says
        // when the prompt really goes; for any other it is now, unless the turn was already aborted.
        const promptSending = async () => {
          await runTurnHook(sessionKey, "prompt-sending", () => input.onPromptSending?.());
          turnMessages.open();
        };
        if (!runtime.reportsPromptSending && !combinedSignal.aborted) {
          await promptSending();
        }
        for await (const event of runtime.runTurn({
          handle,
          text: handOver
            ? `${handOverLead({
                text: handOver.text,
                replacesEarlier: Boolean(meta.handOverHash),
                // A resumed session whose hand-over never settled (its first turn was cut): it holds this one already.
                resent: resumedSession && !meta.handOverHash,
              })}\n\n${task}`
            : carriesOperatorPrompt
              ? // A resumed session whose first turn was cut holds this brief already: it is said to be the same one.
                (resumedSession ? `${HAND_OVER_RESENT_LEAD}\n\n` : "") +
                prependHostRules(
                  withHarnessFirstPromptBrief(task, {
                    managerName: this.harnessManagerNameOf(input.cfg, sessionKey),
                    connected: connectedToPlayerOneMcp,
                    keys: this.harnessKeysOf(input.cfg, sessionKey),
                    keyFileDelivery: harnessKeyFileDelivery({
                      harness: meta.agent?.trim() || resolveAcpAgentFromSessionKey(sessionKey, "main"),
                      onComputer: hasHarnessKeyFileSink(sessionKey),
                      openKeys: remoteHarnessKeyFileSinkSupportsOpenKeys(sessionKey),
                    }),
                    ...arcSkill,
                    ...(this.harnessPairedPartnerOf(input.cfg, sessionKey)
                      ? { pairedPartner: this.harnessPairedPartnerOf(input.cfg, sessionKey) }
                      : {}),
                  }),
                  operatorPackages,
                )
              : task,
          attachments: input.attachments,
          mode: input.mode,
          requestId: input.requestId,
          signal: combinedSignal,
          ...(runtime.reportsPromptSending ? { onPromptSending: promptSending } : {}),
          // Stored before the prompt goes, so a restart inside this turn resumes the conversation it starts. A oneshot
          // session closes after its turn and is never resumed, as the post-turn reconcile skips it too.
          ...(meta.mode === "oneshot"
            ? {}
            : {
                onSessionOpened: async ({ sessionId, currentModel }: { sessionId: string; currentModel?: string }) => {
                  try {
                    await this.writeSessionMeta({
                      cfg: input.cfg,
                      sessionKey,
                      mutate: (current) =>
                        metaWithOpenedSession({
                          current,
                          sessionId,
                          currentModel,
                          now: Date.now(),
                        }),
                      failOnError: true,
                    });
                  } catch (error) {
                    // The turn goes on; only a restart inside it would now open a new conversation.
                    log.warn(
                      `evt=harness-session-id-not-stored session=${sessionKey} error=${JSON.stringify(String(error).slice(0, 300))}`,
                    );
                  }
                },
              }),
        })) {
          // A runtime that never started the turn (aborted before its
          // prompt was spawned) streams nothing at all.
          sawRuntimeEvent = true;
          if (!eventGate.open) {
            continue;
          }
          if (event.type === "error") {
            streamError = acpErrorFromTurnEvent(event);
          } else if (event.type === "text_delta" || event.type === "tool_call") {
            sawTurnOutput = true;
          }
          if (input.onEvent) {
            await input.onEvent(event);
          }
        }
        if (eventGate.open && streamError) {
          throw streamError;
        }
      })();
      const turnTimeoutMs = this.resolveTurnTimeoutMs({
        cfg: input.cfg,
        meta,
      });
      const sessionMode = meta.mode;
      // A turn told to stop that does not end within the grace is let go.
      const stopped = { letGo: false, done: false };
      let letGoTimer: ReturnType<typeof setTimeout> | undefined;
      const stopSignal = internalAbortController.signal;
      let armLetGo: (() => void) | undefined;
      const stoppedTurnLetGo = new Promise<void>((resolve) => {
        const arm = () => {
          if (stopped.done) {
            return;
          }
          letGoTimer = setTimeout(() => {
            stopped.letGo = true;
            resolve();
          }, ACP_STOPPED_TURN_GRACE_MS);
        };
        armLetGo = arm;
        if (stopSignal.aborted) {
          arm();
        } else {
          stopSignal.addEventListener("abort", arm, { once: true });
        }
      });
      try {
        await this.awaitTurnWithTimeout({
          sessionKey,
          turnPromise: Promise.race([turnPromise, stoppedTurnLetGo]),
          timeoutMs: turnTimeoutMs + ACP_TURN_TIMEOUT_GRACE_MS,
          timeoutLabelMs: turnTimeoutMs,
          onTimeout: async () => {
            eventGate.open = false;
            skipPostTurnCleanup = true;
            if (!activeTurn) {
              return;
            }
            await this.cleanupTimedOutTurn({
              sessionKey,
              activeTurn,
              mode: sessionMode,
            });
          },
        });
      } finally {
        stopped.done = true;
        clearTimeout(letGoTimer);
        if (armLetGo) {
          stopSignal.removeEventListener("abort", armLetGo);
        }
      }
      if (stopped.letGo) {
        logVerbose(`acp-manager: a stopped turn did not end in time and was let go: session=${sessionKey}`);
        eventGate.open = false;
        skipPostTurnCleanup = true;
        cancelState.cancelled = true;
        void turnPromise.catch((lateError: unknown) => {
          logVerbose(`acp-manager: detached late error from a let-go turn for ${sessionKey}: ${String(lateError)}`);
        });
        // The next message gets a fresh handle, not the one that did not answer.
        this.clearCachedRuntimeState(sessionKey);
        if (activeTurn) {
          await this.cleanupTimedOutTurn({ sessionKey, activeTurn, mode: sessionMode });
        }
        // Given up, its harness is ended by the backend, and its key files go with it.
        this.releaseKeyFiles(sessionKey, "let-go");
      }
      if (streamError && !stopped.letGo) {
        throw streamError;
      }
      this.recordTurnCompletion({
        startedAt: turnStartedAt,
      });
      await this.setSessionState({
        cfg: input.cfg,
        sessionKey,
        state: "idle",
        clearLastError: true,
        operatorPromptPending: operatorPromptPendingAfterTurn({
          mode: resolvedMeta.mode,
          carried: carriesOperatorPrompt,
          delivered: sawRuntimeEvent,
          packages: operatorPackages,
        }),
        ...(handOverDelivered && sawRuntimeEvent ? { handOverDelivered } : {}),
      });
      return;
    } catch (error) {
      const acpError = toAcpRuntimeError({
        error,
        fallbackCode: activeTurnStarted ? "ACP_TURN_FAILED" : "ACP_SESSION_INIT_FAILED",
        fallbackMessage: activeTurnStarted
          ? "ACP turn failed before completion."
          : "Could not initialize ACP session runtime.",
      });
      // A turn that failed, timed out included, ended its harness: the backend
      // ends whatever the turn left running, and the key files go with it.
      // The next turn writes them again, as after a stop.
      if (streamTarget && !activeTurnStarted) {
        releaseNodeProcessStreamSlotReservation(streamTarget.nodeId, sessionKey);
      }
      if (activeTurnStarted) {
        this.releaseKeyFiles(sessionKey, "turn-failed");
      } else if (acpError.code === "ACP_BACKEND_UNSUPPORTED_CONTROL" && runtime && handle) {
        // Pre-turn control refusal (such as verifyOwnSignInPinnedModel refusing an unoffered pinned model after opening
        // the process via readLiveModels): close the unrunnable handle and free its machine seat immediately.
        releaseTurnHold?.();
        releaseTurnHold = undefined;
        skipPostTurnCleanup = true;
        this.releaseKeyFiles(sessionKey, "turn-init-failed");
        const refused = { handle, reason: "turn-init-failed" };
        if (acpError.keepsSession && runtime.endProcesses) {
          // Closing would also delete the settings folder a session has of its own, and the conversation kept in it.
          await runtime.endProcesses(refused).catch((endError: unknown) => {
            logVerbose(`acp-manager: pre-turn refusal end failed for ${sessionKey}: ${String(endError)}`);
          });
        } else {
          await runtime.close(refused).catch((closeError: unknown) => {
            logVerbose(`acp-manager: pre-turn refusal close failed for ${sessionKey}: ${String(closeError)}`);
          });
          this.clearCachedRuntimeState(sessionKey);
        }
        if (acquiredSeatGen !== undefined) {
          await releaseHarnessSeat({
            sessionKey,
            why: "turn-init-failed",
            expectedGeneration: acquiredSeatGen,
          });
        }
      } else if (acquiredSeatGen !== undefined) {
        const processAlive =
          runtime && handle
            ? (await runtime.getStatus?.({ handle }).catch(() => undefined))?.details?.status === "alive"
            : false;
        if (!processAlive) {
          await releaseHarnessSeat({
            sessionKey,
            why: "turn-init-failed",
            expectedGeneration: acquiredSeatGen,
          });
        }
      }
      this.recordTurnCompletion({
        startedAt: turnStartedAt,
        errorCode: acpError.code,
      });
      await this.setSessionState({
        cfg: input.cfg,
        sessionKey,
        state: "error",
        lastError: acpError.message,
        operatorPromptPending: operatorPromptPendingAfterTurn({
          mode: resolvedMeta.mode,
          carried: carriesOperatorPrompt,
          delivered: sawTurnOutput,
          packages: operatorPackages,
        }),
        ...(handOverDelivered && sawTurnOutput ? { handOverDelivered } : {}),
      });
      throw acpError;
    } finally {
      turnMessages.end();
      releaseTurnHold?.();
      if (input.signal && onCallerAbort) {
        input.signal.removeEventListener("abort", onCallerAbort);
      }
      if (activeTurn && this.activeTurnBySession.get(actorKey) === activeTurn) {
        this.activeTurnBySession.delete(actorKey);
      }
      if (!skipPostTurnCleanup && runtime && handle && meta && meta.mode !== "oneshot") {
        // Bookkeeping after the turn holds the session's queue, so a status
        // call that never answers must not keep the next message waiting.
        const reconciling = this.reconcileRuntimeSessionIdentifiers({
          cfg: input.cfg,
          sessionKey,
          runtime,
          handle,
          meta,
          failOnStatusError: false,
        });
        const reconciled = await withPostTurnGrace(reconciling);
        if (reconciled) {
          ({ handle } = reconciled);
        } else {
          logVerbose(`acp-manager: post-turn status did not answer in time: session=${sessionKey}`);
          void reconciling.catch(() => undefined);
        }
      }
      if (!skipPostTurnCleanup && runtime && handle && meta && meta.mode === "oneshot") {
        try {
          await runtime.close({
            handle,
            reason: "oneshot-complete",
          });
        } catch (error) {
          logVerbose(`acp-manager: ACP oneshot close failed for ${sessionKey}: ${String(error)}`);
        } finally {
          this.clearCachedRuntimeState(sessionKey);
          // A one-shot session's turn is its whole session.
          this.releaseKeyFiles(sessionKey, "oneshot-complete");
          this.endHarnessEndpointKey(sessionKey);
        }
      }
    }
  }

  private resolveTurnTimeoutMs(params: { cfg: PlayerOneConfig; meta: SessionAcpMeta }): number {
    const runtimeTimeoutSeconds = resolveRuntimeOptionsFromMeta(params.meta).timeoutSeconds;
    if (
      typeof runtimeTimeoutSeconds === "number" &&
      Number.isFinite(runtimeTimeoutSeconds) &&
      runtimeTimeoutSeconds > 0
    ) {
      return Math.max(1_000, Math.round(runtimeTimeoutSeconds * 1_000));
    }
    return resolveAgentTimeoutMs({
      cfg: params.cfg,
      minMs: 1_000,
    });
  }

  private async awaitTurnWithTimeout<T>(params: {
    sessionKey: string;
    turnPromise: Promise<T>;
    timeoutMs: number;
    timeoutLabelMs: number;
    onTimeout: () => Promise<void>;
  }): Promise<T> {
    // A timeoutMs of 0 or less has always meant no deadline here. Stop waiting
    // only: onTimeout cancels the turn through its runtime, not this signal.
    let deadline: AbortSignal | undefined;
    try {
      return await withTimeout(
        (signal) => {
          deadline = signal;
          return params.turnPromise;
        },
        { timeoutMs: params.timeoutMs > 0 ? params.timeoutMs : undefined, label: "ACP turn" },
      );
    } catch (error) {
      if (!deadline?.aborted || error !== deadline.reason) {
        throw error;
      }
      // The turn is detached: a failure it reports later is logged, not thrown.
      void params.turnPromise.catch((lateError: unknown) => {
        logVerbose(
          `acp-manager: detached late turn error after timeout for ${params.sessionKey}: ${String(lateError)}`,
        );
      });
      await params.onTimeout();
      throw new AcpRuntimeError(
        "ACP_TURN_FAILED",
        `ACP turn timed out after ${Math.max(1, Math.round(params.timeoutLabelMs / 1_000))}s.`,
      );
    }
  }

  private async cleanupTimedOutTurn(params: {
    sessionKey: string;
    activeTurn: ActiveTurnState;
    mode: AcpRuntimeSessionMode;
  }): Promise<void> {
    params.activeTurn.abortController.abort();
    if (!params.activeTurn.cancelPromise) {
      params.activeTurn.cancelPromise = params.activeTurn.runtime.cancel({
        handle: params.activeTurn.handle,
        reason: ACP_TURN_TIMEOUT_REASON,
      });
    }
    const cancelFinished = await this.awaitCleanupWithGrace({
      sessionKey: params.sessionKey,
      label: "cancel",
      promise: params.activeTurn.cancelPromise,
    });
    if (params.mode !== "oneshot") {
      return;
    }
    const closePromise = params.activeTurn.runtime.close({
      handle: params.activeTurn.handle,
      reason: ACP_TURN_TIMEOUT_REASON,
    });
    const closeFinished = await this.awaitCleanupWithGrace({
      sessionKey: params.sessionKey,
      label: "close",
      promise: closePromise,
    });
    if (cancelFinished && closeFinished) {
      this.clearCachedRuntimeStateIfHandleMatches({
        sessionKey: params.sessionKey,
        handle: params.activeTurn.handle,
      });
      return;
    }
    void Promise.allSettled([params.activeTurn.cancelPromise, closePromise]).then(() => {
      this.clearCachedRuntimeStateIfHandleMatches({
        sessionKey: params.sessionKey,
        handle: params.activeTurn.handle,
      });
    });
  }

  private async awaitCleanupWithGrace(params: {
    sessionKey: string;
    label: "cancel" | "close";
    promise: Promise<unknown>;
  }): Promise<boolean> {
    // Stop waiting only, as awaitTurnWithTimeout does: the cleanup runs through
    // the runtime and keeps going. A cleanup that fails inside the grace still
    // counts as finished; only the grace's own deadline means "still running".
    let deadline: AbortSignal | undefined;
    try {
      await withTimeout(
        (signal) => {
          deadline = signal;
          return params.promise;
        },
        { timeoutMs: ACP_TURN_TIMEOUT_CLEANUP_GRACE_MS, label: `ACP turn ${params.label} cleanup` },
      );
      return true;
    } catch (error) {
      if (!deadline?.aborted || error !== deadline.reason) {
        logVerbose(
          `acp-manager: timed-out turn ${params.label} cleanup failed for ${params.sessionKey}: ${String(error)}`,
        );
        return true;
      }
      void params.promise.catch((lateError: unknown) => {
        logVerbose(
          `acp-manager: detached timed-out turn ${params.label} cleanup failed for ${params.sessionKey}: ${String(lateError)}`,
        );
      });
      logVerbose(
        `acp-manager: timed-out turn ${params.label} cleanup exceeded ${ACP_TURN_TIMEOUT_CLEANUP_GRACE_MS}ms for ${params.sessionKey}`,
      );
      return false;
    }
  }

  /**
   * Cancel and send: a new prompt to a session whose turn is running cancels
   * that turn, and the new prompt runs as the next turn, in the same harness
   * session, so the harness keeps its context. Whoever sends it (the operator
   * typing in the chat, a teammate or a manager) gets it the same way, and so
   * does every harness, since every one runs its turns here (operator,
   * 2026-11-13: "the teammate questions from the manager and all of ours
   * should just cancel and send then ... automatically ... this should apply
   * to all harnesses").
   *
   * The turn's abort is the cancel: the backend sends its harness the cancel
   * itself when the turn's signal aborts (acpx's runTurn), within that turn,
   * so no second cancel can land on the next prompt. The cancelled turn ends
   * as a cancelled turn, and the new prompt waits for it on the session's
   * actor queue, as any next turn does; a harness that ignores the cancel has
   * its processes ended by the backend (acpx: `turn-processes.ts`), or the
   * turn is let go. A steer is not a new prompt; a caller already
   * aborted cancels nothing; and a one-shot session's running task is left to
   * finish, since a one-shot session does not resume, so a cancel would lose
   * its context rather than keep it.
   *
   * A prompt that arrives before the running turn has taken the session finds
   * no turn to cancel and waits for it, and a third prompt that arrives while
   * the second waits runs after the second. One that can join a turn
   * (`AcpRunTurnInput.joinRunningTurn`) is offered to that turn once it takes
   * messages, in the same order.
   *
   * The cut turn records who sent the prompt that cut it (`sentBy`), and its
   * settled hook reports it, so its end can tell the manager that gave it its
   * task who cut it (`commands/agent.ts`). Only the first cut counts: a turn
   * already aborted is not cut again.
   */
  private cancelTurnForNewPrompt(cfg: PlayerOneConfig, sessionKey: string, sentBy?: string, queuedAt?: number): void {
    const activeTurn = this.activeTurnBySession.get(normalizeActorKey(sessionKey));
    if (!activeTurn || activeTurn.abortController.signal.aborted) {
      return;
    }
    // A queued message never cuts a turn newer than itself: the operator's or a steer's turn that started while it
    // waited is not the turn it was sent to cut (24 Nov 2026, Frank: queued teammate messages cut his own message's
    // turn seconds after it started). It waits for that turn on the actor queue instead.
    if (queuedAt !== undefined && activeTurn.startedAt > queuedAt) {
      log.info(`evt=acp-queued-prompt-waits session=${sessionKey} reason=newer-turn`);
      return;
    }
    const resolution = this.resolveSession({ cfg, sessionKey });
    if (resolution.kind === "ready" && resolution.meta.mode === "oneshot") {
      return;
    }
    logVerbose(`acp-manager: a new prompt cancels the running turn: session=${sessionKey}`);
    if (activeTurn.cancelState) {
      activeTurn.cancelState.cancelled = true;
      if (sentBy) {
        activeTurn.cancelState.supersededBy = sentBy;
      }
    }
    activeTurn.abortController.abort(makeAbortReason("superseded"));
  }

  /**
   * Adds a message to the session's running turn without cutting it, where its harness offers steering
   * (`AcpRuntime.steer`, `harness-client/steering.ts`), and has the turn write `row` for it in place
   * (`AcpRunTurnInput.onSteered`). Anything but `injected` took nothing: the caller sends the message its usual way.
   * It follows the messages that were waiting for the turn to take them; `waitedForTurn` is one of those.
   */
  async steerTurn(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    text: string;
    row: Record<string, unknown>;
    doNotCutToolCalls?: boolean;
    waitedForTurn?: boolean;
    /** Asked just before the message goes: true when it was taken back meanwhile. */
    withdrawn?: () => boolean;
  }): Promise<AcpSteerOutcome> {
    const sessionKey = canonicalizeAcpSessionKey({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
    });
    const activeTurn = sessionKey ? this.activeTurnBySession.get(normalizeActorKey(sessionKey)) : undefined;
    if (!sessionKey || !activeTurn || activeTurn.abortController.signal.aborted) {
      return "no-turn";
    }
    if (!activeTurn.runtime.steer) {
      return "unsupported";
    }
    if (!params.waitedForTurn) {
      const actorKey = normalizeActorKey(sessionKey);
      const itsPlace = await this.turnMessages.afterWaiting(actorKey);
      // The caller judged the message against this turn: it never goes into another that started meanwhile.
      const sameTurn = this.activeTurnBySession.get(actorKey) === activeTurn;
      if (!itsPlace || !sameTurn || activeTurn.abortController.signal.aborted || params.withdrawn?.()) {
        return "no-turn";
      }
    }
    const outcome = await activeTurn.runtime.steer({
      handle: activeTurn.handle,
      text: params.text,
      ...(params.doNotCutToolCalls ? { doNotCutToolCalls: true } : {}),
      ...(params.withdrawn ? { withdrawn: params.withdrawn } : {}),
    });
    log.info(`evt=acp-steer session=${sessionKey} outcome=${outcome}`);
    if (outcome === "injected") {
      try {
        await activeTurn.onSteered?.(params.row);
      } catch (error) {
        // The harness has the message: a row that cannot be written costs the chat its line, never the delivery.
        log.warn(
          `evt=acp-steer-row-failed session=${sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
        );
      }
    }
    return outcome;
  }

  async cancelSession(params: { cfg: PlayerOneConfig; sessionKey: string; reason?: string }): Promise<void> {
    const sessionKey = canonicalizeAcpSessionKey(params);
    if (!sessionKey) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "ACP session key is required.");
    }
    await this.evictIdleRuntimeHandles({ cfg: params.cfg });
    const actorKey = normalizeActorKey(sessionKey);
    const activeTurn = this.activeTurnBySession.get(actorKey);
    if (activeTurn) {
      if (activeTurn.cancelState) {
        activeTurn.cancelState.cancelled = true;
      }
      activeTurn.abortController.abort();
      if (!activeTurn.cancelPromise) {
        activeTurn.cancelPromise = activeTurn.runtime.cancel({
          handle: activeTurn.handle,
          reason: params.reason,
        });
      }
      await withAcpRuntimeErrorBoundary({
        run: async () => await activeTurn.cancelPromise!,
        fallbackCode: "ACP_TURN_FAILED",
        fallbackMessage: "ACP cancel failed before completion.",
      });
      return;
    }

    await this.withSessionActor(sessionKey, async () => {
      const resolution = this.resolveSession({
        cfg: params.cfg,
        sessionKey,
      });
      // Stopping must still cancel a cached runtime even when the stored target
      // is invalid or bound to native execution, without spawning a new runtime.
      const cached = resolution.kind === "ready" ? null : this.runtimeCache.peek(actorKey);
      const { runtime, handle } = cached
        ? { runtime: cached.runtime, handle: cached.handle }
        : await this.ensureRuntimeHandle({
            cfg: params.cfg,
            sessionKey,
            meta: requireReadySessionMeta(resolution),
            entry: resolution.kind === "ready" ? resolution.entry : undefined,
          });
      try {
        await withAcpRuntimeErrorBoundary({
          run: async () =>
            await runtime.cancel({
              handle,
              reason: params.reason,
            }),
          fallbackCode: "ACP_TURN_FAILED",
          fallbackMessage: "ACP cancel failed before completion.",
        });
        if (resolution.kind === "ready") {
          await this.setSessionState({
            cfg: params.cfg,
            sessionKey,
            state: "idle",
            clearLastError: true,
            endWait: true,
          });
        }
      } catch (error) {
        const acpError = toAcpRuntimeError({
          error,
          fallbackCode: "ACP_TURN_FAILED",
          fallbackMessage: "ACP cancel failed before completion.",
        });
        if (resolution.kind === "ready") {
          await this.setSessionState({
            cfg: params.cfg,
            sessionKey,
            state: "error",
            lastError: acpError.message,
          });
        }
        throw acpError;
      }
    });
  }

  async closeSession(input: AcpCloseSessionInput): Promise<AcpCloseSessionResult> {
    const sessionKey = canonicalizeAcpSessionKey({
      cfg: input.cfg,
      sessionKey: input.sessionKey,
    });
    if (!sessionKey) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "ACP session key is required.");
    }
    await this.evictIdleRuntimeHandles({ cfg: input.cfg });
    return await this.withSessionActor(sessionKey, async () => {
      const resolution = this.resolveSession({
        cfg: input.cfg,
        sessionKey,
      });
      const resolutionError = resolveAcpSessionResolutionError(resolution);
      // Stopping must still tear down a cached runtime and release its keys
      // even when the stored target is invalid or bound to native execution.
      const cached = resolutionError ? this.runtimeCache.peek(normalizeActorKey(sessionKey)) : null;
      if (resolutionError && !cached) {
        this.releaseKeyFiles(sessionKey, "closed");
        this.endHarnessEndpointKey(sessionKey);
        if (input.requireAcpSession ?? true) {
          throw resolutionError;
        }
        return {
          runtimeClosed: false,
          metaCleared: false,
        };
      }
      // The session ends here, whether or not its runtime closes cleanly: its key files go first.
      this.releaseKeyFiles(sessionKey, "closed");

      let runtimeClosed = false;
      let runtimeNotice: string | undefined;
      try {
        const { runtime, handle } = cached
          ? { runtime: cached.runtime, handle: cached.handle }
          : await this.resolveRuntimeHandleForClose({
              cfg: input.cfg,
              sessionKey,
              meta: requireReadySessionMeta(resolution),
            });
        await withAcpRuntimeErrorBoundary({
          run: async () =>
            await runtime.close({
              handle,
              reason: input.reason,
            }),
          fallbackCode: "ACP_TURN_FAILED",
          fallbackMessage: "ACP close failed before completion.",
        });
        runtimeClosed = true;
        this.clearCachedRuntimeState(sessionKey);
      } catch (error) {
        const acpError = toAcpRuntimeError({
          error,
          fallbackCode: "ACP_TURN_FAILED",
          fallbackMessage: "ACP close failed before completion.",
        });
        if (
          input.allowBackendUnavailable &&
          (acpError.code === "ACP_BACKEND_MISSING" || acpError.code === "ACP_BACKEND_UNAVAILABLE")
        ) {
          // Treat unavailable backends as terminal for this cached handle so it
          // cannot continue counting against maxConcurrentSessions.
          this.clearCachedRuntimeState(sessionKey);
          runtimeNotice = acpError.message;
        } else {
          this.endHarnessEndpointKey(sessionKey);
          throw acpError;
        }
      }
      // Its endpoint key goes once the runtime is closed, since closing it may start the harness's process once more.
      // A session used again later makes a new one: it started routed, and stays so.
      this.endHarnessEndpointKey(sessionKey);
      await releaseHarnessSeat({ sessionKey, why: input.reason || "closed" });

      if (resolutionError) {
        if (input.requireAcpSession ?? true) {
          throw resolutionError;
        }
        return {
          runtimeClosed,
          runtimeNotice,
          metaCleared: false,
        };
      }

      let metaCleared = false;
      if (input.clearMeta) {
        await this.writeSessionMeta({
          cfg: input.cfg,
          sessionKey,
          mutate: (_current, entry) => {
            if (!entry) {
              return null;
            }
            return null;
          },
          failOnError: true,
        });
        metaCleared = true;
      }

      return {
        runtimeClosed,
        runtimeNotice,
        metaCleared,
      };
    });
  }

  private async writeSeatWaitRowStatus(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    status: "waiting";
    statusLine: string;
  }): Promise<void> {
    try {
      const { storePath } = resolveSessionStorePathForAcp({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
      });
      await SessionStore.mutate(storePath, params.sessionKey, (current) => {
        if (!current) {
          return undefined;
        }
        return { ...current, status: params.status, statusLine: params.statusLine };
      });
    } catch {
      // Best-effort status reflection for the session list; never blocks seat claiming.
    }
  }

  private async clearSeatWaitRowStatus(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    previousStatusLine?: string;
    nextStatus?: "running";
  }): Promise<void> {
    try {
      const { storePath } = resolveSessionStorePathForAcp({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
      });
      await SessionStore.mutate(storePath, params.sessionKey, (current) => {
        if (!current) {
          return undefined;
        }
        const clearLine = params.previousStatusLine !== undefined && current.statusLine === params.previousStatusLine;
        const nextStatus = params.nextStatus ?? (current.status === "waiting" ? undefined : current.status);
        if (!clearLine && nextStatus === current.status) {
          return undefined;
        }
        const next = { ...current };
        if (clearLine) {
          delete next.statusLine;
        }
        if (nextStatus === undefined) {
          delete next.status;
        } else {
          next.status = nextStatus;
        }
        return next;
      });
    } catch {
      // Best-effort status cleanup.
    }
  }

  /**
   * The session's backend. For a turn or a start (`wait`), during a boot it
   * is waited for while plugin services start and acpx probes its binary
   * (`runtime/backend-startup.ts`), so a harness turn the restart cut short is
   * resumed rather than failed; a stop of the turn ends the wait. A status,
   * cancel or close never waits.
   */
  private async requireBackend(
    id: string | undefined,
    sessionKey: string,
    wait?: { signal?: AbortSignal },
  ): Promise<AcpRuntimeBackend> {
    if (!wait) {
      return this.deps.requireRuntimeBackend(id);
    }
    return await requireAcpBackendWhenReady({
      require: () => this.deps.requireRuntimeBackend(id),
      signal: wait.signal,
      onSettled: (outcome, waitedMs) => {
        const line = `evt=acp-backend-startup-wait outcome=${outcome} waitedMs=${waitedMs} session=${sessionKey}`;
        if (outcome === "ready") {
          log.info(line);
        } else {
          log.warn(line);
        }
      },
    });
  }

  /**
   * Resolves the runtime and handle for closing an existing session without calling `ensureSession` (avoiding
   * spawning a new remote process stream just to close an uncached or already-ended session).
   */
  private async resolveRuntimeHandleForClose(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    meta: SessionAcpMeta;
  }): Promise<{ runtime: AcpRuntime; handle: AcpRuntimeHandle }> {
    const cached = this.getCachedRuntimeState(params.sessionKey);
    if (cached) {
      return { runtime: cached.runtime, handle: cached.handle };
    }
    const configuredBackend = (params.meta.backend || params.cfg.acp?.backend || "").trim();
    const backend = await this.requireBackend(configuredBackend || undefined, params.sessionKey);
    const runtimeOptions = resolveRuntimeOptionsFromMeta(params.meta);
    const cwd = runtimeOptions.cwd ?? normalizeText(params.meta.cwd);
    const ids = resolveRuntimeHandleIdentifiersFromIdentity(resolveSessionIdentityFromMeta(params.meta));
    return {
      runtime: backend.runtime,
      handle: {
        sessionKey: params.sessionKey,
        backend: params.meta.backend || backend.id,
        runtimeSessionName: params.meta.runtimeSessionName,
        ...(cwd ? { cwd } : {}),
        ...(ids.backendSessionId ? { backendSessionId: ids.backendSessionId } : {}),
        ...(ids.agentSessionId ? { agentSessionId: ids.agentSessionId } : {}),
      },
    };
  }

  private async ensureRuntimeHandle(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    meta: SessionAcpMeta;
    entry?: SessionEntry;
    /** A turn's: at boot, wait for the backend (`requireBackend`). */
    backendWait?: { signal?: AbortSignal };
  }): Promise<{
    runtime: AcpRuntime;
    handle: AcpRuntimeHandle;
    meta: SessionAcpMeta;
    /** It opened again on the stored harness session, which holds the conversation so far. */
    resumed: boolean;
  }> {
    const agent = params.meta.agent?.trim() || resolveAcpAgentFromSessionKey(params.sessionKey, "main");
    const mode = params.meta.mode;
    const runtimeOptions = resolveRuntimeOptionsFromMeta(params.meta);
    const cwd = runtimeOptions.cwd ?? normalizeText(params.meta.cwd);
    const configuredBackend = (params.meta.backend || params.cfg.acp?.backend || "").trim();
    const cached = this.getCachedRuntimeState(params.sessionKey);
    if (cached) {
      const backendMatches = !configuredBackend || cached.backend === configuredBackend;
      const agentMatches = cached.agent === agent;
      const modeMatches = cached.mode === mode;
      const cwdMatches = (cached.cwd ?? "") === (cwd ?? "");
      const configMatches = backendMatches && agentMatches && modeMatches && cwdMatches;
      if (
        configMatches &&
        (await this.isCachedRuntimeHandleReusable({
          sessionKey: params.sessionKey,
          runtime: cached.runtime,
          handle: cached.handle,
        }))
      ) {
        const consentTarget = this.resolveOrdinarySidekickConsentTarget({
          sessionKey: params.sessionKey,
          handle: cached.handle,
          entry: params.entry,
          cfg: params.cfg,
        });
        if (
          consentTarget &&
          !hasOrdinaryHarnessComputerConsent({
            agentId: consentTarget.agentId,
            nodeId: consentTarget.nodeId,
          })
        ) {
          this.clearCachedRuntimeState(params.sessionKey);
          this.endHarnessSessionCredentials(cached.handle.sessionKey, "ordinary-computer-consent-revoked");
          await cached.runtime
            .close({ handle: cached.handle, reason: "ordinary-computer-consent-revoked" })
            .catch((error) => {
              logVerbose(`acp-manager: close after consent revoke failed for ${params.sessionKey}: ${String(error)}`);
            });
          this.endHarnessEndpointKey(cached.handle.sessionKey);
          const harnessName = harnessDefinitionOf(consentTarget.harness)?.displayName ?? consentTarget.harness;
          log.warn(
            `evt=ordinary-computer-consent-missing session=${params.sessionKey} agent=${consentTarget.agentId} computer=${consentTarget.computerName}`,
          );
          // The chat gets general words; the log line above has the computer's name.
          throw new AcpRuntimeError(
            "ACP_SESSION_INIT_FAILED",
            `${harnessName} has no folder sandbox on this chat's computer, so ${consentTarget.agentId} runs there without a sandbox and can change anything on it. Operator approval for ${consentTarget.agentId} on that computer is missing or was revoked. Ask another agent in one of your chats to start ${consentTarget.agentId} on ${harnessName}, and approve the access card there once.`,
          );
        }
        return {
          runtime: cached.runtime,
          handle: cached.handle,
          meta: params.meta,
          resumed: cached.resumed === true,
        };
      }
      this.clearCachedRuntimeState(params.sessionKey);
      if (!configMatches) {
        await cached.runtime.close({ handle: cached.handle, reason: "runtime-handle-replaced" }).catch((error) => {
          logVerbose(`acp-manager: displaced runtime close failed for ${params.sessionKey}: ${String(error)}`);
        });
      }
    }

    this.enforceConcurrentSessionLimit({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
    });

    const backend = await this.requireBackend(configuredBackend || undefined, params.sessionKey, params.backendWait);
    const runtime = backend.runtime;
    this.connectPlayerOneMcp({ cfg: params.cfg, sessionKey: params.sessionKey, agent, runtime });
    // Its runtime opens again on the stored session: its own sign-in is checked again, against the account it started on.
    const startedAs = startedAsOf(params.sessionKey, params.entry);
    await this.routeHarnessEndpoint({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      agent,
      runtime,
      entry: params.entry,
      resuming: true,
      ...(startedAs ? { startedAs } : {}),
      ...(runtimeOptions.model ? { pinnedModel: runtimeOptions.model } : {}),
    });
    const previousMeta = params.meta;
    const previousIdentity = resolveSessionIdentityFromMeta(previousMeta);
    const persistedResumeSessionId =
      mode === "persistent" ? resolveRuntimeResumeSessionId(previousIdentity) : undefined;
    const start = await this.harnessSessionStart({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      cwd,
      entry: params.entry,
    });
    const delivered = runtime.deliversSystemPrompt?.({ agent }) === true;
    const ensureSession = async (resumeSessionId?: string) =>
      await withAcpRuntimeErrorBoundary({
        run: async () =>
          await runtime.ensureSession({
            sessionKey: params.sessionKey,
            agent,
            mode,
            ...(resumeSessionId ? { resumeSessionId } : {}),
            ...(params.backendWait ? { waitForComputer: params.backendWait } : {}),
            ...harnessEnsureInputs({ start, cwd, delivered }),
          }),
        fallbackCode: "ACP_SESSION_INIT_FAILED",
        fallbackMessage: "Could not initialize ACP session runtime.",
      });
    let ensured: AcpRuntimeHandle;
    if (persistedResumeSessionId) {
      try {
        ensured = await ensureSession(persistedResumeSessionId);
      } catch (error) {
        const acpError = toAcpRuntimeError({
          error,
          fallbackCode: "ACP_SESSION_INIT_FAILED",
          fallbackMessage: "Could not initialize ACP session runtime.",
        });
        if (
          acpError.code !== "ACP_SESSION_INIT_FAILED" ||
          isGatewayDrainingError(acpError) ||
          isGatewayDrainingError(acpError.cause)
        ) {
          throw acpError;
        }
        // Its own session or none: never a fresh one in its place, which would write a new id over the stored one
        // and lose the conversation (25 Nov 2026, a restart's resume met the harness's computer not connected). The
        // turn fails, held, and the stored id stays for the next message (`acp/runtime/resume-held.ts`).
        log.warn(
          `evt=acp-resume-held session=${params.sessionKey} error=${JSON.stringify(acpError.message.slice(0, 300))}`,
        );
        throw resumeHeldError(acpError);
      }
    } else {
      ensured = await ensureSession();
    }

    const resumed = persistedResumeSessionId !== undefined;
    const now = Date.now();
    const effectiveCwd = normalizeText(ensured.cwd) ?? cwd ?? start.cwd;
    const nextRuntimeOptions = normalizeRuntimeOptions({
      ...runtimeOptions,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
    });
    const nextIdentity =
      mergeSessionIdentity({
        current: previousIdentity,
        incoming: createIdentityFromEnsure({
          handle: ensured,
          now,
        }),
        now,
      }) ?? previousIdentity;
    const nextHandleIdentifiers = resolveRuntimeHandleIdentifiersFromIdentity(nextIdentity);
    const nextHandle: AcpRuntimeHandle = {
      ...ensured,
      ...(nextHandleIdentifiers.backendSessionId ? { backendSessionId: nextHandleIdentifiers.backendSessionId } : {}),
      ...(nextHandleIdentifiers.agentSessionId ? { agentSessionId: nextHandleIdentifiers.agentSessionId } : {}),
    };
    const nextMeta: SessionAcpMeta = {
      backend: ensured.backend || backend.id,
      agent,
      runtimeSessionName: ensured.runtimeSessionName,
      ...(nextIdentity ? { identity: nextIdentity } : {}),
      mode: params.meta.mode,
      ...(Object.keys(nextRuntimeOptions).length > 0 ? { runtimeOptions: nextRuntimeOptions } : {}),
      ...(previousMeta.modelPinned && nextRuntimeOptions.model ? { modelPinned: true as const } : {}),
      ...(previousMeta.effortFromAgentDefault ? { effortFromAgentDefault: true as const } : {}),
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      state: previousMeta.state,
      lastActivityAt: now,
      ...(previousMeta.lastError ? { lastError: previousMeta.lastError } : {}),
      ...(start.handOver
        ? handOverOnOpen({
            start,
            delivered,
            resumed,
            previous: previousMeta,
          })
        : operatorPromptOnEnsure({ previous: previousMeta })),
    };
    const shouldPersistMeta =
      previousMeta.operatorPromptPending !== nextMeta.operatorPromptPending ||
      previousMeta.handOverPending !== nextMeta.handOverPending ||
      previousMeta.handOverHash !== nextMeta.handOverHash ||
      previousMeta.backend !== nextMeta.backend ||
      previousMeta.runtimeSessionName !== nextMeta.runtimeSessionName ||
      !identityEquals(previousIdentity, nextIdentity) ||
      previousMeta.agent !== nextMeta.agent ||
      previousMeta.cwd !== nextMeta.cwd ||
      !runtimeOptionsEqual(previousMeta.runtimeOptions, nextMeta.runtimeOptions) ||
      hasLegacyAcpIdentityProjection(previousMeta);
    if (shouldPersistMeta) {
      await this.writeSessionMeta({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        mutate: (current, entry) => {
          if (!entry) {
            return null;
          }
          // The wait is the row's own, as it holds it now (`acp/harness-wait.ts`).
          const held = current ?? entry.acp;
          return { ...nextMeta, ...carryHarnessWait(held), ...carryModelAccount(held) };
        },
      });
    }
    this.setCachedRuntimeState(params.sessionKey, {
      runtime,
      handle: nextHandle,
      backend: ensured.backend || backend.id,
      agent,
      mode,
      cwd: effectiveCwd,
      appliedControlSignature: undefined,
      resumed,
    });
    if (start.handOver && delivered && !resumed) {
      this.logHarnessHandOver({
        sessionKey: params.sessionKey,
        via: "systemPrompt",
        handOver: start.handOver,
      });
    }
    return {
      runtime,
      handle: nextHandle,
      meta: nextMeta,
      resumed,
    };
  }

  private async isCachedRuntimeHandleReusable(params: {
    sessionKey: string;
    runtime: AcpRuntime;
    handle: AcpRuntimeHandle;
  }): Promise<boolean> {
    if (!params.runtime.getStatus) {
      return true;
    }
    try {
      const status = await params.runtime.getStatus({
        handle: params.handle,
      });
      if (this.isRuntimeStatusUnavailable(status)) {
        this.clearCachedRuntimeState(params.sessionKey);
        logVerbose(
          `acp-manager: evicting cached runtime handle for ${params.sessionKey} after unhealthy status probe: ${status.summary ?? "status unavailable"}`,
        );
        return false;
      }
      return true;
    } catch (error) {
      this.clearCachedRuntimeState(params.sessionKey);
      logVerbose(
        `acp-manager: evicting cached runtime handle for ${params.sessionKey} after status probe failed: ${String(error)}`,
      );
      return false;
    }
  }

  private isRuntimeStatusUnavailable(status: AcpRuntimeStatus | undefined): boolean {
    // Only a MISSING session record makes a cached handle unusable. A "dead"
    // status merely means the detached queue owner is gone -- the steady state
    // under runtime isolation, where systemd tears down each invocation's
    // transport-session cgroup (SIGTERM to the owner ~10s after it ends).
    // `prompt` transparently revives a dead-but-recorded session in-process,
    // so evicting on "dead" only forced a full re-ensure/replace cycle per
    // turn (new session records, one wasted owner+adapter spin, sudo
    // provisioning churn) and destroyed session identity/resume state.
    if (!status) {
      return false;
    }
    const detailsStatus = typeof status.details?.status === "string" ? status.details.status.trim().toLowerCase() : "";
    if (detailsStatus === "no-session") {
      return true;
    }
    const summaryMatch = status.summary?.match(/\bstatus=([^\s]+)/i);
    const summaryStatus = summaryMatch?.[1]?.trim().toLowerCase() ?? "";
    return summaryStatus === "no-session";
  }

  private async persistRuntimeOptions(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    options: AcpSessionRuntimeOptions;
    clearEffortDefault?: boolean;
    modelPin?: AcpSessionModelPin;
    pinModel?: boolean;
    /** Kept when it is for the model written here. */
    modelAccount?: SessionAcpMeta["modelAccount"];
  }): Promise<void> {
    const normalized = normalizeRuntimeOptions(params.options);
    const hasOptions = Object.keys(normalized).length > 0;
    await this.writeSessionMeta({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      ...(params.modelPin ? { modelPin: params.modelPin } : {}),
      mutate: (current, entry) => {
        if (!entry) {
          return null;
        }
        const base = current ?? entry.acp;
        if (!base) {
          return null;
        }
        return {
          backend: base.backend,
          agent: base.agent,
          runtimeSessionName: base.runtimeSessionName,
          ...(base.identity ? { identity: base.identity } : {}),
          mode: base.mode,
          runtimeOptions: hasOptions ? normalized : undefined,
          ...(normalized.model && (params.modelPin || params.pinModel || base.modelPinned)
            ? { modelPinned: true as const }
            : {}),
          ...(!params.clearEffortDefault &&
          base.effortFromAgentDefault &&
          normalized.backendExtras?.[HARNESS_EFFORT_CATEGORY]
            ? { effortFromAgentDefault: true as const }
            : {}),
          // A model picked anew, the same one too, has its account's namer decided again, unless the caller holds it.
          ...carryModelAccount({ runtimeOptions: normalized, modelAccount: params.modelAccount }),
          ...(!params.modelPin && !params.pinModel && normalized.model === base.runtimeOptions?.model
            ? carryModelAccount(base)
            : {}),
          cwd: normalized.cwd,
          state: base.state,
          lastActivityAt: Date.now(),
          ...(base.lastError ? { lastError: base.lastError } : {}),
          ...(base.currentModel ? { currentModel: base.currentModel } : {}),
          ...carryHarnessWait(base),
          ...carryOperatorPromptPending(base),
          ...carryHandOver(base),
        };
      },
      failOnError: true,
    });

    const cached = this.getCachedRuntimeState(params.sessionKey);
    if (!cached) {
      return;
    }
    if ((cached.cwd ?? "") !== (normalized.cwd ?? "")) {
      this.clearCachedRuntimeState(params.sessionKey);
      await cached.runtime
        .close({ handle: cached.handle, reason: "runtime-options-cwd-changed" })
        .catch((error: unknown) => {
          logVerbose(`acp-manager: runtime close after cwd change failed for ${params.sessionKey}: ${String(error)}`);
        });
      return;
    }
    // Persisting options does not guarantee this process pushed all controls to the runtime.
    // Force the next turn to reconcile runtime controls from persisted metadata.
    cached.appliedControlSignature = undefined;
  }

  private enforceConcurrentSessionLimit(params: { cfg: PlayerOneConfig; sessionKey: string }): void {
    const configuredLimit = params.cfg.acp?.maxConcurrentSessions;
    if (typeof configuredLimit !== "number" || !Number.isFinite(configuredLimit)) {
      return;
    }
    const limit = Math.max(1, Math.floor(configuredLimit));
    const actorKey = normalizeActorKey(params.sessionKey);
    if (this.runtimeCache.has(actorKey)) {
      return;
    }
    const activeCount = this.runtimeCache.size();
    if (activeCount >= limit) {
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        `ACP max concurrent sessions reached (${activeCount}/${limit}).`,
      );
    }
  }

  private recordTurnCompletion(params: { startedAt: number; errorCode?: AcpRuntimeError["code"] }) {
    const durationMs = Math.max(0, Date.now() - params.startedAt);
    this.turnLatencyStats.totalMs += durationMs;
    this.turnLatencyStats.maxMs = Math.max(this.turnLatencyStats.maxMs, durationMs);
    if (params.errorCode) {
      this.turnLatencyStats.failed += 1;
      this.recordErrorCode(params.errorCode);
      return;
    }
    this.turnLatencyStats.completed += 1;
  }

  private recordErrorCode(code: string): void {
    const normalized = normalizeAcpErrorCode(code);
    this.errorCountsByCode.set(normalized, (this.errorCountsByCode.get(normalized) ?? 0) + 1);
  }

  private async evictIdleRuntimeHandles(params: { cfg: PlayerOneConfig }): Promise<void> {
    const idleTtlMs = resolveRuntimeIdleTtlMs(params.cfg);
    if (idleTtlMs <= 0 || this.runtimeCache.size() === 0) {
      return;
    }
    const now = Date.now();
    const candidates = this.runtimeCache.collectIdleCandidates({
      maxIdleMs: idleTtlMs,
      now,
    });
    if (candidates.length === 0) {
      return;
    }

    for (const candidate of candidates) {
      await this.actorQueue.run(candidate.actorKey, async () => {
        if (this.activeTurnBySession.has(candidate.actorKey)) {
          return;
        }
        const lastTouchedAt = this.runtimeCache.getLastTouchedAt(candidate.actorKey);
        if (lastTouchedAt == null || now - lastTouchedAt < idleTtlMs) {
          return;
        }
        const cached = this.runtimeCache.peek(candidate.actorKey);
        if (!cached) {
          return;
        }
        this.runtimeCache.clear(candidate.actorKey);
        this.endHarnessSessionCredentials(cached.handle.sessionKey, "idle-evicted");
        this.evictedRuntimeCount += 1;
        this.lastEvictedAt = Date.now();
        try {
          await cached.runtime.close({
            handle: cached.handle,
            reason: "idle-evicted",
          });
        } catch (error) {
          logVerbose(
            `acp-manager: idle eviction close failed for ${candidate.state.handle.sessionKey}: ${String(error)}`,
          );
        } finally {
          // After the close, which may start the harness once more.
          this.endHarnessEndpointKey(cached.handle.sessionKey);
        }
      });
    }
  }

  private async resolveRuntimeCapabilities(params: {
    runtime: AcpRuntime;
    handle: AcpRuntimeHandle;
  }): Promise<AcpRuntimeCapabilities> {
    return await resolveManagerRuntimeCapabilities(params);
  }

  private async applyRuntimeControls(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    runtime: AcpRuntime;
    handle: AcpRuntimeHandle;
    meta: SessionAcpMeta;
  }): Promise<{ modelNotice?: string; currentModel?: string }> {
    return await applyManagerRuntimeControls({
      ...params,
      getCachedRuntimeState: (sessionKey) => this.getCachedRuntimeState(sessionKey),
      offeredEfforts: async () =>
        await (
          await loadHarnessEffortsRuntime()
        ).harnessTurnEffortLevels({
          cfg: params.cfg,
          sessionKey: params.sessionKey,
          meta: params.meta,
        }),
    });
  }

  /**
   * Records the model the agent reports as current on the session's row
   * (`acp.currentModel`, old tracker #852), so what a spawn's note said can be
   * checked afterwards. Best effort, like the other metadata writes.
   */
  private async recordCurrentModel(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    currentModel: string;
  }): Promise<void> {
    await this.writeSessionMeta({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      mutate: (current, entry) => {
        const base = current ?? entry?.acp;
        if (!entry || !base) {
          return null;
        }
        return { ...base, currentModel: params.currentModel };
      },
    });
  }

  private async setSessionState(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    state: SessionAcpMeta["state"];
    lastError?: string;
    clearLastError?: boolean;
    /** The host rules' pending value after this write; left as it is when omitted. */
    operatorPromptPending?: boolean;
    /** A cancel: whoever stopped the session does not want it sent on at the reset it waited for. */
    endWait?: boolean;
    /** The hash of a hand-over this turn delivered: it is no longer pending. */
    handOverDelivered?: string;
    /** For a turn starting: whether it is a person's own chat (`SessionAcpMeta.ownChatTurn`); carried otherwise. */
    ownChatTurn?: boolean;
  }): Promise<void> {
    await this.writeSessionMeta({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      mutate: (current, entry) => {
        if (!entry) {
          return null;
        }
        const base = current ?? entry.acp;
        if (!base) {
          return null;
        }
        // Rebuilt field by field. A `waiting` record (`acp/harness-wait.ts`) is
        // carried through the `idle` or `error` its cut turn ends in, and
        // dropped when a turn starts, which ends the wait.
        const next: SessionAcpMeta = {
          backend: base.backend,
          agent: base.agent,
          runtimeSessionName: base.runtimeSessionName,
          ...(base.identity ? { identity: base.identity } : {}),
          mode: base.mode,
          ...(base.runtimeOptions ? { runtimeOptions: base.runtimeOptions } : {}),
          ...(base.modelPinned && base.runtimeOptions?.model ? { modelPinned: true as const } : {}),
          ...(base.effortFromAgentDefault ? { effortFromAgentDefault: true as const } : {}),
          ...carryModelAccount(base),
          ...(base.cwd ? { cwd: base.cwd } : {}),
          state: params.state,
          lastActivityAt: Date.now(),
          ...(base.lastError ? { lastError: base.lastError } : {}),
          ...(base.currentModel ? { currentModel: base.currentModel } : {}),
          ...(params.state === "running" || params.endWait ? {} : carryHarnessWait(base)),
          ...operatorPromptPendingField(params.operatorPromptPending ?? base.operatorPromptPending),
          ...(params.handOverDelivered ? { handOverHash: params.handOverDelivered } : carryHandOver(base)),
          ...((params.ownChatTurn ?? base.ownChatTurn === true) ? { ownChatTurn: true as const } : {}),
        };
        if (params.lastError?.trim()) {
          next.lastError = params.lastError.trim();
        } else if (params.clearLastError) {
          delete next.lastError;
        }
        return next;
      },
    });
  }

  private async reconcileRuntimeSessionIdentifiers(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    runtime: AcpRuntime;
    handle: AcpRuntimeHandle;
    meta: SessionAcpMeta;
    runtimeStatus?: AcpRuntimeStatus;
    failOnStatusError: boolean;
  }): Promise<{
    handle: AcpRuntimeHandle;
    meta: SessionAcpMeta;
    runtimeStatus?: AcpRuntimeStatus;
  }> {
    return await reconcileManagerRuntimeSessionIdentifiers({
      ...params,
      setCachedHandle: (sessionKey, handle) => {
        const cached = this.getCachedRuntimeState(sessionKey);
        if (cached) {
          cached.handle = handle;
        }
      },
      writeSessionMeta: async (writeParams) => await this.writeSessionMeta(writeParams),
    });
  }

  private async writeSessionMeta(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    mutate: (current: SessionAcpMeta | undefined, entry: SessionEntry | undefined) => SessionAcpMeta | null | undefined;
    expectNoSession?: true;
    modelPin?: AcpSessionModelPin;
    sessionTarget?: SessionTarget;
    harnessChosenBy?: HarnessChosenBy;
    pickedPool?: PickedSessionPool;
    expectedSessionId?: string;
    failOnError?: boolean;
  }): Promise<SessionEntry | null> {
    try {
      return await this.deps.upsertSessionMeta({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        mutate: params.mutate,
        ...(params.expectNoSession ? { expectNoSession: true as const } : {}),
        ...(params.modelPin ? { modelPin: params.modelPin } : {}),
        ...(params.sessionTarget ? { sessionTarget: params.sessionTarget } : {}),
        ...(params.harnessChosenBy ? { harnessChosenBy: params.harnessChosenBy } : {}),
        ...(params.pickedPool ? { pickedPool: params.pickedPool } : {}),
        ...(params.expectedSessionId ? { expectedSessionId: params.expectedSessionId } : {}),
      });
    } catch (error) {
      if (params.failOnError) {
        throw error;
      }
      logVerbose(`acp-manager: failed persisting ACP metadata for ${params.sessionKey}: ${String(error)}`);
      return null;
    }
  }

  private async withSessionActor<T>(
    sessionKey: string,
    op: () => Promise<T>,
    signal?: AbortSignal,
    withdrawSignal?: AbortSignal,
  ): Promise<T> {
    const actorKey = normalizeActorKey(sessionKey);
    this.throwIfAborted(signal);
    if (withdrawSignal?.aborted) {
      throw new CommandLaneWithdrawnError(`session:${sessionKey}`);
    }

    let actorStarted = false;
    let withdrawn = false;
    const queued = this.actorQueue.run(actorKey, async () => {
      if (withdrawn || (withdrawSignal?.aborted && !signal?.aborted)) {
        return undefined as T;
      }
      actorStarted = true;
      this.throwIfAborted(signal);
      return await op();
    });
    if (!signal && !withdrawSignal) {
      return await queued;
    }

    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
        withdrawSignal?.removeEventListener("abort", onWithdraw);
      };
      const settleValue = (value: T) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      };
      const settleError = (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(error);
      };
      const onAbort = () => {
        if (actorStarted) {
          return;
        }
        try {
          this.throwIfAborted(signal);
        } catch (error) {
          settleError(error);
        }
      };
      const onWithdraw = () => {
        if (actorStarted || signal?.aborted) {
          return;
        }
        withdrawn = true;
        settleError(new CommandLaneWithdrawnError(`session:${sessionKey}`));
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      withdrawSignal?.addEventListener("abort", onWithdraw, { once: true });
      queued.then(settleValue, settleError);
      if (signal?.aborted) {
        onAbort();
      } else if (withdrawSignal?.aborted) {
        onWithdraw();
      }
    });
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) {
      return;
    }
    throw new AcpRuntimeError("ACP_TURN_FAILED", "ACP operation aborted.");
  }

  private getCachedRuntimeState(sessionKey: string): CachedRuntimeState | null {
    return this.runtimeCache.get(normalizeActorKey(sessionKey));
  }

  private setCachedRuntimeState(sessionKey: string, state: CachedRuntimeState): void {
    this.runtimeCache.set(normalizeActorKey(sessionKey), state);
  }

  /**
   * Lets the session's runtime go. Its Player One MCP credential goes with it:
   * the next start or resume mints another (`harness-mcp.ts`).
   */
  private clearCachedRuntimeState(sessionKey: string): void {
    this.runtimeCache.clear(normalizeActorKey(sessionKey));
    // The runtime's handle goes (a probe failed, the folder changed, a retry
    // starts a fresh one) and the next turn starts another: the Player One MCP
    // credential goes with the handle, but the key files belong to the session
    // and stay where they are, so agents the harness left running keep them.
    disconnectHarnessSessionMcp(sessionKey);
  }

  /**
   * What a harness session is handed before a turn: its Player One MCP
   * credential and its key files. The session's credentials are set up here
   * and ended in `endHarnessSessionCredentials`, so a change of the harness's
   * account (a login the gateway swaps in) finds them in one place.
   */
  private async beginHarnessSessionCredentials(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    harness: string;
    runtime: AcpRuntime;
    entry?: SessionEntry;
    cwd: string | undefined;
    /** The model pinned on the session itself, which its endpoint settings name over the harness's rule. */
    pinnedModel?: string;
  }): Promise<{ connected: boolean; routed: boolean; keyFileNotice: string | undefined }> {
    const connected = this.connectPlayerOneMcp({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      agent: params.harness,
      runtime: params.runtime,
    });
    // The session's endpoint key lasts the session, so its account holds across its turns; asked for again each turn,
    // so a key a restart, a halt or its backstop ended is made again (`harness-endpoint.ts`).
    const routed = await this.routeHarnessEndpoint({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      agent: params.harness,
      runtime: params.runtime,
      entry: params.entry,
      ...(params.pinnedModel ? { pinnedModel: params.pinnedModel } : {}),
    });
    // The keys it was started with are files for the whole session: written now
    // when it has none yet, kept as they are, removed for a withdrawn one. A key
    // it cannot be given fails the turn here, before the harness runs.
    const keyFileNotice = await this.ensureKeyFiles({
      sessionKey: params.sessionKey,
      harness: params.harness,
      cwd: params.cwd,
    });
    return { connected, routed, keyFileNotice };
  }

  /** The end of a harness session's runtime for good (it closed, was let go for idleness, finished a one-shot turn), or of its chat (`endSessionWork`): its credentials go. */
  private endHarnessSessionCredentials(sessionKey: string, why: string): void {
    disconnectHarnessSessionMcp(sessionKey);
    this.releaseKeyFiles(sessionKey, why);
  }

  /**
   * Whether the session calls its models through Arc's endpoint, with its endpoint key made when it has none
   * (`harness-endpoint.ts`). False only for an ACP agent that is no harness Arc defines, and for a harness on the
   * person's own sign-in on its paired computer (Antigravity CLI). Throws for a harness session that cannot go through
   * Arc: no other harness has a login of its own to fall back to, so the start or turn fails, saying why.
   */
  private async routeHarnessEndpoint(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    agent: string;
    runtime: AcpRuntime;
    entry?: SessionEntry;
    starting?: boolean;
    forOperator?: boolean;
    resuming?: boolean;
    startedAs?: string;
    pickedPoolId?: string;
    pinnedModel?: string;
    /** Whether a person named the account in `pinnedModel`, as a start decided it; the row's record otherwise. */
    modelAccount?: SessionAcpMeta["modelAccount"];
    machine?: string;
    signInHome?: string;
  }): Promise<boolean> {
    try {
      const agent = await this.harnessAgentRouting(
        params.sessionKey,
        params.cfg,
        params.entry,
        isHarnessId(params.agent) ? params.agent : undefined,
        params.signInHome,
        params.machine,
      );
      const { modelAccount: decided, ...route } = params;
      const modelAccount = decided ?? (params.starting ? undefined : await this.recordedModelAccount(params));
      return await routeHarnessSession({
        ...route,
        ...(modelAccount && !modelAccount.byPerson ? { pinnedNotByPerson: true } : {}),
        ...(agent?.routingProfile ? { routingProfile: agent.routingProfile } : {}),
        ...(agent?.routingProfileNotByPerson ? { profileNotByPerson: true } : {}),
        ...(agent?.machine ? { machine: agent.machine } : {}),
        ...(agent?.signInHome ? { signInHome: agent.signInHome } : {}),
        deps: this.deps.harnessEndpoint,
      });
    } catch (error) {
      if (error instanceof AcpRuntimeError) {
        throw error;
      }
      log.warn(
        `evt=harness-endpoint-route-failed session=${params.sessionKey} error=${error instanceof Error ? error.message : String(error)}`,
      );
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        `Whether this harness session can go through Arc could not be read just now (${error instanceof Error ? error.message : String(error)}), so it was not started. Try again in a moment.`,
        { failoverReason: "unknown" },
      );
    }
  }

  /** The session ended for good, or its chat (`endSessionWork`): its endpoint key goes, its token stops at once. */
  private endHarnessEndpointKey(sessionKey: string, reason: SeatKeyEndReason = "released"): void {
    void this.deps.harnessEndpoint.endKey(sessionKey, reason).catch((error: unknown) => {
      log.warn(
        `evt=harness-endpoint-key-end-failed session=${sessionKey} error=${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  /** The session's key files, for the turn about to start; the harness's notice about one it no longer has. */
  private async ensureKeyFiles(params: {
    sessionKey: string;
    harness: string;
    cwd: string | undefined;
  }): Promise<string | undefined> {
    try {
      const files = await ensureHarnessKeyFiles({
        sessionKey: params.sessionKey,
        harness: params.harness,
        workdir: params.cwd ?? "",
      });
      return files?.notice;
    } catch (error) {
      throw new AcpRuntimeError(
        "ACP_TURN_FAILED",
        error instanceof Error ? error.message : "A key file could not be prepared.",
        {
          cause: error,
        },
      );
    }
  }

  private releaseKeyFiles(sessionKey: string, why: string): void {
    void releaseHarnessKeyFiles(sessionKey, why).catch((error: unknown) => {
      log.warn(
        `evt=harness_key_file_release_failed session=${sessionKey} error=${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  /** The name of the session that started this one, which a harness is told is its manager; none for a session nobody started. */
  private harnessManagerNameOf(cfg: PlayerOneConfig, sessionKey: string): string | undefined {
    const readEntry = (key: string) => this.deps.readSessionEntry({ cfg, sessionKey: key })?.entry;
    const manager = harnessSessionStarter(readEntry(sessionKey));
    return manager ? harnessManagerName(manager, readEntry) : undefined;
  }

  /** The paired teammate set by `teammate(action="start", pairWith=...)` when still under the same manager. */
  private harnessPairedPartnerOf(
    cfg: PlayerOneConfig,
    sessionKey: string,
  ): { sessionKey: string; name: string; managerName: string } | undefined {
    const readEntry = (key: string) => this.deps.readSessionEntry({ cfg, sessionKey: key })?.entry;
    const entry = readEntry(sessionKey);
    const manager = harnessSessionStarter(entry);
    const pair = entry?.pairedWith;
    if (!manager || !pair?.sessionKey?.trim() || !pair?.pairedBy?.trim()) {
      return undefined;
    }
    if (pair.pairedBy.trim().toLowerCase() !== manager.trim().toLowerCase()) {
      return undefined;
    }
    return {
      sessionKey: pair.sessionKey.trim(),
      name: harnessManagerName(pair.sessionKey.trim(), readEntry),
      managerName: harnessManagerName(manager, readEntry),
    };
  }

  /** The keys this session was started with (`teammate` start, `keys`): ids and variable names, never values. */
  private harnessKeysOf(cfg: PlayerOneConfig, sessionKey: string): HarnessKeyRef[] {
    return readHarnessKeyRefs(this.deps.readSessionEntry({ cfg, sessionKey })?.entry?.harnessKeys);
  }

  /**
   * A harness worker's role skill (`arc-worker`), carried on its first prompt: a connected harness whose tree is an
   * arc's. Only one with a lead is given it (`withHarnessFirstPromptBrief`): the operator's own chat is no worker. One
   * outside any arc, or without the connection, is told what it was. A lookup or a load that fails leaves the old
   * prompt: the skill is a help, never a reason to fail the turn.
   */
  private async harnessArcSkillOf(
    sessionKey: string,
    connected: boolean,
  ): Promise<{ arcSkill: string } | Record<string, never>> {
    if (!connected) {
      return {};
    }
    try {
      if (!(await this.deps.isInArc(sessionKey))) {
        return {};
      }
      const arcSkill = await this.deps.loadArcWorkerSkill(sessionKey);
      return arcSkill ? { arcSkill } : {};
    } catch (error) {
      log.warn(
        `evt=harness_arc_check_failed session=${sessionKey} error=${error instanceof Error ? error.message : String(error)}`,
      );
      return {};
    }
  }

  /** Whether a person named the account in a session's model, from who chose it now; undefined when it names none. */
  private decideModelAccount(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    entry?: SessionEntry;
    model?: string;
    startPick?: "person" | "other";
  }): SessionAcpMeta["modelAccount"] {
    const { model, startPick } = params;
    if (!model || !splitTrailingAuthProfile(model).profile) {
      return undefined;
    }
    const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
    const byPerson = personNamedModelAccount({
      model,
      entry: params.entry,
      row: agentId ? getAgentHarness(agentId) : undefined,
      ...(startPick ? { startPick } : {}),
    });
    return { model, byPerson };
  }

  /** The session's record of it, made now for a session that has none for its model (`model-account-record.ts`). */
  private async recordedModelAccount(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    entry?: SessionEntry;
    pinnedModel?: string;
  }): Promise<SessionAcpMeta["modelAccount"]> {
    const { cfg, sessionKey, pinnedModel: model } = params;
    if (!model || !splitTrailingAuthProfile(model).profile) {
      return undefined;
    }
    const entry = this.deps.readSessionEntry({ cfg, sessionKey })?.entry ?? params.entry;
    const held = modelAccountRecordOf(entry?.acp);
    if (held?.model === model) {
      return held;
    }
    const decided = this.decideModelAccount({
      cfg,
      sessionKey,
      model,
      ...(entry ? { entry } : {}),
    });
    await this.writeSessionMeta({
      cfg,
      sessionKey,
      mutate: (current, row) => {
        const base = current ?? row?.acp;
        return decided && base?.runtimeOptions?.model === model && !modelAccountRecordOf(base)
          ? { ...base, modelAccount: decided }
          : undefined;
      },
    });
    return decided;
  }

  /** The account a harness agent's row names (`manager.hand-over.ts`); none for any other session. */
  private async harnessAgentRouting(
    sessionKey: string,
    cfg: PlayerOneConfig,
    entry?: SessionEntry,
    harness?: HarnessId,
    signInHome?: string,
    machine?: string,
  ): Promise<HarnessAgentRouting | undefined> {
    if (this.deps.harnessAgentRouting) {
      return await this.deps.harnessAgentRouting(sessionKey);
    }
    const resolvedEntry = entry !== undefined ? entry : this.deps.readSessionEntry({ cfg, sessionKey })?.entry;
    return await (
      await loadManagerHandOver()
    ).readHarnessAgentRouting(sessionKey, {
      cfg,
      entry: resolvedEntry,
      ...(harness ? { harness } : {}),
      ...(machine ? { machine } : {}),
      ...(signInHome ? { signInHome } : {}),
    });
  }

  /** What a harness agent's session starts with (`manager.hand-over.ts`); nothing for any other session. */
  private async harnessSessionStart(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    cwd: string | undefined;
    entry?: SessionEntry;
    harness?: HarnessId;
    machine?: string;
    signInHome?: string;
  }): Promise<HarnessSessionStart> {
    if (this.deps.harnessSessionStart) {
      return await this.deps.harnessSessionStart(params);
    }
    const resolvedEntry =
      params.entry !== undefined
        ? params.entry
        : this.deps.readSessionEntry({ cfg: params.cfg, sessionKey: params.sessionKey })?.entry;
    return await (await loadManagerHandOver()).readHarnessSessionStart({ ...params, entry: resolvedEntry });
  }

  /** One structured line per hand-over delivery so operators and logs can see what reached the harness. */
  private logHarnessHandOver(params: {
    sessionKey: string;
    via: "systemPrompt" | "first-prompt";
    handOver: NonNullable<HarnessSessionStart["handOver"]>;
  }): void {
    log.info(
      `evt=harness_hand_over session=${params.sessionKey} via=${params.via} hash=${params.handOver.hash} inArc=${Boolean(params.handOver.inArc)} arcSkill=${Boolean(params.handOver.arcSkill)}`,
    );
  }

  /** Connects the session to Player One's MCP when it should be; see `connectHarnessSessionMcp`. */
  private connectPlayerOneMcp(params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    agent: string;
    runtime: AcpRuntime;
  }): boolean {
    return connectHarnessSessionMcp({
      sessionKey: params.sessionKey,
      agent: params.agent,
      runtime: params.runtime,
      entry: this.deps.readSessionEntry({ cfg: params.cfg, sessionKey: params.sessionKey })?.entry,
    });
  }

  /**
   * Synchronous, side-effect-free lookup of the paired computer a session's own-process harness targets, shared by
   * both `session-input`'s pre-claim gate and `runTurnInActor` so both always agree on the same computer without
   * rebuilding hand-overs or MCP lists on every turn.
   */
  private resolveSyncComputerStreamTarget(params: SyncComputerParams):
    | {
        nodeId: string;
        computerName: string;
        cap?: number;
        isConnected: () => boolean;
      }
    | undefined {
    const target = this.resolveSyncComputer(params);
    if (!target?.ownProcess) {
      return undefined;
    }
    const { nodeId, computerName, runtime } = target;
    return {
      nodeId,
      computerName,
      ...(runtime?.streamLimitCap ? { cap: runtime.streamLimitCap(nodeId) } : {}),
      isConnected: () => runtime?.isComputerConnected?.(nodeId) ?? true,
    };
  }

  /** The paired computer a harness session runs on, for every harness; none while the session has a live stream. */
  private resolveSyncComputer(
    params: SyncComputerParams,
  ): { nodeId: string; computerName: string; ownProcess: boolean; runtime: AcpRuntime | undefined } | undefined {
    const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
    const harnessName =
      params.meta?.agent ?? params.entry?.acp?.agent ?? (agentId ? getAgentHarness(agentId)?.harness : undefined);
    const def = harnessDefinitionOf(harnessName);
    if (!def) {
      return undefined;
    }
    const actorKey = normalizeActorKey(params.sessionKey);
    const backendRuntime =
      this.runtimeCache.peek(actorKey)?.runtime ??
      getAcpRuntimeBackend(params.meta?.backend || params.entry?.acp?.backend || params.cfg.acp?.backend)?.runtime;
    if (backendRuntime?.hasLiveSessionStream?.({ sessionKey: params.sessionKey })) {
      return undefined;
    }
    let computer: { nodeId: string; name: string } | undefined;
    if (params.entry) {
      const targetState = readSessionTarget({ sessionKey: params.sessionKey, entry: params.entry });
      if (
        targetState.status === "valid" &&
        targetState.target.kind === "harness" &&
        targetState.target.place.kind === "sidekick"
      ) {
        computer = {
          nodeId: targetState.target.place.nodeId,
          name: targetState.target.place.name,
        };
      }
    }
    if (!computer && agentId) {
      const row = getAgentHarness(agentId);
      if (row?.machine) {
        const machine = readMachine(row.machine);
        if (machine?.kind === "sidekick") {
          computer = { nodeId: machine.nodeId, name: machine.name };
        }
      }
    }
    if (!computer) {
      return undefined;
    }
    return {
      nodeId: computer.nodeId,
      computerName: computer.name,
      ownProcess: harnessUsesOwnProcess(def),
      runtime: backendRuntime,
    };
  }

  /** The session's paired computer when it is not connected now and its runtime can hear it connect. */
  private resolveAbsentComputer(params: SyncComputerParams): AbsentComputer | undefined {
    // A session that is gone waits for nothing: its input fails, as it does with the computer there.
    const target = params.entry ? this.resolveSyncComputer(params) : undefined;
    const runtime = target?.runtime;
    if (!target || !runtime?.waitForComputerConnected || runtime.isComputerConnected?.(target.nodeId) !== false) {
      return undefined;
    }
    return {
      nodeId: target.nodeId,
      computerName: target.computerName,
      waitForConnected: (nodeId, opts) => runtime.waitForComputerConnected!(nodeId, opts),
    };
  }

  /** The name of the paired computer an input for this session would wait for, or undefined when it would not wait. */
  absentComputerNameOf(params: { cfg: PlayerOneConfig; sessionKey: string }): string | undefined {
    const entry = this.deps.readSessionEntry(params)?.entry;
    return this.resolveAbsentComputer({ ...params, entry, meta: entry?.acp })?.computerName;
  }

  /**
   * Pre-claim gate for `session-input`: keeps queued wakes (including `consumeOnClaim` rows) unconsumed in SQLite
   * while a paired computer is not connected (`absent-computer-wait.ts`) or its 16 process streams are full, so a
   * waking message survives a gateway restart and is consumed only once its turn can really start.
   */
  createSessionInputStreamGate(opts?: { getConfig?: () => PlayerOneConfig }): SessionInputStreamGate {
    const readCfg = opts?.getConfig ?? loadConfig;

    return {
      check: (sessionKey, readHead) => {
        if (!isAcpSessionKey(sessionKey)) {
          return { kind: "proceed" };
        }
        const cfg = readCfg();
        const loaded = this.deps.readSessionEntry({ cfg, sessionKey });
        const absent = this.resolveAbsentComputer({
          cfg,
          sessionKey,
          entry: loaded?.entry,
          meta: loaded?.entry?.acp,
        });
        if (absent) {
          const item = readHead();
          // What a halted session drops or holds is settled at once: it starts no turn, so it needs no computer.
          const isHalted = (key: string) =>
            typeof this.deps.readSessionEntry({ cfg, sessionKey: key })?.entry?.haltedAt === "number";
          if (!item || haltedRowRule(item, loaded?.entry, isHalted) !== "run") {
            return { kind: "proceed" };
          }
          return decideAbsentComputerWait({
            item,
            computer: absent,
            showWaiting: async (statusLine) => {
              await this.writeSeatWaitRowStatus({ cfg, sessionKey, status: "waiting", statusLine });
              return () => this.clearSeatWaitRowStatus({ cfg, sessionKey, previousStatusLine: statusLine });
            },
          });
        }
        const target = this.resolveSyncComputerStreamTarget({
          cfg,
          sessionKey,
          entry: loaded?.entry,
          meta: loaded?.entry?.acp,
        });
        if (!target || !target.isConnected()) {
          return { kind: "proceed" };
        }
        const preview = previewNodeProcessStreamWait({
          nodeId: target.nodeId,
          computerName: target.computerName,
          owner: sessionKey,
          ...(target.cap !== undefined ? { cap: target.cap } : {}),
        });
        if (!preview.waiting) {
          return { kind: "proceed" };
        }
        return {
          kind: "wait",
          wait: async (signal) => {
            let statusLine: string | undefined;
            let markedStreamWaiting = false;
            const markStreamWaiting = (waiting: boolean) => {
              if (waiting === markedStreamWaiting) {
                return;
              }
              markedStreamWaiting = waiting;
              setHarnessSessionStreamWaiting(sessionKey, waiting);
            };
            const waitMs = resolveAgentHarnessSeatWaitMs(sessionKey, this.deps.streamSlotWaitMs);
            try {
              const result = await waitForNodeProcessStreamSlot({
                nodeId: target.nodeId,
                computerName: target.computerName,
                owner: sessionKey,
                waitMs,
                ...(target.cap !== undefined ? { cap: target.cap } : {}),
                connected: target.isConnected,
                signal,
                ...(this.deps.streamSlotPollMs !== undefined ? { pollMs: this.deps.streamSlotPollMs } : {}),
                onWaiting: async (info) => {
                  markStreamWaiting(true);
                  statusLine = info.message;
                  await this.writeSeatWaitRowStatus({
                    cfg,
                    sessionKey,
                    status: "waiting",
                    statusLine: info.message,
                  });
                },
                onGranted: async () => {
                  markStreamWaiting(false);
                  const prev = statusLine;
                  statusLine = undefined;
                  await this.clearSeatWaitRowStatus({
                    cfg,
                    sessionKey,
                    previousStatusLine: prev,
                    nextStatus: "running",
                  });
                },
              });
              if (result.granted) {
                return {
                  outcome: "granted",
                  release: () => releaseNodeProcessStreamSlotReservation(target.nodeId, sessionKey),
                };
              }
              if (result.reason === "aborted") {
                return { outcome: "aborted" };
              }
              if (result.reason === "disconnected") {
                return {
                  outcome: "disconnected",
                  error: new AcpRuntimeError("ACP_TURN_FAILED", result.message),
                };
              }
              return {
                outcome: "timeout",
                error: new AcpRuntimeError("ACP_TURN_FAILED", result.message, {
                  cause: new NodeProcessStreamError(SIDEKICK_STREAM_LIMIT, result.message),
                }),
              };
            } finally {
              markStreamWaiting(false);
              if (statusLine) {
                const prev = statusLine;
                statusLine = undefined;
                await this.clearSeatWaitRowStatus({
                  cfg,
                  sessionKey,
                  previousStatusLine: prev,
                });
              }
            }
          },
        };
      },
    };
  }

  private clearCachedRuntimeStateIfHandleMatches(params: { sessionKey: string; handle: AcpRuntimeHandle }): void {
    const cached = this.getCachedRuntimeState(params.sessionKey);
    if (!cached || !this.runtimeHandlesMatch(cached.handle, params.handle)) {
      return;
    }
    this.clearCachedRuntimeState(params.sessionKey);
  }

  private runtimeHandlesMatch(a: AcpRuntimeHandle, b: AcpRuntimeHandle): boolean {
    return (
      a.sessionKey === b.sessionKey &&
      a.backend === b.backend &&
      a.runtimeSessionName === b.runtimeSessionName &&
      (a.cwd ?? "") === (b.cwd ?? "") &&
      (a.acpxRecordId ?? "") === (b.acpxRecordId ?? "") &&
      (a.backendSessionId ?? "") === (b.backendSessionId ?? "") &&
      (a.agentSessionId ?? "") === (b.agentSessionId ?? "")
    );
  }
}
