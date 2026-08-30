/**
 * The `inline_user_turn_rejected` envelope `chat.appendMessage` puts on the
 * wire, and the reader for the same rejection raised by the durable queue.
 *
 * Split out of `chat-append.ts` by plugin-migration chunk 09 series B, bodies
 * verbatim by line range. The whole envelope is a contract:
 * `useChatSync:readInlineUserTurnRejection` reads `error`,
 * `details.inlineUserTurnRejected`, `details.code`, `details.attemptedBytes`
 * and `details.limitBytes`, and accepts them from either the frame error or the
 * payload.
 */

export const INLINE_USER_TURN_REJECTED_CODE = "inline_user_turn_rejected";
export const INLINE_USER_TURN_LIMIT_BYTES = 30 * 1024;

export type InlineUserTurnRejection = {
  attemptedBytes: number;
  limitBytes: number;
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

export function extractInlineUserTextForLimit(text: string): string {
  const manifestPattern = /\s*<chat-attachments>([\s\S]*?)<\/chat-attachments>\s*/g;
  return text.replace(manifestPattern, (match, body: string) =>
    isValidAttachmentManifestBody(body.trim()) ? "" : match,
  );
}

export function getInlineUserTurnRejection(text: string): InlineUserTurnRejection | undefined {
  const attemptedBytes = Buffer.byteLength(text, "utf8");
  return attemptedBytes > INLINE_USER_TURN_LIMIT_BYTES
    ? { attemptedBytes, limitBytes: INLINE_USER_TURN_LIMIT_BYTES }
    : undefined;
}

export function formatInlineUserTurnRejection(rejection: InlineUserTurnRejection): string {
  return `Attempted inline text: ${rejection.attemptedBytes} UTF-8 bytes. Limit: ${rejection.limitBytes} bytes. Cut the long text, then paste it into the composer again so Easy adds it as a pasted-text attachment.`;
}

export function respondInlineUserTurnRejection(
  respond: (ok: boolean, payload: Record<string, unknown>) => void,
  rejection: InlineUserTurnRejection,
): void {
  respond(false, {
    error: INLINE_USER_TURN_REJECTED_CODE,
    message: formatInlineUserTurnRejection(rejection),
    details: {
      inlineUserTurnRejected: true,
      code: INLINE_USER_TURN_REJECTED_CODE,
      attemptedBytes: rejection.attemptedBytes,
      limitBytes: rejection.limitBytes,
    },
  });
}

export function readInlineUserTurnRejection(
  error: unknown,
): { message: string; attemptedBytes: number; limitBytes: number } | undefined {
  if (!error || typeof error !== "object" || Array.isArray(error)) return undefined;
  const record = error as Record<string, unknown>;
  if (record.code !== INLINE_USER_TURN_REJECTED_CODE) return undefined;
  const details = record.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const attemptedBytes = (details as Record<string, unknown>).attemptedBytes;
  const limitBytes = (details as Record<string, unknown>).limitBytes;
  if (
    typeof attemptedBytes !== "number" ||
    !Number.isSafeInteger(attemptedBytes) ||
    attemptedBytes < 0 ||
    typeof limitBytes !== "number" ||
    !Number.isSafeInteger(limitBytes) ||
    limitBytes < 0
  ) {
    return undefined;
  }
  return {
    message:
      typeof record.message === "string" && record.message.trim()
        ? record.message
        : "Inline user text is too large.",
    attemptedBytes,
    limitBytes,
  };
}
