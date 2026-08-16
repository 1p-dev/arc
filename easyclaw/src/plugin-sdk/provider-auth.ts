// Public auth/onboarding helpers for provider plugins.

export type { OpenClawConfig } from "../config/config.js";
export type { SecretInput } from "../config/types.secrets.js";
export type { ProviderAuthResult } from "../plugins/types.js";
export type { ProviderAuthContext } from "../plugins/types.js";
export type {
  AuthProfileCredential,
  AuthProfileStore,
  OAuthCredential,
  ResolvedOAuthCredential,
} from "../agents/auth-profiles/types.js";
export type { StoredProviderAccount } from "../agents/auth-profiles/accounts.js";
export type { AuthProfileStoreLoadMode } from "../agents/auth-profiles/store.js";

export { CLAUDE_CLI_PROFILE_ID, CODEX_CLI_PROFILE_ID } from "../agents/auth-profiles/constants.js";
export {
  ensureAuthProfileStore,
  loadAuthProfileStore,
  repairAuthProfileStoreReferences,
} from "../agents/auth-profiles/store.js";
export { reconcileAuthProfileStoreReferences } from "../agents/auth-profiles/integrity.js";
export {
  deleteAuthProfile,
  listProfilesForProvider,
  OAUTH_REFRESH_EXCHANGE_TIMEOUT_MS,
  refreshOAuthProfileWithLock,
  resolveOAuthProfileCredential,
  upsertAuthProfile,
  upsertAuthProfileAccount,
  upsertAuthProfileVaultBacked,
  upsertOAuthAccountProfileVaultBacked,
} from "../agents/auth-profiles/profiles.js";
export { evaluateStoredCredentialEligibility } from "../agents/auth-profiles/credential-state.js";
export { resolveProviderCapacity } from "../agents/auth-profiles/availability.js";
export type { ProviderCapacity } from "../agents/auth-profiles/availability.js";
export type {
  DeletedAuthProfile,
  OAuthRefreshUpdate,
  RefreshOAuthProfileResult,
  UpsertOAuthAccountProfileResult,
} from "../agents/auth-profiles/profiles.js";
export { suggestOAuthProfileIdForLegacyDefault } from "../agents/auth-profiles/repair.js";
export {
  MINIMAX_OAUTH_MARKER,
  resolveOAuthApiKeyMarker,
  resolveNonEnvSecretRefApiKeyMarker,
} from "../agents/model-auth-markers.js";
export { requireApiKey, resolveApiKeyForProvider } from "../agents/model-auth.js";
export { deriveCodexAccountId } from "../agents/codex-account-id.js";
export {
  formatApiKeyPreview,
  normalizeApiKeyInput,
  validateApiKeyInput,
} from "../plugins/provider-auth-input.js";
export {
  ensureApiKeyFromOptionEnvOrPrompt,
  normalizeSecretInputModeInput,
  promptSecretRefForSetup,
  resolveSecretInputModeForEnvSelection,
} from "../plugins/provider-auth-input.js";
export {
  buildTokenProfileId,
  validateAnthropicSetupToken,
} from "../plugins/provider-auth-token.js";
export { applyAuthProfileConfig, buildApiKeyCredential } from "../plugins/provider-auth-helpers.js";
export { createProviderApiKeyAuthMethod } from "../plugins/provider-api-key-auth.js";
export { coerceSecretRef } from "../config/types.secrets.js";
export { resolveDefaultSecretProviderAlias } from "../secrets/ref-contract.js";
export { resolveRequiredHomeDir } from "../infra/home-dir.js";
export {
  normalizeOptionalSecretInput,
  normalizeSecretInput,
} from "../utils/normalize-secret-input.js";
export {
  listKnownProviderAuthEnvVarNames,
  omitEnvKeysCaseInsensitive,
} from "../secrets/provider-env-vars.js";
export { deleteProviderVaultCredentials } from "../vault/provider-credentials.js";
export { buildOauthProviderAuthResult } from "./provider-auth-result.js";
export { generatePkceVerifierChallenge, toFormUrlEncoded } from "./oauth-utils.js";
