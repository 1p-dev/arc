import type { ExecApprovalRequestPayload } from "./exec-approvals.js";
import { redactCommandText } from "./redact-command-text.js";

// Escape invisible characters that can spoof approval prompts in common UIs.
const EXEC_APPROVAL_INVISIBLE_CHAR_REGEX = /[\p{Cf}\u115F\u1160\u3164\uFFA0]/gu;

function formatCodePointEscape(char: string): string {
  return `\\u{${char.codePointAt(0)?.toString(16).toUpperCase() ?? "FFFD"}}`;
}

export function sanitizeExecApprovalDisplayText(commandText: string): string {
  return commandText.replace(EXEC_APPROVAL_INVISIBLE_CHAR_REGEX, formatCodePointEscape);
}

/**
 * The one way a command line becomes text a transcript, a card or a channel
 * message may keep (#682). Redact first, then escape what is left, then name
 * the command by hash so the request, the decision and the completion still
 * refer to the same thing.
 *
 * Call this once, where the raw command enters the approval record; the
 * renderers downstream read the stored value and must not render it again.
 */
export function renderExecApprovalCommandText(commandText: string): string {
  const { text, hash } = redactCommandText(commandText);
  return `${sanitizeExecApprovalDisplayText(text)} [#${hash}]`;
}

function normalizePreview(commandText: string, commandPreview?: string | null): string | null {
  const previewRaw = commandPreview?.trim() ?? "";
  if (!previewRaw) {
    return null;
  }
  const preview = sanitizeExecApprovalDisplayText(previewRaw);
  if (preview === commandText) {
    return null;
  }
  return preview;
}

export function resolveExecApprovalCommandDisplay(request: ExecApprovalRequestPayload): {
  commandText: string;
  commandPreview: string | null;
} {
  // `request.command` was rendered by `renderExecApprovalCommandText` when the
  // record was created, so it is only escaped again here (idempotent) and never
  // redacted twice. The `systemRunPlan` fallback is raw, so it is rendered.
  const commandText = request.command
    ? sanitizeExecApprovalDisplayText(request.command)
    : request.host === "node" && request.systemRunPlan
      ? renderExecApprovalCommandText(request.systemRunPlan.commandText)
      : "";
  const previewSource =
    request.commandPreview ?? (request.host === "node" ? (request.systemRunPlan?.commandPreview ?? null) : null);
  return {
    commandText,
    commandPreview: normalizePreview(commandText, previewSource),
  };
}
