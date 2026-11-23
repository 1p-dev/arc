import fs from "node:fs";
import path from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { openSessionManagerOffLoop } from "../../sessions/session-manager-open.js";
import { emitSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { writeTranscriptHeader } from "../../sessions/transcript-file.js";
import { findIdempotentEntryInTranscriptTail } from "../../sessions/transcript-idempotency.js";
import { getSessionTranscriptSeqForEntry, installSessionTranscriptSeqTracker } from "../../sessions/transcript-seq.js";
import { appendTranscriptEntryByTail } from "../../sessions/transcript-tail-append.js";
import { parseSessionThreadInfo } from "./delivery-info.js";
import {
  resolveDefaultSessionStorePath,
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
  resolveSessionTranscriptPath,
} from "./paths.js";
import { resolveAndPersistSessionFile } from "./session-file.js";
import { getSessionEntry } from "./store.js";
import { createSessionTranscriptHeader } from "./transcript-header.js";
import type { SessionEntry } from "./types.js";

const logTranscriptTail = createSubsystemLogger("transcript-tail");

function stripQuery(value: string): string {
  const noHash = value.split("#")[0] ?? value;
  return noHash.split("?")[0] ?? noHash;
}

function extractFileNameFromMediaUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const cleaned = stripQuery(trimmed);
  try {
    const parsed = new URL(cleaned);
    const base = path.basename(parsed.pathname);
    if (!base) {
      return null;
    }
    try {
      return decodeURIComponent(base);
    } catch {
      return base;
    }
  } catch {
    const base = path.basename(cleaned);
    if (!base || base === "/" || base === ".") {
      return null;
    }
    return base;
  }
}

export function resolveMirroredTranscriptText(params: { text?: string; mediaUrls?: string[] }): string | null {
  const mediaUrls = params.mediaUrls?.filter((url) => url && url.trim()) ?? [];
  if (mediaUrls.length > 0) {
    const names = mediaUrls
      .map((url) => extractFileNameFromMediaUrl(url))
      .filter((name): name is string => Boolean(name && name.trim()));
    if (names.length > 0) {
      return names.join(", ");
    }
    return "media";
  }

  const text = params.text ?? "";
  const trimmed = text.trim();
  return trimmed ? trimmed : null;
}

export async function ensureSessionTranscriptHeader(params: {
  sessionFile: string;
  sessionId: string;
  playerOneSessionVersion?: number;
  /** Session working directory for the header. Defaults to the process cwd,
   * which is wrong for ACP children -- pass the runtime cwd when known. */
  cwd?: string;
}): Promise<void> {
  const existingSize = await fs.promises
    .stat(params.sessionFile)
    .then((stat) => stat.size)
    .catch(() => 0);
  if (existingSize > 0) {
    return;
  }
  await fs.promises.mkdir(path.dirname(params.sessionFile), { recursive: true });
  const header = createSessionTranscriptHeader({
    sessionId: params.sessionId,
    playerOneSessionVersion: params.playerOneSessionVersion,
    ...(params.cwd ? { cwd: params.cwd } : {}),
  });
  // Into an empty file or a new one, never through a link in its place (#169).
  await writeTranscriptHeader(params.sessionFile, `${JSON.stringify(header)}\n`, { intoEmpty: true });
}

export async function resolveSessionTranscriptFile(params: {
  sessionId: string;
  sessionKey: string;
  sessionEntry: SessionEntry | undefined;
  sessionStore?: Record<string, SessionEntry>;
  storePath?: string;
  agentId: string;
  threadId?: string | number;
  expectedSessionId?: string | null;
  commit?: (current: SessionEntry, previous: SessionEntry | undefined) => void;
}): Promise<{ sessionFile: string; sessionEntry: SessionEntry | undefined }> {
  const sessionPathOpts = resolveSessionFilePathOptions({
    agentId: params.agentId,
    storePath: params.storePath,
  });
  let sessionFile = resolveSessionFilePath(params.sessionId, params.sessionEntry, sessionPathOpts);
  let sessionEntry = params.sessionEntry;

  if (params.sessionStore && params.storePath) {
    const threadIdFromSessionKey = parseSessionThreadInfo(params.sessionKey).threadId;
    const fallbackSessionFile = !sessionEntry?.sessionFile
      ? resolveSessionTranscriptPath(params.sessionId, params.agentId, params.threadId ?? threadIdFromSessionKey)
      : undefined;
    const resolvedSessionFile = await resolveAndPersistSessionFile({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      sessionStore: params.sessionStore,
      storePath: params.storePath,
      sessionEntry,
      agentId: sessionPathOpts?.agentId,
      sessionsDir: sessionPathOpts?.sessionsDir,
      fallbackSessionFile,
      expectedSessionId: params.expectedSessionId,
      commit: params.commit,
    });
    sessionFile = resolvedSessionFile.sessionFile;
    sessionEntry = resolvedSessionFile.sessionEntry;
  }

  return {
    sessionFile,
    sessionEntry,
  };
}

export async function appendAssistantMessageToSessionTranscript(params: {
  agentId?: string;
  sessionKey: string;
  text?: string;
  mediaUrls?: string[];
  idempotencyKey?: string;
  /** Optional override for store path (mostly for tests). */
  storePath?: string;
}): Promise<{ ok: true; sessionFile: string; messageId: string } | { ok: false; reason: string }> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey) {
    return { ok: false, reason: "missing sessionKey" };
  }

  const mirrorText = resolveMirroredTranscriptText({
    text: params.text,
    mediaUrls: params.mediaUrls,
  });
  if (!mirrorText) {
    return { ok: false, reason: "empty text" };
  }

  const storePath = params.storePath ?? resolveDefaultSessionStorePath(params.agentId);
  const entry = getSessionEntry(storePath, sessionKey);
  if (!entry?.sessionId) {
    return { ok: false, reason: `unknown sessionKey: ${sessionKey}` };
  }

  let sessionFile: string;
  try {
    const resolvedSessionFile = await resolveAndPersistSessionFile({
      sessionId: entry.sessionId,
      sessionKey,
      sessionStore: { [sessionKey]: entry },
      storePath,
      sessionEntry: entry,
      agentId: params.agentId,
      sessionsDir: path.dirname(storePath),
    });
    sessionFile = resolvedSessionFile.sessionFile;
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  await ensureSessionTranscriptHeader({
    sessionFile,
    sessionId: entry.sessionId,
    playerOneSessionVersion: entry.playerOneSessionVersion,
  });

  const existingMessageId = params.idempotencyKey
    ? await transcriptHasIdempotencyKey(sessionFile, params.idempotencyKey)
    : undefined;
  if (existingMessageId) {
    return { ok: true, sessionFile, messageId: existingMessageId };
  }

  const message = {
    role: "assistant" as const,
    content: [{ type: "text", text: mirrorText }],
    api: "openai-responses",
    provider: "player-one",
    model: "delivery-mirror",
    usage: {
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
    },
    stopReason: "stop" as const,
    timestamp: Date.now(),
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
  } as Parameters<SessionManager["appendMessage"]>[0];
  // The mirror is a plain append of a fixed assistant entry: it is not stamped,
  // it reads nothing from the rest of the transcript, and its parent is the
  // current leaf -- exactly the shape `appendTranscriptEntryByTail` (incident
  // 2's fix) was written for. It reads the header and one tail window instead of
  // the whole file, which matters because this runs on every turn that sends a
  // message to a channel (`infra/outbound/deliver.ts`).
  const appended = appendTranscriptEntryByTail({
    transcriptPath: sessionFile,
    message,
    // The mirror's append is broadcast as `session.message`, and the payload's
    // `messageSeq` is what the UI orders live messages by and what the SSE
    // history stream waits on. This site always opened a SessionManager before
    // the bounded writer and therefore always had a sequence, so an unseeded
    // append here is a changed event contract rather than a lost accelerator.
    // A fresh session has no seed at all, which is why the first mirrored reply
    // on one is precisely the case that broke.
    requireSeed: true,
    onFallback: (reason) => {
      // The transcript's own file name only: the path carries the state
      // directory, which differs per host and is never a log's business.
      logTranscriptTail.info(
        `delivery mirror fell back to the SessionManager path: reason=${reason} ` +
          `transcript=${path.basename(sessionFile)}`,
      );
    },
  });
  if (appended) {
    emitSessionTranscriptUpdate({
      sessionFile,
      sessionKey,
      message,
      messageId: appended.entryId,
      ...(appended.messageSeq === undefined ? {} : { messageSeq: appended.messageSeq }),
    });
    return { ok: true, sessionFile, messageId: appended.entryId };
  }

  // The named fallback, for a transcript the bounded writer refused (an older
  // session version pi would migrate, a file mid-write, a leaf it could not
  // read). Off the loop rather than synchronous: the whole file still has to be
  // read here, but in 1 MB slices instead of one indivisible block.
  const { manager: sessionManager } = await openSessionManagerOffLoop(sessionFile, "delivery-mirror:session-load");
  installSessionTranscriptSeqTracker(sessionManager);
  const messageId = sessionManager.appendMessage(message);
  const messageSeq = getSessionTranscriptSeqForEntry(sessionManager, messageId);

  emitSessionTranscriptUpdate({
    sessionFile,
    sessionKey,
    message,
    messageId,
    ...(messageSeq === undefined ? {} : { messageSeq }),
  });
  return { ok: true, sessionFile, messageId };
}

async function transcriptHasIdempotencyKey(
  transcriptPath: string,
  idempotencyKey: string,
): Promise<string | undefined> {
  // The bounded twin, shared with `gateway/system-entry.ts`: the trailing
  // IDEMPOTENCY_TAIL_BYTES, and the whole file only when the file is smaller
  // than that. This one wants the matching entry's id, which it returns to the
  // caller as the message id of the append it did not have to make.
  const match = await findIdempotentEntryInTranscriptTail(transcriptPath, idempotencyKey);
  return match?.entryId;
}
