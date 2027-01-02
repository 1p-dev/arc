/**
 * Arc's own ACP client as the manager's runtime backend, `arc` (plan `harness-agents`, part 4 and decision 9; round
 * contract 5). It replaces acpx, which ran one process per turn and could carry neither a shared process, a system
 * prompt per session nor a stream from another machine.
 *
 * Sessions stay open between turns on long-lived adapter processes (`pool.ts`); each turn is a `session/prompt` on
 * the open session (`turn.ts`). The manager, the transcript, cancel-and-send and restart recovery stay as they were:
 * this is the `AcpRuntime` they already drive. A handle the acpx backend persisted still decodes (`handle.ts`), so a
 * chat started on acpx resumes here by its stored ACP session id.
 */

import { harnessSessionHasArcMcp } from "../../agents/harness-permissions/index.js";
import {
  harnessEndpointArcModelName,
  harnessEndpointModelValue,
  harnessRoutesThroughEndpoint,
} from "../../agents/harnesses/index.js";
import { harnessSignIn } from "../../agents/harnesses/sign-in.js";
import type { HarnessSignInWatch, HarnessSignInWrite } from "../../agents/harnesses/types.js";
import { harnessSecretValues } from "../../agents/tool-result-mask/harness-secrets.js";
import { HARNESS_EFFORT_CATEGORY, type HarnessDefinition, harnessDefinitionOf } from "../../canon/harnesses/index.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { harnessSignInChangedAt } from "../../gateway/harness-pool/machine-sessions.js";
import { readHarnessSessionReporting } from "../../gateway/harness-pool/reporting-store.js";
import { recordHarnessSessionsAtStop, type StoppedHarnessSession } from "../../gateway/harness-work-lost.js";
import {
  describeNodeProcessStreamSlots,
  nodeProcessStreamSlots,
  resolveNodeProcessStreamLimit,
} from "../../infra/node-process-streams.js";
import { parseSidekickProcessStreamLimit, SIDEKICK_STREAM_LIMIT_COUNT } from "../../infra/sidekick-process-stream.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { readHarnessSessionEndpointAccess } from "../../seat-keys/harness-session-registry.js";
import { ensureHarnessKeyFiles } from "../../vault/harness-key-files.js";
import {
  DEFAULT_ACP_DONE_PROCESS_IDLE_SECONDS,
  DEFAULT_ACP_PROCESS_IDLE_MINUTES,
} from "../control-plane/manager.utils.js";
import {
  acquireHarnessSeatForProcess,
  releaseAllTrackedHarnessSeats,
  releaseHarnessSeat,
  sweepTrackedHarnessSeats,
} from "../harness-seat.js";
import { arcMcpMissingError } from "../runtime/arc-mcp-missing.js";
import { acpComputerStartupWaitMs } from "../runtime/backend-startup.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import type {
  AcpAgentSource,
  AcpRuntime,
  AcpRuntimeCapabilities,
  AcpRuntimeDoctorReport,
  AcpRuntimeEnsureInput,
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeStatus,
  AcpRuntimeTurnInput,
  AcpSteerOutcome,
} from "../runtime/types.js";
import { classifyAgentCommand, describeAdapterFetchFailure } from "./adapter-source.js";
import { ArcMcpRelaySockets } from "./arc-mcp-relay-socket.js";
import type { ArcMcpRelayDeps } from "./arc-mcp-relay.js";
import { type ArcMcpHolders, arcMcpFor, closeArcMcpRelay } from "./arc-mcp.js";
import type { HarnessComputerDeps } from "./computer-session.js";
import { deliverHarnessSession, harnessNeedsOwnProcess } from "./delivery.js";
import { encodeHarnessHandle, type HarnessHandleState } from "./handle.js";
import { clearLiveHarnessSteps } from "./harness-steps.js";
import { HarnessLiveSession, type HarnessSessionPlan, type LiveSessionDeps } from "./live-session.js";
import { GatewayPlace } from "./place/gateway-place.js";
import { sidekickPlace } from "./place/sidekick-place.js";
import type { PlaceOs } from "./place/types.js";
import { HarnessConnectionPool } from "./pool.js";
import { withoutHarnessSessionSecrets } from "./session-facts.js";
import { findConfigOption, sessionEfforts, sessionModels } from "./session-state.js";
import { steerTextWithCutNote } from "./steer-cut-note.js";
import {
  HARNESS_STEER_METHOD,
  harnessOffersSteering,
  readSteerOutcome,
  steerRequestParams,
  usesSessionPromptSteering,
} from "./steering.js";
import type { AcpTransport } from "./transport.js";
import { describeHarnessFailure, harnessFailureEndpoint, isHarnessControlRejection } from "./turn-failure.js";
import { runHarnessTurn } from "./turn.js";

const log = createSubsystemLogger("harness-client");

/** How long a steer waits for a turn the manager holds to send its prompt (opening a session can take seconds). */
const STEER_TURN_START_WAIT_MS = 10_000;
/**
 * How long `ensureArcMcpAttached` waits if a harness answered `session/new` before its bridge's attach notice reached
 * the relay. Healthy sessions are already attached when `ensureCurrent` returns, so this wait is only entered on a miss.
 */
const DEFAULT_MCP_ATTACH_WAIT_MS = 1_500;
/** Default idle timeout before an own-process harness adapter is ended while keeping the session resumable. */
export const DEFAULT_OWN_PROCESS_IDLE_MS = DEFAULT_ACP_PROCESS_IDLE_MINUTES * 60_000;
/** Default timeout before a done own-process harness adapter (no wait set) is ended while keeping the session resumable. */
export const DEFAULT_DONE_PROCESS_IDLE_MS = DEFAULT_ACP_DONE_PROCESS_IDLE_SECONDS * 1_000;
/** Maximum interval between idle-process sweeps. */
const DEFAULT_OWN_PROCESS_IDLE_SWEEP_MS = 60_000;

async function waitForTurnStart(session: HarnessLiveSession, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!session.inTurn && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export const ARC_ACP_BACKEND_ID = "arc";

const CAPABILITIES: AcpRuntimeCapabilities = {
  controls: ["session/set_mode", "session/set_config_option", "session/status"],
};

export type ArcHarnessRuntimeDeps = {
  /** A harness's reporting settings as a session starts; its stored list's (`reporting-store.ts`) when absent. */
  reporting?: LiveSessionDeps["reporting"];
  /** The harness definitions (`canon/harnesses/`); tests hand in their own. */
  definitionOf?: (agent: string | undefined) => HarnessDefinition | undefined;
  transport?: AcpTransport;
  /** The gateway's own relay sockets for bridged sessions here (`arc-mcp-relay-socket.ts`). */
  sockets?: ArcMcpRelaySockets;
  /** How a session's relay answers and finds its catalogue (`arc-mcp-relay.ts`); tests hand in their own. */
  relayDeps?: ArcMcpRelayDeps;
  sharedProcessCwd?: () => string;
  cancelGraceMs?: number;
  /** Where the open sessions are kept as the gateway stops (`recordHarnessSessionsAtStop`); a test gives its own. */
  recordAtStop?: (sessions: StoppedHarnessSession[]) => void;
  /** How long a steer waits for a turn the manager holds to send its prompt (`STEER_TURN_START_WAIT_MS`). */
  steerTurnStartWaitMs?: number;
  /** How long to wait for a harness's MCP bridge attach signal after open (`DEFAULT_MCP_ATTACH_WAIT_MS`). */
  mcpAttachWaitMs?: number;
  idleMs?: number;
  /**
   * Idle timeout in ms before an own-process harness adapter (`acp.process: "per-session"`) is ended while keeping
   * the session resumable (`DEFAULT_OWN_PROCESS_IDLE_MS`). Set `0` to disable idle reaping.
   */
  ownProcessIdleMs?: number;
  /**
   * Idle timeout in ms before a done own-process harness adapter (turn ended with no wait set) is ended while keeping
   * the session resumable (`DEFAULT_DONE_PROCESS_IDLE_MS`). Set `0` to disable done-session fast reaping.
   */
  doneProcessIdleMs?: number;
  /** How often the idle-process reaper scans open sessions; defaults to a fraction of the shortest timeout (max 60 s). */
  ownProcessIdleSweepMs?: number;
  /** Machine-seat lifecycle hooks; defaults to `acp/harness-seat.ts` over the installation lock pool. */
  seat?: {
    acquire?: (sessionKey: string, signal?: AbortSignal) => Promise<number | undefined> | Promise<void>;
    release?: (sessionKey: string, why: string, expectedGeneration?: number) => Promise<void>;
    sweep?: (
      sessionState: (sessionKey: string) => { alive: boolean; started: boolean; inUse?: boolean } | undefined,
      now: () => number,
    ) => Promise<unknown>;
    releaseAll?: (why: string) => Promise<unknown>;
  };
  /** Whether a harness on its own sign-in may start a process now; the gateway's check. None checks nothing. */
  checkOwnSignIn?: LiveSessionDeps["checkOwnSignIn"];
  /** When a harness's sign-in last changed on its computer; what this gateway recorded when absent. */
  signInChangedAt?: LiveSessionDeps["signInChangedAt"];
  /** Clock for idle reaping and process-ended notices; `Date.now` when absent. */
  now?: () => number;
  /** Re-ensures Vault key files onto a freshly reopened remote stream; `ensureHarnessKeyFiles` when absent. */
  ensureKeyFiles?: (input: { sessionKey: string; harness: string; workdir: string }) => Promise<unknown>;
  /** How a paired computer is reached (the gateway's node registry); none reaches no computer. */
  computer?: HarnessComputerDeps;
  /** How an MCP-over-ACP request reaches Arc's MCP route (`mcp-over-acp.ts`); tests hand in their own. */
  relayMcp?: LiveSessionDeps["relayMcp"];
  /** Where a turn a harness starts on its own is recorded (`own-turn.ts`, the gateway's `harness-own-turn.ts`). */
  ownTurns?: LiveSessionDeps["ownTurns"];
  /** Where a harness's own subagents are kept as sessions (`subagent-sessions.ts`, the gateway's `harness-subagent-session.ts`). */
  subagents?: LiveSessionDeps["subagents"];
  /** How a memory nudge is steered into a running turn (`acp/harness-nudge/deliver.ts`); none sends no nudges. */
  nudge?: LiveSessionDeps["nudge"];
  /** Whether a session belongs to an arc (for the periodic drift reminder); omitted means not in an arc. */
  isInArc?: LiveSessionDeps["isInArc"];
  /** Identity-only connected repository names (`owner/repo`) for resolving bare R2 repo paths off `heard()`. */
  readConnectedRepos?: LiveSessionDeps["readConnectedRepos"];
  /**
   * The clock of a harness on its own sign-in (its sign-in hook, `agents/harnesses/sign-in.ts`), and where what its
   * turns find of the sign-in is written (its account); tests give their own.
   */
  ownSignIn?: {
    now?: () => number;
    write?: HarnessSignInWrite;
  };
  /** Test seam overriding the per-computer stream cap for FIFO queue checks; defaults to `SIDEKICK_STREAM_LIMIT_COUNT` (16). */
  streamLimitCap?: number;
  secretValues?: LiveSessionDeps["secretValues"];
};

function initError(message: string): AcpRuntimeError {
  return new AcpRuntimeError("ACP_SESSION_INIT_FAILED", message);
}

/** A catalogue or router ref (`<provider>/<id>`) as the bare id a harness takes; the harness's names come after. */
function bareModel(value: string): string {
  return value.includes("/") ? value.slice(value.lastIndexOf("/") + 1) : value;
}

export class ArcHarnessRuntime implements AcpRuntime {
  readonly reportsPromptSending = true;
  private readonly sessions = new Map<string, HarnessLiveSession>();
  /** Each session's view of its own sign-in, for a harness on one (its sign-in hook); it reads nothing itself. */
  private readonly signInWatches = new Map<string, HarnessSignInWatch>();
  private readonly pool: HarnessConnectionPool;
  private readonly mcp: ArcMcpHolders;
  private readonly sessionDeps: LiveSessionDeps;
  private readonly definitionOf: (agent: string | undefined) => HarnessDefinition | undefined;
  /** This installation as a place (`place/gateway-place.ts`). */
  private readonly gateway: GatewayPlace;
  private readonly ownProcessIdleMs: number;
  private readonly doneProcessIdleMs: number;
  private readonly ownProcessIdleSweepMs: number;
  private readonly seatHooks: {
    acquire: (sessionKey: string, signal?: AbortSignal) => Promise<number | undefined>;
    release: (sessionKey: string, why: string, expectedGeneration?: number) => Promise<void>;
    sweep: (
      sessionState: (sessionKey: string) => { alive: boolean; started: boolean; inUse?: boolean } | undefined,
      now: () => number,
    ) => Promise<unknown>;
    releaseAll: (why: string) => Promise<unknown>;
  };
  private readonly now: () => number;
  private readonly ensureKeyFiles: (input: {
    sessionKey: string;
    harness: string;
    workdir: string;
  }) => Promise<unknown>;
  private idleSweepTimer: ReturnType<typeof setInterval> | undefined;
  private idleSweepRunning = false;

  constructor(private readonly deps: ArcHarnessRuntimeDeps = {}) {
    this.definitionOf = deps.definitionOf ?? harnessDefinitionOf;
    this.gateway = new GatewayPlace(deps.transport ? { transport: deps.transport } : {});
    this.now = deps.now ?? Date.now;
    this.ensureKeyFiles = deps.ensureKeyFiles ?? ensureHarnessKeyFiles;
    const rawOwnProcessIdleMs = deps.ownProcessIdleMs ?? DEFAULT_OWN_PROCESS_IDLE_MS;
    this.ownProcessIdleMs =
      typeof rawOwnProcessIdleMs === "number" && Number.isFinite(rawOwnProcessIdleMs) && rawOwnProcessIdleMs > 0
        ? Math.round(rawOwnProcessIdleMs)
        : 0;
    const rawDoneProcessIdleMs = deps.doneProcessIdleMs ?? DEFAULT_DONE_PROCESS_IDLE_MS;
    this.doneProcessIdleMs =
      typeof rawDoneProcessIdleMs === "number" && Number.isFinite(rawDoneProcessIdleMs) && rawDoneProcessIdleMs > 0
        ? Math.round(rawDoneProcessIdleMs)
        : 0;
    const positiveTimeouts = [this.ownProcessIdleMs, this.doneProcessIdleMs].filter((ms) => ms > 0);
    const shortestTimeout =
      positiveTimeouts.length > 0 ? Math.min(...positiveTimeouts) : DEFAULT_OWN_PROCESS_IDLE_SWEEP_MS;
    this.ownProcessIdleSweepMs =
      deps.ownProcessIdleSweepMs !== undefined &&
      Number.isFinite(deps.ownProcessIdleSweepMs) &&
      deps.ownProcessIdleSweepMs > 0
        ? Math.round(deps.ownProcessIdleSweepMs)
        : Math.min(DEFAULT_OWN_PROCESS_IDLE_SWEEP_MS, Math.max(10, Math.floor(shortestTimeout / 4)));
    const customAcquire = deps.seat?.acquire;
    this.seatHooks = {
      acquire: customAcquire
        ? async (sessionKey, signal) => {
            const res = await customAcquire(sessionKey, signal);
            return typeof res === "number" ? res : undefined;
          }
        : async (sessionKey, signal) => {
            const res = await acquireHarnessSeatForProcess({ sessionKey, signal, now: this.now });
            return res.generation;
          },
      release:
        deps.seat?.release ??
        (async (sessionKey, why, expectedGeneration) => {
          await releaseHarnessSeat({ sessionKey, why, expectedGeneration });
        }),
      sweep:
        deps.seat?.sweep ??
        (async (sessionState, now) => {
          await sweepTrackedHarnessSeats({ sessionState, now });
        }),
      releaseAll:
        deps.seat?.releaseAll ??
        (async (why) => {
          await releaseAllTrackedHarnessSeats(why);
        }),
    };
    this.pool = new HarnessConnectionPool({
      // This installation as a place (`place/gateway-place.ts`): the local transport, or the one a test gives.
      transport: this.gateway,
      ...(deps.idleMs !== undefined ? { idleMs: deps.idleMs } : {}),
    });
    this.mcp = {
      sockets: deps.sockets ?? new ArcMcpRelaySockets(),
      relays: new Map(),
      ...(deps.relayDeps ? { relayDeps: deps.relayDeps } : {}),
    };
    this.sessionDeps = {
      connect: (params) => this.pool.connect(params),
      release: (connection, poolKey) => this.pool.release(connection, poolKey),
      arcMcp: async ({ plan, overAcp, computerSide }) =>
        await arcMcpFor({
          sessionKey: plan.sessionKey,
          definition: plan.definition,
          onComputer: computerSide !== undefined,
          ...(plan.definition.mcp.arcMcp === "stdio-bridge"
            ? { node: await (computerSide?.where ?? this.gateway).findNode() }
            : {}),
          overAcp,
          holders: this.mcp,
        }),
      sharedProcessCwd: deps.sharedProcessCwd ?? (() => resolvePlayerOneStateDir()),
      ...(deps.computer ? { computer: deps.computer } : {}),
      ...(deps.relayMcp ? { relayMcp: deps.relayMcp } : {}),
      ...(deps.ownTurns ? { ownTurns: deps.ownTurns } : {}),
      ...(deps.subagents ? { subagents: deps.subagents } : {}),
      ...(deps.nudge ? { nudge: deps.nudge } : {}),
      ...(deps.checkOwnSignIn ? { checkOwnSignIn: deps.checkOwnSignIn } : {}),
      signInChangedAt: deps.signInChangedAt ?? harnessSignInChangedAt,
      ...(deps.isInArc ? { isInArc: deps.isInArc } : {}),
      ...(deps.readConnectedRepos ? { readConnectedRepos: deps.readConnectedRepos } : {}),
      sessionOfProcess: (pid, startedBy) => this.sessionOfProcess(pid, startedBy),
      reporting: deps.reporting ?? ((harness) => readHarnessSessionReporting(harness)),
      now: this.now,
      acquireSeat: (sessionKey, signal) => this.seatHooks.acquire(sessionKey, signal),
      releaseSeat: (sessionKey, why, expectedGeneration) => this.seatHooks.release(sessionKey, why, expectedGeneration),
      ensureKeyFiles: this.ensureKeyFiles,
      secretValues: deps.secretValues ?? harnessSecretValues,
    };
  }

  /**
   * Which of this runtime's sessions a process on this machine belongs to: the one whose own process tree it is in,
   * never the one a tag in its environment claims (security review of lane J, M1: any process can set that tag).
   */
  private sessionOfProcess(pid: number, startedBy?: number): string | undefined {
    for (const [sessionKey, session] of this.sessions) {
      if (session.ownsProcess(pid, startedBy)) {
        return sessionKey;
      }
    }
    return undefined;
  }

  async ensureSession(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> {
    const sessionKey = input.sessionKey.trim();
    if (!sessionKey) {
      throw initError("ACP session key is required.");
    }
    const definition = this.definitionOrThrow(input.agent);
    // A sign-in of the person's own resting at its provider's limit starts nothing until it resets (its sign-in hook).
    const restingRefusal = this.restingRefusal(sessionKey, definition, input.computer, "start");
    if (restingRefusal) {
      const { message, ...marks } = restingRefusal;
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", message, marks);
    }
    // On a paired computer the folder is the agent's own there, found when the session opens.
    const cwd = input.computer ? "" : input.cwd?.trim();
    if (!input.computer && !cwd) {
      // Never main's workspace: acpx fell back to it, and Codex read main's own AGENTS.md as its instructions (mai).
      throw initError(
        `${definition.displayName} needs a working folder for this session and none was given. Start it as a harness agent, in its home, or name a folder.`,
      );
    }
    const plan: HarnessSessionPlan = {
      sessionKey,
      definition,
      mode: input.mode,
      cwd: cwd ?? "",
      additionalDirectories: input.computer ? [] : (input.additionalDirectories ?? []),
      ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
      readOnly: input.readOnly === true,
      mcpServers: input.mcpServers ?? [],
      ...(input.computer ? { computer: input.computer } : {}),
    };
    // A session its harness cannot be given (read-only where it has none) is refused now, not at its first turn.
    const deliverable = deliverHarnessSession({
      definition,
      facts: { ...plan, env: {}, mcpServers: [] },
      support: { additionalDirectories: false, systemPrompt: false },
    });
    if (!deliverable.ok) {
      throw initError(deliverable.error);
    }
    // A session its computer cannot run (not connected, Windows, an old Sidekick, folder reach without a sandbox there)
    // is refused here too, so a start says so in its own answer and leaves no session (A-1125-48: `teammate start`
    // answered "accepted" and the first turn was refused). `facts` is the node registry's own record, read in memory,
    // so the check costs nothing per turn; `HarnessComputerSide.place()` checks again at the open.
    // During a gateway boot window, a turn (`waitForComputer`) whose Sidekick node has not reconnected yet waits once,
    // event-driven and bounded, before failing and losing a consume-on-claim restart continuation (T-1203).
    if (plan.computer && this.sessionDeps.computer) {
      const computerDeps = this.sessionDeps.computer;
      if (
        input.waitForComputer &&
        computerDeps.waitForConnected &&
        !computerDeps.facts(plan.computer.nodeId).connected
      ) {
        if (input.waitForComputer.signal?.aborted) {
          throw new AcpRuntimeError("ACP_TURN_FAILED", "ACP operation aborted.");
        }
        const budgetMs =
          input.waitForComputer.maxWaitMs !== undefined
            ? Math.max(0, input.waitForComputer.maxWaitMs)
            : acpComputerStartupWaitMs();
        if (budgetMs > 0) {
          const startedAt = Date.now();
          const connected = await computerDeps.waitForConnected(plan.computer.nodeId, {
            timeoutMs: budgetMs,
            ...(input.waitForComputer.signal ? { signal: input.waitForComputer.signal } : {}),
          });
          const waitedMs = Math.max(0, Date.now() - startedAt);
          if (input.waitForComputer.signal?.aborted) {
            log.info(
              `evt=acp-computer-startup-wait outcome=aborted waitedMs=${waitedMs} session=${sessionKey} node=${plan.computer.nodeId}`,
            );
            throw new AcpRuntimeError("ACP_TURN_FAILED", "ACP operation aborted.");
          }
          const outcome = connected ? "ready" : "gave-up";
          const line = `evt=acp-computer-startup-wait outcome=${outcome} waitedMs=${waitedMs} session=${sessionKey} node=${plan.computer.nodeId}`;
          if (connected) {
            log.info(line);
          } else {
            log.warn(line);
          }
          if (!connected) {
            const waitedSec = Math.max(1, Math.round(waitedMs / 1000));
            throw initError(
              `${plan.computer.name} did not reconnect within ${waitedSec}s after gateway startup, so ${definition.displayName} cannot start there. Open Sidekick on it, then send again.`,
            );
          }
        }
      }
      const verdict = sidekickPlace(plan.computer, computerDeps).check(definition, {
        agentId: resolveAgentIdFromSessionKey(sessionKey),
        reach: plan.computer.reach,
        ...(plan.computer.ordinaryAgent ? { ordinaryAgent: true } : {}),
      });
      if (!verdict.ok) {
        throw initError(verdict.error);
      }
    }
    const resumeSessionId = input.resumeSessionId?.trim() || undefined;
    const existing = this.sessions.get(sessionKey);
    if (existing && this.reusable(existing, plan, resumeSessionId)) {
      return this.handleOf(existing);
    }
    if (existing) {
      this.sessions.delete(sessionKey);
      await existing.close().catch(() => {});
    }
    let session: HarnessLiveSession;
    try {
      session = await HarnessLiveSession.open({
        plan,
        deps: this.sessionDeps,
        ...(resumeSessionId ? { resumeSessionId } : {}),
        ...(input.waitForComputer?.signal ? { signal: input.waitForComputer.signal } : {}),
      });
    } catch (error) {
      // An open refused on the sign-in itself is its account's to show.
      this.signInWatch(plan)?.openFailed(error);
      throw error;
    }
    this.sessions.set(sessionKey, session);
    this.signInWatches.delete(sessionKey);
    this.signInWatch(plan);
    if (harnessNeedsOwnProcess(plan.definition) || this.sessions.size > 0) {
      this.startIdleSweepIfNeeded();
    }
    return this.handleOf(session);
  }

  /**
   * Why a turn or start is refused while the session's own sign-in rests, and the same without the computer's name
   * (`limitText`); none for a harness on none.
   */
  private restingRefusal(
    sessionKey: string,
    definition: HarnessDefinition,
    computer: HarnessSessionPlan["computer"],
    refused: "start" | "turn",
  ): { message: string; knownRefusal: true; failoverReason: "rate_limit"; limitText?: string } | undefined {
    const signIn = harnessSignIn(definition.id);
    if (!computer || !signIn) {
      return undefined;
    }
    const asked = {
      agentId: resolveAgentIdFromSessionKey(sessionKey),
      computer,
      now: this.deps.ownSignIn?.now?.() ?? Date.now(),
      refused,
    };
    const message = signIn.restingRefusal(asked);
    if (!message) {
      return undefined;
    }
    // A hook that names the place all the same gives no words for a channel.
    const limitText = signIn.restingRefusal({ ...asked, redactLocations: true });
    const namesPlace = [computer.name, computer.home].some((name) => name && limitText?.includes(name));
    return {
      message,
      knownRefusal: true,
      failoverReason: "rate_limit",
      ...(limitText && !namesPlace ? { limitText } : {}),
    };
  }

  /** The session's view of its own sign-in on its computer; none for a harness on none. */
  private signInWatch(plan: HarnessSessionPlan): HarnessSignInWatch | undefined {
    const signIn = harnessSignIn(plan.definition.id);
    if (!plan.computer || !signIn) {
      return undefined;
    }
    const existing = this.signInWatches.get(plan.sessionKey);
    if (existing) {
      return existing;
    }
    const write = this.deps.ownSignIn?.write;
    const watch = signIn.watch({
      sessionKey: plan.sessionKey,
      agentId: resolveAgentIdFromSessionKey(plan.sessionKey),
      computer: plan.computer,
      now: this.deps.ownSignIn?.now ?? Date.now,
      ...(write ? { write } : {}),
    });
    this.signInWatches.set(plan.sessionKey, watch);
    return watch;
  }

  /**
   * Opens a session now rather than at its first turn, and answers its handle with the session's id: for a caller
   * that needs the adapter's answer before any turn (a probe, a test).
   */
  async open(handle: AcpRuntimeHandle): Promise<AcpRuntimeHandle> {
    const session = await this.currentSession(handle);
    return this.handleOf(session);
  }

  async *runTurn(input: AcpRuntimeTurnInput): AsyncIterable<AcpRuntimeEvent> {
    const session = await this.sessionFor(input.handle);
    // In use from before it opens to the turn's end: a computer's full cap never reclaims a session mid-turn.
    const endUse = session.beginUse();
    try {
      yield* this.runTurnOn(session, input);
    } finally {
      endUse();
    }
  }

  private async *runTurnOn(session: HarnessLiveSession, input: AcpRuntimeTurnInput): AsyncIterable<AcpRuntimeEvent> {
    if (input.signal?.aborted) {
      return;
    }
    const restingRefusal = this.restingRefusal(
      session.plan.sessionKey,
      session.plan.definition,
      session.plan.computer,
      "turn",
    );
    if (restingRefusal) {
      yield { type: "error", code: "ACP_TURN_FAILED", ...restingRefusal };
      return;
    }
    const signInWatch = this.signInWatch(session.plan);
    try {
      await session.ensureCurrent(input.signal);
    } catch (error) {
      signInWatch?.openFailed(error);
      throw error;
    }
    await this.ensureArcMcpAttached(session, signInWatch, input.signal);
    if (input.signal?.aborted) {
      return;
    }
    await this.reprovisionRemoteKeyFilesIfNeeded(session);
    if (input.signal?.aborted) {
      return;
    }
    const image =
      (session.connection?.capabilities.promptCapabilities as { image?: unknown } | undefined)?.image === true;
    const basePrompt: unknown[] = input.text ? [{ type: "text", text: input.text }] : [];
    for (const attachment of input.attachments ?? []) {
      if (image && attachment.mediaType.startsWith("image/")) {
        basePrompt.push({ type: "image", mimeType: attachment.mediaType, data: attachment.data });
      }
    }
    // A harness on a computer whose process took its environment at its start is told its key files in words.
    let keyFilesNotice = session.takeKeyFileNotice();
    // One whose idle process Arc ended between turns (cap reclaim or idle timeout) is told that what it left running ended.
    const processEndedNotice = session.takeProcessEndedNotice();
    // A session its adapter no longer holds is opened again once, and the turn sent again: resumed from its stored
    // session, or held with the turn failed (`acp/runtime/resume-held.ts`), never started fresh in its place.
    let reported: string | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const prompt: unknown[] = [
        ...(processEndedNotice ? [{ type: "text", text: processEndedNotice }] : []),
        ...(keyFilesNotice ? [{ type: "text", text: keyFilesNotice }] : []),
        ...basePrompt,
      ];
      // The manager stores the id and current model the session opened on before the prompt goes, from this client's
      // own answer at `session/new` or a resume (`acpSessionId` and `sessionState`), and again when a reopen left it
      // on another.
      if (input.onSessionOpened && session.acpSessionId && session.acpSessionId !== reported) {
        reported = session.acpSessionId;
        const rawModel = sessionModels(session.sessionState).current;
        const access = readHarnessSessionEndpointAccess(session.plan.sessionKey);
        const currentModel = rawModel
          ? harnessEndpointArcModelName(session.plan.definition.id, access, rawModel)
          : undefined;
        await input.onSessionOpened({
          sessionId: reported,
          ...(currentModel ? { currentModel } : {}),
        });
      }
      // A mark left by an earlier attempt (a second try that failed as gone) is not this one's: it would read the next
      // failure of any kind as the session gone.
      session.takeGone();
      // The session is open, its MCP attached and its key files in place: the prompt goes now. A turn aborted on the
      // way here never sent it, and says nothing.
      if (attempt === 0 && input.onPromptSending && !input.signal?.aborted) {
        await input.onPromptSending();
      }
      if (input.signal?.aborted) {
        return;
      }
      session.markPrompted();
      let gone = false;
      let failed = false;
      let done = false;
      for await (const event of runHarnessTurn({
        session,
        prompt,
        ...(input.signal ? { signal: input.signal } : {}),
        ...(this.deps.cancelGraceMs !== undefined ? { cancelGraceMs: this.deps.cancelGraceMs } : {}),
        ...(signInWatch
          ? {
              onFailure: (error: unknown) => {
                if (!session.signInChangedSinceOpened()) {
                  signInWatch.turnFailed(error);
                }
              },
              limitOf: (error: unknown) => signInWatch.limitOf?.(error),
            }
          : {}),
      })) {
        if (attempt === 0 && event.type === "error" && session.takeGone()) {
          gone = true;
          break;
        }
        if (event.type === "error") {
          failed = true;
        } else if (event.type === "done") {
          done = true;
        }
        yield event;
      }
      if (!gone) {
        // A turn that ended well says the sign-in works: its account is signed in, made on its first such turn.
        if (done && !failed && !session.signInChangedSinceOpened()) {
          signInWatch?.turnSucceeded();
        }
        return;
      }
      log.warn(
        `evt=harness-session-gone session=${session.plan.sessionKey} harness=${session.plan.definition.id} action=reopen`,
      );
      this.mcp.relays.get(session.plan.sessionKey)?.closeAll();
      await session.reopenGone(input.signal);
      await this.ensureArcMcpAttached(session, signInWatch, input.signal);
      if (input.signal?.aborted) {
        return;
      }
      await this.reprovisionRemoteKeyFilesIfNeeded(session);
      // Replace the earlier key-file notice so the retried prompt names only the new stream's paths, not removed ones.
      keyFilesNotice = session.takeKeyFileNotice();
    }
  }

  /**
   * Re-ensures a paired-computer session's Vault key files when its own-process stream was replaced inside the turn
   * (`facts-changed`, `session-gone`, `arc-mcp-missing` retry, or a drop after the manager's pre-turn key check), so
   * `takeKeyFileNotice()` always sees the new stream's paths before the prompt is sent.
   */
  private async reprovisionRemoteKeyFilesIfNeeded(session: HarnessLiveSession): Promise<void> {
    if (!session.needsRemoteKeyFilesReprovision()) {
      return;
    }
    try {
      await this.ensureKeyFiles({
        sessionKey: session.plan.sessionKey,
        harness: session.plan.definition.id,
        workdir: session.workingFolder,
      });
      session.markRemoteKeyFilesReprovisioned();
    } catch (error) {
      throw new AcpRuntimeError(
        "ACP_TURN_FAILED",
        error instanceof Error ? error.message : "A key file could not be prepared.",
        { cause: error },
      );
    }
  }

  /**
   * Verifies that a harness known to attach its `stdio-bridge` MCP at open (`mcp.attachesAtOpen`) actually attached
   * before any `session/prompt` is sent (T-137011162840). Fast path is O(1) (`hasAttachedConnection()`), adding nothing
   * measurable to a healthy turn; on a miss, waits briefly, ends the process and retries once via `endProcesses`, and if
   * still unattached ends the process and fails the turn cleanly before prompting.
   */
  private async ensureArcMcpAttached(
    session: HarnessLiveSession,
    signInWatch: HarnessSignInWatch | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const { definition, sessionKey, computer } = session.plan;
    if (
      definition.mcp.arcMcp !== "stdio-bridge" ||
      definition.mcp.attachesAtOpen !== true ||
      !harnessSessionHasArcMcp({ sessionKey })
    ) {
      return;
    }
    const waitMs = this.deps.mcpAttachWaitMs ?? DEFAULT_MCP_ATTACH_WAIT_MS;
    const relay = this.mcp.relays.get(sessionKey);
    if (relay?.hasAttachedConnection()) {
      return;
    }
    if (relay && (await relay.waitForAttached(waitMs))) {
      return;
    }
    log.warn(`evt=harness-mcp-unattached session=${sessionKey} harness=${definition.id} action=retry`);
    await session.endProcesses("arc-mcp-missing");
    relay?.closeAll();
    try {
      await session.ensureCurrent(signal);
    } catch (error) {
      signInWatch?.openFailed(error);
      throw error;
    }
    const retryRelay = this.mcp.relays.get(sessionKey);
    if (retryRelay?.hasAttachedConnection() || (retryRelay && (await retryRelay.waitForAttached(waitMs)))) {
      log.info(`evt=harness-mcp-attached-on-retry session=${sessionKey} harness=${definition.id}`);
      return;
    }
    log.warn(`evt=harness-mcp-unattached session=${sessionKey} harness=${definition.id} action=fail`);
    await session.endProcesses("arc-mcp-missing");
    retryRelay?.closeAll();
    throw arcMcpMissingError({
      harnessDisplayName: definition.displayName,
      ...(computer ? { computerName: computer.name } : {}),
    });
  }

  getCapabilities(): AcpRuntimeCapabilities {
    return CAPABILITIES;
  }

  private reportedModelsOf(session: HarnessLiveSession): {
    availableModels: string[];
    currentModel?: string;
    modelNames?: Record<string, string>;
  } {
    const { definition, sessionKey } = session.plan;
    const access = readHarnessSessionEndpointAccess(sessionKey);
    const arcName = (id: string) => harnessEndpointArcModelName(definition.id, access, id);
    const models = sessionModels(session.sessionState);
    const availableModels = [...new Set(models.available.map(arcName))];
    const modelNames = models.names
      ? Object.fromEntries(Object.entries(models.names).map(([id, name]) => [arcName(id), name]))
      : undefined;
    return {
      availableModels,
      ...(models.current ? { currentModel: arcName(models.current) } : {}),
      ...(modelNames ? { modelNames } : {}),
    };
  }

  async readLiveModels(input: {
    handle: AcpRuntimeHandle;
    refresh?: boolean;
  }): Promise<{ availableModels: string[]; currentModel?: string; modelNames?: Record<string, string> }> {
    const session = await this.sessionFor(input.handle);
    const endUse = session.beginUse();
    try {
      const signInWatch = this.signInWatch(session.plan);
      try {
        if (input.refresh && session.started && !session.wasPrompted) {
          this.mcp.relays.get(session.plan.sessionKey)?.closeAll();
          await session.reopenFresh("own-model-list-refresh");
        } else {
          await session.ensureCurrent();
        }
      } catch (error) {
        signInWatch?.openFailed(error);
        throw error;
      }
      return this.reportedModelsOf(session);
    } finally {
      endUse();
    }
  }

  async getStatus(input: { handle: AcpRuntimeHandle }): Promise<AcpRuntimeStatus> {
    const session = this.sessions.get(input.handle.sessionKey);
    if (!session) {
      // The manager reads this as a handle to start again, which resumes the stored session.
      return { summary: "status=no-session", details: { status: "no-session" } };
    }
    const { sessionKey } = session.plan;
    const { availableModels, currentModel, modelNames } = this.reportedModelsOf(session);
    const efforts = sessionEfforts(session.sessionState);
    const status = session.alive ? "alive" : "idle";
    // A session that has not opened yet (it opens at its first turn) has no id to report.
    const ids = session.acpSessionId
      ? { backendSessionId: session.acpSessionId, agentSessionId: session.acpSessionId }
      : {};
    return {
      summary: `status=${status}${session.acpSessionId ? ` sessionId=${session.acpSessionId}` : ""}`,
      ...ids,
      ...(availableModels.length > 0 ? { availableModels } : {}),
      ...(currentModel ? { currentModel } : {}),
      ...(modelNames ? { modelNames } : {}),
      ...(efforts ? { availableEfforts: efforts.available } : {}),
      ...(efforts?.current ? { currentEffort: efforts.current } : {}),
      details: {
        status,
        ...(session.sessionState.currentModeId ? { mode: session.sessionState.currentModeId } : {}),
        ...this.signInWatches.get(sessionKey)?.details(this.deps.ownSignIn?.now?.() ?? Date.now()),
      },
    };
  }

  async setMode(input: { handle: AcpRuntimeHandle; mode: string }): Promise<void> {
    await this.withCurrentSession(input.handle, (session) => this.setModeOn(session, input.mode.trim()));
  }

  private async setModeOn(session: HarnessLiveSession, mode: string): Promise<void> {
    const readOnly = session.plan.definition.reach.readOnly;
    if (session.plan.readOnly && readOnly?.via === "acp-mode" && mode !== readOnly.mode) {
      throw new AcpRuntimeError(
        "ACP_BACKEND_UNSUPPORTED_CONTROL",
        `This ${session.plan.definition.displayName} session is read-only, so it stays in its ${readOnly.mode} mode.`,
      );
    }
    await this.control(session, `session/set_mode for mode "${mode}"`, () =>
      session.request("session/set_mode", { modeId: mode }),
    );
    session.recordMode(mode);
  }

  async setConfigOption(input: { handle: AcpRuntimeHandle; key: string; value: string }): Promise<void> {
    await this.withCurrentSession(input.handle, (session) => this.setConfigOptionOn(session, input));
  }

  private async setConfigOptionOn(session: HarnessLiveSession, input: { key: string; value: string }): Promise<void> {
    const { definition, sessionKey } = session.plan;
    const key = input.key.trim();
    const value =
      key === "model"
        ? harnessEndpointModelValue(
            definition.id,
            readHarnessSessionEndpointAccess(sessionKey),
            bareModel(input.value.trim()),
          )
        : input.value.trim();
    if (key === "model" && !findConfigOption(session.sessionState, "model")) {
      // An adapter with no model option lists its models in ACP's older `models` field and takes one with
      // `session/set_model` (Gemini CLI 0.70.0).
      if (session.sessionState.legacyModels) {
        await this.control(session, `session/set_model for "${value}"`, () =>
          session.request("session/set_model", { modelId: value }),
        );
        session.recordLegacyModel(value);
        return;
      }
      // One that offers no model at all picks its own: Copilot CLI on a Copilot Free sign-in took a model set anyway
      // and then failed every turn ("Model ... is not available", a test instance, 22 Nov 2026). Nothing is sent.
      log.info(
        `evt=harness-model-not-offered session=${sessionKey} harness=${definition.id} model=${JSON.stringify(value)}`,
      );
      return;
    }
    // The manager names effort by its ACP category; the adapter knows the option by its own id
    // (codex-acp's `reasoning_effort`, Claude Code's `effort`).
    const configId =
      findConfigOption(session.sessionState, key)?.id ??
      (key === HARNESS_EFFORT_CATEGORY && definition.effort.via === "acp-option" ? definition.effort.id : undefined) ??
      key;
    const answer = await this.control(session, `session/set_config_option for "${configId}"="${value}"`, () =>
      session.request("session/set_config_option", { configId, value }),
    );
    session.recordOption(configId, value, answer);
  }

  async describeAgent(input: { agent: string }): Promise<AcpAgentSource | undefined> {
    const definition = this.definitionOf(input.agent);
    return definition ? classifyAgentCommand(definition.acp.command) : undefined;
  }

  async agentCommand(input: { agent: string }): Promise<string | undefined> {
    return this.definitionOf(input.agent)?.acp.command;
  }

  async explainAgentStartFailure(input: { agent: string; message: string }): Promise<string | undefined> {
    const definition = this.definitionOf(input.agent);
    return definition
      ? describeAdapterFetchFailure({ harness: definition.id, command: definition.acp.command, text: input.message })
      : undefined;
  }

  async doctor(): Promise<AcpRuntimeDoctorReport> {
    return {
      ok: true,
      message:
        `Arc's ACP client is running (${this.sessions.size} open sessions, ${this.pool.size} adapter processes).` +
        describeNodeProcessStreamSlots(nodeProcessStreamSlots(), (nodeId) => this.streamLimitCap(nodeId)),
    };
  }

  /** Whether the harness takes Arc's MCP at all, so its sessions are minted a credential (`harness-mcp.ts`). */
  connectsPlayerOneMcp(input: { agent: string }): boolean {
    return this.definitionOf(input.agent) !== undefined;
  }

  /**
   * Whether this open session has Arc's MCP where it runs: it holds a credential, which every harness takes, on this
   * installation and on a paired computer. Its first prompt follows this.
   */
  sessionHasPlayerOneMcp(input: { handle: AcpRuntimeHandle }): boolean {
    const session = this.sessions.get(input.handle.sessionKey);
    return session ? harnessSessionHasArcMcp({ sessionKey: session.plan.sessionKey }) : false;
  }

  routesThroughEndpoint(input: { agent: string }): boolean {
    return harnessRoutesThroughEndpoint(input.agent);
  }

  async removeAgentHomes(input: { agentId: string; computer: { name: string; nodeId: string } }): Promise<string[]> {
    const computer = this.deps.computer;
    if (!computer) {
      throw new Error("this installation reaches no paired computer");
    }
    if (!computer.facts(input.computer.nodeId).connected) {
      throw new Error(`${input.computer.name} is not connected`);
    }
    return await sidekickPlace(input.computer, computer).removeAgentHomes(input.agentId);
  }

  computerSupportsOpenKeys(nodeId: string): boolean {
    return this.deps.computer?.facts(nodeId).openKeys === true;
  }

  deliversSystemPrompt(input: { agent: string }): boolean {
    const via = this.definitionOf(input.agent)?.systemPrompt.via;
    return via !== undefined && via !== "first-prompt";
  }

  placeOs(input: { handle: AcpRuntimeHandle }): PlaceOs {
    return (this.sessions.get(input.handle.sessionKey)?.computerPlace ?? this.gateway).facts.os;
  }

  async cancel(input: { handle: AcpRuntimeHandle; reason?: string }): Promise<void> {
    await this.sessions.get(input.handle.sessionKey)?.notify("session/cancel");
  }

  offersSteering(input: { handle: AcpRuntimeHandle }): boolean {
    const session = this.sessions.get(input.handle.sessionKey);
    const connection = session?.connection;
    return Boolean(
      session && connection?.alive && harnessOffersSteering(session.plan.definition, connection.initialize),
    );
  }

  /**
   * Adds `text` to the session's running turn without cancelling it (`steering.ts`): via a second `session/prompt`
   * when the harness declares `acp.steering.via === "session-prompt"`, or via `_session/steering` where its adapter
   * advertises `_meta.steering.supported`.
   */
  async steer(input: {
    handle: AcpRuntimeHandle;
    text: string;
    doNotCutToolCalls?: boolean;
    withdrawn?: () => boolean;
  }): Promise<AcpSteerOutcome> {
    const session = this.sessions.get(input.handle.sessionKey);
    // The manager asks only while it holds a running turn, which it registers before the session has opened and sent
    // its prompt: a steer in that window waits for the prompt to go rather than finding no turn, which would send the
    // message as a prompt that cuts the turn just starting.
    if (session && !session.inTurn) {
      await waitForTurnStart(session, this.deps.steerTurnStartWaitMs ?? STEER_TURN_START_WAIT_MS);
    }
    if (input.withdrawn?.()) {
      return "no-turn";
    }
    if (!session?.inTurn) {
      return "no-turn";
    }
    if (!this.offersSteering(input)) {
      return "unsupported";
    }
    // Arc's own memory nudge never cuts a call: with one running as it would be written, it waits for the next seam.
    if (session.nudgeRefusedNow(input.text)) {
      log.info(`evt=harness-nudge-held session=${input.handle.sessionKey} calls=${session.toolCallsInFlight.length}`);
      return "no-turn";
    }
    // A non-urgent system notice (such as `run-result`) never cuts an in-flight tool call on a harness whose steer
    // interrupts running calls (`acp.steerCutsToolCalls`, e.g. Claude Code; T-1201 review P2-1): return `unsupported`
    // so the notice waits for the turn to end instead of inviting a duplicate tool re-run.
    if (
      input.doNotCutToolCalls &&
      session.plan.definition.acp.steerCutsToolCalls &&
      session.toolCallsInFlight.length > 0
    ) {
      log.info(
        `evt=harness-steer-deferred-for-tool-call session=${input.handle.sessionKey} calls=${session.toolCallsInFlight.length}`,
      );
      return "unsupported";
    }
    const text = steerTextWithCutNote({
      definition: session.plan.definition,
      text: input.text,
      toolCallsInFlight: session.toolCallsInFlight,
    });
    if (usesSessionPromptSteering(session.plan.definition)) {
      return await session.steerTurn(text, input.withdrawn);
    }
    try {
      const outcome = readSteerOutcome(await session.request(HARNESS_STEER_METHOD, steerRequestParams(text)));
      if (outcome === "injected") {
        session.markSteered();
      }
      return outcome;
    } catch (error) {
      // The code only: an adapter's error may quote the message, and message content never reaches a log.
      const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
      log.warn(
        `evt=harness-steer-failed session=${input.handle.sessionKey} harness=${session.plan.definition.id} ` +
          `code=${typeof code === "number" || typeof code === "string" ? code : "none"}`,
      );
      return "failed";
    }
  }

  /**
   * Ends what the session runs, its own adapter process included, and keeps it to open again, resumed, at its next
   * turn: a stop or a halt between turns (`AcpSessionManager.endSessionProcesses`). A turn running is left alone: its
   * own stop ends it (`turn.ts`).
   */
  async endProcesses(input: { handle: AcpRuntimeHandle; reason: string }): Promise<boolean> {
    const session = this.sessions.get(input.handle.sessionKey);
    if (!session?.connection || session.idleSince() === undefined) {
      return false;
    }
    await session.endProcesses(input.reason);
    return true;
  }

  /** Marks an idle own-process session as done so its process is reaped after `doneProcessIdleMs`. */
  markSessionDoneIdle(input: { handle: AcpRuntimeHandle }): boolean {
    if (this.doneProcessIdleMs <= 0) {
      return false;
    }
    const session = this.sessions.get(input.handle.sessionKey);
    if (!session) {
      return false;
    }
    const marked = session.markDoneIdle();
    if (marked) {
      this.startIdleSweepIfNeeded();
    }
    return marked;
  }

  /** Whether `sessionKey` currently holds a live open process stream on this runtime. */
  hasLiveSessionStream(input: { sessionKey: string }): boolean {
    return this.sessions.get(input.sessionKey)?.alive === true;
  }

  /** Whether paired computer `nodeId` is currently connected according to this runtime's computer deps. */
  isComputerConnected(nodeId: string): boolean {
    return this.sessionDeps.computer ? this.sessionDeps.computer.facts(nodeId).connected : true;
  }

  /** Waits until a paired computer connects; undefined when this runtime cannot hear one connect. */
  get waitForComputerConnected(): AcpRuntime["waitForComputerConnected"] {
    return this.sessionDeps.computer?.waitForConnected;
  }

  /** Per-computer Sidekick process stream cap used for FIFO queue admission (observed refusal > advertised cap > 16). */
  streamLimitCap(nodeId?: string): number {
    const advertised =
      this.deps.streamLimitCap ?? (nodeId ? this.sessionDeps.computer?.facts(nodeId).streamLimit : undefined);
    if (nodeId) {
      return resolveNodeProcessStreamLimit(nodeId, advertised);
    }
    return parseSidekickProcessStreamLimit(advertised) ?? SIDEKICK_STREAM_LIMIT_COUNT;
  }

  /** The manager's turn holds the session in use from its start, before `runTurn` (`AcpRuntime.holdForTurn`). */
  holdForTurn(input: { handle: AcpRuntimeHandle }): () => void {
    return this.sessions.get(input.handle.sessionKey)?.beginUse() ?? (() => {});
  }

  async close(input: { handle: AcpRuntimeHandle; reason: string }): Promise<void> {
    const session = this.sessions.get(input.handle.sessionKey);
    this.sessions.delete(input.handle.sessionKey);
    this.signInWatches.delete(input.handle.sessionKey);
    clearLiveHarnessSteps(input.handle.sessionKey);
    if (this.sessions.size === 0) {
      this.stopIdleSweep();
    }
    if (session) {
      await session.close();
    } else {
      await this.seatHooks.release(input.handle.sessionKey, input.reason || "closed").catch(() => {});
    }
    await closeArcMcpRelay(this.mcp, input.handle.sessionKey);
  }

  /**
   * Ends adapter processes of own-process harness sessions that have been done-idle past `doneProcessIdleMs` or
   * idle past `ownProcessIdleMs`, keeping each session resumable at its next turn. Also renews live machine seats
   * and frees seats whose process died. Never touches a session in use (`idleSince() === undefined`).
   */
  async sweepIdleOwnProcesses(): Promise<number> {
    if (this.idleSweepRunning) {
      return 0;
    }
    this.idleSweepRunning = true;
    let released = 0;
    try {
      const now = this.now();
      for (const session of Array.from(this.sessions.values())) {
        if (!harnessNeedsOwnProcess(session.plan.definition) || !session.connection) {
          continue;
        }
        const doneAt = session.doneIdleAt();
        if (this.doneProcessIdleMs > 0 && doneAt !== undefined && now - doneAt >= this.doneProcessIdleMs) {
          if (await session.releaseDone()) {
            released += 1;
          }
          continue;
        }
        if (this.ownProcessIdleMs <= 0) {
          continue;
        }
        const idleSince = session.idleSince();
        if (idleSince === undefined || now - idleSince < this.ownProcessIdleMs) {
          continue;
        }
        if (await session.releaseIdle()) {
          released += 1;
        }
      }
      await this.seatHooks
        .sweep((sessionKey) => {
          const session = this.sessions.get(sessionKey);
          return session
            ? { alive: session.alive, started: session.started, inUse: session.idleSince() === undefined }
            : undefined;
        }, this.now)
        .catch(() => {});
      return released;
    } finally {
      this.idleSweepRunning = false;
    }
  }

  private startIdleSweepIfNeeded(): void {
    if (this.idleSweepTimer) {
      return;
    }
    this.idleSweepTimer = setInterval(() => {
      if (this.sessions.size === 0) {
        this.stopIdleSweep();
        return;
      }
      void this.sweepIdleOwnProcesses();
    }, this.ownProcessIdleSweepMs);
    this.idleSweepTimer.unref?.();
  }

  private stopIdleSweep(): void {
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = undefined;
    }
  }

  /** Ends every session and adapter process: the gateway is stopping. */
  async stop(): Promise<void> {
    this.stopIdleSweep();
    // What the restart is about to end, kept for the next boot to tell each harness between turns
    // (`gateway/harness-work-lost.ts`). Synchronous, and never in the way of the stop.
    try {
      (this.deps.recordAtStop ?? recordHarnessSessionsAtStop)(
        [...this.sessions.values()].map((session) => ({
          sessionKey: session.plan.sessionKey,
          harness: session.plan.definition.id,
          inTurn: session.inTurn,
        })),
      );
    } catch (error) {
      log.warn(`evt=harness-stop-record-failed error=${error instanceof Error ? error.name : "unknown"}`);
    }
    this.sessions.clear();
    await this.seatHooks.releaseAll("runtime-stop").catch(() => {});
    await this.pool.stopAll();
    for (const relay of this.mcp.relays.values()) {
      relay.closeAll();
    }
    this.mcp.relays.clear();
    await this.mcp.sockets.closeAll();
  }

  private definitionOrThrow(agent: string): HarnessDefinition {
    const definition = this.definitionOf(agent);
    if (!definition) {
      throw initError(`Arc runs no coding harness named "${agent}".`);
    }
    return definition;
  }

  private reusable(
    session: HarnessLiveSession,
    plan: HarnessSessionPlan,
    resumeSessionId: string | undefined,
  ): boolean {
    const current = session.plan;
    return (
      current.definition.id === plan.definition.id &&
      current.cwd === plan.cwd &&
      current.mode === plan.mode &&
      current.readOnly === plan.readOnly &&
      JSON.stringify(current.computer ?? null) === JSON.stringify(plan.computer ?? null) &&
      (resumeSessionId === undefined || resumeSessionId === session.acpSessionId)
    );
  }

  private handleOf(session: HarnessLiveSession): AcpRuntimeHandle {
    const { plan } = session;
    // A new session opens at its first turn, so its handle carries no id until then; the manager reads it after.
    const ids = session.acpSessionId
      ? { backendSessionId: session.acpSessionId, agentSessionId: session.acpSessionId }
      : {};
    const cwd = session.workingFolder;
    const state: HarnessHandleState = {
      name: plan.sessionKey,
      agent: plan.definition.id,
      cwd,
      mode: plan.mode,
      ...ids,
      ...(plan.computer ? { computer: plan.computer } : {}),
    };
    return {
      sessionKey: plan.sessionKey,
      backend: ARC_ACP_BACKEND_ID,
      runtimeSessionName: encodeHarnessHandle(state),
      ...(cwd ? { cwd } : {}),
      ...ids,
    };
  }

  /**
   * The open session a handle names. One this runtime does not hold (closed, or the gateway started again since) is
   * refused: opened from the handle alone it would lack its read-only flag, its MCP servers and its hand-over, the
   * least safe defaults (security review of `arc/ha-int` 60122f12a3, L14). The manager ensures it again: its status
   * answers `no-session`, which clears the handle it keeps.
   */
  private async sessionFor(handle: AcpRuntimeHandle): Promise<HarnessLiveSession> {
    const existing = this.sessions.get(handle.sessionKey);
    if (existing) {
      return existing;
    }
    throw initError(
      "This harness session is not open here, so it is opened again by its start, with its settings, not from its handle.",
    );
  }

  private async currentSession(handle: AcpRuntimeHandle): Promise<HarnessLiveSession> {
    return await this.withCurrentSession(handle, async (session) => session);
  }

  /**
   * `run` on the session, opened and current, held in use from before it opens until `run` is done: a control's own
   * request included, so a paired computer's full cap never lets its process go mid-request.
   */
  private async withCurrentSession<T>(
    handle: AcpRuntimeHandle,
    run: (session: HarnessLiveSession) => Promise<T>,
  ): Promise<T> {
    const session = await this.sessionFor(handle);
    const endUse = session.beginUse();
    try {
      await session.ensureCurrent();
      return await run(session);
    } finally {
      endUse();
    }
  }

  /** A control's answer; an adapter refusing it is typed as an unsupported control naming what it refused. */
  private async control<T>(session: HarnessLiveSession, what: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const { definition, sessionKey } = session.plan;
      // An adapter's answer may quote what it was sent: the session's own secrets are taken out first.
      const scrub = (text: string) => withoutHarnessSessionSecrets(sessionKey, text);
      if (isHarnessControlRejection(error)) {
        throw new AcpRuntimeError(
          "ACP_BACKEND_UNSUPPORTED_CONTROL",
          scrub(`${definition.id} rejected ${what}: ${error instanceof Error ? error.message : String(error)}`),
          { cause: error },
        );
      }
      throw new AcpRuntimeError(
        "ACP_TURN_FAILED",
        scrub(
          describeHarnessFailure({
            harness: definition.id,
            command: definition.acp.command,
            error,
            endpoint: harnessFailureEndpoint(sessionKey),
          }),
        ),
        { cause: error },
      );
    }
  }
}
