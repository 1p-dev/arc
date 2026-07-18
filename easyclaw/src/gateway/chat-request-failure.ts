import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import {
  createSessionTranscriptHeader,
  mergeSessionEntry,
  mutateSessionStoreEntry,
  resolveSessionFilePath,
} from "../config/sessions.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { readClientMessageId } from "../sessions/client-message-id.js";
import { readMidTurnClientMessageId } from "../sessions/transcript-records.js";
import { appendInjectedUserMessageToTranscript } from "./server-methods/chat-transcript-inject.js";
import { loadSessionEntry } from "./session-utils.js";
import { classifyRunErrorToSystemEntry } from "./system-entry-classify.js";
import { appendSystemEntryToTranscript, type AppendSystemEntryResult } from "./system-entry.js";

export type PersistChatRequestFailureResult = AppendSystemEntryResult & {
  recorded?: boolean;
};

export function buildChatRequestFailureMessage(message: string, attachments: unknown): string {
  const text = message.trim();
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return text;
  }
  const names = attachments.slice(0, 12).map((attachment) => {
    if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) {
      return "Attachment";
    }
    const fileName = (attachment as { fileName?: unknown }).fileName;
    return typeof fileName === "string" && fileName.trim()
      ? fileName.trim().slice(0, 160)
      : "Attachment";
  });
  if (attachments.length > names.length) {
    names.push(`${attachments.length - names.length} more`);
  }
  const attachmentSummary = `Attachments: ${names.join(", ")}`;
  return text ? `${text}\n${attachmentSummary}` : attachmentSummary;
}

function scanChatRequestFailureTranscript(
  transcriptPath: string,
  idempotencyKey: string,
): { userTurn: boolean; systemError: boolean } {
  const result = { userTurn: false, systemError: false };
  const systemErrorKey = `${idempotencyKey}:system-error`;
  try {
    const content = fs.readFileSync(transcriptPath, "utf-8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        const parsed = JSON.parse(trimmed) as { message?: unknown };
        const message = parsed.message;
        const storedIdempotencyKey =
          message && typeof message === "object" && !Array.isArray(message)
            ? (message as { idempotencyKey?: unknown }).idempotencyKey
            : undefined;
        if (storedIdempotencyKey === systemErrorKey) {
          result.systemError = true;
        }
        if (
          storedIdempotencyKey === idempotencyKey ||
          readClientMessageId(message) === idempotencyKey ||
          readMidTurnClientMessageId(parsed) === idempotencyKey
        ) {
          result.userTurn = true;
        }
      } catch {
        // Ignore malformed lines while looking for an already-persisted turn.
      }
    }
  } catch {
    // An unreadable transcript cannot prove that either row was persisted.
  }
  return result;
}

function ensureTranscriptFile(params: {
  transcriptPath: string;
  sessionId: string;
  easySessionVersion?: number;
}): { ok: true } | { ok: false; error: string } {
  try {
    if (fs.existsSync(params.transcriptPath) && fs.statSync(params.transcriptPath).size > 0) {
      return { ok: true };
    }
    fs.mkdirSync(path.dirname(params.transcriptPath), { recursive: true });
    const header = createSessionTranscriptHeader({
      sessionId: params.sessionId,
      easySessionVersion: params.easySessionVersion,
    });
    fs.writeFileSync(params.transcriptPath, `${JSON.stringify(header)}\n`, {
      encoding: "utf-8",
      mode: 0o600,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Persist a server-owned request failure in transcript order. If the normal
 * runner already wrote the user turn, only the typed system row is added. */
export function persistChatRequestFailure(params: {
  sessionKey: string;
  message: string;
  idempotencyKey: string;
  rawError: string;
  clientMessageId?: string;
  provenance?: Record<string, unknown>;
}): PersistChatRequestFailureResult {
  const loaded = loadSessionEntry(params.sessionKey);
  const sessionId = loaded.entry?.sessionId;
  if (!sessionId) {
    return { ok: false, error: "chat failure session id not resolved" };
  }

  let transcriptPath: string;
  try {
    const sessionsDir = loaded.storePath ? path.dirname(loaded.storePath) : undefined;
    transcriptPath = resolveSessionFilePath(
      sessionId,
      loaded.entry?.sessionFile ? { sessionFile: loaded.entry.sessionFile } : undefined,
      sessionsDir ? { sessionsDir } : undefined,
    );
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  const ensured = ensureTranscriptFile({
    transcriptPath,
    sessionId,
    easySessionVersion: loaded.entry?.easySessionVersion,
  });
  if (!ensured.ok) {
    return ensured;
  }

  const existing = scanChatRequestFailureTranscript(transcriptPath, params.idempotencyKey);
  if (!existing.userTurn && params.message.length > 0) {
    const userResult = appendInjectedUserMessageToTranscript({
      transcriptPath,
      message: params.message,
      idempotencyKey: params.idempotencyKey,
      ...(params.clientMessageId ? { clientMessageId: params.clientMessageId } : {}),
      ...(params.provenance ? { provenance: params.provenance } : {}),
    });
    if (!userResult.ok) {
      return { ok: false, error: userResult.error ?? "failed to persist user turn" };
    }
  }

  if (existing.systemError) {
    return { ok: true, recorded: true };
  }

  const classified = classifyRunErrorToSystemEntry(params.rawError);
  const appended = appendSystemEntryToTranscript({
    transcriptPath,
    type: classified.type,
    severity: classified.severity,
    text: classified.text,
    rollupKey: classified.rollupKey,
    data: { ...classified.data, runId: params.idempotencyKey },
    idempotencyKey: `${params.idempotencyKey}:system-error`,
  });
  return appended.ok ? { ...appended, recorded: true } : appended;
}

async function ensureChatFailureSessionEntry(
  sessionKey: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const loaded = loadSessionEntry(sessionKey);
  if (loaded.entry?.sessionId) {
    return { ok: true };
  }
  if (!loaded.storePath) {
    return { ok: false, error: "chat failure session store not resolved" };
  }
  try {
    const sessionId = randomUUID();
    const entry = await mutateSessionStoreEntry({
      storePath: loaded.storePath,
      sessionKey: loaded.canonicalKey,
      mutate: (existing) =>
        existing?.sessionId
          ? existing
          : mergeSessionEntry(existing, {
              sessionId,
              updatedAt: Date.now(),
            }),
    });
    return entry?.sessionId
      ? { ok: true }
      : { ok: false, error: "chat failure session entry not created" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function persistChatRequestFailureInSessionLane(
  params: Parameters<typeof persistChatRequestFailure>[0],
): Promise<PersistChatRequestFailureResult> {
  return enqueueCommandInLane(resolveSessionLane(params.sessionKey), async () => {
    const sessionReady = await ensureChatFailureSessionEntry(params.sessionKey);
    if (!sessionReady.ok) {
      return sessionReady;
    }
    return persistChatRequestFailure(params);
  });
}
