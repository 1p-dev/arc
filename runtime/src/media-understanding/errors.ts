import type { ProviderAccessReason } from "../agents/providers/provider-access.js";

export type MediaUnderstandingSkipReason =
  | "maxBytes"
  | "timeout"
  | "unsupported"
  | "empty"
  | "tooSmall"
  /** The provider's connection cannot serve the call: `connectionReason` is the provider access seam's reason. */
  | "no-connection";

export class MediaUnderstandingSkipError extends Error {
  readonly reason: MediaUnderstandingSkipReason;
  /** For `no-connection`: why the provider's connection cannot serve, as the seam said it. */
  readonly connectionReason?: ProviderAccessReason;

  constructor(reason: MediaUnderstandingSkipReason, message: string, connectionReason?: ProviderAccessReason) {
    super(message);
    this.reason = reason;
    this.name = "MediaUnderstandingSkipError";
    if (connectionReason) {
      this.connectionReason = connectionReason;
    }
  }
}

export function isMediaUnderstandingSkipError(err: unknown): err is MediaUnderstandingSkipError {
  return err instanceof MediaUnderstandingSkipError;
}
