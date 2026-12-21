// Public auth/onboarding helpers for provider plugins.

export type { PlayerOneConfig } from "../config/config.js";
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
export type { AuthProfileStoreLoadMode, AuthStoreLoadError } from "../agents/auth-profiles/store.js";
export type { EnsureProviderApiKeyProfileResult } from "../agents/auth-profiles/ensure-provider-api-key.js";

export { CLAUDE_CLI_PROFILE_ID, CODEX_CLI_PROFILE_ID } from "../agents/auth-profiles/constants.js";
export { ensureProviderApiKeyProfileWithLock } from "../agents/auth-profiles/ensure-provider-api-key.js";
export { withAuthProfileStorePathLocks } from "../agents/auth-profiles/auth-profile-store-path-lock.js";
export {
  isAuthSingleStoreConfigured,
  isAuthSingleStoreEnabled,
  recheckAuthSingleStoreEnabled,
} from "../agents/auth-profiles/paths.js";
export {
  ensureAuthProfileStore,
  getAuthStoreLoadError,
  loadAuthProfileStore,
  repairAuthProfileStoreReferences,
  withAuthProfileStoreLock,
} from "../agents/auth-profiles/store.js";
export { reconcileAuthProfileStoreReferences } from "../agents/auth-profiles/integrity.js";
export {
  deleteAuthProfile,
  listProfilesForProvider,
  resolveOAuthProfileCredential,
  upsertAuthProfile,
  upsertAuthProfileAccount,
  upsertAuthProfileVaultBacked,
  upsertOAuthAccountProfileVaultBacked,
} from "../agents/auth-profiles/profiles.js";
export { evaluateStoredCredentialEligibility } from "../agents/auth-profiles/credential-state.js";
// Use in Arc (T-1206): whether Arc may use an account at all, yes or no; never the store or its use maps.
export { accountUsableInArc } from "../agents/auth-profiles/account-use-refusal.js";
export {
  accountUnusableNowReason,
  resolveUsableAuthProfileOrder,
  type AccountUnusableNowReason,
} from "../agents/auth-profiles/order.js";
export {
  writeOAuthDiagnosticEvent,
  type OAuthDiagnosticEventName,
  type OAuthDiagnosticFields,
} from "../agents/auth-profiles/oauth-debug-log.js";
export { resolveChainCapacity, resolveProviderCapacity } from "../agents/auth-profiles/availability.js";
export type { ChainCapacity, ProviderCapacity } from "../agents/auth-profiles/availability.js";
export type {
  DeleteAuthProfileResult,
  DeletedAuthProfile,
  UpsertOAuthAccountProfileResult,
} from "../agents/auth-profiles/profiles.js";
export { suggestOAuthProfileIdForLegacyDefault } from "../agents/auth-profiles/repair.js";
export {
  MINIMAX_OAUTH_MARKER,
  resolveOAuthApiKeyMarker,
  resolveNonEnvSecretRefApiKeyMarker,
} from "../agents/model-auth-markers.js";
export { requireApiKey, resolveApiKeyForProvider } from "../agents/model-auth.js";
// The one way a part other than chat asks for a provider's key and endpoint:
// from its connection only, or a reason (plan one-provider-connection).
export {
  PROVIDER_ACCESS_REASONS,
  accountUseRefusalOfReason,
  providerAccessStatus,
  providerEndpoint,
  resolveProviderAccess,
  type ProviderAccess,
  type ProviderAccessReason,
  type ProviderAccessStatus,
} from "../agents/providers/provider-access.js";
export {
  OutboundTransportError,
  recordVirtualAccountFailureTrace,
  resolveOutboundTransport,
  type OutboundTransportFailureReason,
  type OutboundTransportResolution,
  type ResolveOutboundTransportOptions,
  type ResolvedVirtualTransport,
} from "../agents/providers/outbound-transport.js";
export { describeAccessRefusal, describeConnectionUnavailable } from "../agents/providers/provider-access-message.js";
export { deriveCodexAccountId } from "../agents/codex-account-id.js";
export { formatApiKeyPreview, normalizeApiKeyInput, validateApiKeyInput } from "../plugins/provider-auth-input.js";
export {
  ensureApiKeyFromOptionEnvOrPrompt,
  normalizeSecretInputModeInput,
  promptSecretRefForSetup,
  resolveSecretInputModeForEnvSelection,
} from "../plugins/provider-auth-input.js";
export { buildTokenProfileId, validateAnthropicSetupToken } from "../plugins/provider-auth-token.js";
export { applyAuthProfileConfig, buildApiKeyCredential } from "../plugins/provider-auth-helpers.js";
export { createProviderApiKeyAuthMethod } from "../plugins/provider-api-key-auth.js";
export { coerceSecretRef } from "../config/types.secrets.js";
export { resolveDefaultSecretProviderAlias } from "../secrets/ref-contract.js";
export { resolveRequiredHomeDir } from "../infra/home-dir.js";
export { normalizeOptionalSecretInput, normalizeSecretInput } from "../utils/normalize-secret-input.js";
export { listKnownProviderAuthEnvVarNames, omitEnvKeysCaseInsensitive } from "../secrets/provider-env-vars.js";
export { deleteProviderVaultCredentials, resolveImportedIntegrationSecret } from "../vault/provider-credentials.js";
export { buildOauthProviderAuthResult } from "./provider-auth-result.js";
export { generatePkceVerifierChallenge, toFormUrlEncoded } from "./oauth-utils.js";
