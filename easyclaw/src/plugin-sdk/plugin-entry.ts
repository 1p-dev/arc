import { emptyPluginConfigSchema } from "../plugins/config-schema.js";
import type {
  EasyPluginApi,
  EasyPluginCommandDefinition,
  EasyPluginConfigSchema,
  EasyPluginDefinition,
  PluginInteractiveTelegramHandlerContext,
} from "../plugins/types.js";

export type {
  AnyAgentTool,
  MediaUnderstandingProviderPlugin,
  EasyPluginApi,
  PluginCommandContext,
  EasyPluginConfigSchema,
  ProviderDiscoveryContext,
  ProviderCatalogContext,
  ProviderCatalogResult,
  ProviderAugmentModelCatalogContext,
  ProviderBuiltInModelSuppressionContext,
  ProviderBuiltInModelSuppressionResult,
  ProviderBuildMissingAuthMessageContext,
  ProviderCacheTtlEligibilityContext,
  ProviderDefaultThinkingPolicyContext,
  ProviderFetchUsageSnapshotContext,
  ProviderModernModelPolicyContext,
  ProviderPreparedRuntimeAuth,
  ProviderResolvedUsageAuth,
  ProviderPrepareExtraParamsContext,
  ProviderPrepareDynamicModelContext,
  ProviderPrepareRuntimeAuthContext,
  ProviderResolveUsageAuthContext,
  ProviderResolveDynamicModelContext,
  ProviderNormalizeResolvedModelContext,
  ProviderRuntimeModel,
  SpeechProviderPlugin,
  ProviderThinkingPolicyContext,
  ProviderWrapStreamFnContext,
  EasyPluginService,
  EasyPluginServiceContext,
  ProviderAuthContext,
  ProviderAuthDoctorHintContext,
  ProviderAuthMethodNonInteractiveContext,
  ProviderAuthMethod,
  ProviderAuthResult,
  EasyPluginCommandDefinition,
  EasyPluginDefinition,
  PluginLogger,
  PluginInteractiveTelegramHandlerContext,
} from "../plugins/types.js";
export type { EasyConfig } from "../config/config.js";

export { emptyPluginConfigSchema } from "../plugins/config-schema.js";

/** Options for a plugin entry that registers providers, tools, commands, or services. */
type DefinePluginEntryOptions = {
  id: string;
  name: string;
  description: string;
  kind?: EasyPluginDefinition["kind"];
  configSchema?: EasyPluginConfigSchema | (() => EasyPluginConfigSchema);
  register: (api: EasyPluginApi) => void;
};

/** Normalized object shape that OpenClaw loads from a plugin entry module. */
type DefinedPluginEntry = {
  id: string;
  name: string;
  description: string;
  configSchema: EasyPluginConfigSchema;
  register: NonNullable<EasyPluginDefinition["register"]>;
} & Pick<EasyPluginDefinition, "kind">;

/** Resolve either a concrete config schema or a lazy schema factory. */
function resolvePluginConfigSchema(
  configSchema: DefinePluginEntryOptions["configSchema"] = emptyPluginConfigSchema,
): EasyPluginConfigSchema {
  return typeof configSchema === "function" ? configSchema() : configSchema;
}

/**
 * Canonical entry helper for non-channel plugins.
 *
 * Use this for provider, tool, command, service, memory, and context-engine
 * plugins. Channel plugins should use `defineChannelPluginEntry(...)` from
 * `easy/plugin-sdk/core` so they inherit the channel capability wiring.
 */
export function definePluginEntry({
  id,
  name,
  description,
  kind,
  configSchema = emptyPluginConfigSchema,
  register,
}: DefinePluginEntryOptions): DefinedPluginEntry {
  return {
    id,
    name,
    description,
    ...(kind ? { kind } : {}),
    configSchema: resolvePluginConfigSchema(configSchema),
    register,
  };
}

// One-release aliases of the SDK-exported OpenClaw* names renamed by the
// identifier pass (operator ruling 2, 2026-09-02, PLAN §4). The measurement
// found no out-of-repo consumer; belt-and-braces only. They die at the cut
// with the openclaw/plugin-sdk specifier (R9). Marker lines are skipped by
// the rename tool's identifier mode.
export type { EasyConfig as OpenClawConfig } from "../config/config.js"; // EASY-ID-RENAME-ALIAS
export type { EasyPluginApi as OpenClawPluginApi } from "../plugins/types.js"; // EASY-ID-RENAME-ALIAS
export type { EasyPluginCommandDefinition as OpenClawPluginCommandDefinition } from "../plugins/types.js"; // EASY-ID-RENAME-ALIAS
export type { EasyPluginConfigSchema as OpenClawPluginConfigSchema } from "../plugins/types.js"; // EASY-ID-RENAME-ALIAS
export type { EasyPluginDefinition as OpenClawPluginDefinition } from "../plugins/types.js"; // EASY-ID-RENAME-ALIAS
export type { EasyPluginService as OpenClawPluginService } from "../plugins/types.js"; // EASY-ID-RENAME-ALIAS
export type { EasyPluginServiceContext as OpenClawPluginServiceContext } from "../plugins/types.js"; // EASY-ID-RENAME-ALIAS
