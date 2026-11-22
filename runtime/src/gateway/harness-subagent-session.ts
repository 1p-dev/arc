/**
 * One of a coding harness's own subagents, kept as an Arc helper session of the harness chat that runs it (Frank,
 * 21 Nov: "they turn up as a list above the chat-input and have corresponding sessions in our system"). The ACP
 * client hands each one over as its adapter announces it (`acp/harness-client/subagent-sessions.ts`); this makes it
 * a session as a helper is (spawned by the harness chat, in its children, its project and its team), keeps
 * its status where the helper list reads it (`status`, `startedAt`, `endedAt`), and fills its transcript live: its
 * brief and any later message to it as messages from the harness chat, then its thinking, text and steps as
 * `acp-turn-transcript.ts` makes them.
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
import type { AcpRuntimeEvent } from "../acp/runtime/types.js";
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
import { resolveRootSessionKey } from "../sessions/root-session-key.js";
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
  /** The chat at the top of the parent's team, and the parent's project, which a helper takes. */
  rootOf: (sessionKey: string) => string | undefined;
  inheritProject: (fromSessionKey: string, toSessionKey: string) => void;
  /** The helper's place in its team, on the chat list's row (`sessions/session-lineage-stamp.ts`). */
  projectLineage: typeof projectSessionLineage;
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
  rootOf: resolveRootSessionKey,
  inheritProject: inheritSessionProjectId,
  projectLineage: projectSessionLineage,
  now: () => Date.now(),
};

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
  let lastAnnounce = 0;
  const announce = (force = false) => {
    const now = deps.now();
    if (transcript && (force || now - lastAnnounce >= ANNOUNCE_EVERY_MS)) {
      lastAnnounce = now;
      deps.announce(transcript.sessionFile, sessionKey);
    }
  };
  const appendRow = (message: Record<string, unknown>) =>
    then(async () => {
      await transcript?.append(message);
      announce();
    });
  const newTurn = () => createAcpTurnTranscript({ append: appendRow, emit: () => {}, now: () => deps.now() });
  let turn = newTurn();
  // Its last status was an end: work after that is more its parent sent it, and starts a new turn of its record.
  let idle = false;

  then(async () => {
    const title = params.title ?? params.description ?? "Subagent";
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
          ...(params.description && !existing?.description ? { description: params.description } : {}),
          harnessSubagent: { harness: params.harness, parentSessionKey },
          status: "running",
          startedAt: existing?.startedAt ?? deps.now(),
          updatedAt: deps.now(),
        };
        if (!next.rootSessionKey) {
          next.rootSessionKey = deps.rootOf(parentSessionKey) ?? parentSessionKey;
        }
        if (typeof next.spawnDepth !== "number") {
          next.spawnDepth = (parent.entry?.spawnDepth ?? 0) + 1;
        }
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
      appendRow({
        role: "user",
        content: text,
        timestamp: deps.now(),
        provenance: {
          kind: "inter_session",
          sourceSessionKey: parentSessionKey,
          sourceTool: HARNESS_SUBAGENT_SOURCE_TOOL,
        },
      });
    },
    event(event: AcpRuntimeEvent) {
      if (idle) {
        idle = false;
        turn = newTurn();
      }
      turn.onEvent(event);
    },
    status(status, error) {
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
      setStatus(status);
    },
  };
}
