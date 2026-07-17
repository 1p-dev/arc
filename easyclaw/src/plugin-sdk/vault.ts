export {
  claimVaultMigration,
  completeVaultMigration,
  createVaultSecretRefResolver,
  getVaultRuntimeStatus,
  getVaultService,
  isVaultMigrationComplete,
  releaseVaultMigration,
  reloadVaultKeyProviderFromEnvironment,
  type VaultMigrationClaim,
} from "../vault/runtime.js";
export {
  VaultAccessDeniedError,
  VaultItemInUseError,
  VaultService,
  type VaultAccessCheckResult,
  type VaultAuthorizedUseSession,
  type VaultGetResult,
  type VaultItemListInput,
  type VaultItemListPage,
  type VaultOpenedUseSession,
  type VaultSearchInput,
  type VaultSearchPage,
  type VaultSearchResult,
  type VaultUseRequestResult,
} from "../vault/service.js";
export { VAULT_SEARCH_MATCH_FIELDS, type VaultSearchMatchField } from "../vault/search-ranking.js";
export {
  findNativeEasyVaultReferencePaths,
  listRegisteredVaultItemReferences,
  registerVaultItemReferenceSource,
  VaultReferenceCheckError,
  type VaultItemReference,
  type VaultItemReferenceKind,
  type VaultItemReferenceSource,
} from "../vault/references.js";
export { createSensitiveToolResultDetails } from "../agents/sensitive-tool-result.js";
export {
  ensureAgentRuntimePrincipal,
  type IsolatedAgentRuntimePrincipal,
  type RuntimePrincipalResolution,
} from "../runtime-principals/provision.js";
export {
  applyAgentRuntimePrincipalEnv,
  buildAgentRuntimeBaseEnv,
  type AgentRuntimePrincipalEnv,
} from "../infra/agent-runtime-env.js";
export {
  prepareAgentExecRuntime,
  requireSecureRuntimeIdentity,
  type ExecRuntimeShell,
  type PreparedAgentExecRuntime,
} from "../infra/exec-runtime.js";
export {
  prepareAgentExecVaultUse,
  registerAgentExecVaultUseHandler,
  resetAgentExecVaultUseHandlerForTests,
  type AgentExecVaultUse,
  type AgentExecVaultUseHandler,
  type AgentExecVaultUseInput,
} from "../vault/agent-exec-use.js";
export { VAULT_ITEM_KINDS } from "../vault/types.js";
export { AUTOMATIC_VAULT_BOOT_MIGRATION_ID } from "../vault/migration/ids.js";
export async function scanProviderEnvironmentMigration(
  input: Parameters<
    typeof import("../vault/migration/import.js").scanProviderEnvironmentMigration
  >[0],
) {
  return await (
    await import("../vault/migration/import.js")
  ).scanProviderEnvironmentMigration(input);
}

export async function importProviderEnvironmentMigration(
  input: Parameters<
    typeof import("../vault/migration/import.js").importProviderEnvironmentMigration
  >[0],
) {
  return await (
    await import("../vault/migration/import.js")
  ).importProviderEnvironmentMigration(input);
}

export async function cutoverProviderEnvironmentMigration(
  input: Parameters<
    typeof import("../vault/migration/auth-profiles.js").cutoverProviderEnvironmentMigration
  >[0],
) {
  return await (
    await import("../vault/migration/auth-profiles.js")
  ).cutoverProviderEnvironmentMigration(input);
}

export type {
  VaultProfileCutoverRecord,
  VaultProfileCutoverResult,
} from "../vault/migration/auth-profiles.js";
export async function scanOpenClawConfigMigration(
  input: Parameters<typeof import("../vault/migration/config.js").scanOpenClawConfigMigration>[0],
) {
  return await (await import("../vault/migration/config.js")).scanOpenClawConfigMigration(input);
}

export async function importOpenClawConfigMigration(
  input: Parameters<typeof import("../vault/migration/config.js").importOpenClawConfigMigration>[0],
) {
  return await (await import("../vault/migration/config.js")).importOpenClawConfigMigration(input);
}

export async function cutoverOpenClawConfigMigration(
  input: Parameters<
    typeof import("../vault/migration/config.js").cutoverOpenClawConfigMigration
  >[0],
) {
  return await (await import("../vault/migration/config.js")).cutoverOpenClawConfigMigration(input);
}
export type {
  VaultMigrationImportRecord,
  VaultMigrationImportResult,
  VaultMigrationScanResult,
} from "../vault/migration/types.js";
export type {
  VaultAction,
  VaultAuditRecord,
  VaultAuthorizationContext,
  VaultGrant,
  VaultItemKind,
  VaultItemMetadata,
  VaultItemProvenance,
  VaultPrincipalType,
  VaultRef,
  VaultStoredItem,
  VaultStoreStatus,
  VaultHttpInjection,
  VaultHttpResponseMode,
  VaultHttpTransport,
  VaultHttpUsePolicy,
  VaultSshSignUsePolicy,
  VaultUseBinding,
  VaultUseLimits,
  VaultUsePolicy,
  VaultUseProtocol,
  VaultUseRequest,
  VaultUseRequestStatus,
  VaultUseSession,
} from "../vault/types.js";
