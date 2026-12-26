// Public agent/model/runtime helpers for plugins that integrate with core agent flows.

export * from "../agents/agent-registry.js";
export * from "../agents/agent-scope.js";
export * from "../agents/current-time.js";
// The zone a turn's times are printed in: the operator's for their own agents, else UTC.
export { operatorTimeZoneForTurn } from "../agents/prompt/operator-section.js";
export * from "../agents/date-time.js";
export * from "../agents/defaults.js";
export * from "../agents/identity-avatar.js";
export * from "../agents/identity.js";
export * from "../agents/model-auth-markers.js";
export * from "../agents/model-auth.js";
export * from "../agents/model-catalog.js";
export { defaultModelAfterRefusal, recordModelRefusal } from "../agents/model-refusal.js";
export * from "../agents/model-selection.js";
export * from "../agents/pi-embedded-block-chunker.js";
export * from "../agents/pi-embedded-utils.js";
export { isEmbeddedPiRunSteerEligible, type EmbeddedRunOrigin } from "../agents/pi-embedded-runner/runs.js";
export * from "../agents/provider-id.js";
export * from "../agents/sandbox-paths.js";
export * from "../agents/schema/typebox.js";
export * from "../agents/sglang-defaults.js";
export * from "../agents/tools/common.js";
export * from "../agents/tools/web-guarded-fetch.js";
export * from "../agents/tools/web-shared.js";
export * from "../agents/tools/web-fetch-utils.js";
export * from "../agents/vllm-defaults.js";
// Intentional public runtime surface: channel plugins use ingress agent helpers directly.
// Keep the command graph lazy so this broad SDK barrel does not create an eager
// extension -> SDK -> command -> extension initialization cycle.
export { agentCommand, agentCommandFromIngress } from "./agent-command.runtime.js";
export * from "../tts/tts.js";

// Use in Arc (T-1206): whether Arc may use an account at all, yes or no; never the store or its use maps.
export { accountUsableInArc } from "../agents/auth-profiles/account-use-refusal.js";
export {
  CLAUDE_CLI_PROFILE_ID,
  CODEX_CLI_PROFILE_ID,
  dedupeProfileIds,
  listProfilesForProvider,
  markAuthProfileGood,
  setAuthProfileOrder,
  upsertAuthProfile,
  upsertAuthProfileVaultBacked,
  upsertAuthProfileWithLock,
  repairOAuthProfileIdMismatch,
  suggestOAuthProfileIdForLegacyDefault,
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  loadAuthProfileStoreForSecretsRuntime,
  loadAuthProfileStoreForRuntime,
  replaceRuntimeAuthProfileStoreSnapshots,
  loadAuthProfileStore,
  saveAuthProfileStore,
  calculateAuthProfileCooldownMs,
  clearAuthProfileCooldown,
  clearExpiredCooldowns,
  getSoonestCooldownExpiry,
  isProfileInCooldown,
  markAuthProfileCooldown,
  markAuthProfileFailure,
  markAuthProfileUsed,
  resolveProfilesUnavailableReason,
  resolveProfileUnusableUntilForDisplay,
  resolveApiKeyForProfile,
  resolveAuthProfileDisplayLabel,
  formatAuthDoctorHint,
  accountUnusableNowReason,
  resolveAuthProfileEligibility,
  resolveAuthProfileOrder,
  resolveUsableAuthProfileOrder,
  resolveAuthStorePathForDisplay,
} from "../agents/auth-profiles.js";
export type {
  AccountUnusableNowReason,
  ApiKeyCredential,
  AuthCredentialReasonCode,
  AuthProfileCredential,
  AuthProfileEligibilityReasonCode,
  AuthProfileFailureReason,
  AuthProfileIdRepairResult,
  AuthProfileStore,
  OAuthCredential,
  ProfileUsageStats,
  TokenCredential,
  TokenExpiryState,
} from "../agents/auth-profiles.js";
