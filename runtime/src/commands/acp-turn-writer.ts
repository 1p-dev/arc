/**
 * An ACP harness turn's writer over its session's guarded transcript, for every turn a harness takes: the ones Arc
 * prompts (`commands/agent.ts`) and the ones it starts on its own (`gateway/harness-own-turn.ts`). The turn's rows
 * are made by `acp-turn-transcript.ts`; this opens the transcript, writes them under the session's write lock, and
 * says when the chat should read them again.
 */

import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { harnessSessionSecrets } from "../acp/harness-client/session-secrets.js";
import type { AbortReason } from "../agents/abort-reason.js";
import { ignoredRuleModelLine, takeIgnoredRuleModel } from "../agents/harness-chat-model/ignored-rule-model.js";
import {
  persistPendingChatAbortToSessionManager,
  queuePendingChatAbortPersistence,
  type ChatAbortPersistenceOrigin,
} from "../agents/pi-embedded-runner/chat-abort-persistence.js";
import {
  flushSessionManagerWithoutAssistant,
  prepareSessionManagerForRun,
} from "../agents/pi-embedded-runner/session-manager-init.js";
import { guardSessionManager } from "../agents/session-tool-result-guard-wrapper.js";
import { acquireSessionWriteLock } from "../agents/session-write-lock.js";
import { harnessSecretValues } from "../agents/tool-result-mask/harness-secrets.js";
import { scrubHarnessText } from "../agents/tool-result-mask/harness-text.js";
import type { SessionEntry } from "../config/sessions.js";
import { resolveSessionTranscriptFile } from "../config/sessions/transcript.js";
import { canonicalSessionKeyForBroadcast } from "../gateway/session-utils.lookup.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { falseIfNotFound } from "../infra/path-guards.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { applyClientMessageIdToUserMessage, readClientMessageId } from "../sessions/client-message-id.js";
import { readStampedTurnNo, stampMessageWithTurn } from "../sessions/external-user-input.js";
import { harnessSubagentSessionKey } from "../sessions/harness-subagent.js";
import type { HarnessTurnUsage } from "../sessions/harness-turn-usage.js";
import { buildSystemEntryMessage, type InputSystemEntry } from "../sessions/system-entry.js";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { refuseTranscriptLink } from "../sessions/transcript-file.js";
import { isPersistedSystemEntryMessage } from "../sessions/transcript-idempotency.js";
import { applyUiResponseStampToUserMessage } from "../ui-cards/stamp.js";
import { harnessTurnEndpointUsage } from "./acp-turn-endpoint-usage.js";
import { harnessTurnSnapshots, type TurnSnapshot } from "./acp-turn-snapshots.js";
import { createAcpTurnTranscript } from "./acp-turn-transcript.js";
import type { AgentCommandOpts } from "./agent/types.js";

const log = createSubsystemLogger("commands/agent");

/** The `harness-model` line that the harness runs its own default in place of the model it was to run. */
const MODEL_NOT_USED_SOURCE = "model-not-used";

/**
 * An ACP turn's live transcript (acp-turn-transcript.ts) over the session's
 * guarded transcript. It is written only while the turn holds the session
 * (`start` and `settle` are the control plane's turn hooks), so the turn
 * before it has finished writing and the next one has not begun, and each
 * append takes the session's write lock and reopens the transcript when
 * another writer changed it since this turn's last row, so a row always hangs
 * off the transcript's real last entry. A transcript that cannot be opened or
 * written loses its rows, never the turn: the harness still runs and its reply
 * is still delivered.
 */
export function createAcpTurnTranscriptWriter(
  params: Omit<Parameters<typeof openExternalTurnSessionManager>[0], "allowSyntheticToolResults"> & {
    runId: string;
    userText: string;
    /** A system turn's typed entries, written as the system rows they are in place of a user message. */
    systemEntries?: readonly InputSystemEntry[];
    /**
     * False for a turn whose live steps were already streamed and is written once it ended (a turn the harness
     * started on its own): its rows are written, and its events not sent again.
     */
    live?: boolean;
    /**
     * The model and provider the harness ran the turn on (`harnessTurnModel`), and the effort, read once, when the
     * turn's first reply row is written: by then the turn's controls have set them. None known leaves the rows as
     * `ACP_TURN_ASSISTANT_SHAPE` writes them, with the placeholder the chat shows as no model. A model or effort that
     * changed since the transcript last recorded one is recorded before that row, which draws the chat's divider
     * (`acp-turn-snapshots.ts`).
     */
    turnModel?: () => Promise<{ provider: string; model: string; effort?: string } | undefined>;
    /** The values its steps are masked of (`agents/tool-result-mask/harness-secrets.ts`); a test gives its own. */
    secretValues?: (sessionKey: string) => Promise<readonly string[]>;
    /**
     * When the turn began, for a turn written after it ended (a turn the harness started on its own); a turn written as
     * it runs began when it took the session. The calls the endpoint recorded for the session from then on are the turn's.
     */
    startedAt?: number;
    /**
     * What the turn spent, read when it ends (`acp-turn-endpoint-usage.ts`) and written on the last reply row it writes;
     * none for a session with no endpoint calls, which then shows the usage its harness reported in the turn's `done`,
     * if any (Antigravity CLI alone). A test gives its own.
     */
    turnUsage?: (since: { sessionKey: string; sinceMs: number }) => HarnessTurnUsage | undefined;
  },
) {
  type Opened = Awaited<ReturnType<typeof openExternalTurnSessionManager>>;
  let opened: Opened | undefined;
  let appender: GuardedTranscriptAppender | undefined;
  let writeFailed = false;
  let wroteAny = false;
  let wroteUserTurn = false;
  /** A system turn's rows, written once the harness has the prompt, so a turn that never reached it is delivered again. */
  let pendingSystemRows: Array<Record<string, unknown>> = [];
  let chain: Promise<void> = Promise.resolve();
  // Read when the turn starts and again before each row is written, so a key stored mid-turn is masked from then on.
  const readSecretValues = params.secretValues ?? harnessSecretValues;
  const readTurnUsage = params.turnUsage ?? harnessTurnEndpointUsage;
  let turnStartedAt = params.startedAt ?? Date.now();
  /** The usage the harness reported in its prompt's answer (`done`), for a harness whose calls the endpoint never sees. */
  let reportedUsage: HarnessTurnUsage | undefined;
  let secretValues: readonly string[] = [];
  const refreshSecretValues = async () => {
    secretValues = await readSecretValues(params.sessionKey).catch(() => secretValues);
  };
  const guardOpts = {
    agentId: params.sessionAgentId,
    sessionKey: params.sessionKey,
    clientMessageId: params.clientMessageId,
    uiResponse: params.uiResponse,
    inputProvenance: params.inputProvenance,
    teamChat: params.teamChat,
    // The writer pairs every call with its own result, so the guard adds none.
    allowSyntheticToolResults: false,
  };
  const fail = (what: string, error: unknown) => {
    writeFailed = true;
    log.warn(
      `ACP transcript ${what} failed for ${params.sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
    );
  };
  let turnModel: Promise<{ provider: string; model: string; effort?: string } | undefined> | undefined;
  const modelOfTurn = () => {
    turnModel ??= (params.turnModel?.() ?? Promise.resolve(undefined)).catch(() => undefined);
    return turnModel;
  };
  /**
   * One of Arc's lines about the model a harness chat runs, through a guard of its own: the turn's would stamp it with
   * the person's message id.
   */
  const appendModelLine = async (
    file: string,
    line: { text: string; source: string; oncePerText?: boolean },
  ): Promise<void> => {
    refuseTranscriptLink(file);
    const row = buildSystemEntryMessage({
      type: "harness-model",
      text: line.text,
      data: { source: line.source },
      idempotencyKey: `${params.runId}:${line.source}`,
    }) as unknown as Record<string, unknown>;
    const manager = SessionManager.open(file);
    if (line.oncePerText && lastModelLine(manager, line.source) === row.content) {
      return;
    }
    const guard = { agentId: params.sessionAgentId, sessionKey: params.sessionKey, allowSyntheticToolResults: false };
    await new GuardedTranscriptAppender(file, guardSessionManager(manager, guard), guard).append(row);
    wroteAny = true;
  };
  /**
   * The line that the harness kept its own default model (`modelNotice`), as soon as the turn knows it, so a turn that
   * then fails has said it too. The controls are applied again after a restart, and the same line is not said twice.
   */
  const writeModelNotice = (text: string) => {
    chain = chain
      .then(async () => {
        const file = opened?.sessionFile;
        if (file && !writeFailed) {
          await appendModelLine(file, { text, source: MODEL_NOT_USED_SOURCE, oncePerText: true });
        }
      })
      // Not `fail`: a line that cannot be written costs the chat that line, never the turn's own rows.
      .catch((error: unknown) => {
        log.warn(
          `ACP transcript model line failed for ${params.sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  };
  /** The line for a routing rule's model the chat did not start on, once, before its first reply. */
  const writeIgnoredRuleModelLine = async (answering: { provider: string; model: string }) => {
    const { storePath, sessionKey } = params;
    const file = opened?.sessionFile;
    if (!file || !storePath || !(opened?.sessionEntry ?? params.sessionEntry)?.ignoredRuleModel) {
      return;
    }
    const ignored = await takeIgnoredRuleModel({ storePath, sessionKey });
    const text = ignored && ignoredRuleModelLine(ignored, `${answering.provider}/${answering.model}`);
    if (!text) {
      return;
    }
    await appendModelLine(file, { text, source: "ignored-rule-model" });
  };
  let snapshotsWritten = false;
  const appendNow = async (row: Record<string, unknown>) => {
    if (!appender || writeFailed) {
      return;
    }
    const model = row.role === "assistant" ? await modelOfTurn() : undefined;
    if (model && !snapshotsWritten) {
      snapshotsWritten = true;
      const initiatedBy = (opened?.sessionEntry ?? params.sessionEntry)?.modelInitiatedBy;
      // A divider that cannot be written costs the chat its line, never the reply.
      await appender
        .appendSnapshots((entries) =>
          harnessTurnSnapshots(entries, { ...model, ...(initiatedBy ? { initiatedBy } : {}) }),
        )
        .catch((error: unknown) => {
          log.warn(
            `ACP transcript divider failed for ${params.sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      await writeIgnoredRuleModelLine(model).catch((error: unknown) => {
        log.warn(
          `ACP transcript rule model line failed for ${params.sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    await appender.append(model ? { ...row, provider: model.provider, model: model.model } : row);
    wroteAny = true;
  };
  const writer = createAcpTurnTranscript({
    append: (message) => {
      chain = chain
        .then(async () => {
          await refreshSecretValues();
          await appendNow(message);
        })
        .catch((error: unknown) => fail("write", error));
    },
    emit: (event) => {
      if (params.live !== false) {
        emitAgentEvent({ runId: params.runId, stream: event.stream, data: event.data });
      }
    },
    now: () => Date.now(),
    subagentSessionKey: (childSessionId) => harnessSubagentSessionKey(params.sessionKey, childSessionId),
    storedSecrets: () => {
      const live = harnessSessionSecrets(params.sessionKey);
      return live.length > 0 ? [...secretValues, ...live] : secretValues;
    },
    // A notice with the turn's failure stands for it: the gateway's entry for that failure has this key, and is not
    // written beside it (`gateway/server-chat.ts`).
    noticeKey: (notice) =>
      notice.failure
        ? `${params.runId}:system-error`
        : `${params.runId}:notice:${notice.kind}:${notice.reached ? "reached" : "near"}`,
  });
  const writeSystemRows = () => {
    for (const row of pendingSystemRows) {
      writer.begin(row);
    }
    if (pendingSystemRows.length > 0) {
      wroteUserTurn = true;
    }
    pendingSystemRows = [];
  };
  return {
    get sessionEntry() {
      return opened?.sessionEntry ?? params.sessionEntry;
    },
    /** True when the turn's user message is written (or was, by an earlier delivery), so a failure path writes it no second time. */
    get wroteUserTurn() {
      return wroteUserTurn;
    },
    /** The turn took the session: open the transcript and write its input, a user message or system rows. */
    async start(): Promise<void> {
      turnStartedAt = params.startedAt ?? Date.now();
      reportedUsage = undefined;
      await refreshSecretValues();
      try {
        opened = await openExternalTurnSessionManager({ ...params, allowSyntheticToolResults: false });
        appender = new GuardedTranscriptAppender(opened.sessionFile, opened.sessionManager, guardOpts);
      } catch (error) {
        fail("open", error);
        return;
      }
      // The run id marks the user message, so a turn the queue delivers again
      // after a restart finds its input written and writes it no second time.
      const already = opened.sessionManager
        .getEntries()
        .some(
          (entry) =>
            entry.type === "message" && (entry.message as { idempotencyKey?: unknown }).idempotencyKey === params.runId,
        );
      if (already) {
        wroteUserTurn = true;
        return;
      }
      if (params.systemEntries) {
        // Each entry is keyed by its own idempotency key, as an embedded run
        // writes it, so the queue's delivery proof finds it and a redelivery
        // writes it no second time. Held until the harness answers (below).
        const written = new Set(
          opened.sessionManager
            .getEntries()
            .map((entry) =>
              entry.type === "message" ? (entry.message as { idempotencyKey?: unknown }).idempotencyKey : undefined,
            ),
        );
        pendingSystemRows = params.systemEntries
          .filter((entry) => !written.has(entry.idempotencyKey))
          .map((entry) => buildSystemEntryMessage(entry) as unknown as Record<string, unknown>);
        return;
      }
      if (params.userText) {
        // A message from another session (a peer of the harness's own, an agent's teammate message) is masked as the
        // harness's own text is; the operator's own words are written as they typed them.
        const userText =
          params.inputProvenance?.kind === "inter_session"
            ? scrubHarnessText(params.userText, secretValues)
            : params.userText;
        writer.begin({ ...externalTurnUserMessage(userText, params), idempotencyKey: params.runId });
        await chain;
        wroteUserTurn = wroteAny;
      }
    },
    onEvent: (event: Parameters<typeof writer.onEvent>[0]) => {
      if (event.type === "status" && event.modelNotice) {
        // Said before the prompt goes, so it is no sign that the harness has a system turn's rows.
        writeModelNotice(event.text);
        return;
      }
      if (event.type === "status" && event.waitingForPlace) {
        return;
      }
      writeSystemRows();
      if (event.type === "done" && event.usage) {
        reportedUsage = event.usage;
      }
      writer.onEvent(event);
    },
    /**
     * A message steered into the turn as it runs (`AcpRunTurnInput.onSteered`): written after what the turn wrote so
     * far, then announced, so the chat shows it in place at once. It is its own message, not the turn's: it goes
     * through a guard of its own, so it keeps only the provenance, client id and team-chat record it carries and is
     * never stamped with the turn's. Another session's words are masked as the turn's own message is.
     */
    async writeSteered(row: Record<string, unknown>): Promise<void> {
      writeSystemRows();
      writer.endMessage();
      const file = opened?.sessionFile;
      if (!file || writeFailed) {
        await chain;
        // The harness has the message: only the chat's line for it is lost.
        log.warn(`ACP transcript steered row not written for ${params.sessionKey}: the transcript is not open`);
        return;
      }
      chain = chain
        .then(async () => {
          await refreshSecretValues();
          const provenance = row.provenance as { kind?: unknown } | undefined;
          const masked =
            provenance?.kind === "inter_session" && typeof row.content === "string"
              ? { ...row, content: scrubHarnessText(row.content, secretValues) }
              : row;
          refuseTranscriptLink(file);
          const own = guardSessionManager(SessionManager.open(file), {
            agentId: params.sessionAgentId,
            sessionKey: params.sessionKey,
            allowSyntheticToolResults: false,
          });
          // It belongs to the running turn, so it carries that turn's number, as a message steered into an embedded
          // run does; the stamp reuses a number a row already has. Without it the row took the next number and read
          // as a turn of its own (live check on mai, 24 Nov 2026: turn 6 inside turn 5).
          const turnNo = runningTurnNo(own, params.runId);
          await new GuardedTranscriptAppender(file, own, {
            agentId: params.sessionAgentId,
            sessionKey: params.sessionKey,
            allowSyntheticToolResults: false,
          }).append(
            turnNo === undefined
              ? masked
              : (stampMessageWithTurn(masked as unknown as AgentMessage, turnNo) as unknown as Record<string, unknown>),
          );
          wroteAny = true;
        })
        // Not `fail`: a steered row that cannot be written costs the chat that line, never the turn's own rows.
        .catch((error: unknown) => {
          log.warn(
            `ACP transcript steered write failed for ${params.sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      await chain;
      announceExternalTurnTranscript(file, params.sessionKey);
    },
    /**
     * The turn gave the session back: write what is left, and wait for every
     * row. A system turn that failed before the harness said anything leaves
     * its rows unwritten, so the queue delivers it again rather than finding
     * it done.
     */
    async settle(settleParams: { interrupted: boolean; failed?: boolean }): Promise<void> {
      if (!settleParams.failed) {
        writeSystemRows();
      }
      writer.finish({
        ...settleParams,
        // The endpoint's call log first; a harness's own report only where the log has none, so a turn is never
        // counted twice (only a harness the endpoint never sees reports one, `acp/harness-client/turn.ts`).
        usage: readTurnUsage({ sessionKey: params.sessionKey, sinceMs: turnStartedAt }) ?? reportedUsage,
      });
      await chain;
      if (opened && wroteAny && !params.teamChat) {
        announceExternalTurnTranscript(opened.sessionFile, params.sessionKey);
      }
    },
    finalText: () => writer.finalText(),
    hasOutput: () => writer.hasOutput(),
  };
}

/**
 * Rows appended to a session's guarded transcript, each under the session's write lock: when another writer appended
 * since this one's last row, the transcript is opened again, so the next row hangs off the real last entry.
 */
export class GuardedTranscriptAppender {
  private lastSize: number | undefined;

  constructor(
    readonly sessionFile: string,
    private sessionManager: SessionManager,
    private readonly guardOpts: Parameters<typeof guardSessionManager>[1],
  ) {
    this.lastSize = fileSize(sessionFile);
  }

  async append(message: Record<string, unknown>): Promise<void> {
    await this.underLock((manager) => {
      manager.appendMessage(message as never);
    });
  }

  /** The records `make` asks for, from the transcript as it stands, appended as one write. */
  async appendSnapshots(make: (entries: readonly unknown[]) => TurnSnapshot[]): Promise<void> {
    await this.underLock((manager) => {
      for (const snapshot of make(manager.getEntries())) {
        manager.appendCustomEntry(snapshot.customType, snapshot.data);
      }
    });
  }

  private async underLock(write: (manager: SessionManager) => void): Promise<void> {
    const lock = await acquireSessionWriteLock({ sessionFile: this.sessionFile });
    try {
      if (fileSize(this.sessionFile) !== this.lastSize) {
        refuseTranscriptLink(this.sessionFile);
        this.sessionManager = guardSessionManager(SessionManager.open(this.sessionFile), this.guardOpts);
      }
      write(this.sessionManager);
      // A new session's manager keeps a user row in memory until an assistant row exists.
      flushSessionManagerWithoutAssistant(this.sessionManager);
      this.lastSize = fileSize(this.sessionFile);
    } finally {
      await lock.release();
    }
  }
}

/** The text of the transcript's last `harness-model` line from `source`. */
function lastModelLine(manager: SessionManager, source: string): unknown {
  const entry = manager.getEntries().findLast((candidate) => {
    const system =
      candidate.type === "message"
        ? (candidate.message as { playerOneSystem?: { type?: unknown; data?: { source?: unknown } } }).playerOneSystem
        : undefined;
    return system?.type === "harness-model" && system.data?.source === source;
  });
  return entry?.type === "message" ? (entry.message as { content?: unknown }).content : undefined;
}

/** The number of the turn whose user message this run wrote (keyed by its run id), when the transcript has one. */
function runningTurnNo(manager: SessionManager, runId: string): number | undefined {
  const entry = manager
    .getEntries()
    .findLast(
      (candidate) =>
        candidate.type === "message" && (candidate.message as { idempotencyKey?: unknown }).idempotencyKey === runId,
    );
  return entry ? readStampedTurnNo(entry) : undefined;
}

function fileSize(file: string): number | undefined {
  try {
    return fsSync.statSync(file).size;
  } catch {
    return undefined;
  }
}

/** The user message an external turn writes: its text, stamped with the client's id and a card answer. */
export function externalTurnUserMessage(
  promptText: string,
  params: { clientMessageId?: AgentCommandOpts["clientMessageId"]; uiResponse?: AgentCommandOpts["uiResponse"] },
) {
  return applyUiResponseStampToUserMessage(
    applyClientMessageIdToUserMessage(
      {
        role: "user",
        content: promptText,
        timestamp: Date.now(),
      },
      params.clientMessageId,
    ),
    params.uiResponse,
  );
}

/**
 * Named on the live push: without a key every listener resolves the session
 * from the file path, and that fallback walks the whole session index doing
 * filesystem syscalls (e4f684338).
 */
export function announceExternalTurnTranscript(sessionFile: string, sessionKey: string): void {
  const broadcastSessionKey = canonicalSessionKeyForBroadcast(sessionKey);
  emitSessionTranscriptUpdate({
    sessionFile,
    ...(broadcastSessionKey ? { sessionKey: broadcastSessionKey } : {}),
  });
}

/** The session's transcript, opened through the guard for an external turn's writes. */
export async function openExternalTurnSessionManager(params: {
  sessionId: string;
  sessionKey: string;
  sessionEntry: SessionEntry | undefined;
  sessionStore?: Record<string, SessionEntry>;
  storePath?: string;
  sessionAgentId: string;
  threadId?: string | number;
  sessionCwd: string;
  clientMessageId?: AgentCommandOpts["clientMessageId"];
  uiResponse?: AgentCommandOpts["uiResponse"];
  inputProvenance?: AgentCommandOpts["inputProvenance"];
  teamChat?: AgentCommandOpts["teamChat"];
  expectedSessionId?: string | null;
  /** False for a writer that pairs every tool call with its own result (an ACP turn's). */
  allowSyntheticToolResults?: boolean;
}) {
  const { sessionFile, sessionEntry } = await resolveSessionTranscriptFile({
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    sessionEntry: params.sessionEntry,
    sessionStore: params.sessionStore,
    storePath: params.storePath,
    agentId: params.sessionAgentId,
    threadId: params.threadId,
    expectedSessionId: params.expectedSessionId,
  });
  // One opening at a time, in this process too: a second one must find the file the first one made.
  const lock = await acquireSessionWriteLock({ sessionFile, allowReentrant: false });
  try {
    const hadSessionFile = await fs
      .access(sessionFile)
      .then(() => true)
      .catch(falseIfNotFound);
    refuseTranscriptLink(sessionFile);
    const rawSessionManager = SessionManager.open(sessionFile);
    // Always guard, not only for team-chat turns: the guard wrapper fires the
    // before_message_write plugin hook, which is what feeds the chat catalog
    // (session_index messageCount/lastText -- the agent-slider count badges and
    // the sidebar's messageCount >= 1 visibility floor). The raw manager writes
    // the transcript but leaves the catalog at 0, which is why ACP children
    // spawned or typed into outside team chat showed no counts. Without
    // teamChat every team-chat transform in the wrapper degrades to a
    // pass-through, so non-teammate turns persist the same messages as before.
    const sessionManager = guardSessionManager(rawSessionManager, {
      agentId: params.sessionAgentId,
      sessionKey: params.sessionKey,
      clientMessageId: params.clientMessageId,
      uiResponse: params.uiResponse,
      inputProvenance: params.inputProvenance,
      teamChat: params.teamChat,
      ...(params.allowSyntheticToolResults === false ? { allowSyntheticToolResults: false } : {}),
    });
    await prepareSessionManagerForRun({
      sessionManager,
      sessionFile,
      hadSessionFile,
      sessionId: params.sessionId,
      cwd: params.sessionCwd,
      playerOneSessionVersion: sessionEntry?.playerOneSessionVersion,
    });
    return { sessionManager, sessionFile, sessionEntry };
  } finally {
    await lock.release();
  }
}

const EXTERNAL_TRANSCRIPT_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  },
} as const;

type ExternalTurnUsage = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
};

function buildExternalTranscriptUsage(usage?: ExternalTurnUsage) {
  if (!usage) {
    return EXTERNAL_TRANSCRIPT_USAGE;
  }
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const totalTokens = usage.total ?? input + output + cacheRead + cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

/**
 * Persist a completed external-runner turn (such as a CLI backend turn) into the session's
 * guarded transcript under its write lock, once per turn, and notify listeners.
 */
export async function persistExternalTurnTranscript(params: {
  body: string;
  finalText: string;
  sessionId: string;
  sessionKey: string;
  sessionEntry: SessionEntry | undefined;
  sessionStore?: Record<string, SessionEntry>;
  storePath?: string;
  sessionAgentId: string;
  threadId?: string | number;
  sessionCwd: string;
  /** Explicit transcript path when the caller already resolved it without a store. */
  sessionFile?: string;
  /** Run id stamped on the user message so retries or failed-turn writers do not duplicate it. */
  userIdempotencyKey?: string;
  /** Skip appending the user message when an earlier attempt or caller already persisted it. */
  skipUserMessage?: boolean;
  systemEntries?: readonly InputSystemEntry[];
  /** Re-prove session generation or admission guard after taking the transcript write lock. */
  beforeTranscriptWrite?: () => void | Promise<void>;
  clientMessageId?: AgentCommandOpts["clientMessageId"];
  uiResponse?: AgentCommandOpts["uiResponse"];
  replyToMessage?: boolean;
  inputProvenance?: AgentCommandOpts["inputProvenance"];
  teamChat?: AgentCommandOpts["teamChat"];
  suppressAssistantDisplay?: boolean;
  assistantProvider?: string;
  assistantModel?: string;
  assistantUsage?: ExternalTurnUsage;
  expectedSessionId?: string | null;
  /** When the turn was stopped before answering, write its interrupted marker under the same transcript lock. */
  abortedTurn?: {
    runId: string;
    abortOrigin: ChatAbortPersistenceOrigin;
    abortReason: AbortReason;
  };
}): Promise<SessionEntry | undefined> {
  const hasSystemEntries = Boolean(params.systemEntries?.length);
  const promptText = params.skipUserMessage || hasSystemEntries ? "" : params.body;
  const replyText = params.finalText;
  if (!promptText && !hasSystemEntries && !replyText && !params.abortedTurn) {
    return params.sessionEntry;
  }

  const { sessionFile, sessionEntry } =
    params.sessionStore && params.storePath
      ? await resolveSessionTranscriptFile({
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          sessionEntry: params.sessionEntry,
          sessionStore: params.sessionStore,
          storePath: params.storePath,
          agentId: params.sessionAgentId,
          threadId: params.threadId,
          expectedSessionId: params.expectedSessionId,
        })
      : params.sessionFile
        ? { sessionFile: params.sessionFile, sessionEntry: params.sessionEntry }
        : await resolveSessionTranscriptFile({
            sessionId: params.sessionId,
            sessionKey: params.sessionKey,
            sessionEntry: params.sessionEntry,
            sessionStore: params.sessionStore,
            storePath: params.storePath,
            agentId: params.sessionAgentId,
            threadId: params.threadId,
            expectedSessionId: params.expectedSessionId,
          });

  const lock = await acquireSessionWriteLock({ sessionFile });
  try {
    await params.beforeTranscriptWrite?.();
    await fs.mkdir(path.dirname(sessionFile), { recursive: true });
    const hadSessionFile = await fs
      .access(sessionFile)
      .then(() => true)
      .catch(falseIfNotFound);
    refuseTranscriptLink(sessionFile);
    const rawSessionManager = SessionManager.open(sessionFile);
    const sessionManager = guardSessionManager(rawSessionManager, {
      agentId: params.sessionAgentId,
      sessionKey: params.sessionKey,
      clientMessageId: params.clientMessageId,
      uiResponse: hasSystemEntries ? undefined : params.uiResponse,
      replyToMessage: params.replyToMessage,
      inputProvenance: params.inputProvenance,
      teamChat: hasSystemEntries ? undefined : params.teamChat,
      suppressAssistantDisplay: params.suppressAssistantDisplay,
    });
    await prepareSessionManagerForRun({
      sessionManager,
      sessionFile,
      hadSessionFile,
      sessionId: params.sessionId,
      cwd: params.sessionCwd,
      playerOneSessionVersion: sessionEntry?.playerOneSessionVersion,
    });

    let wroteSystem = false;
    const hasSys = (key: string | undefined) =>
      sessionManager.getEntries().some((r) => r.type === "message" && isPersistedSystemEntryMessage(r.message, key));
    for (const entry of params.systemEntries ?? []) {
      if (!hasSys(entry.idempotencyKey)) {
        sessionManager.appendMessage(buildSystemEntryMessage(entry) as never);
        wroteSystem = true;
      }
    }
    const alreadyHasUserMessage =
      Boolean(promptText) &&
      sessionManager.getEntries().some((entry) => {
        if (entry.type !== "message" || entry.message.role !== "user") {
          return false;
        }
        const message = entry.message as { idempotencyKey?: unknown };
        if (params.userIdempotencyKey && message.idempotencyKey === params.userIdempotencyKey) {
          return true;
        }
        if (params.clientMessageId && readClientMessageId(entry.message) === params.clientMessageId) {
          return true;
        }
        return false;
      });

    const wroteUser = Boolean(promptText) && !alreadyHasUserMessage;
    if (wroteUser) {
      const userMessage = externalTurnUserMessage(promptText, params);
      sessionManager.appendMessage({
        ...userMessage,
        ...(params.userIdempotencyKey ? { idempotencyKey: params.userIdempotencyKey } : {}),
      } as never);
    }

    if (replyText) {
      sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: replyText }],
        api: "openai-responses",
        provider: params.assistantProvider ?? "player-one",
        model: params.assistantModel ?? "acp-runtime",
        usage: buildExternalTranscriptUsage(params.assistantUsage),
        stopReason: "stop",
        timestamp: Date.now(),
      });
    } else if (params.abortedTurn) {
      queuePendingChatAbortPersistence({
        runId: params.abortedTurn.runId,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        abortOrigin: params.abortedTurn.abortOrigin,
        abortReason: params.abortedTurn.abortReason,
      });
      persistPendingChatAbortToSessionManager({
        runId: params.abortedTurn.runId,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        sessionFile,
        sessionManager,
      });
    } else if (wroteUser || wroteSystem) {
      flushSessionManagerWithoutAssistant(sessionManager);
    }
  } finally {
    await lock.release();
  }

  if (hasSystemEntries || !params.teamChat) {
    announceExternalTurnTranscript(sessionFile, params.sessionKey);
  }
  return sessionEntry;
}
