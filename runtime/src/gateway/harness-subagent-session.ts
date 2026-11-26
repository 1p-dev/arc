/**
 * One of a coding harness's own subagents, kept as an Arc helper session of the harness chat that runs it (Frank,
 * 21 Nov: "they turn up as a list above the chat-input and have corresponding sessions in our system"). The ACP
 * client hands each one over as its adapter announces it (`acp/harness-client/subagent-sessions.ts`); this makes it
 * a session as a helper is (spawned by the harness chat, in its children, its project and its team), keeps
 * its status where the helper list reads it (`status`, `startedAt`, `endedAt`), and fills its transcript live: its
 * brief and any later message to it as messages from the harness chat, then its thinking, text and steps as
 * `acp-turn-transcript.ts` makes them. A subagent that runs on its parent's model (`inheritsParentModel`) names that
 * model on its session and its replies, as the harness chat's own turns do (`harnessTurnModel`).
 *
 * Only its parent runs it: the session is marked `harnessSubagent`, which the chat reads to show no composer, and
 * which the send paths refuse (`sessions/harness-subagent.ts`).
 */

import crypto from "node:crypto";
import type {
  HarnessSubagentRecorder,
  HarnessSubagentSink,
  HarnessSubagentStatus,
} from "../acp/harness-client/subagent-sessions.js";
import { readAcpSessionEntry } from "../acp/runtime/session-meta.js";
import { harnessTurnModel } from "../agents/harness-chat-model/chat-models.js";
import type { AcpRuntimeEvent } from "../acp/runtime/types.js";
import { harnessSecretValues } from "../agents/tool-result-mask/harness-secrets.js";
import { scrubHarnessText } from "../agents/tool-result-mask/harness-text.js";
import { createAcpTurnTranscript } from "../commands/acp-turn-transcript.js";
import {
  announceExternalTurnTranscript,
  GuardedTranscriptAppender,
  openExternalTurnSessionManager,
} from "../commands/acp-turn-writer.js";
import type { SessionEntry } from "../config/sessions.js";
import { mutateSessionStoreEntry } from "../config/sessions/store.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { inheritSessionProjectId } from "../projects/store.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { harnessSubagentSessionKey } from "../sessions/harness-subagent.js";
import { projectSessionLineage, stampEntryLineage } from "../sessions/session-lineage-stamp.js";
import { writeSpawnChatTitle } from "../sessions/spawn-chat-identity.js";
import { callGateway } from "./call.js";

const log = createSubsystemLogger("harness-subagent");

/** The source its messages are written with: they come from the harness chat that runs it. */
export const HARNESS_SUBAGENT_SOURCE_TOOL = "harness-subagent";

/** How often a running subagent's chat is told its transcript changed, at most. */
const ANNOUNCE_EVERY_MS = 750;

export type HarnessSubagentSessionDeps = {
  readParent: typeof readAcpSessionEntry;
  gateway: typeof callGateway;
  mutate: typeof mutateSessionStoreEntry;
  openTranscript: (params: {
    sessionKey: string;
    entry: SessionEntry;
    storePath: string;
    agentId: string;
  }) => Promise<{ append(message: Record<string, unknown>): Promise<void>; sessionFile: string }>;
  announce: (sessionFile: string, sessionKey: string) => void;
  /** The parent's project, which a helper takes. */
  inheritProject: (fromSessionKey: string, toSessionKey: string) => void;
  /** The helper's place in its team, on the chat list's row (`sessions/session-lineage-stamp.ts`). */
  projectLineage: typeof projectSessionLineage;
  /**
   * The values its rows are masked of: every stored secret and its parent session's own credentials, whose processes
   * it runs in (`agents/tool-result-mask/harness-secrets.ts`).
   */
  secretValues: (parentSessionKey: string) => Promise<readonly string[]>;
  /** The model the parent runs on now, for a subagent that runs on it. */
  turnModel: typeof harnessTurnModel;
  now: () => number;
};

const DEFAULT_DEPS: HarnessSubagentSessionDeps = {
  readParent: readAcpSessionEntry,
  gateway: callGateway,
  mutate: mutateSessionStoreEntry,
  openTranscript: async ({ sessionKey, entry, storePath, agentId }) => {
    const opened = await openExternalTurnSessionManager({
      sessionId: entry.sessionId,
      sessionKey,
      sessionEntry: entry,
      storePath,
      sessionAgentId: agentId,
      sessionCwd: "",
      allowSyntheticToolResults: false,
    });
    const appender = new GuardedTranscriptAppender(opened.sessionFile, opened.sessionManager, {
      agentId,
      sessionKey,
      allowSyntheticToolResults: false,
    });
    return { append: (message) => appender.append(message), sessionFile: opened.sessionFile };
  },
  announce: announceExternalTurnTranscript,
  inheritProject: inheritSessionProjectId,
  projectLineage: projectSessionLineage,
  secretValues: (parentSessionKey) => harnessSecretValues(parentSessionKey),
  turnModel: harnessTurnModel,
  now: () => Date.now(),
};

/** What a subagent's chat says when a gateway that stopped mid-run is found to have left it running (A-1125-65). */
export const ENDED_AT_RESTART_NOTE =
  "Ended when the gateway restarted: this subagent's run did not go on in the new process.";

/**
 * Close a subagent's transcript as a live end closes it, with `text` as its last words: written by the same turn
 * transcript (`acp-turn-transcript.ts`), so it reads as any other end. For a row the boot sweep ends, whose run
 * stopped with the process that recorded it, so the chat says why it ended. Best effort: answers whether it was written.
 */
export async function appendHarnessSubagentEndNote(
  params: { sessionKey: string; entry: SessionEntry; storePath: string; text: string },
  deps: Pick<HarnessSubagentSessionDeps, "openTranscript" | "announce" | "now"> = DEFAULT_DEPS,
): Promise<boolean> {
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  if (!agentId || !params.entry.sessionId) {
    return false;
  }
  const rows: Array<Record<string, unknown>> = [];
  const turn = createAcpTurnTranscript({ append: (row) => rows.push(row), emit: () => {}, now: () => deps.now() });
  turn.onEvent({ type: "text_delta", text: params.text, stream: "output" });
  turn.finish({ interrupted: true });
  const transcript = await deps.openTranscript({
    sessionKey: params.sessionKey,
    entry: params.entry,
    storePath: params.storePath,
    agentId,
  });
  for (const row of rows) {
    await transcript.append(row);
  }
  deps.announce(transcript.sessionFile, params.sessionKey);
  return rows.length > 0;
}

/**
 * The subagent sessions this process is recording a run of now: a row is added when its session is made or set
 * running, and taken off when it ends. The boot sweep (`harness-subagent-boot-sweep.ts`) leaves these alone: every
 * other row still marked running was running when an earlier process ended, and nothing will end it.
 */
const liveSubagentSessions = new Set<string>();

/** Whether this process is recording a run of this subagent session now. */
export function isHarnessSubagentLive(sessionKey: string): boolean {
  return liveSubagentSessions.has(sessionKey);
}

/** The record of one subagent: its session made, then its rows and status written in order. */
export function recordHarnessSubagentSession(
  params: Parameters<HarnessSubagentRecorder>[0],
  deps: HarnessSubagentSessionDeps = DEFAULT_DEPS,
): HarnessSubagentSink | undefined {
  const { parentSessionKey, childSessionId } = params;
  const parent = deps.readParent({ sessionKey: parentSessionKey });
  const agentId = parseAgentSessionKey(parentSessionKey)?.agentId;
  const sessionKey = harnessSubagentSessionKey(parentSessionKey, childSessionId);
  if (!parent?.entry || !agentId || !sessionKey) {
    return undefined;
  }
  const storePath = parent.storePath;
  const parentModelOf = { cfg: parent.cfg, sessionKey: parentSessionKey, meta: parent.acp };
  liveSubagentSessions.add(sessionKey);
  // Every write in order, each after the session exists: what the adapter sends comes faster than a store write.
  let chain: Promise<unknown> = Promise.resolve();
  const then = (step: () => Promise<unknown>) => {
    chain = chain.then(step).catch((error: unknown) => {
      log.warn(
        `evt=harness-subagent-write-failed session=${sessionKey} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
    });
  };
  let transcript: Awaited<ReturnType<HarnessSubagentSessionDeps["openTranscript"]>> | undefined;
  // Read before each row is written, so its steps and messages are masked of what is stored now.
  let secretValues: readonly string[] = [];
  const refreshSecretValues = async () => {
    secretValues = await deps.secretValues(parentSessionKey).catch(() => secretValues);
  };
  let lastAnnounce = 0;
  const announce = (force = false) => {
    const now = deps.now();
    if (transcript && (force || now - lastAnnounce >= ANNOUNCE_EVERY_MS)) {
      lastAnnounce = now;
      deps.announce(transcript.sessionFile, sessionKey);
    }
  };
  // Each update is taken in the write chain, in the order it came, after the values it is masked of are read; the
  // rows it makes are written in the same step.
  const pending: Array<Record<string, unknown>> = [];
  // The parent's model, for a subagent that runs on it: read once, as its session is made.
  let model: { provider: string; model: string } | undefined;
  const writePending = async () => {
    for (const row of pending.splice(0)) {
      await transcript?.append(
        model && row.role === "assistant" ? { ...row, provider: model.provider, model: model.model } : row,
      );
    }
    announce();
  };
  const take = (handle: () => void) =>
    then(async () => {
      await refreshSecretValues();
      handle();
      await writePending();
    });
  const newTurn = () =>
    createAcpTurnTranscript({
      append: (row) => pending.push(row),
      emit: () => {},
      now: () => deps.now(),
      storedSecrets: () => secretValues,
    });
  let turn = newTurn();
  // Its last status was an end: work after that is more its parent sent it, and starts a new turn of its record.
  let idle = false;

  then(async () => {
    await refreshSecretValues();
    if (params.inheritsParentModel) {
      const turnModel = await deps.turnModel(parentModelOf).catch(() => undefined);
      model = turnModel ? { provider: turnModel.provider, model: turnModel.model } : undefined;
    }
    const title = scrubHarnessText(params.title ?? params.description ?? "Subagent", secretValues);
    const description = params.description ? scrubHarnessText(params.description, secretValues) : undefined;
    // Written by the runtime itself, as the helper it is. Not through `sessions.patch`: a harness agent's key that is
    // no ACP chat is refused there for every caller (`harness-permissions/session.ts`), since nothing may run a turn
    // of it, and nothing does: the send paths refuse this session too (`sessions/harness-subagent.ts`).
    let lineage: ReturnType<typeof stampEntryLineage> = null;
    const entry = await deps.mutate({
      storePath,
      sessionKey,
      mutate: (existing) => {
        const next: SessionEntry = {
          ...(existing ?? { sessionId: crypto.randomUUID(), updatedAt: deps.now(), spawnedBy: parentSessionKey }),
          ...(description && !existing?.description ? { description } : {}),
          harnessSubagent: { harness: params.harness, parentSessionKey },
          ...(model ? { modelProvider: model.provider, model: model.model } : {}),
          status: "running",
          startedAt: existing?.startedAt ?? deps.now(),
          updatedAt: deps.now(),
        };
        // Its place under the harness chat by the one rule alone, from the chat's own stored root and depth
        // (`stampEntryLineage`). A preset from `resolveRootSessionKey` took a harness chat, whose key is no helper's,
        // as its own root, so a harness chat with a lead rooted every subagent at itself (A-1125-13, 25 Nov 2026).
        lineage = stampEntryLineage({ sessionKey, entry: next });
        return next;
      },
    });
    if (!entry?.sessionId) {
      throw new Error("the subagent's session was not made");
    }
    deps.projectLineage(sessionKey, lineage);
    await writeSpawnChatTitle({
      sessionKey,
      title,
      callGateway: deps.gateway,
      onError: (message) => log.warn(`evt=harness-subagent-title-failed session=${sessionKey} error=${message}`),
    });
    deps.inheritProject(parentSessionKey, sessionKey);
    await deps
      .gateway({
        method: "sessions.patch",
        params: { key: parentSessionKey, appendChildSessionKey: sessionKey },
        timeoutMs: 10_000,
      })
      .catch(() => undefined);
    transcript = await deps.openTranscript({ sessionKey, entry, storePath, agentId });
    log.info(
      `evt=harness-subagent-session-made session=${sessionKey} parent=${parentSessionKey} harness=${params.harness}`,
    );
  });

  const setStatus = (status: HarnessSubagentStatus) =>
    then(async () => {
      await deps.mutate({
        storePath,
        sessionKey,
        mutate: (existing) =>
          existing
            ? {
                ...existing,
                status,
                ...(status === "running" ? { endedAt: undefined } : { endedAt: deps.now() }),
                updatedAt: deps.now(),
              }
            : undefined,
      });
      announce(true);
    });

  return {
    message(text) {
      // A brief can quote what its parent read: masked as the harness's own text is.
      take(() =>
        pending.push({
          role: "user",
          content: scrubHarnessText(text, secretValues),
          timestamp: deps.now(),
          provenance: {
            kind: "inter_session",
            sourceSessionKey: parentSessionKey,
            sourceTool: HARNESS_SUBAGENT_SOURCE_TOOL,
          },
        }),
      );
    },
    event(event: AcpRuntimeEvent) {
      take(() => {
        if (idle) {
          idle = false;
          turn = newTurn();
        }
        turn.onEvent(event);
      });
    },
    status(status, error) {
      if (status === "running") {
        liveSubagentSessions.add(sessionKey);
      } else {
        liveSubagentSessions.delete(sessionKey);
      }
      take(() => {
        if (status === "running") {
          if (idle) {
            idle = false;
            turn = newTurn();
          }
        } else {
          if (error) {
            // What the adapter said of the failure ends the turn's text.
            turn.onEvent({ type: "text_delta", text: error, stream: "output" });
          }
          turn.finish({ interrupted: status !== "done" });
          idle = true;
        }
      });
      setStatus(status);
    },
  };
}
