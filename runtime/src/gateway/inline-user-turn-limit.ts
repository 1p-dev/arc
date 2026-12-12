import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import {
  ensureSessionTranscriptHeader,
  resolveAgentIdFromSessionKey,
  resolveSessionTranscriptFile,
  type SessionEntry,
} from "../config/sessions.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { loadSessionEntry } from "./session-utils.js";
import type { AppendSystemEntryResult } from "./system-entry.js";
import { appendSystemEntryToTranscript } from "./system-entry.js";

export const INLINE_USER_TURN_LIMIT_BYTES = 30 * 1024;
export const INLINE_USER_TURN_REJECTED_CODE = "inline_user_turn_rejected";

export type InlineUserTurnRejection = {
  attemptedBytes: number;
  limitBytes: number;
};

export type InlineUserTurnRejectionDetails = InlineUserTurnRejection & {
  inlineUserTurnRejected: true;
  code: typeof INLINE_USER_TURN_REJECTED_CODE;
};

function isValidAttachmentManifestBody(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return (
      Array.isArray(parsed) &&
      parsed.every(
        (item) =>
          item !== null &&
          typeof item === "object" &&
          !Array.isArray(item) &&
          typeof (item as Record<string, unknown>).workspaceId === "string" &&
          typeof (item as Record<string, unknown>).path === "string" &&
          typeof (item as Record<string, unknown>).fileName === "string" &&
          typeof (item as Record<string, unknown>).mimeType === "string" &&
          typeof (item as Record<string, unknown>).size === "number",
      )
    );
  } catch {
    return false;
  }
}

/** Remove only validated workspace attachment manifests before counting inline text. */
export function extractInlineUserTextForLimit(text: string): string {
  const manifestPattern = /\s*<chat-attachments>([\s\S]*?)<\/chat-attachments>\s*/g;
  return text.replace(manifestPattern, (match, body: string) =>
    isValidAttachmentManifestBody(body.trim()) ? "" : match,
  );
}

export function getInlineUserTurnRejection(
  text: string,
  options?: { stripAttachmentManifests?: boolean },
): InlineUserTurnRejection | null {
  const inlineText = options?.stripAttachmentManifests ? extractInlineUserTextForLimit(text) : text;
  const attemptedBytes = Buffer.byteLength(inlineText, "utf8");
  return attemptedBytes > INLINE_USER_TURN_LIMIT_BYTES
    ? { attemptedBytes, limitBytes: INLINE_USER_TURN_LIMIT_BYTES }
    : null;
}

export function formatInlineUserTurnRejection(rejection: InlineUserTurnRejection): string {
  return `Attempted inline text: ${rejection.attemptedBytes} UTF-8 bytes. Limit: ${rejection.limitBytes} bytes. Cut the long text, then paste it into the composer again so Arc adds it as a pasted-text attachment.`;
}

/**
 * Refusal text for a harness or agent tool (`manager_respond`, `chat_send`,
 * `chat_start`, `teammate`): never tells a model to "paste it into the
 * composer". Names exact UTF-8 bytes sent, the limit, how far over it is,
 * and the working fallback path so the caller recovers on its first retry.
 */
export function formatAgentInlineUserTurnRejection(rejection: InlineUserTurnRejection): string {
  const overBytes = Math.max(1, rejection.attemptedBytes - rejection.limitBytes);
  return (
    `Message is ${rejection.attemptedBytes} UTF-8 bytes (${overBytes} bytes over the ${rejection.limitBytes}-byte limit). ` +
    `Put the full report in a workspace file or a PR/issue comment, and send a short summary with its path or link.`
  );
}

export function buildInlineUserTurnRejectionDetails(
  rejection: InlineUserTurnRejection,
): InlineUserTurnRejectionDetails {
  return {
    inlineUserTurnRejected: true,
    code: INLINE_USER_TURN_REJECTED_CODE,
    attemptedBytes: rejection.attemptedBytes,
    limitBytes: rejection.limitBytes,
  };
}

export class InlineUserTurnRejectedError extends Error {
  readonly code = INLINE_USER_TURN_REJECTED_CODE;
  readonly details: InlineUserTurnRejectionDetails;

  constructor(rejection: InlineUserTurnRejection) {
    super(formatInlineUserTurnRejection(rejection));
    this.name = "InlineUserTurnRejectedError";
    this.details = buildInlineUserTurnRejectionDetails(rejection);
  }
}

/** Persist the passive warning without ever opening or storing the rejected text. */
export function appendInlineUserTurnRejectionSystemEntry(params: {
  sessionKey: string;
  rejection: InlineUserTurnRejection;
  idempotencyKey: string;
  sessionEntry?: SessionEntry;
  storePath?: string;
  agentId?: string;
}): Promise<AppendSystemEntryResult> {
  return enqueueCommandInLane(resolveSessionLane(params.sessionKey), async () => {
    const loaded = params.sessionEntry ? undefined : loadSessionEntry(params.sessionKey);
    const storePath = params.storePath ?? loaded?.storePath;
    const entry = params.sessionEntry ?? loaded?.entry;
    const sessionId = entry?.sessionId;
    if (!sessionId) {
      return { ok: false, error: "session id not resolved" };
    }

    let transcriptPath: string;
    try {
      const resolved = await resolveSessionTranscriptFile({
        sessionId,
        sessionKey: params.sessionKey,
        sessionEntry: entry,
        storePath,
        agentId: params.agentId ?? resolveAgentIdFromSessionKey(params.sessionKey),
      });
      transcriptPath = resolved.sessionFile;
      await ensureSessionTranscriptHeader({
        sessionFile: transcriptPath,
        sessionId,
        playerOneSessionVersion: entry.playerOneSessionVersion,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }

    return appendSystemEntryToTranscript({
      transcriptPath,
      type: "inline-user-turn-rejected",
      text: formatInlineUserTurnRejection(params.rejection),
      severity: "warn",
      data: {
        attemptedBytes: params.rejection.attemptedBytes,
        limitBytes: params.rejection.limitBytes,
      },
      idempotencyKey: params.idempotencyKey,
      // The canonical key from the point query this function already made, so
      // the live push does not send the listeners back to the session index.
      // A caller that supplied its own `sessionEntry` did no lookup, so there
      // is no canonical key to give and the resolution is what it was --
      // exactly the rule `appendModelFitRefusalSystemEntry` follows.
      ...(loaded?.canonicalKey ? { sessionKey: loaded.canonicalKey } : {}),
    });
  });
}
