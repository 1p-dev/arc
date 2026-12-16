// Leaf-only sign-in, account identity, and OAuth refresh helpers for provider extensions.
// Keep every export here leaf-level (no config/store/vault/channel graphs) so provider
// extensions stay well inside the plugin-graph module budget.

export type { StoredProviderAccount } from "../agents/auth-profiles/accounts.js";
export type {
  AuthProfileStore,
  MachineSignInCredential,
  ResolvedOAuthCredential,
} from "../agents/auth-profiles/types.js";
export type { ClaudeCliProvisionResult, CliProvisionResult } from "../agents/cli-credentials.js";
export type { AgentUseProviderFacts } from "../canon/agent-use.js";
export type { HarnessCapabilities, HarnessDefinition } from "../canon/harnesses/index.js";
export {
  GOOGLE_ANTIGRAVITY_PROVIDER,
  MACHINE_SIGN_IN_METADATA,
  parseMachineSignInPlanAt,
  type MachineSignInProvider,
  type MachineSignInStatus,
} from "../canon/machine-sign-in.js";
export type {
  CliProjectionFileContext,
  CliProjectionProfileSelectContext,
  ProviderAccountIdentityResult,
  ProviderCliProjection,
  ProviderDeviceCode,
  ProviderDeviceCodeRequest,
  ProviderDeviceSignIn,
  ProviderDeviceSignInMessages,
  ProviderDeviceSignInVerification,
  ProviderDeviceTokenPoll,
  ProviderDeviceUserTokens,
  ProviderFetchAccountIdentityContext,
  ProviderHarnessQuotaBucket,
  ProviderHarnessQuotaGroup,
  ProviderHarnessQuotaReading,
  ProviderHarnessSignIn,
  ProviderHarnessSignInChange,
  ProviderHarnessSignInComputer,
  ProviderHarnessSignInRest,
  ProviderHarnessSignInRuntimeContext,
  ProviderHarnessSignInSetupCheck,
  ProviderHarnessSignInSetupRead,
  ProviderHarnessSignInTarget,
  ProviderHarnessSignInWatch,
  ProviderHarnessSignInWrite,
  ProviderMachineSignInLineFacts,
  ProviderOAuthRefreshResult,
  ProviderOwnSignInUsageEntry,
  ProviderSignInCapabilities,
  ProviderWebOAuth,
  ProviderWebOAuthCallbackContext,
  ProviderWebOAuthCallbackResult,
  ProviderWebOAuthExchangeError,
  ProviderWebOAuthLogger,
  ProviderWebOAuthSessionState,
  ProviderWebOAuthStartResult,
} from "../plugins/types.js";

export { cleanupPlanLabel, titleCase } from "../agents/auth-profiles/account-plan-labels.js";
export {
  exchangeNetworkCode,
  OAUTH_EXCHANGE_TIMEOUT_MS,
  readOAuthErrorCode,
} from "../agents/auth-profiles/oauth-error-code.js";
export { deriveCodexAccountId } from "../agents/codex-account-id.js";
export {
  bufferedExpiry,
  isDeadRefreshCredential,
  OAUTH_REFRESH_REQUEST_TIMEOUT_MS,
  OAuthRefreshRejectedError,
  OAuthRefreshResponseError,
  OAuthRefreshStoredCredentialError,
  parseOAuthRefreshJson,
  parseOAuthTokenGrant,
  readOAuthRefreshErrorCode,
  requestOAuthRefresh,
  requireHeaderSafeRefreshToken,
  requireStoredRefreshToken,
  type OAuthRefreshHttpResult,
  type OAuthRefreshStage,
  type OAuthTokenGrant,
} from "../agents/oauth-refresh-exchange.js";
export { XAI_OAUTH_REFERRER } from "../canon/legacy-names.js";
export { sleepWithAbort } from "../infra/backoff.js";
export { isLoopbackIpAddress } from "../shared/net/ip.js";
