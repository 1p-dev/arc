import type { HarnessTurnUsage } from "../../sessions/harness-turn-usage.js";

export type AcpRuntimePromptMode = "prompt" | "steer";

/**
 * What became of a message steered into a session's running turn (`AcpRuntime.steer`): `injected` joined the turn,
 * which goes on; `no-turn` found none running, so nothing was taken; `unsupported` is an agent that offers no steering;
 * `failed` is an agent that refused or broke. Only `injected` consumed the message.
 */
export type AcpSteerOutcome = "injected" | "no-turn" | "unsupported" | "failed";

export type AcpRuntimeSessionMode = "persistent" | "oneshot";

export type AcpSessionUpdateTag =
  | "agent_message_chunk"
  | "agent_thought_chunk"
  | "tool_call"
  | "tool_call_update"
  | "usage_update"
  | "available_commands_update"
  | "current_mode_update"
  | "config_option_update"
  | "session_info_update"
  | "plan"
  | (string & {});

export type AcpRuntimeControl = "session/set_mode" | "session/set_config_option" | "session/status";

export type AcpRuntimeHandle = {
  sessionKey: string;
  backend: string;
  runtimeSessionName: string;
  /** Effective runtime working directory for this ACP session, if exposed by adapter/runtime. */
  cwd?: string;
  /** Backend-local record identifier, if exposed by adapter/runtime (for example acpx record id). */
  acpxRecordId?: string;
  /** Backend-level ACP session identifier, if exposed by adapter/runtime. */
  backendSessionId?: string;
  /** Upstream harness session identifier, if exposed by adapter/runtime. */
  agentSessionId?: string;
};

/**
 * An MCP server for a session, in ACP's form: a local (stdio) one, or a remote one over HTTP. Its values may be
 * secrets filled from the Vault: a backend hands them to the harness in `session/new` and nowhere else.
 */
export type AcpRuntimeMcpServer =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: "http"; name: string; url: string; headers: Array<{ name: string; value: string }> }
  /** One the client serves inside the ACP connection itself (MCP-over-ACP): Arc's own, for Claude Code. */
  | { type: "acp"; name: string; serverId: string };

/** The computer paired through Sidekick a harness agent's session runs on, and the agent's reach there. */
/**
 * The paired computer a harness session runs on, its reach, and for a harness on its own sign-in the folder under the
 * computer account's home its CLI runs in (`signInHome`); no `home` is that account's own home.
 */
export type AcpRuntimeComputer = {
  name: string;
  nodeId: string;
  reach: "folder" | "computer";
  home?: string;
  ordinaryAgent?: boolean;
};

export type AcpRuntimeEnsureInput = {
  sessionKey: string;
  agent: string;
  mode: AcpRuntimeSessionMode;
  resumeSessionId?: string;
  cwd?: string;
  env?: Record<string, string>;
  /** Folders beyond `cwd` the session may use: a harness agent's home, when the session starts inside it. */
  additionalDirectories?: string[];
  /**
   * The hand-over, for a backend that delivers a system prompt for this harness (`deliversSystemPrompt`): read by the
   * harness at the session's first start; a resume keeps the first start's.
   */
  systemPrompt?: string;
  /** The session reads and changes nothing: refused where the harness has no read-only it can be held to. */
  readOnly?: boolean;
  /** The MCP servers the session's agent selected, beside Arc's own, which the backend adds itself. */
  mcpServers?: AcpRuntimeMcpServer[];
  /**
   * A harness agent's paired computer: its session runs there, in the agent's own folder on it, and takes no `cwd`
   * of this installation. Absent: this installation.
   */
  computer?: AcpRuntimeComputer;
  /**
   * Present for a turn ensuring its session (never for status, cancel, close, or interactive start). During a gateway
   * boot window, lets a paired-computer session wait up to a bounded window for its Sidekick node to reconnect before
   * failing.
   */
  waitForComputer?: { signal?: AbortSignal; maxWaitMs?: number };
};

export type AcpRuntimeTurnAttachment = {
  mediaType: string;
  data: string;
};

export type AcpRuntimeTurnInput = {
  handle: AcpRuntimeHandle;
  text: string;
  attachments?: AcpRuntimeTurnAttachment[];
  mode: AcpRuntimePromptMode;
  requestId: string;
  signal?: AbortSignal;
  /**
   * The turn opened its session, or opened it again on another id, and is about to prompt it: `sessionId` is the id the
   * backend's own client was answered at `session/new` or a resume, never one the harness reported, and `currentModel` is
   * the model the opened session reports (in Arc's naming, as `getStatus` reports it) when known. Awaited before the
   * prompt, so the manager has stored both before any conversation exists to lose or list (mai, 24 Nov 2026: a gateway
   * restart in a harness's first turn found no id to resume; T-6c1d8e2f9a47: an unpinned session's first turn had no
   * `currentModel` on record until the turn ended).
   */
  onSessionOpened?: (opened: { sessionId: string; currentModel?: string }) => Promise<void>;
  /**
   * Called once, after the session is open and ready, right before the prompt goes on the wire. Not called when the
   * turn ends or aborts before that. Called only by a runtime that sets `reportsPromptSending`.
   */
  onPromptSending?: () => Promise<void> | void;
};

export type AcpRuntimeCapabilities = {
  controls: AcpRuntimeControl[];
  /**
   * Optional backend-advertised option keys for session/set_config_option.
   * Empty/undefined means "backend accepts keys, but did not advertise a strict list".
   */
  configOptionKeys?: string[];
};

export type AcpRuntimeStatus = {
  summary?: string;
  /** Backend-local record identifier, if exposed by adapter/runtime. */
  acpxRecordId?: string;
  /** Backend-level ACP session identifier, if known at status time. */
  backendSessionId?: string;
  /** Upstream harness session identifier, if known at status time. */
  agentSessionId?: string;
  /** The model ids the agent advertises for this session, when it states them. */
  availableModels?: string[];
  /** The agent's current model for this session, when it states one. */
  currentModel?: string;
  /** The agent's own names for the models of `availableModels`, by id, where it gives them. */
  modelNames?: Record<string, string>;
  /**
   * The effort levels the agent offers for the session's model, by its own names, once it has listed its options;
   * empty when it lists no effort option. Absent until then.
   */
  availableEfforts?: string[];
  /** The effort the session runs at, when the agent states one. */
  currentEffort?: string;
  details?: Record<string, unknown>;
};

/**
 * How an ACP backend launches an agent, as the backend itself resolves it.
 * `bundled`: an adapter package the backend installs or fetches for itself, so
 * Player One decides its version. `path`: a CLI on the gateway's PATH, which the
 * operator installs and updates.
 */
export type AcpAgentSource = { kind: "bundled"; package: string } | { kind: "path"; command: string };

export type AcpRuntimeDoctorReport = {
  ok: boolean;
  code?: string;
  message: string;
  installCommand?: string;
  details?: string[];
};

/**
 * A harness's notice, a usage or rate limit, read where its definition says it puts one
 * (`acp/harness-client/notices.ts`), which its turn writes as Arc's own typed entry. (`harness-session-fresh`, a new
 * session in place of one that could not be resumed, is no longer made: a session is held instead,
 * `acp/runtime/resume-held.ts`. Older chats keep their entries.)
 */
export type AcpHarnessNotice = {
  kind: "usage-limit" | "rate-limit";
  /** The limit is reached, not only close; a rate limit is always reached. */
  reached: boolean;
  /** When it lifts, in epoch milliseconds, when the harness said. */
  resetsAt?: number;
  /** Which limit, in the harness's words (`five_hour`, `seven_day`). */
  limit?: string;
  /** How much of it is used, from 0 to 1, when the harness said. */
  utilization?: number;
  /** It came with the turn's failure, so its entry stands for the failure's. */
  failure?: boolean;
};

export type AcpRuntimeEvent =
  | {
      type: "text_delta";
      text: string;
      stream?: "output" | "thought";
      tag?: AcpSessionUpdateTag;
    }
  | {
      type: "status";
      text: string;
      tag?: AcpSessionUpdateTag;
      used?: number;
      size?: number;
      /** A notice the harness gave (a usage or rate limit): the turn writes it as Arc's own typed entry. */
      notice?: AcpHarnessNotice;
      /** Arc's own line that the session runs on another model than the one it was to run: the chat keeps it. */
      modelNotice?: true;
      /** The turn waits for its machine seat or a computer's stream place: no sign that the harness has the turn yet. */
      waitingForPlace?: true;
    }
  | {
      type: "tool_call";
      text: string;
      tag?: AcpSessionUpdateTag;
      toolCallId?: string;
      status?: string;
      title?: string;
      /** ACP's tool kind (`read`, `edit`, `execute`, `search`, `fetch`, `think`, `other` ...), when the harness names one. */
      kind?: string;
      /** The call is one of the harness's own subagents (`acp.subagentTools`); `input` is then its brief. */
      subagent?: boolean;
      /** The ACP session of the subagent the call ran or speaks to, when the adapter names it. */
      childSessionId?: string;
      /**
       * What the step was called with, as text, bounded (`boundHarnessText`): its reader masks exact stored values
       * in it, and only then caps it (`agents/tool-result-mask/harness-text.ts`).
       */
      input?: string;
      /** What the step reported, as text, bounded and masked by its reader the same way. */
      output?: string;
    }
  | {
      type: "done";
      stopReason?: string;
      /**
       * The turn's usage as the harness reported it in its prompt's answer, for a harness whose calls Arc's endpoint
       * never sees (Antigravity CLI on its own sign-in, `sessions/harness-turn-usage.ts`); none for every other.
       */
      usage?: HarnessTurnUsage;
    }
  | {
      type: "error";
      message: string;
      code?: string;
      retryable?: boolean;
      /**
       * Why a coding harness's turn ended mid-turn, in the harness client's own words (a lost Sidekick link, the
       * adapter's exit): set only by the harness client, never from an adapter's or model's text, so the lead's
       * notice may carry it (`journal/lifecycle-events.ts`).
       */
      endReason?: string;
      /** The account limit that ended the turn and its reset, in words that name no computer or home. */
      limitText?: string;
      /** A refusal Arc understands, set only by the harness client (`AcpRuntimeError.knownRefusal`). */
      knownRefusal?: true;
      /** Why no model could answer, carried for queue outage retries (`AcpRuntimeError.failoverReason`). */
      failoverReason?: string;
    };

export interface AcpRuntime {
  /** The runtime calls `AcpRuntimeTurnInput.onPromptSending` itself, at the moment its prompt goes on the wire. */
  readonly reportsPromptSending?: boolean;

  ensureSession(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle>;

  runTurn(input: AcpRuntimeTurnInput): AsyncIterable<AcpRuntimeEvent>;

  getCapabilities?(input: { handle?: AcpRuntimeHandle }): Promise<AcpRuntimeCapabilities> | AcpRuntimeCapabilities;

  getStatus?(input: { handle: AcpRuntimeHandle; signal?: AbortSignal }): Promise<AcpRuntimeStatus>;

  /**
   * Reads the session's live advertised models, opening a fresh session first if it has not opened yet. When
   * `refresh` is true and the session has not been prompted yet, reopens a fresh adapter session once so a transient
   * partial model list from the provider is re-fetched.
   */
  readLiveModels?(input: {
    handle: AcpRuntimeHandle;
    refresh?: boolean;
  }): Promise<{ availableModels: string[]; currentModel?: string; modelNames?: Record<string, string> }>;

  setMode?(input: { handle: AcpRuntimeHandle; mode: string }): Promise<void>;

  /** The operating system of the place the session's adapter runs in, or undefined when it cannot say. */
  placeOs?(input: { handle: AcpRuntimeHandle }): "linux" | "macos" | "windows" | "unknown" | undefined;

  setConfigOption?(input: { handle: AcpRuntimeHandle; key: string; value: string }): Promise<void>;

  /** How the backend launches `agent`, or undefined when it cannot say. */
  describeAgent?(input: { agent: string; cwd?: string }): Promise<AcpAgentSource | undefined>;

  /**
   * The command the backend hands its CLI for `agent` (an adapter version Player One
   * pins, or an operator's override), for a caller that drives the CLI itself
   * and must run what a session runs; undefined when the CLI resolves the
   * agent by name.
   */
  agentCommand?(input: { agent: string; cwd?: string }): Promise<string | undefined>;

  /**
   * A plain account of an agent that failed to start because the backend
   * could not fetch its adapter, from the failure's `message`; undefined when
   * the message is not that.
   */
  explainAgentStartFailure?(input: { agent: string; cwd?: string; message: string }): Promise<string | undefined>;

  doctor?(): Promise<AcpRuntimeDoctorReport>;

  /**
   * Whether the backend connects `agent` to Player One's own MCP server with
   * the credential of the harness session it runs (`mcp-server/harness-session/`).
   * True only for a harness that takes an MCP server over HTTP with a header,
   * and a backend that hands it one. Absent or false, the session is neither
   * connected nor told it is.
   */
  connectsPlayerOneMcp?(input: { agent: string }): boolean;

  /**
   * Whether the open session `handle` names has Player One's MCP where it runs (a harness whose route does not reach
   * a paired computer, say, has none there though its session holds a credential). Absent, a connected session is
   * taken to have it.
   */
  sessionHasPlayerOneMcp?(input: { handle: AcpRuntimeHandle }): boolean;

  /**
   * Whether the backend can point `agent` at this installation's model endpoint with the endpoint key of the harness
   * session it runs (`seat-keys/harness-session.ts`), in that harness's own settings. True only for a harness whose
   * wire the endpoint serves and whose settings the backend knows how to write. Absent or false, a session of a harness
   * Arc defines is refused at its start (`acp/control-plane/harness-endpoint.ts`).
   */
  routesThroughEndpoint?(input: { agent: string }): boolean;

  /**
   * Deletes the agent's own harness homes on the paired computer it ran on (`agents/harnesses/agent-homes.ts`), when
   * that computer is connected; answers the harnesses whose home was there and went. Throws when it cannot be reached.
   */
  removeAgentHomes?(input: { agentId: string; computer: { name: string; nodeId: string } }): Promise<string[]>;

  /** Whether the paired computer `nodeId` advertises `sidekick.process:open-keys` right now. */
  computerSupportsOpenKeys?(nodeId: string): boolean;

  /**
   * Whether the backend hands `agent` a system prompt per session (`AcpRuntimeEnsureInput.systemPrompt`). Absent or
   * false, the hand-over goes at the head of the session's first prompt instead.
   */
  deliversSystemPrompt?(input: { agent: string }): boolean;

  cancel(input: { handle: AcpRuntimeHandle; reason?: string }): Promise<void>;

  /**
   * Adds `text` to the session's running turn without cutting it, where the agent offers that. Never starts a turn:
   * with none running the answer is `no-turn` and the caller prompts as usual. When `doNotCutToolCalls` is true, a
   * harness whose steer interrupts running tool calls (`acp.steerCutsToolCalls`) returns `unsupported` while any call
   * is in flight rather than cutting it (T-1201 review P2-1).
   */
  steer?(input: {
    handle: AcpRuntimeHandle;
    text: string;
    doNotCutToolCalls?: boolean;
    /** Asked after waiting for the turn to start, right before sending: true when taken back or dropped meanwhile. */
    withdrawn?: () => boolean;
  }): Promise<AcpSteerOutcome>;

  /** Whether `steer` can reach the session's agent now: an open session whose agent offers steering. */
  offersSteering?(input: { handle: AcpRuntimeHandle }): boolean;

  /**
   * Ends the processes the session keeps between turns (its own adapter process, on a paired computer a process
   * stream that counts against that computer's cap) and keeps the session, to open again and resume at its next turn.
   * Does nothing while it is in use (a turn, a control, a turn the harness started on its own). Answers whether it
   * ended anything. Absent, a backend keeps them until `close`.
   */
  endProcesses?(input: { handle: AcpRuntimeHandle; reason: string }): Promise<boolean>;

  /**
   * Marks an idle own-process session as done (its turn ended with no open wait) so its adapter process is reaped
   * promptly after `acp.runtime.doneProcessIdleSeconds` while keeping the session resumable. Cleared automatically if
   * another turn or harness-initiated turn starts first.
   */
  markSessionDoneIdle?(input: { handle: AcpRuntimeHandle }): boolean;

  /**
   * Marks the session in use from the manager's turn start (its key files and controls, before `runTurn`) until the
   * answer is called, so nothing that lets idle processes go takes it meanwhile. Absent, nothing is held.
   */
  holdForTurn?(input: { handle: AcpRuntimeHandle }): () => void;

  /** Whether `sessionKey` already holds a live open process stream (needs no new stream slot). */
  hasLiveSessionStream?(input: { sessionKey: string }): boolean;

  /** Whether paired computer `nodeId` is currently connected. */
  isComputerConnected?(nodeId: string): boolean;

  /** Waits until paired computer `nodeId` connects: true then, false at the time-out or an abort. Absent, nothing waits. */
  waitForComputerConnected?(nodeId: string, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<boolean>;

  /** Per-computer Sidekick process stream cap used for FIFO queue admission (observed refusal > advertised cap > 16). */
  streamLimitCap?(nodeId?: string): number;

  close(input: { handle: AcpRuntimeHandle; reason: string }): Promise<void>;
}
