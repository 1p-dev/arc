/**
 * One harness session on a live connection: how it opens (`session/new`, or `session/resume` or `session/load` of the
 * ACP session id the manager stored), how it keeps current, and how it ends.
 *
 * A new session opens at its first turn, not when the manager ensures it: by then the turn has settled the session's
 * endpoint key, model and key files, so it opens once with all of them (live check, 21 Nov: a session opened at the
 * ensure was opened again at its first turn for the key made meanwhile, and that reopen resumed a session nobody had
 * prompted, which Claude Code and Codex refuse). A session the manager resumes by its stored id opens at once, so a
 * resume that fails reaches the manager, which falls back to a fresh session and sends the hand-over again.
 *
 * It keeps current before every turn (`ensureCurrent`). When its adapter has gone it opens again on a new one, from
 * the same ACP session id. When its own facts changed since it opened (a key file written after a stop, an endpoint
 * key made again), it opens again with the new ones: on a shared adapter by resuming the same session with new
 * parameters (Claude Code's adapter rebuilds that session's own process when they differ and leaves its siblings
 * alone), on one of its own by starting the process again. A session that has had no prompt yet is never resumed: it
 * opens fresh, since an adapter keeps no session it was never prompted in. A resume that fails opens a fresh session
 * in its place, the hand-over in it, and says so in the log (the risk list's "prefer the recorded id, fresh on
 * failure"). After any reopen the mode and options it was set to are set again, since an adapter may load a session
 * back on its defaults (Codex's model and mode, lane F).
 *
 * A stop ends only this session (`endProcesses`): its own adapter process, or, on a shared adapter, its ACP session
 * and the processes that carry its tag. Never a sibling's.
 *
 * What it hears between Arc's turns, a turn the harness started on its own, goes to its own-turn record
 * (`own-turn.ts`), so the chat shows it; what it replays while it opens again is its history and goes nowhere.
 */

import { randomBytes } from "node:crypto";
import { rememberOwnOfferedModels } from "../../agents/harness-chat-model/own-offered-models.js";
import { harnessSignIn } from "../../agents/harnesses/sign-in.js";
import { type HarnessDefinition, harnessOwnDefaultModel } from "../../canon/harnesses/index.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { notifyNodeProcessStreamSlotIdle, type NodeProcessStreamHolder } from "../../infra/node-process-streams.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { hasHarnessKeyFileSink } from "../../vault/harness-key-files-remote.js";
import type { OwnSignInRestart } from "../control-plane/own-sign-in-restart.js";
import { type HarnessNudgeDeliver, HarnessNudges } from "../harness-nudge/engine.js";
import { tellLeadOfRefusedPermission } from "../harness-permission-refused-notice.js";
import { currentHarnessSeatGeneration, resolveAgentHarnessSeat } from "../harness-seat.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import { resumeHeldError } from "../runtime/resume-held.js";
import type {
  AcpRuntimeComputer,
  AcpRuntimeMcpServer,
  AcpRuntimeSessionMode,
  AcpSteerOutcome,
} from "../runtime/types.js";
import { ArcMcpOverAcp, arcMcpGoesOverAcp } from "./arc-mcp-over-acp.js";
import type { ArcMcpForSession } from "./arc-mcp.js";
import { HarnessComputerSide, type HarnessComputerDeps } from "./computer-session.js";
import type { HarnessConnection, SessionListener } from "./connection.js";
import { type HarnessContextFillDeps, HarnessContextFillRecorder } from "./context-fill.js";
import { harnessNeedsOwnProcess } from "./delivery.js";
import { clearLiveHarnessSteps, recordLiveHarnessSteps } from "./harness-steps.js";
import type { relayArcMcpMessage } from "./mcp-over-acp.js";
import { type HarnessOwnTurnRecorder, HarnessOwnTurns } from "./own-turn.js";
import type { HarnessPlace } from "./place/types.js";
import { HARNESS_SESSION_TAG_ENV, harnessSessionTag, withoutHarnessSessionSecrets } from "./session-facts.js";
import { type PreparedHarnessOpen, prepareHarnessOpen } from "./session-open-plan.js";
import { holdHarnessSessionSecret } from "./session-secrets.js";
import {
  findConfigOption,
  type HarnessSessionState,
  sessionModels,
  sessionStateAfterUpdate,
  sessionStateFromAnswer,
} from "./session-state.js";
import { type HarnessSubagentRecorder, HarnessSubagentSessions } from "./subagent-sessions.js";
import { ToolCallsInFlight } from "./tool-calls-in-flight.js";
import type { AcpChannelKeyFiles, AcpLaunch, AcpLaunchKey, AcpTransport } from "./transport.js";
import { describeHarnessFailure, harnessFailureEndpoint } from "./turn-failure.js";

const log = createSubsystemLogger("harness-client");

/** What a session is asked to be: who, where, with what hand-over and access. Fixed for the handle's life. */
export type HarnessSessionPlan = {
  sessionKey: string;
  definition: HarnessDefinition;
  mode: AcpRuntimeSessionMode;
  cwd: string;
  additionalDirectories: readonly string[];
  systemPrompt?: string;
  readOnly: boolean;
  /** The MCP servers the session's agent selected (lane D), sent again at every reopen. */
  mcpServers: readonly AcpRuntimeMcpServer[];
  /** The paired computer it runs on (`computer-session.ts`); absent on this instance. `cwd` is unused then. */
  computer?: AcpRuntimeComputer;
};

export type LiveSessionDeps = {
  /** A connection: the shared one for `poolKey` (opened when there is none), or, without a key, one of its own. */
  connect(params: {
    definition: HarnessDefinition;
    poolKey?: string;
    launch: AcpLaunch;
    transport?: AcpTransport;
  }): Promise<HarnessConnection>;
  /** The session left the connection (closed, or moved to another). */
  release(connection: HarnessConnection, poolKey: string | undefined): void;
  /**
   * Arc's own MCP for the session as its harness's route says (`arc-mcp.ts`): the servers its `session/new` lists and
   * the variables its own process gets.
   */
  arcMcp(params: {
    plan: HarnessSessionPlan;
    overAcp: ArcMcpOverAcp | undefined;
    /** The session's side on a paired computer, which writes Arc's files there; absent on this instance. */
    computerSide: HarnessComputerSide | undefined;
  }): Promise<ArcMcpForSession>;
  /** How Arc's MCP answers inside the connection (`arc-mcp-over-acp.ts`); the gateway's own route when absent. */
  relayMcp?: typeof relayArcMcpMessage;
  /** Where a shared adapter process runs; a session's own runs in the session's folder. */
  sharedProcessCwd(): string;
  /** How a paired computer is reached; none where the gateway reaches none (a test, a minimal gateway). */
  computer?: HarnessComputerDeps;
  /** Where the session's context fill is read and written; its row by default (`context-fill.ts`). */
  contextFill?: HarnessContextFillDeps;
  /** How a memory nudge is steered into its running turn (`acp/harness-nudge/deliver.ts`); none sends no nudges. */
  nudge?: HarnessNudgeDeliver;
  /** Whether a session belongs to an arc (for the periodic drift reminder); omitted means not in an arc. */
  isInArc?: (sessionKey: string) => boolean | Promise<boolean>;
  /** Identity-only connected repository names (`owner/repo`) for resolving bare R2 repo paths off `heard()`. */
  readConnectedRepos?: () => readonly string[] | Promise<readonly string[]>;
  /** Where a turn the harness starts on its own is recorded (`own-turn.ts`); none records nothing. */
  ownTurns?: HarnessOwnTurnRecorder;
  /**
   * Which of this gateway's harness sessions a process on this machine belongs to, for a peer's message: by its place
   * in a session's process tree, and started by `startedBy` (`session-processes.ts`).
   */
  sessionOfProcess?: (pid: number, startedBy?: number) => string | undefined;
  /** Where the harness's own subagents are kept as sessions of their own (`subagent-sessions.ts`); none keeps none. */
  subagents?: HarnessSubagentRecorder;
  /**
   * Whether a session of the harness starting now reports to its maker and loads its maker's connectors
   * (`gateway/harness-pool/reporting.ts`); both off, the default, when absent.
   */
  reporting?: (harness: HarnessDefinition["id"]) => { reporting: boolean; connectors: boolean };
  /**
   * Throws when a harness on its own sign-in may not start a process on the session's computer now
   * (`acp/control-plane/own-sign-in-restart.ts`); every start of one asks it. Nothing is asked when absent.
   */
  checkOwnSignIn?: (restart: OwnSignInRestart) => Promise<void>;
  /**
   * When the sign-in a harness runs on last changed on its computer (`gateway/harness-pool/machine-sessions.ts`). A
   * process started before that is started again at the session's next turn. Never when absent.
   */
  signInChangedAt?: (signIn: { harness: string; nodeId: string; home?: string }) => number | undefined;
  /** Clock for idle tracking and process-ended notices; `Date.now` when absent. */
  now?: () => number;
  /** Acquires or renews the session's configured machine seat right before spawning a process. */
  acquireSeat?: (sessionKey: string, signal?: AbortSignal) => Promise<number | undefined> | Promise<void>;
  /** Releases the session's configured machine seat when its process ends, closes, or exits. */
  releaseSeat?: (sessionKey: string, why: string, expectedGeneration?: number) => Promise<void>;
  /** Re-ensures Vault key files onto a freshly reopened remote stream (`open-keys` pre-spawn staging). */
  ensureKeyFiles?: (input: { sessionKey: string; harness: string; workdir: string }) => Promise<unknown>;
  secretValues?: (sessionKey: string) => Promise<readonly string[]>;
};

/** A turn's sink: what the session hears while a turn runs, and its mid-turn prompt steer when declared (`turn.ts`). */
export type TurnSink = {
  update(update: unknown): void;
  lost(reason: string): void;
  steerPrompt?: (text: string, withdrawn?: () => boolean) => Promise<AcpSteerOutcome>;
  onSteered?: () => void;
};

type Opened = {
  connection: HarnessConnection;
  poolKey: string | undefined;
  signature: string;
  unlisten: () => void;
  seatGeneration?: number;
  /** When its sign-in was checked for this process: one that changed since is not the one that was checked. */
  connectedAt: number;
};

export class HarnessLiveSession {
  private opened: Opened | undefined;
  private state: HarnessSessionState = { configOptions: [] };
  private sink: TurnSink | undefined;
  /** The running turn's tool calls that have not finished, for the steer (`steer-cut-note.ts`). */
  private readonly turnToolCalls = new ToolCallsInFlight();
  /** Turns the harness starts on its own, between Arc's. */
  private readonly ownTurns: HarnessOwnTurns;
  /** The harness's own subagents, as sessions of their own. */
  private readonly subagents: HarnessSubagentSessions;
  /** How full its context is and when it last searched memory, for the memory nudges (`context-fill.ts`). */
  private readonly contextFill: HarnessContextFillRecorder;
  /** Arc's memory nudges, steered in at a seam of its turns (`acp/harness-nudge/engine.ts`). */
  private readonly nudges: HarnessNudges | undefined;
  /** The text of the nudge being steered now, which the steer refuses while a call runs (`nudgeRefusedNow`). */
  private nudgeSending: string | undefined;
  /** While it opens (a load replays its history), what it hears is no turn. */
  private opening = false;
  private closing = false;
  /** The folders its listener holds it to, which its subagents' approval prompts follow too. */
  private listenFolders: readonly string[] | undefined;
  private lostReason: string | undefined;
  /** Whether it has had a prompt (or was opened from a stored id, which had): only such a session is ever resumed. */
  private prompted = false;
  /** The mode and options set on it, set again after any reopen. */
  private readonly applied = {
    mode: undefined as string | undefined,
    options: new Map<string, string>(),
    /** A model set with ACP's older `session/set_model`, for an adapter with no model option (Gemini CLI). */
    legacyModel: undefined as string | undefined,
  };
  /** What a session on a paired computer needs beyond one here. */
  private readonly computerSide: HarnessComputerSide | undefined;
  /** Arc's MCP inside the ACP connection, for a harness that takes it so, here and on a computer. */
  private readonly arcMcp: ArcMcpOverAcp | undefined;
  /** A connection opened for a key written before the session opened, which its open then takes. */
  private pending:
    | { connection: HarnessConnection; poolKey: string | undefined; installed?: boolean; openedConnId?: string }
    | undefined;
  /** The key files a turn was last told of, for a harness on a computer that cannot take them in its environment. */
  private toldKeyFiles = "";
  /** The connection currently serving `arcMcp`, so detaching a stale connection never drops a newer one. */
  private attachedArcMcp: HarnessConnection | undefined;
  /** Whether this session's remote key-file sink was invalidated after its stream ended and has not been rewritten yet. */
  private remoteKeyFilesInvalidated = false;
  /** Its adapter answered that it holds no such session (ACP's `Resource not found`): it is opened again once. */
  private gone = false;
  /**
   * The password of the HTTP server the session's own adapter serves on loopback, for a harness that serves one
   * (`acp.serverPasswordEnv`): random, the same for the session's whole life here, never logged.
   */
  private readonly serverPassword: string | undefined;
  /** Forgets the server password as one of the session's secrets its chat is masked of (`session-secrets.ts`). */
  private readonly releaseOnClose: () => void;
  /** Removes this session's isolated per-session endpoint home when the session ends or dies before opening. */
  private cleanupSessionHome: (() => Promise<void>) | undefined;
  /** Arc's uses of it under way: a turn from its start (before it opens) to its end, a control (`beginUse`). */
  private uses = 0;
  /** When it was last let go by a use, or made: how long it has been idle, for a reclaim or idle release. */
  private lastUsedAt: number;
  /** When its last turn ended with no open wait, for fast done-session reaping (`acp.runtime.doneProcessIdleSeconds`). */
  private doneIdleSince: number | undefined;
  /** Why and when Arc last ended its idle process between turns, until its next turn is told (`takeProcessEndedNotice`). */
  private processEndedNotice: { at: number; reason: "reclaimed" | "idle" | "done" | "sign-in-changed" } | undefined;
  /** When the check of its sign-in before its last connection began (`Opened.connectedAt`). */
  private connectAskedAt = 0;
  /** When its sign-in was last asked about (`checkOwnSignIn`). */
  private signInAskedAt = 0;

  private constructor(
    readonly plan: HarnessSessionPlan,
    private readonly deps: LiveSessionDeps,
    /** The adapter's ACP session id; empty until it opened. */
    private sessionId: string,
  ) {
    this.lastUsedAt = this.now();
    if (plan.computer) {
      if (!deps.computer) {
        throw new AcpRuntimeError(
          "ACP_SESSION_INIT_FAILED",
          `This gateway reaches no paired computer, so ${plan.definition.displayName} cannot start on ${plan.computer.name}.`,
        );
      }
      this.computerSide = new HarnessComputerSide(
        plan.computer,
        plan,
        deps.computer,
        () => this.openForKeys(),
        harnessNeedsOwnProcess(plan.definition) ? (keys) => this.openForKeysWithKeys(keys) : undefined,
      );
    }
    this.arcMcp = arcMcpGoesOverAcp(plan.definition) ? new ArcMcpOverAcp(plan.sessionKey, deps.relayMcp) : undefined;
    this.contextFill = new HarnessContextFillRecorder(plan.sessionKey, plan.definition, deps.contextFill);
    const deliver = deps.nudge;
    this.nudges = deliver
      ? new HarnessNudges(plan.sessionKey, plan.definition, {
          deliver: async (nudge) => {
            this.nudgeSending = nudge.harnessText;
            try {
              return await deliver(nudge);
            } finally {
              this.nudgeSending = undefined;
            }
          },
          callsInFlight: () => (this.sink ? this.turnToolCalls.count : 0),
          ...(deps.isInArc ? { isInArc: deps.isInArc } : {}),
          initialDrift: () => this.contextFill.readDriftState(),
          persistDrift: (state, options) => this.contextFill.recordDriftState(state, options),
          readSearchedRepos: () => this.contextFill.readSearchedRepos(),
          ...(deps.readConnectedRepos ? { readConnectedRepos: deps.readConnectedRepos } : {}),
        })
      : undefined;
    this.ownTurns = new HarnessOwnTurns({
      sessionKey: plan.sessionKey,
      definition: plan.definition,
      ...(deps.ownTurns ? { record: deps.ownTurns } : {}),
      // A process on a paired computer is no process of this machine's.
      ...(deps.sessionOfProcess && !plan.computer ? { sessionOfProcess: deps.sessionOfProcess } : {}),
    });
    this.subagents = new HarnessSubagentSessions({
      parentSessionKey: plan.sessionKey,
      definition: plan.definition,
      ...(deps.subagents ? { record: deps.subagents } : {}),
      rules: () => ({ readOnly: plan.readOnly, ...(this.listenFolders ? { folders: this.listenFolders } : {}) }),
    });
    this.serverPassword = plan.definition.acp.serverPasswordEnv ? randomBytes(24).toString("base64url") : undefined; // secret-scan-ok: made at run time, never written
    this.releaseOnClose = holdHarnessSessionSecret(plan.sessionKey, this.serverPassword);
  }

  /**
   * The session: the stored one opened again at once when `resumeSessionId` is given (a failure throws, for the
   * manager's fallback), or a new one that opens at its first turn.
   */
  static async open(params: {
    plan: HarnessSessionPlan;
    deps: LiveSessionDeps;
    resumeSessionId?: string;
    signal?: AbortSignal;
  }): Promise<HarnessLiveSession> {
    const session = new HarnessLiveSession(params.plan, params.deps, params.resumeSessionId ?? "");
    if (params.resumeSessionId) {
      session.prompted = true;
      session.contextFill.openedFromStoredId();
      try {
        await session.openOnConnection({ resume: true, signal: params.signal });
      } catch (error) {
        await session.close().catch(() => {});
        throw error;
      }
    }
    return session;
  }

  /** Whether it has opened at least once. */
  get started(): boolean {
    return this.opened !== undefined || this.sessionId !== "";
  }

  /** Whether a prompt has been sent to this session (so it must be resumed, never replaced fresh). */
  get wasPrompted(): boolean {
    return this.prompted;
  }

  /** A turn is about to prompt it: from now on it is resumed, never opened fresh. */
  markPrompted(): void {
    this.prompted = true;
  }

  /**
   * Reopens an unprompted session on a fresh adapter connection so a transient partial model list from `session/new`
   * is re-fetched. Does nothing once a prompt has been sent to the session.
   */
  async reopenFresh(why: string): Promise<void> {
    if (this.prompted) {
      return;
    }
    await this.reopen(why);
  }

  /** Its adapter no longer holds it (a prompt answered `Resource not found`): `reopenGone` opens it again. */
  markGone(): void {
    this.gone = true;
  }

  /** Whether its adapter was found not to hold it since this was last asked; read once. */
  takeGone(): boolean {
    const gone = this.gone;
    this.gone = false;
    return gone;
  }

  /**
   * Opens it again after its adapter answered that it holds no such session (its CLI died while the adapter lived on):
   * resumed from its stored session, or held (`acp/runtime/resume-held.ts`): never started fresh in its place.
   */
  async reopenGone(signal?: AbortSignal): Promise<void> {
    await this.reopen("session-gone", signal);
  }

  get acpSessionId(): string {
    return this.sessionId;
  }

  /**
   * Whether a process on this machine is one of this session's own, under its adapter (`processIsSessions`), and
   * started by `startedBy`. Never on a paired computer, whose processes are not this machine's.
   */
  ownsProcess(pid: number, startedBy?: number): boolean {
    if (this.plan.computer || !this.opened) {
      return false;
    }
    return this.opened.connection.ownsProcess({
      pid,
      tag: { name: HARNESS_SESSION_TAG_ENV, value: harnessSessionTag(this.plan.sessionKey) },
      wholeTree: harnessNeedsOwnProcess(this.plan.definition),
      ...(startedBy !== undefined ? { startedBy } : {}),
    });
  }

  /** Where it works: its folder here, or the agent's folder on its computer once it has opened there. */
  get workingFolder(): string {
    return this.computerSide ? (this.computerSide.folder ?? "") : this.plan.cwd;
  }

  /** The paired computer the session runs on, as a place; none on this installation. */
  get computerPlace(): HarnessPlace | undefined {
    return this.computerSide?.where;
  }

  get connection(): HarnessConnection | undefined {
    return this.opened?.connection;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * Arc is using it from now until the answer is called: a turn, from before it opens to its end, or a control. While
   * any use is under way its process is never reclaimed or idle-released (`idleSince`).
   */
  beginUse(): () => void {
    this.uses += 1;
    this.doneIdleSince = undefined;
    let ended = false;
    return () => {
      if (ended) {
        return;
      }
      ended = true;
      this.uses = Math.max(0, this.uses - 1);
      this.lastUsedAt = this.now();
      if (
        this.plan.computer &&
        harnessNeedsOwnProcess(this.plan.definition) &&
        this.opened &&
        this.idleSince() !== undefined
      ) {
        notifyNodeProcessStreamSlotIdle(this.plan.computer.nodeId);
      }
    };
  }

  /**
   * Marks an idle own-process session done (turn ended with no wait set) for fast process reaping.
   * Applies only to harness agents with a machine `seat` configured; unseated harnesses stay on `processIdleMinutes`.
   */
  markDoneIdle(): boolean {
    if (
      !this.opened ||
      !harnessNeedsOwnProcess(this.plan.definition) ||
      this.idleSince() === undefined ||
      resolveAgentHarnessSeat(this.plan.sessionKey) === null
    ) {
      return false;
    }
    if (this.doneIdleSince === undefined) {
      this.doneIdleSince = this.now();
    }
    return true;
  }

  /** Epoch ms since the session entered done-idle, or undefined when busy or not marked done. */
  doneIdleAt(): number | undefined {
    if (this.idleSince() === undefined) {
      return undefined;
    }
    return this.doneIdleSince;
  }

  /** Ends a done own-process session's adapter process while keeping the session resumable. */
  async releaseDone(): Promise<boolean> {
    if (!this.opened || !harnessNeedsOwnProcess(this.plan.definition) || this.doneIdleAt() === undefined) {
      return false;
    }
    this.doneIdleSince = undefined;
    this.processEndedNotice = { at: this.now(), reason: "done" };
    await this.endProcesses("done");
    return true;
  }

  /**
   * Since when nothing has used it (epoch ms), or undefined while something does: one of Arc's uses, a turn's sink, a
   * turn the harness started on its own, an open under way, or a remote key-file write in flight.
   */
  idleSince(): number | undefined {
    if (
      this.uses > 0 ||
      this.sink !== undefined ||
      this.opening ||
      this.ownTurns.running ||
      this.computerSide?.writingKeyFiles
    ) {
      return undefined;
    }
    return this.lastUsedAt;
  }

  /**
   * Ends an idle own-process session's adapter process while keeping its session resumable, and records the notice for
   * its next turn. Never touches a session in use (`idleSince() === undefined`) or a shared-adapter session.
   */
  async releaseIdle(): Promise<boolean> {
    if (!this.opened || !harnessNeedsOwnProcess(this.plan.definition) || this.idleSince() === undefined) {
      return false;
    }
    this.processEndedNotice = { at: this.now(), reason: "idle" };
    await this.endProcesses("idle");
    return true;
  }

  /**
   * Who holds the process stream its adapter runs on, on a paired computer (`infra/node-process-streams.ts`): this
   * session, whose own process an open that hit the computer's cap may end while it is idle, as a stop ends it, to be
   * started again and the session resumed at its next turn. A shared adapter is named by its harness, never reclaimed.
   */
  private streamHolder(poolKey: string | undefined): NodeProcessStreamHolder {
    const computer = this.plan.computer ? { computer: this.plan.computer.name } : {};
    if (poolKey || !harnessNeedsOwnProcess(this.plan.definition)) {
      return { owner: `${this.plan.definition.id} shared adapter`, ...computer };
    }
    return {
      owner: this.plan.sessionKey,
      ...computer,
      idleSince: () => (this.opened ? this.idleSince() : undefined),
      reclaim: async () => {
        // Checked again where nothing can come between the check and the end: a turn that began meanwhile keeps it.
        if (this.idleSince() === undefined) {
          return;
        }
        this.processEndedNotice = { at: this.now(), reason: "reclaimed" };
        await this.endProcesses("reclaimed");
      },
    };
  }

  /**
   * A line for the head of the next prompt after Arc ended this session's idle process between turns (either because a
   * paired computer hit its stream cap, or because the process sat idle past the configured timeout): the harness
   * resumes its conversation, but whatever it left running ended with the process, and it is told so rather than left
   * to think it still runs. Read once.
   */
  takeProcessEndedNotice(): string | undefined {
    const ended = this.processEndedNotice;
    if (!ended) {
      return undefined;
    }
    this.processEndedNotice = undefined;
    const at = new Date(ended.at).toISOString();
    if (ended.reason === "reclaimed") {
      const where = this.plan.computer?.name ?? "its computer";
      return (
        `Arc: at ${at} Arc ended your process on ${where} to free a slot there for another ` +
        "session, and has resumed your conversation in a new one. Any command you left running there has ended; start " +
        "it again if you still need it."
      );
    }
    const place = this.plan.computer ? ` on ${this.plan.computer.name}` : "";
    if (ended.reason === "done") {
      return (
        `Arc: at ${at} Arc ended your process${place} after your last turn finished, and has resumed your ` +
        "conversation in a new one. Any command you left running there has ended; start it again if you still need it."
      );
    }
    if (ended.reason === "sign-in-changed") {
      return (
        `Arc: at ${at} Arc ended your process${place} because its sign-in there changed, and has resumed your ` +
        "conversation in a new one. Any command you left running there has ended; start it again if you still need it."
      );
    }
    return (
      `Arc: at ${at} Arc ended your idle process${place}, and has resumed your conversation in a new one. ` +
      "Any command you left running there has ended; start it again if you still need it."
    );
  }

  /** Whether one of Arc's turns runs on it now: its sink is set from the turn's prompt to its end (`turn.ts`). */
  get inTurn(): boolean {
    return this.sink !== undefined;
  }

  /** The titles of the tool calls of Arc's running turn that have not finished (`tool-calls-in-flight.ts`). */
  get toolCallsInFlight(): string[] {
    return this.sink ? this.turnToolCalls.titles : [];
  }

  /**
   * Whether a steer of `text` must be refused now: it is the memory nudge being sent, and a call of Arc's running turn
   * runs at the moment the steer would be written (`runtime.ts` `steer`). A nudge never cuts a call; it waits for the
   * next seam.
   */
  nudgeRefusedNow(text: string): boolean {
    return this.nudgeSending !== undefined && this.nudgeSending === text && this.turnToolCalls.count > 0;
  }

  get sessionState(): HarnessSessionState {
    return this.state;
  }

  /** Whether the session can take a turn without opening again. */
  get alive(): boolean {
    return Boolean(this.opened?.connection.alive) && this.lostReason === undefined;
  }

  /** Before a turn: opens it the first time, again on a new adapter when it went, or with new facts when they changed. */
  async ensureCurrent(signal?: AbortSignal): Promise<void> {
    if (!this.started) {
      await this.openOnConnection({ resume: false, signal });
      return;
    }
    if (!this.alive) {
      // Not open: its adapter went, or an earlier reopen failed and left it closed.
      await this.reopen(this.opened ? "adapter-gone" : "not-open", signal);
      return;
    }
    if (this.signInChangedSinceOpened()) {
      // Who is signed in there now is read before its process goes (`reopen`): a chat never goes on as another account.
      await this.reopen("sign-in-changed", signal);
      return;
    }
    const next = await this.prepare();
    if (next.signature !== this.opened?.signature) {
      await this.reopen("facts-changed", signal);
    }
  }

  /**
   * Whether its harness's sign-in on its computer changed since its process started. The process still holds the old
   * one, so what a turn on it finds out is not the account's now (`runtime.ts`).
   */
  signInChangedSinceOpened(): boolean {
    const { computer, definition } = this.plan;
    if (!this.opened || !computer || definition.transportMode !== "machine-signed-in") {
      return false;
    }
    const changedAt = this.deps.signInChangedAt?.({
      harness: definition.id,
      nodeId: computer.nodeId,
      ...(computer.home ? { home: computer.home } : {}),
    });
    return changedAt !== undefined && changedAt >= this.opened.connectedAt;
  }

  /** Points what the session hears during a turn at `sink`; undefined between turns. Arc's turn ends one of its own. */
  setSink(sink: TurnSink | undefined): void {
    if (sink) {
      this.doneIdleSince = undefined;
      this.ownTurns.end("prompt");
      this.nudges?.jobStarted();
    }
    this.turnToolCalls.clear();
    this.sink = sink;
  }

  /** Arc's turn ended so: its subagents that never say their own end end with it (`subagent-sessions.ts`). */
  turnEnded(status: "done" | "killed" | "failed"): void {
    this.subagents.turnEnded(status);
    this.nudges?.turnEnded();
    void this.contextFill.turnEnded();
  }

  /** Steers `text` into the running turn by sending a second `session/prompt` (`turn.ts`), when the harness uses that mode. */
  async steerTurn(text: string, withdrawn?: () => boolean): Promise<AcpSteerOutcome> {
    if (!this.sink?.steerPrompt) {
      return "no-turn";
    }
    return await this.sink.steerPrompt(text, withdrawn);
  }

  markSteered(): void {
    this.sink?.onSteered?.();
  }

  async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const connection = this.requireConnection();
    return await connection.request<T>(method, { sessionId: this.sessionId, ...params });
  }

  async notify(method: string, params: Record<string, unknown> = {}): Promise<void> {
    await this.opened?.connection.notify(method, { sessionId: this.sessionId, ...params });
  }

  /** Records a mode set on the session, so a reopen sets it again. */
  recordMode(mode: string): void {
    this.applied.mode = mode;
  }

  /** Records an option set on the session, so a reopen sets it again. */
  /** A model set with `session/set_model`: kept, so a reopened session is set to it again. */
  recordLegacyModel(model: string): void {
    this.applied.legacyModel = model;
    if (this.state.legacyModels) {
      this.state = { ...this.state, legacyModels: { ...this.state.legacyModels, current: model } };
    }
  }

  recordOption(configId: string, value: string, answer: unknown): void {
    this.applied.options.set(configId, value);
    const next = sessionStateFromAnswer(answer).configOptions;
    if (next.length > 0) {
      this.state = { ...this.state, configOptions: next };
    }
  }

  /**
   * Ends what this session runs and nothing else, and leaves it to open again at its next turn: its own adapter
   * process, or its ACP session and its tagged processes on a shared one. Never throws.
   */
  async endProcesses(why: string): Promise<void> {
    this.doneIdleSince = undefined;
    this.ownTurns.end("closed");
    this.subagents.closed();
    const opened = this.opened;
    // Capture the active seat generation BEFORE detaching or awaiting stop() so a slow stop cannot drop a newer turn's seat (F2).
    const seatGen = currentHarnessSeatGeneration(this.plan.sessionKey) ?? opened?.seatGeneration;
    if (!opened) {
      if (this.idleSince() !== undefined) {
        await this.deps.releaseSeat?.(this.plan.sessionKey, why, seatGen).catch(() => {});
      }
      return;
    }
    const ownProcess = harnessNeedsOwnProcess(this.plan.definition);
    this.detach(opened, { streamEnded: ownProcess });
    let ended = 0;
    try {
      if (ownProcess) {
        await opened.connection.stop();
      } else {
        if (opened.connection.hasSessionCapability("close")) {
          await opened.connection.request("session/close", { sessionId: this.sessionId }).catch(() => undefined);
        }
        ended = await opened.connection.stopTagged({
          name: HARNESS_SESSION_TAG_ENV,
          value: harnessSessionTag(this.plan.sessionKey),
        });
      }
    } catch (error) {
      log.warn(
        `evt=harness-session-end-failed session=${this.plan.sessionKey} harness=${this.plan.definition.id} why=${why} error=${JSON.stringify(String(error))}`,
      );
      await this.deps.releaseSeat?.(this.plan.sessionKey, why, seatGen).catch(() => {});
      return;
    }
    await this.deps.releaseSeat?.(this.plan.sessionKey, why, seatGen).catch(() => {});
    log.info(
      `evt=harness-session-processes-ended session=${this.plan.sessionKey} harness=${this.plan.definition.id} why=${why} tagged=${ended}`,
    );
  }

  /** Closes the session for good: its ACP session, and its own adapter process when it has one. */
  async close(): Promise<void> {
    this.closing = true;
    this.doneIdleSince = undefined;
    const seatGen = currentHarnessSeatGeneration(this.plan.sessionKey) ?? this.opened?.seatGeneration;
    this.ownTurns.end("closed");
    this.subagents.closed();
    this.contextFill.closed();
    clearLiveHarnessSteps(this.plan.sessionKey);
    this.releaseOnClose();
    await this.computerSide?.release("closed");
    const pending = this.pending;
    this.pending = undefined;
    if (pending) {
      this.leaveConnection(pending.connection, { streamEnded: !pending.poolKey });
      this.deps.release(pending.connection, pending.poolKey);
      if (!pending.poolKey) {
        await pending.connection.stop().catch(() => {});
      }
    }
    const opened = this.opened;
    if (opened) {
      if (harnessNeedsOwnProcess(this.plan.definition)) {
        this.detach(opened, { streamEnded: true });
        await opened.connection.stop();
      } else {
        if (opened.connection.alive && opened.connection.hasSessionCapability("close")) {
          await opened.connection.request("session/close", { sessionId: this.sessionId }).catch(() => undefined);
        }
        await opened.connection
          .stopTagged({ name: HARNESS_SESSION_TAG_ENV, value: harnessSessionTag(this.plan.sessionKey) })
          .catch(() => 0);
        this.detach(opened);
      }
    }
    await this.deps.releaseSeat?.(this.plan.sessionKey, "closed", seatGen).catch(() => {});
    await this.removeSessionHome("closed");
  }

  private async installPrepared(prepared: PreparedHarnessOpen): Promise<void> {
    if (prepared.cleanupSessionHome) {
      this.cleanupSessionHome = prepared.cleanupSessionHome;
    }
    try {
      await prepared.install?.();
    } catch (error) {
      if (!this.prompted) {
        await this.removeSessionHome("install-failed");
      }
      throw error;
    }
  }

  private async removeSessionHome(why: string): Promise<void> {
    const cleanup = this.cleanupSessionHome;
    if (!cleanup) {
      return;
    }
    this.cleanupSessionHome = undefined;
    try {
      await cleanup();
    } catch (error) {
      log.warn(
        `evt=harness-session-home-cleanup-failed session=${this.plan.sessionKey} harness=${this.plan.definition.id} why=${why} error=${JSON.stringify(String(error))}`,
      );
    }
  }

  private requireConnection(): HarnessConnection {
    if (!this.opened || !this.alive) {
      throw new AcpRuntimeError(
        "ACP_TURN_FAILED",
        `${this.plan.definition.displayName}'s session is not open: ${this.lostReason ?? "it was closed"}.`,
      );
    }
    return this.opened.connection;
  }

  private detach(opened: Opened, options: { streamEnded?: boolean } = {}): void {
    opened.unlisten();
    if (this.opened === opened) {
      this.opened = undefined;
    }
    this.leaveConnection(opened.connection, options);
    this.deps.release(opened.connection, opened.poolKey);
  }

  /** What the session serves on its connection, and the key verbs it uses there, are taken off it. */
  private leaveConnection(connection?: HarnessConnection, options: { streamEnded?: boolean } = {}): void {
    if (!connection || this.attachedArcMcp === connection) {
      this.attachedArcMcp = undefined;
      this.arcMcp?.detach();
    }
    if (options.streamEnded) {
      if (this.computerSide?.streamEnded(connection)) {
        this.toldKeyFiles = "";
        this.remoteKeyFilesInvalidated = true;
      }
      return;
    }
    this.computerSide?.detach(connection);
  }

  /** The session now runs on `connection`: its MCP is served there, and its keys go through it. */
  private joinConnection(connection: HarnessConnection): void {
    this.attachedArcMcp = connection;
    this.arcMcp?.attach(connection);
    this.computerSide?.attach(connection);
  }

  /**
   * Whether this session's remote key-file sink was invalidated (its own-process stream ended or was replaced) and
   * holds no key files on the new stream yet, so the runtime should re-ensure key files before `takeKeyFileNotice`.
   */
  needsRemoteKeyFilesReprovision(): boolean {
    if (!this.computerSide || !this.remoteKeyFilesInvalidated) {
      return false;
    }
    if (Object.keys(this.computerSide.keyFileEnvironment()).length > 0) {
      this.remoteKeyFilesInvalidated = false;
      return false;
    }
    return true;
  }

  /** Marks remote key files checked/reprovisioned for the current stream. */
  markRemoteKeyFilesReprovisioned(): void {
    this.remoteKeyFilesInvalidated = false;
  }

  /**
   * The key verbs of the stream the session runs on, for a key the manager writes before the session has opened (a
   * turn's keys come before its prompt): its connection is opened now and kept for the open, so the session opens
   * once, with the key's path in its environment.
   */
  private async openForKeys(): Promise<AcpChannelKeyFiles | null> {
    const live = this.opened?.connection.alive
      ? this.opened.connection
      : this.pending?.connection.alive
        ? this.pending.connection
        : undefined;
    if (live) {
      return live.keyFiles ?? null;
    }
    await this.checkOwnSignIn();
    const { prepared, connection } = await this.connectPrepared(await this.prepare());
    this.pending = { connection, poolKey: prepared.poolKey };
    this.joinConnection(connection);
    return connection.keyFiles ?? null;
  }

  /**
   * Opens an own-process paired session's connection with initial Vault key files staged before spawn
   * (`sidekick.process:open-keys`). Returns `null` on older Sidekicks, shared adapters (Claude Code), or already-open
   * streams so the caller falls back to post-spawn `key.put`.
   */
  private async openForKeysWithKeys(
    keys: readonly AcpLaunchKey[],
  ): Promise<{ openKeyPaths?: Readonly<Record<string, string>> } | null> {
    if (!this.computerSide?.supportsOpenKeys() || !harnessNeedsOwnProcess(this.plan.definition)) {
      return null;
    }
    if (this.opened?.connection.alive || this.pending?.connection.alive) {
      return null;
    }
    await this.checkOwnSignIn();
    const openedConnId = this.computerSide.connectionId();
    const first = await this.prepare();
    await this.installPrepared(first);
    let prepared: PreparedHarnessOpen;
    let connection: HarnessConnection;
    try {
      ({ prepared, connection } = await this.connectPrepared(first, keys));
    } catch (error) {
      if (!this.prompted) {
        await this.removeSessionHome("open-keys-failed");
      }
      throw error;
    }
    const paths = connection.openKeyPaths;
    if (!paths || keys.some((key) => typeof paths[key.name] !== "string" || paths[key.name].length === 0)) {
      this.deps.release(connection, prepared.poolKey);
      if (!prepared.poolKey) {
        await connection.stop().catch(() => {});
      }
      if (!this.prompted) {
        await this.removeSessionHome("open-keys-missing");
      }
      throw new Error("the computer answered missing key paths at stream open");
    }
    this.pending = {
      connection,
      poolKey: prepared.poolKey,
      installed: true,
      ...(openedConnId !== undefined ? { openedConnId } : {}),
    };
    this.joinConnection(connection);
    return { openKeyPaths: paths };
  }

  /**
   * The connection for `prepared`. When the computer could not start a CLI Arc found there by the path found (it moved,
   * or was removed), the path is looked for once more and the session prepared and connected once more with it.
   */
  private async connectPrepared(
    prepared: PreparedHarnessOpen,
    initialKeys?: readonly AcpLaunchKey[],
    signal?: AbortSignal,
  ): Promise<{ prepared: PreparedHarnessOpen; connection: HarnessConnection }> {
    const withKeyCopies = (plan: PreparedHarnessOpen): PreparedHarnessOpen =>
      initialKeys && initialKeys.length > 0
        ? {
            ...plan,
            launch: {
              ...plan.launch,
              keys: initialKeys.map((key) => ({ name: key.name, env: key.env, data: Uint8Array.from(key.data) })),
            },
          }
        : plan;
    try {
      return { prepared, connection: await this.connectFor(withKeyCopies(prepared), signal) };
    } catch (error) {
      if (!this.computerSide?.forgetCliAfter(error)) {
        throw error;
      }
      const again = await this.prepare();
      return { prepared: again, connection: await this.connectFor(withKeyCopies(again), signal) };
    }
  }

  /** The connection a session opens on: one opened for its keys a moment ago, or a new one. */
  private async connectFor(
    prepared: { poolKey: string | undefined; launch: AcpLaunch },
    signal?: AbortSignal,
  ): Promise<HarnessConnection> {
    try {
      const pending = this.pending;
      this.pending = undefined;
      if (pending?.connection.alive && pending.poolKey === prepared.poolKey) {
        return pending.connection;
      }
      if (pending) {
        this.leaveConnection(pending.connection, { streamEnded: !pending.poolKey });
        this.deps.release(pending.connection, pending.poolKey);
        if (!pending.poolKey) {
          await pending.connection.stop().catch(() => {});
        }
      }
      this.connectAskedAt = this.signInAskedAt;
      return await this.deps.connect({
        definition: this.plan.definition,
        poolKey: prepared.poolKey,
        launch: {
          ...prepared.launch,
          holder: this.streamHolder(prepared.poolKey),
          ...(signal ? { signal } : {}),
        },
        ...(this.computerSide ? { transport: this.computerSide.transport } : {}),
      });
    } finally {
      if (prepared.launch.keys) {
        for (const key of prepared.launch.keys) {
          key.data.fill(0);
        }
      }
    }
  }

  /**
   * A line for the head of the next prompt, for a harness on a paired computer whose process has its own environment
   * (it cannot take a key file's path after it started): the key files it has there now, when they changed.
   */
  takeKeyFileNotice(): string | undefined {
    if (!this.computerSide || !harnessNeedsOwnProcess(this.plan.definition)) {
      return undefined;
    }
    if (this.computerSide.keysDeliveredInEnv()) {
      return undefined;
    }
    const files = Object.entries(this.computerSide.keyFileEnvironment()).toSorted(([a], [b]) => a.localeCompare(b));
    const told = JSON.stringify(files);
    if (told === this.toldKeyFiles) {
      return undefined;
    }
    this.toldKeyFiles = told;
    if (files.length === 0) {
      return undefined;
    }
    return `Arc: your key files on this computer: ${files.map(([name, file]) => `${name} is ${file}`).join("; ")}. Read a key from its file; never print it.`;
  }

  /**
   * Asks whether its own sign-in may be used now, before anything of it runs on its computer. Refused, a process opened
   * a moment ago for its keys ends too.
   */
  private async checkOwnSignIn(): Promise<void> {
    const { sessionKey, definition, computer } = this.plan;
    if (!computer || definition.transportMode !== "machine-signed-in") {
      return;
    }
    this.signInAskedAt = this.now();
    try {
      await this.deps.checkOwnSignIn?.({
        sessionKey,
        harness: definition.id,
        computer,
        prompted: this.prompted,
        ...(this.signInChangedSinceOpened() ? { signInChanged: true as const } : {}),
      });
    } catch (error) {
      const pending = this.pending;
      this.pending = undefined;
      if (pending) {
        this.leaveConnection(pending.connection, { streamEnded: !pending.poolKey });
        this.deps.release(pending.connection, pending.poolKey);
        if (!pending.poolKey) {
          await pending.connection.stop().catch(() => {});
        }
      }
      throw error;
    }
  }

  private async reopen(why: string, signal?: AbortSignal): Promise<void> {
    const previous = this.opened;
    // Only a session that has been prompted is resumed: an adapter keeps no session it was never prompted in.
    const resume = this.sessionId !== "" && this.prompted;
    try {
      // Before its process is stopped, so one that may not start again is left as it is.
      await this.checkOwnSignIn();
    } catch (error) {
      throw resume ? resumeHeldError(error) : error;
    }
    if (previous) {
      if (why === "sign-in-changed") {
        this.processEndedNotice = { at: this.now(), reason: "sign-in-changed" };
      }
      // A session of its own starts again with the new facts; a shared adapter keeps running for the others.
      if (harnessNeedsOwnProcess(this.plan.definition)) {
        this.detach(previous, { streamEnded: true });
        await previous.connection.stop({ replaced: true }).catch(() => {});
      } else {
        if (!resume) {
          await this.closeOnAdapter(previous.connection);
        }
        this.detach(previous);
      }
    }
    if (!resume) {
      this.sessionId = "";
    }
    log.info(
      `evt=harness-session-reopen session=${this.plan.sessionKey} harness=${this.plan.definition.id} why=${why} resume=${resume}`,
    );
    if (
      this.computerSide?.supportsOpenKeys() &&
      harnessNeedsOwnProcess(this.plan.definition) &&
      this.deps.ensureKeyFiles
    ) {
      if (!hasHarnessKeyFileSink(this.plan.sessionKey)) {
        throw new AcpRuntimeError(
          "ACP_TURN_FAILED",
          "This session's remote key-file sink was released, so it was not reopened.",
        );
      }
      try {
        await this.deps.ensureKeyFiles({
          sessionKey: this.plan.sessionKey,
          harness: this.plan.definition.id,
          workdir: this.workingFolder,
        });
        this.markRemoteKeyFilesReprovisioned();
      } catch (error) {
        throw new AcpRuntimeError(
          "ACP_TURN_FAILED",
          error instanceof Error ? error.message : "A key file could not be prepared.",
          { cause: error },
        );
      }
    }
    try {
      await this.openOnConnection({ resume, signal, signInChecked: true });
    } catch (error) {
      if (!resume) {
        throw error;
      }
      // Its own session, never a fresh one in its place: the turn fails, held, and the stored id stays for the next.
      log.warn(
        `evt=harness-session-resume-held session=${this.plan.sessionKey} harness=${this.plan.definition.id} why=${why}`,
      );
      throw resumeHeldError(error);
    }
  }

  /** Closes this session on a shared adapter that keeps running, when the adapter can close one. Never throws. */
  private async closeOnAdapter(connection: HarnessConnection): Promise<void> {
    if (this.sessionId && connection.alive && connection.hasSessionCapability("close")) {
      await connection.request("session/close", { sessionId: this.sessionId }).catch(() => undefined);
    }
  }

  /** The session's launch, pool key and `session/new` fields as its facts read now. */
  private async prepare(): Promise<PreparedHarnessOpen> {
    return await prepareHarnessOpen({
      plan: this.plan,
      deps: this.deps,
      computerSide: this.computerSide,
      arcMcp: this.arcMcp,
      ...(this.serverPassword ? { serverPassword: this.serverPassword } : {}), // secret-scan-ok: passed on, no value
    });
  }

  private async openOnConnection(params: {
    resume: boolean;
    signal?: AbortSignal;
    signInChecked?: true;
  }): Promise<void> {
    this.opening = true;
    try {
      await this.openOnConnectionNow(params);
    } finally {
      this.opening = false;
    }
  }

  private async openOnConnectionNow(params: {
    resume: boolean;
    signal?: AbortSignal;
    signInChecked?: true;
  }): Promise<void> {
    this.doneIdleSince = undefined;
    if (!params.signInChecked) {
      await this.checkOwnSignIn();
    }
    if (
      this.pending?.openedConnId !== undefined &&
      this.computerSide &&
      this.pending.openedConnId !== this.computerSide.connectionId()
    ) {
      // Sidekick reconnected between pre-spawn key staging and session open: the pending stream's keys were swept.
      const stale = this.pending;
      this.pending = undefined;
      this.leaveConnection(stale.connection, { streamEnded: !stale.poolKey });
      this.deps.release(stale.connection, stale.poolKey);
      if (!stale.poolKey) {
        await stale.connection.stop().catch(() => {});
      }
      if (
        this.computerSide.supportsOpenKeys() &&
        harnessNeedsOwnProcess(this.plan.definition) &&
        this.deps.ensureKeyFiles
      ) {
        if (!hasHarnessKeyFileSink(this.plan.sessionKey)) {
          throw new AcpRuntimeError(
            "ACP_TURN_FAILED",
            "This session's remote key-file sink was released, so it was not reopened.",
          );
        }
        await this.deps.ensureKeyFiles({
          sessionKey: this.plan.sessionKey,
          harness: this.plan.definition.id,
          workdir: this.workingFolder,
        });
        this.markRemoteKeyFilesReprovisioned();
      }
    }
    const first = await this.prepare();
    const { definition } = this.plan;
    // A session that is not routed is given no login: no harness has one of its own (Frank, 22 Nov 2026). The
    // manager refuses such a start; one whose key ended after its start opens with none, and its turn is refused.
    const alreadyInstalled =
      this.pending?.installed === true && this.pending.connection.alive && this.pending.poolKey === first.poolKey;
    if (!alreadyInstalled) {
      await this.installPrepared(first);
    } else if (first.cleanupSessionHome) {
      this.cleanupSessionHome = first.cleanupSessionHome;
    }
    let seatGen: number | undefined;
    try {
      const acquired = await this.deps.acquireSeat?.(this.plan.sessionKey, params.signal);
      seatGen = typeof acquired === "number" ? acquired : currentHarnessSeatGeneration(this.plan.sessionKey);
    } catch (error) {
      if (!params.resume) {
        await this.removeSessionHome("seat-failed");
      }
      throw error;
    }
    let prepared: PreparedHarnessOpen;
    let connection: HarnessConnection;
    try {
      // Again with the seat held: it may have waited for one, and the sign-in may have been taken out meanwhile.
      await this.checkOwnSignIn();
      ({ prepared, connection } = await this.connectPrepared(first, undefined, params.signal));
    } catch (error) {
      if (!this.opened) {
        await this.deps.releaseSeat?.(this.plan.sessionKey, "connect-failed", seatGen).catch(() => {});
      }
      if (!params.resume) {
        await this.removeSessionHome("connect-failed");
      }
      throw error;
    }
    this.joinConnection(connection);
    const sessionParams = prepared.deliverFor(
      {
        additionalDirectories: connection.hasSessionCapability("additionalDirectories"),
        systemPrompt: connection.hasSessionCapability("systemPrompt"),
      },
      connection.relayPath,
    );
    let answer: unknown;
    let unlisten = () => {};
    try {
      if (params.resume) {
        unlisten = connection.listen(this.sessionId, this.listener(connection, prepared.folders));
        const method = connection.hasSessionCapability("resume") ? "session/resume" : "session/load";
        answer = await connection.request(method, { ...sessionParams, sessionId: this.sessionId });
      } else {
        answer = await connection.request("session/new", sessionParams);
        const sessionId = (answer as { sessionId?: unknown } | undefined)?.sessionId;
        if (typeof sessionId !== "string" || !sessionId) {
          throw new Error("the adapter answered session/new with no session id");
        }
        this.sessionId = sessionId;
        unlisten = connection.listen(sessionId, this.listener(connection, prepared.folders));
      }
    } catch (error) {
      unlisten();
      this.leaveConnection(connection, { streamEnded: !prepared.poolKey });
      this.deps.release(connection, prepared.poolKey);
      if (!prepared.poolKey) {
        await connection.stop().catch(() => {});
      }
      if (!this.opened) {
        await this.deps.releaseSeat?.(this.plan.sessionKey, "open-failed", seatGen).catch(() => {});
      }
      if (!params.resume) {
        await this.removeSessionHome("init-failed");
      }
      // The adapter's answer may quote what it was sent, the session's credential in a header among it.
      const scrub = (text: string) => withoutHarnessSessionSecrets(this.plan.sessionKey, text);
      const failure = scrub(
        describeHarnessFailure({
          harness: definition.id,
          command: definition.acp.command,
          error,
          endpoint: harnessFailureEndpoint(this.plan.sessionKey),
        }),
      );
      // The raw answer is not kept as the cause, since whatever logs the cause would log what it quoted.
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", failure, {
        cause: new Error(scrub(error instanceof Error ? error.message : String(error))),
      });
    }
    this.state = sessionStateFromAnswer(answer);
    this.rememberPlanName(answer);
    this.lostReason = undefined;
    this.opened = {
      connection,
      poolKey: prepared.poolKey,
      signature: prepared.signature,
      unlisten,
      connectedAt: this.connectAskedAt,
      ...(seatGen !== undefined ? { seatGeneration: seatGen } : {}),
    };
    await this.applyModes({
      fresh: !params.resume,
      readOnlyMode: prepared.readOnlyMode,
      ...(prepared.reachMode ? { reachMode: prepared.reachMode } : {}),
    });
    this.rememberOfferedModels();
  }

  /**
   * For a harness on its own sign-in on a paired computer, what its answer says of that sign-in (its plan), told to its
   * sign-in hook (`agents/harnesses/sign-in.ts`). Best effort: the hook never fails the session.
   */
  private rememberPlanName(answer: unknown): void {
    const computer = this.plan.computer;
    if (computer) {
      harnessSignIn(this.plan.definition.id)?.sessionOpened({
        sessionKey: this.plan.sessionKey,
        computer,
        answer,
        now: Date.now(),
      });
    }
  }

  /**
   * For a harness on its own sign-in, the models this session lists, kept for its agent, so its chats' pickers show
   * them while no session of theirs is open (`own-offered-models.ts`).
   */
  private rememberOfferedModels(): void {
    const agentId = this.plan.definition.models.own ? parseAgentSessionKey(this.plan.sessionKey)?.agentId : undefined;
    if (!agentId) {
      return;
    }
    const { available, names } = sessionModels(this.state);
    rememberOwnOfferedModels(agentId, { available, ...(names ? { names } : {}) });
  }

  private listener(connection: HarnessConnection, folders?: readonly string[]): SessionListener {
    this.listenFolders = folders;
    return {
      readOnly: this.plan.readOnly,
      ...(folders ? { folders } : {}),
      update: (heard) => {
        this.state = sessionStateAfterUpdate(this.state, heard);
        // A subagent's news is its own session's, never the turn's (`subagent-sessions.ts`); a replay is history.
        if (!this.opening && this.subagents.heard(heard, this.opened?.connection)) {
          return;
        }
        // A message between the parent and a subagent is the parent's step for it.
        const update = (this.opening ? undefined : this.subagents.stepFor(heard)) ?? heard;
        if (!this.opening && !this.closing) {
          this.contextFill.heard(update);
          this.nudges?.heard(update);
          void recordLiveHarnessSteps(this.plan, update, this.deps.secretValues, () => this.now()).catch(() => {});
        }
        if (this.sink) {
          this.turnToolCalls.heard(update);
          this.sink.update(update);
          this.nudges?.turnHeard(update, this.turnToolCalls.count);
        } else if (!this.opening) {
          this.ownTurns.heard(update);
          if (this.ownTurns.running) {
            this.doneIdleSince = undefined;
            this.lastUsedAt = this.now();
          }
        }
      },
      refused: (refusal) => {
        void tellLeadOfRefusedPermission({
          sessionKey: this.plan.sessionKey,
          entry: (() => {
            try {
              return loadSessionEntry(this.plan.sessionKey).entry;
            } catch {
              return undefined;
            }
          })(),
          refusal,
        });
      },
      lost: (reason) => {
        if (this.opened && this.opened.connection !== connection) {
          return;
        }
        const seatGen = currentHarnessSeatGeneration(this.plan.sessionKey) ?? this.opened?.seatGeneration;
        this.lostReason = reason;
        this.doneIdleSince = undefined;
        this.leaveConnection(connection, {
          streamEnded: harnessNeedsOwnProcess(this.plan.definition) || !connection.alive,
        });
        this.ownTurns.end("closed");
        this.subagents.closed();
        void this.deps.releaseSeat?.(this.plan.sessionKey, "process-lost", seatGen).catch(() => {});
        if (!this.prompted) {
          void this.removeSessionHome("lost");
        }
        this.sink?.lost(reason);
      },
    };
  }

  /**
   * The modes and options it runs under: read-only's mode, which must hold; the definition's default on a new session
   * when nothing else names one; and, after a reopen, whatever was set on it before.
   */
  private async applyModes(params: { fresh: boolean; readOnlyMode?: string; reachMode?: string }): Promise<void> {
    const { definition } = this.plan;
    if (params.readOnlyMode) {
      await this.request("session/set_mode", { modeId: params.readOnlyMode });
    } else if (this.applied.mode) {
      await this.request("session/set_mode", { modeId: this.applied.mode });
    } else if (params.reachMode) {
      // A computer's `computer` reach: Claude Code asks for nothing (`bypassPermissions`), as the operator chose.
      await this.request("session/set_mode", { modeId: params.reachMode });
    } else if (params.fresh && definition.acp.defaultMode) {
      await this.request("session/set_mode", { modeId: definition.acp.defaultMode }).catch((error: unknown) => {
        log.warn(
          `evt=harness-default-mode-refused session=${this.plan.sessionKey} harness=${definition.id} mode=${definition.acp.defaultMode} error=${JSON.stringify(String(error))}`,
        );
      });
    }
    if (this.applied.legacyModel) {
      await this.request("session/set_model", { modelId: this.applied.legacyModel });
    }
    for (const [configId, value] of this.applied.options) {
      const answer = await this.request("session/set_config_option", { configId, value });
      this.recordOption(configId, value, answer);
    }
    if (params.fresh) {
      await this.applyDefaultModel();
    }
  }

  /**
   * A new session of a harness whose definition names default models (`models.own.defaults`, Antigravity CLI) is set to
   * the first of them that its own model list offers, unless a model was set on it before, which the options above set
   * again. A model the chat names is set after this, at its turn, and wins. Best effort: a refusal leaves the harness on
   * its own choice, and the turn runs.
   */
  private async applyDefaultModel(): Promise<void> {
    const { definition, sessionKey } = this.plan;
    const option = findConfigOption(this.state, "model");
    if (!option || this.applied.options.has(option.id)) {
      return;
    }
    const value = harnessOwnDefaultModel(definition, option.values);
    if (!value || value === option.currentValue) {
      return;
    }
    try {
      const answer = await this.request("session/set_config_option", { configId: option.id, value });
      this.recordOption(option.id, value, answer);
    } catch (error) {
      log.warn(
        `evt=harness-default-model-refused session=${sessionKey} harness=${definition.id} model=${JSON.stringify(value)} error=${JSON.stringify(String(error))}`,
      );
    }
  }
}
