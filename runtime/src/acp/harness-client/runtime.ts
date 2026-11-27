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

import { checkHarnessComputer, harnessSessionHasArcMcp } from "../../agents/harness-permissions/index.js";
import { harnessAgentHomeFolders } from "../../agents/harnesses/agent-home-folders.js";
import {
  harnessEndpointArcModelName,
  harnessEndpointModelValue,
  harnessRoutesThroughEndpoint,
} from "../../agents/harnesses/index.js";
import {
  HARNESS_EFFORT_CATEGORY,
  type HarnessDefinition,
  harnessDefinitionOf,
  harnessRunsOnOwnSignIn,
} from "../../canon/harnesses/index.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { readHarnessSessionReporting } from "../../gateway/harness-pool/reporting-store.js";
import { recordHarnessSessionsAtStop, type StoppedHarnessSession } from "../../gateway/harness-work-lost.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { readHarnessSessionEndpointAccess } from "../../seat-keys/harness-session-registry.js";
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
import { type AgySignInChange, recordAgySignIn } from "./antigravity/account.js";
import {
  AgyQuotaWatch,
  agyQuotaSummary,
  antigravityResting,
  antigravityRestingRefusal,
  agySignInFailureOfError,
  isAgyLimitFailure,
} from "./antigravity/quota.js";
import { ArcMcpRelaySockets } from "./arc-mcp-relay-socket.js";
import type { ArcMcpRelayDeps } from "./arc-mcp-relay.js";
import { type ArcMcpHolders, arcMcpFor, closeArcMcpRelay } from "./arc-mcp.js";
import type { HarnessComputerDeps } from "./computer-session.js";
import { deliverHarnessSession } from "./delivery.js";
import { encodeHarnessHandle, type HarnessHandleState } from "./handle.js";
import { HarnessLiveSession, type HarnessSessionPlan, type LiveSessionDeps } from "./live-session.js";
import { HarnessConnectionPool } from "./pool.js";
import { removeRemoteHarnessAgentHomes } from "./remote-agent-homes.js";
import { withoutHarnessSessionSecrets } from "./session-facts.js";
import { findConfigOption, sessionEfforts, sessionModels } from "./session-state.js";
import { steerTextWithCutNote } from "./steer-cut-note.js";
import { adapterOffersSteering, HARNESS_STEER_METHOD, readSteerOutcome, steerRequestParams } from "./steering.js";
import { LocalProcessTransport } from "./transport-local.js";
import type { AcpTransport } from "./transport.js";
import { describeHarnessFailure, isHarnessControlRejection } from "./turn-failure.js";
import { runHarnessTurn } from "./turn.js";

const log = createSubsystemLogger("harness-client");

/** How long a steer waits for a turn the manager holds to send its prompt (opening a session can take seconds). */
const STEER_TURN_START_WAIT_MS = 10_000;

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
  idleMs?: number;
  /** How a paired computer is reached (the gateway's node registry); none reaches no computer. */
  computer?: HarnessComputerDeps;
  /** How an MCP-over-ACP request reaches Arc's MCP route (`mcp-over-acp.ts`); tests hand in their own. */
  relayMcp?: LiveSessionDeps["relayMcp"];
  /** Where a turn a harness starts on its own is recorded (`own-turn.ts`, the gateway's `harness-own-turn.ts`). */
  ownTurns?: LiveSessionDeps["ownTurns"];
  /** Where a harness's own subagents are kept as sessions (`subagent-sessions.ts`, the gateway's `harness-subagent-session.ts`). */
  subagents?: LiveSessionDeps["subagents"];
  /**
   * The clock for Antigravity CLI's resting state (`acp/harness-client/antigravity/quota.ts`), and where what its turns find of the sign-in
   * is kept (its account, `acp/harness-client/antigravity/account.ts`); tests give their own.
   */
  agyQuota?: {
    now?: () => number;
    account?: (params: {
      nodeId: string;
      computerName?: string;
      now: number;
      change: AgySignInChange;
    }) => Promise<unknown>;
  };
};

function initError(message: string): AcpRuntimeError {
  return new AcpRuntimeError("ACP_SESSION_INIT_FAILED", message);
}

/** A catalogue or router ref (`<provider>/<id>`) as the bare id a harness takes; the harness's names come after. */
function bareModel(value: string): string {
  return value.includes("/") ? value.slice(value.lastIndexOf("/") + 1) : value;
}

export class ArcHarnessRuntime implements AcpRuntime {
  private readonly sessions = new Map<string, HarnessLiveSession>();
  /** Each Antigravity CLI session's view of its sign-in's limits (`acp/harness-client/antigravity/quota.ts`); it reads nothing itself. */
  private readonly quotaWatches = new Map<string, AgyQuotaWatch>();
  private readonly pool: HarnessConnectionPool;
  private readonly mcp: ArcMcpHolders;
  private readonly sessionDeps: LiveSessionDeps;
  private readonly definitionOf: (agent: string | undefined) => HarnessDefinition | undefined;

  constructor(private readonly deps: ArcHarnessRuntimeDeps = {}) {
    this.definitionOf = deps.definitionOf ?? harnessDefinitionOf;
    this.pool = new HarnessConnectionPool({
      transport: deps.transport ?? new LocalProcessTransport(),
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
      arcMcp: ({ plan, overAcp, computerSide }) =>
        arcMcpFor({
          sessionKey: plan.sessionKey,
          definition: plan.definition,
          onComputer: computerSide !== undefined,
          overAcp,
          holders: this.mcp,
        }),
      sharedProcessCwd: deps.sharedProcessCwd ?? (() => resolvePlayerOneStateDir()),
      ...(deps.computer ? { computer: deps.computer } : {}),
      ...(deps.relayMcp ? { relayMcp: deps.relayMcp } : {}),
      ...(deps.ownTurns ? { ownTurns: deps.ownTurns } : {}),
      ...(deps.subagents ? { subagents: deps.subagents } : {}),
      sessionOfProcess: (pid, startedBy) => this.sessionOfProcess(pid, startedBy),
      reporting: deps.reporting ?? ((harness) => readHarnessSessionReporting(harness)),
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
    // A sign-in of the person's own resting at its Google limit starts nothing until it resets (`acp/harness-client/antigravity/quota.ts`).
    const restingRefusal = this.agyRestingRefusal(sessionKey, definition, input.computer, "start");
    if (restingRefusal) {
      throw initError(restingRefusal);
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
    if (plan.computer && this.sessionDeps.computer) {
      const verdict = checkHarnessComputer({
        definition,
        computer: plan.computer,
        facts: this.sessionDeps.computer.facts(plan.computer.nodeId),
        agentId: resolveAgentIdFromSessionKey(sessionKey),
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
      });
    } catch (error) {
      // An open refused on the sign-in itself is its account's to show.
      this.noteAgyOpenFailure(plan, error);
      throw error;
    }
    this.sessions.set(sessionKey, session);
    this.quotaWatches.delete(sessionKey);
    this.agyQuotaWatch(session);
    return this.handleOf(session);
  }

  /** Why a turn or start of Antigravity CLI is refused while its sign-in rests; none for every other harness. */
  private agyRestingRefusal(
    sessionKey: string,
    definition: HarnessDefinition,
    computer: HarnessSessionPlan["computer"],
    refused: "start" | "turn",
  ): string | undefined {
    if (!computer || !harnessRunsOnOwnSignIn(definition.id)) {
      return undefined;
    }
    return antigravityRestingRefusal({
      agentId: resolveAgentIdFromSessionKey(sessionKey),
      computer,
      now: this.deps.agyQuota?.now?.() ?? Date.now(),
      refused,
    });
  }

  /** The session's view of its sign-in's limits: Antigravity CLI on a computer; none for any other harness. */
  /** Where what a session's turns find of a sign-in goes: its account on that computer. */
  private agySignInSink(computer: { name: string; nodeId: string }): (change: AgySignInChange) => Promise<void> {
    const write = this.deps.agyQuota?.account ?? recordAgySignIn;
    const now = this.deps.agyQuota?.now ?? Date.now;
    return async (change) => {
      await write({ nodeId: computer.nodeId, computerName: computer.name, now: now(), change });
    };
  }

  /** An open of Antigravity CLI that failed on its sign-in: that is its account's status. */
  private noteAgyOpenFailure(plan: HarnessSessionPlan, error: unknown): void {
    if (!plan.computer || !harnessRunsOnOwnSignIn(plan.definition.id)) {
      return;
    }
    const failed = agySignInFailureOfError(error);
    if (failed) {
      void this.agySignInSink(plan.computer)({ kind: "failed", status: failed }).catch(() => undefined);
    }
  }

  private agyQuotaWatch(session: HarnessLiveSession): AgyQuotaWatch | undefined {
    const { plan } = session;
    if (!plan.computer || !harnessRunsOnOwnSignIn(plan.definition.id)) {
      return undefined;
    }
    const existing = this.quotaWatches.get(plan.sessionKey);
    if (existing) {
      return existing;
    }
    const { nodeId } = plan.computer;
    const watch = new AgyQuotaWatch(
      { sessionKey: plan.sessionKey, agentId: resolveAgentIdFromSessionKey(plan.sessionKey), nodeId },
      {
        now: this.deps.agyQuota?.now ?? Date.now,
        model: () => sessionModels(session.sessionState).current,
        onSignIn: this.agySignInSink(plan.computer),
      },
    );
    this.quotaWatches.set(plan.sessionKey, watch);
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
    const restingRefusal = this.agyRestingRefusal(
      session.plan.sessionKey,
      session.plan.definition,
      session.plan.computer,
      "turn",
    );
    if (restingRefusal) {
      yield { type: "error", code: "ACP_TURN_FAILED", message: restingRefusal };
      return;
    }
    const quotaWatch = this.agyQuotaWatch(session);
    try {
      await session.ensureCurrent();
    } catch (error) {
      quotaWatch?.noteSignInFailure(error);
      throw error;
    }
    const image =
      (session.connection?.capabilities.promptCapabilities as { image?: unknown } | undefined)?.image === true;
    const prompt: unknown[] = input.text ? [{ type: "text", text: input.text }] : [];
    for (const attachment of input.attachments ?? []) {
      if (image && attachment.mediaType.startsWith("image/")) {
        prompt.push({ type: "image", mimeType: attachment.mediaType, data: attachment.data });
      }
    }
    // A harness on a computer whose process took its environment at its start is told its key files in words.
    const keyFiles = session.takeKeyFileNotice();
    if (keyFiles) {
      prompt.unshift({ type: "text", text: keyFiles });
    }
    // A session its adapter no longer holds is opened again once, and the turn sent again: resumed from its stored
    // session, or held with the turn failed (`acp/runtime/resume-held.ts`), never started fresh in its place.
    let reported: string | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // The manager stores the id the session opened on before the prompt goes, from this client's own answer at
      // `session/new` or a resume (`acpSessionId`), and again when a reopen left it on another.
      if (input.onSessionOpened && session.acpSessionId && session.acpSessionId !== reported) {
        reported = session.acpSessionId;
        await input.onSessionOpened({ sessionId: reported });
      }
      // A mark left by an earlier attempt (a second try that failed as gone) is not this one's: it would read the next
      // failure of any kind as the session gone.
      session.takeGone();
      session.markPrompted();
      let gone = false;
      let failed = false;
      let done = false;
      for await (const event of runHarnessTurn({
        session,
        prompt,
        ...(input.signal ? { signal: input.signal } : {}),
        ...(this.deps.cancelGraceMs !== undefined ? { cancelGraceMs: this.deps.cancelGraceMs } : {}),
        ...(quotaWatch
          ? {
              onFailure: (error: unknown) => {
                quotaWatch.noteSignInFailure(error);
                quotaWatch.afterFailure(isAgyLimitFailure(error));
              },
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
        if (done && !failed) {
          quotaWatch?.afterSuccess();
        }
        return;
      }
      log.warn(
        `evt=harness-session-gone session=${session.plan.sessionKey} harness=${session.plan.definition.id} action=reopen`,
      );
      await session.reopenGone();
    }
  }

  getCapabilities(): AcpRuntimeCapabilities {
    return CAPABILITIES;
  }

  async getStatus(input: { handle: AcpRuntimeHandle }): Promise<AcpRuntimeStatus> {
    const session = this.sessions.get(input.handle.sessionKey);
    if (!session) {
      // The manager reads this as a handle to start again, which resumes the stored session.
      return { summary: "status=no-session", details: { status: "no-session" } };
    }
    const { definition, sessionKey } = session.plan;
    const access = readHarnessSessionEndpointAccess(sessionKey);
    const arcName = (id: string) => harnessEndpointArcModelName(definition.id, access, id);
    const models = sessionModels(session.sessionState);
    const availableModels = [...new Set(models.available.map(arcName))];
    const modelNames = models.names
      ? Object.fromEntries(Object.entries(models.names).map(([id, name]) => [arcName(id), name]))
      : undefined;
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
      ...(models.current ? { currentModel: arcName(models.current) } : {}),
      ...(modelNames ? { modelNames } : {}),
      ...(efforts ? { availableEfforts: efforts.available } : {}),
      ...(efforts?.current ? { currentEffort: efforts.current } : {}),
      details: {
        status,
        ...(session.sessionState.currentModeId ? { mode: session.sessionState.currentModeId } : {}),
        ...this.agyQuotaDetails(session),
      },
    };
  }

  async setMode(input: { handle: AcpRuntimeHandle; mode: string }): Promise<void> {
    const mode = input.mode.trim();
    const session = await this.currentSession(input.handle);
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
    const session = await this.currentSession(input.handle);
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
      message: `Arc's ACP client is running (${this.sessions.size} open sessions, ${this.pool.size} adapter processes).`,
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
    return await removeRemoteHarnessAgentHomes({
      transport: computer.transport(input.computer.nodeId),
      homes: harnessAgentHomeFolders(input.agentId),
    });
  }

  deliversSystemPrompt(input: { agent: string }): boolean {
    const via = this.definitionOf(input.agent)?.systemPrompt.via;
    return via !== undefined && via !== "first-prompt";
  }

  async cancel(input: { handle: AcpRuntimeHandle; reason?: string }): Promise<void> {
    await this.sessions.get(input.handle.sessionKey)?.notify("session/cancel");
  }

  offersSteering(input: { handle: AcpRuntimeHandle }): boolean {
    const connection = this.sessions.get(input.handle.sessionKey)?.connection;
    return Boolean(connection?.alive && adapterOffersSteering(connection.initialize));
  }

  /** Adds `text` to the session's running turn over `_session/steering`, where its adapter offers it (`steering.ts`). */
  async steer(input: { handle: AcpRuntimeHandle; text: string }): Promise<AcpSteerOutcome> {
    const session = this.sessions.get(input.handle.sessionKey);
    // The manager asks only while it holds a running turn, which it registers before the session has opened and sent
    // its prompt: a steer in that window waits for the prompt to go rather than finding no turn, which would send the
    // message as a prompt that cuts the turn just starting.
    if (session && !session.inTurn) {
      await waitForTurnStart(session, this.deps.steerTurnStartWaitMs ?? STEER_TURN_START_WAIT_MS);
    }
    if (!session?.inTurn) {
      return "no-turn";
    }
    if (!this.offersSteering(input)) {
      return "unsupported";
    }
    try {
      const text = steerTextWithCutNote({
        definition: session.plan.definition,
        text: input.text,
        toolCallsInFlight: session.toolCallsInFlight,
      });
      return readSteerOutcome(await session.request(HARNESS_STEER_METHOD, steerRequestParams(text)));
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

  /** Antigravity CLI's latest quota read and resting state, for its status; nothing for any other harness. */
  private agyQuotaDetails(session: HarnessLiveSession): Record<string, unknown> {
    const latest = this.quotaWatches.get(session.plan.sessionKey)?.latest;
    const computer = session.plan.computer;
    if (!latest || !computer) {
      return {};
    }
    const resting = antigravityResting({
      agentId: resolveAgentIdFromSessionKey(session.plan.sessionKey),
      nodeId: computer.nodeId,
      now: this.deps.agyQuota?.now?.() ?? Date.now(),
    });
    return {
      quota: agyQuotaSummary(latest),
      quotaReadAt: new Date(latest.readAt).toISOString(),
      ...(resting ? { restingUntil: new Date(resting.until).toISOString(), restingReason: resting.reason } : {}),
    };
  }

  async close(input: { handle: AcpRuntimeHandle; reason: string }): Promise<void> {
    const session = this.sessions.get(input.handle.sessionKey);
    this.sessions.delete(input.handle.sessionKey);
    this.quotaWatches.delete(input.handle.sessionKey);
    await session?.close();
    await closeArcMcpRelay(this.mcp, input.handle.sessionKey);
  }

  /** Ends every session and adapter process: the gateway is stopping. */
  async stop(): Promise<void> {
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
    const session = await this.sessionFor(handle);
    await session.ensureCurrent();
    return session;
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
        scrub(describeHarnessFailure({ harness: definition.id, command: definition.acp.command, error })),
        { cause: error },
      );
    }
  }
}
