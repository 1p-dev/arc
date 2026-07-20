import fs from "node:fs";
import path from "node:path";
import { resolveSessionFilePath } from "../../config/sessions.js";
import { getEasyDb } from "../../easy-db/database.js";
import { loadSessionEntry } from "../../gateway/session-utils.js";
import { appendSystemEntryInSessionLane } from "../../gateway/system-entry.js";
import type { PluginRuntime } from "../../plugins/runtime/types.js";
import { readClientMessageId } from "../../sessions/client-message-id.js";
import { readMidTurnClientMessageId } from "../../sessions/transcript-records.js";
import { steerIntoActiveRun, steerSystemEntryIntoActiveRun } from "../steering.js";
import { createSessionInputDeliveryService } from "./service.js";
import { createSessionInputQueueStore, type SessionInputQueueStore } from "./store.js";
import {
  SessionInputTargetNotFoundError,
  toInputSystemEntry,
  type QueuedSessionInput,
} from "./types.js";

const TRANSCRIPT_IDENTITY_TAIL_BYTES = 1024 * 1024;
const WAIT_SLICE_MS = 30_000;

type SessionInputSubagentRuntime = Pick<PluginRuntime["subagent"], "run" | "waitForRun">;

type Logger = {
  debug?: (message: string) => void;
  info?: (message: string) => void;
  warn: (message: string) => void;
};

function readTranscriptTail(file: string): string {
  const size = fs.statSync(file).size;
  if (size <= TRANSCRIPT_IDENTITY_TAIL_BYTES) return fs.readFileSync(file, "utf8");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(TRANSCRIPT_IDENTITY_TAIL_BYTES);
    const bytesRead = fs.readSync(
      fd,
      buffer,
      0,
      TRANSCRIPT_IDENTITY_TAIL_BYTES,
      size - TRANSCRIPT_IDENTITY_TAIL_BYTES,
    );
    const content = buffer.toString("utf8", 0, bytesRead);
    const firstNewline = content.indexOf("\n");
    return firstNewline >= 0 ? content.slice(firstNewline + 1) : "";
  } finally {
    fs.closeSync(fd);
  }
}

/** Durable proof used before replaying an item after a crash or ambiguous run failure. */
export function transcriptHasSessionInputDelivery(
  transcriptPath: string,
  idempotencyKey: string,
): boolean {
  try {
    for (const line of readTranscriptTail(transcriptPath).split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as { message?: unknown };
        const message = parsed.message;
        const storedKey =
          message && typeof message === "object" && !Array.isArray(message)
            ? (message as { idempotencyKey?: unknown }).idempotencyKey
            : undefined;
        if (
          storedKey === idempotencyKey ||
          readClientMessageId(message) === idempotencyKey ||
          readMidTurnClientMessageId(parsed) === idempotencyKey
        ) {
          return true;
        }
      } catch {
        // Ignore malformed or partial transcript lines.
      }
    }
  } catch {
    // An unreadable transcript cannot prove consumption.
  }
  return false;
}

function resolveTranscriptPath(sessionKey: string): string | undefined {
  const loaded = loadSessionEntry(sessionKey);
  const sessionId = loaded.entry?.sessionId;
  if (!sessionId) return undefined;
  try {
    return resolveSessionFilePath(
      sessionId,
      loaded.entry?.sessionFile ? { sessionFile: loaded.entry.sessionFile } : undefined,
      loaded.storePath ? { sessionsDir: path.dirname(loaded.storePath) } : undefined,
    );
  } catch {
    return undefined;
  }
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new Error("session input service stopped");
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("session input service stopped"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, stopped]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function createGatewaySessionInputDeliveryService(params: {
  subagent: SessionInputSubagentRuntime;
  logger: Logger;
  store?: SessionInputQueueStore;
  beforeRunTurn?: (item: QueuedSessionInput) => (() => void) | undefined;
}) {
  const store = params.store ?? createSessionInputQueueStore(getEasyDb());
  const service = createSessionInputDeliveryService({
    store,
    logger: params.logger,
    hasPersisted: (item) => {
      const transcriptPath = resolveTranscriptPath(item.sessionKey);
      return transcriptPath
        ? transcriptHasSessionInputDelivery(transcriptPath, item.idempotencyKey)
        : false;
    },
    trySteer: (item, callbacks) => {
      const sessionId = loadSessionEntry(item.sessionKey).entry?.sessionId;
      if (!sessionId) return false;
      const input = item.payload.input;
      if (input.kind === "user") {
        return steerIntoActiveRun(sessionId, input.text, {
          steerId: item.deliveryId,
          clientMessageId: item.idempotencyKey,
          displayText: input.text,
          onDrained: callbacks.onDrained,
          onLost: callbacks.onLost,
          ...(item.payload.origin ? { origin: item.payload.origin } : {}),
        });
      }
      return steerSystemEntryIntoActiveRun(
        sessionId,
        toInputSystemEntry(input, item.idempotencyKey),
        {
          steerId: item.deliveryId,
          onDrained: callbacks.onDrained,
          onLost: callbacks.onLost,
          ...(item.payload.origin ? { origin: item.payload.origin } : {}),
        },
      );
    },
    runTurn: async (item, signal) => {
      if (!loadSessionEntry(item.sessionKey).entry?.sessionId) {
        throw new SessionInputTargetNotFoundError("target chat no longer exists");
      }
      const input = item.payload.input;
      const finishRunRegistration = params.beforeRunTurn?.(item);
      try {
        const started = await abortable(
          params.subagent.run({
            sessionKey: item.sessionKey,
            message: input.text,
            deliver: false,
            idempotencyKey: item.idempotencyKey,
            clientMessageId: item.idempotencyKey,
            ...(input.kind === "user" && input.inputProvenance
              ? { inputProvenance: input.inputProvenance }
              : {}),
            ...(input.kind === "system"
              ? {
                  inputSystemEntry: toInputSystemEntry(input, item.idempotencyKey),
                  ...(input.suppressAssistantDisplay !== undefined
                    ? { suppressAssistantDisplay: input.suppressAssistantDisplay }
                    : {}),
                }
              : {}),
          }),
          signal,
        );
        while (!signal.aborted) {
          const result = await abortable(
            params.subagent.waitForRun({ runId: started.runId, timeoutMs: WAIT_SLICE_MS }),
            signal,
          );
          if (result.status === "timeout") continue;
          if (result.status === "error") {
            throw new Error(result.error || "queued session input turn failed");
          }
          return;
        }
        throw new Error("session input service stopped");
      } finally {
        finishRunRegistration?.();
      }
    },
    appendFailureNotice: async (item, attempts) => {
      const result = await appendSystemEntryInSessionLane({
        sessionKey: item.sessionKey,
        type: "session-input-failed",
        severity: "warn",
        text: "An automatic update could not be processed and was skipped so later updates can continue.",
        data: {
          source: "session-input",
          deliveryId: item.deliveryId,
          inputKind: item.inputKind,
          attempts,
        },
        idempotencyKey: `${item.deliveryId}:delivery-failed`,
      });
      if (!result.ok) throw new Error(result.error || "failure notice was not appended");
    },
  });
  return {
    ...service,
    deliver(delivery: Parameters<typeof service.deliver>[0]) {
      const loaded = loadSessionEntry(delivery.sessionKey);
      if (!loaded.entry?.sessionId) {
        throw new SessionInputTargetNotFoundError();
      }
      // Aliases of one chat must share one FIFO rather than advancing as
      // apparently separate queues.
      return service.deliver({
        ...delivery,
        sessionKey: loaded.canonicalKey,
      });
    },
  };
}
