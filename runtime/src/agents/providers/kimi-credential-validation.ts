import {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
} from "./provider-credential-validation.js";

/**
 * Legacy error aliases retained for callers/tests that reference the historic
 * Kimi error names. The Kimi Code and Moonshot credential validators now live
 * in `extensions/kimi-coding/credential-validation.ts` and
 * `extensions/moonshot/credential-validation.ts`.
 */
export class KimiCredentialValidationError extends ProviderCredentialValidationError {
  constructor(message: string) {
    super(message);
    this.name = "KimiCredentialValidationError";
  }
}

export class KimiCredentialValidationUnavailableError extends ProviderCredentialValidationUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = "KimiCredentialValidationUnavailableError";
  }
}
