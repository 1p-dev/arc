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
  getVaultInstallationProfile,
  initializeVaultInstallationProfile,
  isVaultNativeInstallation,
  VAULT_INSTALLATION_PROFILE_ENV,
  VAULT_INSTALLATION_PROFILE_FILENAME,
  type VaultInstallationProfile,
  type VaultInstallationProfileOptions,
  type VaultInstallationProfileRecord,
  type VaultInstallationProfileSource,
  type VaultInstallationProfileState,
} from "../vault/installation-profile.js";
export {
  VaultAccessDeniedError,
  VaultItemInUseError,
  VaultService,
  type VaultAccessCheckResult,
  type VaultAccessRequestResult,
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
  type CanonicalCliCredential,
  type IsolatedAgentRuntimePrincipal,
  type RuntimePrincipalResolution,
} from "../runtime-principals/provision.js";
export {
  acpRuntimeCredentialScope,
  acpRuntimePrincipalId,
  secureAgentRuntimePrincipalId,
} from "../runtime-principals/identity.js";
export { stageKimiHarnessConfig, type StagedHarnessConfig } from "../agents/kimi-harness-config.js";
export {
  applyAgentRuntimePrincipalEnv,
  buildAgentRuntimeBaseEnv,
  type AgentRuntimePrincipalEnv,
} from "../infra/agent-runtime-env.js";
export { isPlatformCredentialEnvironmentKey } from "../vault/platform-credential-env.js";
export {
  prepareAgentExecRuntime,
  requireSecureRuntimeIdentity,
  type ExecRuntimeShell,
  type PreparedAgentExecRuntime,
} from "../infra/exec-runtime.js";
export {
  findVaultCommandRefs,
  prepareAgentExecVaultConnection,
  prepareAgentExecVaultImport,
  prepareAgentExecVaultReferenceUse,
  prepareAgentExecVaultUse,
  releaseAgentExecVaultUse,
  registerAgentExecVaultConnectionHandler,
  registerAgentExecVaultImportHandler,
  registerAgentExecVaultReleaseHandler,
  registerAgentExecVaultReferenceUseHandler,
  registerAgentExecVaultUseHandler,
  resetAgentExecVaultUseHandlerForTests,
  type AgentExecVaultConnection,
  type AgentExecVaultConnectionHandler,
  type AgentExecVaultConnectionInput,
  type AgentExecVaultImport,
  type AgentExecVaultImportHandler,
  type AgentExecVaultImportInput,
  type AgentExecVaultImportMetadata,
  type AgentExecVaultReleaseHandler,
  type AgentExecVaultReleaseInput,
  type AgentExecVaultUse,
  type AgentExecVaultReferenceUseHandler,
  type AgentExecVaultReferenceUseInput,
  type AgentExecVaultUseHandler,
  type AgentExecVaultUseInput,
} from "../vault/agent-exec-use.js";
export { VAULT_ITEM_KINDS } from "../vault/types.js";
export { AUTOMATIC_VAULT_BOOT_MIGRATION_ID } from "../vault/migration/ids.js";
// The four boot-migration entry points come from the chunk-18 registry, the
// same refuse-by-name route `easy-vault-tools` has used since deploy 52: the
// gateway's boot registers them (`registerVaultMigrationEntryPointsFromBoot`)
// and an action arriving before that is refused by name, never a silent empty
// scan. The lazy `await import()` wrappers this replaces still carried the
// migration modules' NAMES, and the import-graph guard counts a dynamic
// import exactly like a static one -- that chain was half of the shipped
// seam's discovery reach (plugin-migration chunk 23, ruling R10).
export {
  importEasyConfigMigration,
  importProviderEnvironmentMigration,
  scanEasyConfigMigration,
  scanProviderEnvironmentMigration,
} from "../vault/migration/registry.js";

export type {
  VaultMigrationImportRecord,
  VaultMigrationImportResult,
  VaultMigrationScanResult,
} from "../vault/migration/types.js";
export type {
  VaultAccessEvent,
  VaultAccessEventType,
  VaultAccessMode,
  VaultAccessRequest,
  VaultAccessRequestStatus,
  VaultAction,
  VaultActorRef,
  VaultAuditRecord,
  VaultAuthorizationContext,
  VaultCommandUsePolicy,
  VaultGrant,
  VaultItemKind,
  VaultItemExposure,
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
  VaultUseSession,
} from "../vault/types.js";
// Credential degradation (#442): the secrets runtime announces consumers it
// had to disable because their credential (vault item, channel or provider
// secret) did not resolve. Plugins subscribe to page the operator. State is a
// globalThis singleton shared with the gateway chunks; `replayStartup` hands a
// late subscriber this boot's retained startup event. Feature-detect at
// runtime: older gateways ship this subpath without these exports.
export {
  getStartupCredentialDegradation,
  onCredentialDegradation,
  type CredentialDegradationEvent,
  type DegradedCredentialConsumer,
} from "../secrets/degradation-events.js";

// One-release aliases of the SDK-exported OpenClaw* names renamed by the
// identifier pass (operator ruling 2, 2026-09-02, PLAN §4). The measurement
// found no out-of-repo consumer; belt-and-braces only. They die at the cut
// with the openclaw/plugin-sdk specifier (R9). Marker lines are skipped by
// the rename tool's identifier mode.
export { importEasyConfigMigration as importOpenClawConfigMigration } from "../vault/migration/registry.js"; // EASY-ID-RENAME-ALIAS
export { scanEasyConfigMigration as scanOpenClawConfigMigration } from "../vault/migration/registry.js"; // EASY-ID-RENAME-ALIAS
