import { emptyPluginConfigSchema } from "../plugins/config-schema.js";
import type { PlayerOnePluginApi, PlayerOnePluginConfigSchema, PlayerOnePluginDefinition } from "../plugins/types.js";

export type {
  AnyAgentTool,
  MediaUnderstandingProviderPlugin,
  PlayerOnePluginApi,
  PluginCommandContext,
  PlayerOnePluginConfigSchema,
  ProviderDiscoveryContext,
  ProviderCatalogContext,
  ProviderCatalogResult,
  ProviderAugmentModelCatalogContext,
  ProviderBuiltInModelSuppressionContext,
  ProviderBuiltInModelSuppressionResult,
  ProviderBuildMissingAuthMessageContext,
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
  ProviderResponsesBodyContext,
  ProviderResponsesForward,
  ProviderResponsesForwardContext,
  ProviderResponsesHeadersContext,
  ProviderMessagesBodyContext,
  ProviderMessagesForward,
  ProviderMessagesForwardContext,
  ProviderMessagesForwardRoute,
  ProviderMessagesHeadersContext,
  ProviderMessagesHeadersResult,
  ProviderMessagesSignInHeadersContext,
  PlayerOnePluginService,
  PlayerOnePluginServiceContext,
  PlayerOnePluginPreListenTask,
  PlayerOnePluginPreListenContext,
  ProviderAuthContext,
  ProviderAuthDoctorHintContext,
  ProviderAuthMethodNonInteractiveContext,
  ProviderAuthMethod,
  ProviderAuthResult,
  ProviderConnectionAttachment,
  ConnectionClientAccount,
  ConnectionClientAccessTokenInput,
  ConnectionClientAccessTokenResult,
  ConnectionClientAdapterId,
  ConnectionClientCapability,
  ConnectionClientCollectInput,
  ConnectionClientCollectResult,
  ConnectionClientErrorCode,
  ConnectionClientMayOfferInput,
  ConnectionClientOfferResult,
  ConnectionClientRegistration,
  ConnectionClientRevokeInput,
  ConnectionClientStartInput,
  ConnectionClientStartResult,
  ProviderRegistrationOptions,
  PlayerOnePluginCommandDefinition,
  PlayerOnePluginDefinition,
  PlayerOnePluginGatewayMethodOptions,
  PluginGatewayMethodScope,
  PluginLogger,
  PluginInteractiveTelegramHandlerContext,
} from "../plugins/types.js";
export type { PlayerOneConfig } from "../config/config.js";

export { emptyPluginConfigSchema } from "../plugins/config-schema.js";

/** Options for a plugin entry that registers providers, tools, commands, or services. */
type DefinePluginEntryOptions = {
  id: string;
  name: string;
  description: string;
  kind?: PlayerOnePluginDefinition["kind"];
  configSchema?: PlayerOnePluginConfigSchema | (() => PlayerOnePluginConfigSchema);
  register: (api: PlayerOnePluginApi) => void;
};

/** Normalized object shape that Player One loads from a plugin entry module. */
type DefinedPluginEntry = {
  id: string;
  name: string;
  description: string;
  configSchema: PlayerOnePluginConfigSchema;
  register: NonNullable<PlayerOnePluginDefinition["register"]>;
} & Pick<PlayerOnePluginDefinition, "kind">;

/** Resolve either a concrete config schema or a lazy schema factory. */
function resolvePluginConfigSchema(
  configSchema: DefinePluginEntryOptions["configSchema"] = emptyPluginConfigSchema,
): PlayerOnePluginConfigSchema {
  return typeof configSchema === "function" ? configSchema() : configSchema;
}

/**
 * Canonical entry helper for non-channel plugins.
 *
 * Use this for provider, tool, command, service, memory, and context-engine
 * plugins. Channel plugins should use `defineChannelPluginEntry(...)` from
 * `player-one/plugin-sdk/core` so they inherit the channel capability wiring.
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

// One-release aliases of the SDK-exported Player One* names renamed by the
// identifier pass (operator ruling 2, 2026-09-02, PLAN §4). The measurement
// found no out-of-repo consumer; belt-and-braces only. They die at the cut
// with the player-one/plugin-sdk specifier (R9). Marker lines are skipped by
// the rename tool's identifier mode.
