/**
 * One harness session on a live connection: how it opens (`session/new`, or `session/resume` or `session/load` of the
 * ACP session id the manager stored), how it keeps current, and how it ends.
 *
 * A new session opens at its first turn, not when the manager ensures it: by then the turn has settled the session's
 * endpoint key, model and key files, so it opens once with all of them (host.example.com, 21 Nov: a session opened at the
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
 */

import { createHash } from "node:crypto";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import type { AcpRuntimeMcpServer, AcpRuntimeSessionMode } from "../runtime/types.js";
import type { HarnessConnection, SessionListener } from "./connection.js";
import { type AcpStdioMcpServer, deliverHarnessSession, harnessNeedsOwnProcess } from "./delivery.js";
import { harnessAdapterLaunch } from "./launch.js";
import { HARNESS_SESSION_TAG_ENV, harnessSessionTag, readHarnessSessionFacts } from "./session-facts.js";
import { type HarnessSessionState, sessionStateAfterUpdate, sessionStateFromAnswer } from "./session-state.js";
import type { AcpLaunch } from "./transport.js";
import { describeHarnessFailure } from "./turn-failure.js";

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
};

export type LiveSessionDeps = {
  /** A connection: the shared one for `poolKey` (opened when there is none), or, without a key, one of its own. */
  connect(params: { definition: HarnessDefinition; poolKey?: string; launch: AcpLaunch }): Promise<HarnessConnection>;
  /** The session left the connection (closed, or moved to another). */
  release(connection: HarnessConnection, poolKey: string | undefined): void;
  /** Arc's own MCP for the session, when it has a credential (`mcp-credential-socket.ts`). */
  arcMcpServers(plan: HarnessSessionPlan): Promise<AcpStdioMcpServer[]>;
  prepareOwnLogin(definition: HarnessDefinition): Promise<void>;
  /** Where a shared adapter process runs; a session's own runs in the session's folder. */
  sharedProcessCwd(): string;
};

/** A turn's sink: what the session hears while a turn runs. */
export type TurnSink = { update(update: unknown): void; lost(reason: string): void };

type Opened = {
  connection: HarnessConnection;
  poolKey: string | undefined;
  signature: string;
  unlisten: () => void;
};

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export class HarnessLiveSession {
  private opened: Opened | undefined;
  private state: HarnessSessionState = { configOptions: [] };
  private sink: TurnSink | undefined;
  private lostReason: string | undefined;
  /** Whether it has had a prompt (or was opened from a stored id, which had): only such a session is ever resumed. */
  private prompted = false;
  /** The mode and options set on it, set again after any reopen. */
  private readonly applied = { mode: undefined as string | undefined, options: new Map<string, string>() };

  private constructor(
    readonly plan: HarnessSessionPlan,
    private readonly deps: LiveSessionDeps,
    /** The adapter's ACP session id; empty until it opened. */
    private sessionId: string,
  ) {}

  /**
   * The session: the stored one opened again at once when `resumeSessionId` is given (a failure throws, for the
   * manager's fallback), or a new one that opens at its first turn.
   */
  static async open(params: {
    plan: HarnessSessionPlan;
    deps: LiveSessionDeps;
    resumeSessionId?: string;
  }): Promise<HarnessLiveSession> {
    const session = new HarnessLiveSession(params.plan, params.deps, params.resumeSessionId ?? "");
    if (params.resumeSessionId) {
      session.prompted = true;
      await session.openOnConnection({ resume: true, freshOnFailure: false });
    }
    return session;
  }

  /** Whether it has opened at least once. */
  get started(): boolean {
    return this.opened !== undefined || this.sessionId !== "";
  }

  /** A turn is about to prompt it: from now on it is resumed, never opened fresh. */
  markPrompted(): void {
    this.prompted = true;
  }

  get acpSessionId(): string {
    return this.sessionId;
  }

  get connection(): HarnessConnection | undefined {
    return this.opened?.connection;
  }

  get sessionState(): HarnessSessionState {
    return this.state;
  }

  /** Whether the session can take a turn without opening again. */
  get alive(): boolean {
    return Boolean(this.opened?.connection.alive) && this.lostReason === undefined;
  }

  /** Before a turn: opens it the first time, again on a new adapter when it went, or with new facts when they changed. */
  async ensureCurrent(): Promise<void> {
    if (!this.started) {
      await this.openOnConnection({ resume: false, freshOnFailure: false });
      return;
    }
    if (!this.alive) {
      // Not open: its adapter went, or an earlier reopen failed and left it closed.
      await this.reopen(this.opened ? "adapter-gone" : "not-open");
      return;
    }
    const next = await this.prepare();
    if (next.signature !== this.opened?.signature) {
      await this.reopen("facts-changed");
    }
  }

  /** Points what the session hears during a turn at `sink`; undefined between turns. */
  setSink(sink: TurnSink | undefined): void {
    this.sink = sink;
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
    const opened = this.opened;
    if (!opened) {
      return;
    }
    this.detach(opened);
    let ended = 0;
    try {
      if (harnessNeedsOwnProcess(this.plan.definition)) {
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
      return;
    }
    log.info(
      `evt=harness-session-processes-ended session=${this.plan.sessionKey} harness=${this.plan.definition.id} why=${why} tagged=${ended}`,
    );
  }

  /** Closes the session for good: its ACP session, and its own adapter process when it has one. */
  async close(): Promise<void> {
    const opened = this.opened;
    if (!opened) {
      return;
    }
    if (harnessNeedsOwnProcess(this.plan.definition)) {
      this.detach(opened);
      await opened.connection.stop();
      return;
    }
    if (opened.connection.alive && opened.connection.hasSessionCapability("close")) {
      await opened.connection.request("session/close", { sessionId: this.sessionId }).catch(() => undefined);
    }
    await opened.connection
      .stopTagged({ name: HARNESS_SESSION_TAG_ENV, value: harnessSessionTag(this.plan.sessionKey) })
      .catch(() => 0);
    this.detach(opened);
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

  private detach(opened: Opened): void {
    opened.unlisten();
    if (this.opened === opened) {
      this.opened = undefined;
    }
    this.deps.release(opened.connection, opened.poolKey);
  }

  private async reopen(why: string): Promise<void> {
    const previous = this.opened;
    // Only a session that has been prompted is resumed: an adapter keeps no session it was never prompted in.
    const resume = this.sessionId !== "" && this.prompted;
    if (previous) {
      // A session of its own starts again with the new facts; a shared adapter keeps running for the others.
      if (harnessNeedsOwnProcess(this.plan.definition)) {
        this.detach(previous);
        await previous.connection.stop().catch(() => {});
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
    await this.openOnConnection({ resume, freshOnFailure: true });
  }

  /** Closes this session on a shared adapter that keeps running, when the adapter can close one. Never throws. */
  private async closeOnAdapter(connection: HarnessConnection): Promise<void> {
    if (this.sessionId && connection.alive && connection.hasSessionCapability("close")) {
      await connection.request("session/close", { sessionId: this.sessionId }).catch(() => undefined);
    }
  }

  /** The session's launch, pool key and `session/new` fields as its facts read now. */
  private async prepare(): Promise<{
    launch: AcpLaunch;
    poolKey: string | undefined;
    deliverFor: (support: { additionalDirectories: boolean; systemPrompt: boolean }) => Record<string, unknown>;
    readOnlyMode?: string;
    install?: () => Promise<void>;
    routed: boolean;
    signature: string;
  }> {
    const { plan } = this;
    const read = readHarnessSessionFacts({
      sessionKey: plan.sessionKey,
      definition: plan.definition,
      cwd: plan.cwd,
      additionalDirectories: plan.additionalDirectories,
      ...(plan.systemPrompt ? { systemPrompt: plan.systemPrompt } : {}),
      readOnly: plan.readOnly,
      mcpServers: [...(await this.deps.arcMcpServers(plan)), ...plan.mcpServers],
    });
    const deliver = (support: { additionalDirectories: boolean; systemPrompt: boolean }) => {
      const result = deliverHarnessSession({ definition: plan.definition, facts: read.facts, support });
      if (!result.ok) {
        throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", result.error);
      }
      return result.delivery;
    };
    // The process's own variables do not depend on what the adapter supports.
    const first = deliver({ additionalDirectories: false, systemPrompt: false });
    const ownProcess = harnessNeedsOwnProcess(plan.definition);
    const homeEnv = plan.definition.settings.homeEnv;
    const poolKey = ownProcess
      ? undefined
      : [
          plan.definition.id,
          read.routed ? "endpoint" : "own",
          (homeEnv && read.facts.env[homeEnv]) || "default",
          "local",
          "instance",
        ].join("|");
    const launch = harnessAdapterLaunch({
      definition: plan.definition,
      cwd: ownProcess ? plan.cwd : this.deps.sharedProcessCwd(),
      ...(ownProcess ? { sessionEnv: first.processEnv } : {}),
    });
    return {
      launch,
      poolKey,
      deliverFor: (support) => deliver(support).params,
      ...(first.readOnlyMode ? { readOnlyMode: first.readOnlyMode } : {}),
      ...(read.installEndpointSettings ? { install: read.installEndpointSettings } : {}),
      routed: read.routed,
      // The whole of what it would open with, secrets included, as a hash only: never logged, never kept as text.
      signature: hash({ launch: ownProcess ? launch : undefined, poolKey, params: first.params }),
    };
  }

  private async openOnConnection(params: { resume: boolean; freshOnFailure: boolean }): Promise<void> {
    const prepared = await this.prepare();
    const { definition } = this.plan;
    if (!prepared.routed) {
      await this.deps.prepareOwnLogin(definition);
    }
    await prepared.install?.();
    const connection = await this.deps.connect({ definition, poolKey: prepared.poolKey, launch: prepared.launch });
    const sessionParams = prepared.deliverFor({
      additionalDirectories: connection.hasSessionCapability("additionalDirectories"),
      systemPrompt: connection.hasSessionCapability("systemPrompt"),
    });
    let answer: unknown;
    let unlisten = () => {};
    try {
      if (params.resume) {
        unlisten = connection.listen(this.sessionId, this.listener());
        const method = connection.hasSessionCapability("resume") ? "session/resume" : "session/load";
        answer = await connection.request(method, { ...sessionParams, sessionId: this.sessionId });
      } else {
        answer = await connection.request("session/new", sessionParams);
        const sessionId = (answer as { sessionId?: unknown } | undefined)?.sessionId;
        if (typeof sessionId !== "string" || !sessionId) {
          throw new Error("the adapter answered session/new with no session id");
        }
        this.sessionId = sessionId;
        unlisten = connection.listen(sessionId, this.listener());
      }
    } catch (error) {
      unlisten();
      this.deps.release(connection, prepared.poolKey);
      if (!prepared.poolKey) {
        await connection.stop().catch(() => {});
      }
      if (params.resume && params.freshOnFailure) {
        // Prefer the recorded id, fresh on failure: the new session carries the hand-over in its own `session/new`.
        log.warn(
          `evt=harness-session-resume-failed session=${this.plan.sessionKey} harness=${definition.id} fallback=fresh-session error=${JSON.stringify(String(error instanceof Error ? error.message : error).slice(0, 300))}`,
        );
        this.sessionId = "";
        this.prompted = false;
        await this.openOnConnection({ resume: false, freshOnFailure: false });
        return;
      }
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        describeHarnessFailure({ harness: definition.id, command: definition.acp.command, error }),
        { cause: error },
      );
    }
    this.state = sessionStateFromAnswer(answer);
    this.lostReason = undefined;
    this.opened = { connection, poolKey: prepared.poolKey, signature: prepared.signature, unlisten };
    await this.applyModes({ fresh: !params.resume, readOnlyMode: prepared.readOnlyMode });
  }

  private listener(): SessionListener {
    return {
      readOnly: this.plan.readOnly,
      update: (update) => {
        this.state = sessionStateAfterUpdate(this.state, update);
        this.sink?.update(update);
      },
      lost: (reason) => {
        this.lostReason = reason;
        this.sink?.lost(reason);
      },
    };
  }

  /**
   * The modes and options it runs under: read-only's mode, which must hold; the definition's default on a new session
   * when nothing else names one; and, after a reopen, whatever was set on it before.
   */
  private async applyModes(params: { fresh: boolean; readOnlyMode?: string }): Promise<void> {
    const { definition } = this.plan;
    if (params.readOnlyMode) {
      await this.request("session/set_mode", { modeId: params.readOnlyMode });
    } else if (this.applied.mode) {
      await this.request("session/set_mode", { modeId: this.applied.mode });
    } else if (params.fresh && definition.acp.defaultMode) {
      await this.request("session/set_mode", { modeId: definition.acp.defaultMode }).catch((error: unknown) => {
        log.warn(
          `evt=harness-default-mode-refused session=${this.plan.sessionKey} harness=${definition.id} mode=${definition.acp.defaultMode} error=${JSON.stringify(String(error))}`,
        );
      });
    }
    for (const [configId, value] of this.applied.options) {
      const answer = await this.request("session/set_config_option", { configId, value });
      this.recordOption(configId, value, answer);
    }
  }
}
