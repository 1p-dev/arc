/**
 * Why a message's attachment could not be prepared, kept apart from the preprocessor so the queue can read the reason
 * without loading the media stack.
 */

export type WorkspaceAttachmentPreparationErrorCode =
  | "invalid_reference"
  | "workspace_escape"
  | "source_changed"
  | "source_too_large"
  | "malformed_audio"
  | "audio_too_long"
  | "transcription_failed"
  | "transcript_persist_failed";

export class WorkspaceAttachmentPreparationError extends Error {
  constructor(
    public readonly code: WorkspaceAttachmentPreparationErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WorkspaceAttachmentPreparationError";
  }
}

/** The reasons that lie in the file itself, so that sending another file can help. */
const FILE_AT_FAULT: ReadonlySet<WorkspaceAttachmentPreparationErrorCode> = new Set([
  "invalid_reference",
  "workspace_escape",
  "source_changed",
  "source_too_large",
  "malformed_audio",
  "audio_too_long",
  "transcription_failed",
]);

/** Whether `error` says that the attached file is the problem, not the chat, an account or this installation. */
export function isAttachmentAtFault(error: unknown): boolean {
  return error instanceof WorkspaceAttachmentPreparationError && FILE_AT_FAULT.has(error.code);
}
