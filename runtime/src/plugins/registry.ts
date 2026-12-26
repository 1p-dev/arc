import path from "node:path";
import { normalizeProviderId } from "../agents/provider-id.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { ChannelPlugin } from "../channels/plugins/types.js";
import { registerContextEngineForOwner } from "../context-engine/registry.js";
import { createPluginScopedEngramRuntime } from "../engram/adapter-registry.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { registerInternalHook } from "../hooks/internal-hooks.js";
import type { HookEntry } from "../hooks/types.js";
import { registerProviderLimitResets } from "../infra/provider-usage.limit-reset-support.js";
import { createPluginScopedMemorySpacesRuntime } from "../memory-spaces/provider.js";
import { shortenOwnerFailureIn } from "../sessions/owner-failure-text.js";
import { resolveUserPath } from "../utils.js";
import { registerPluginCommand, validatePluginCommandDefinition } from "./command-registration.js";
import { normalizePluginHttpPath } from "./http-path.js";
import { findOverlappingPluginHttpRoute } from "./http-route-overlap.js";
import { registerPluginInteractiveHandler } from "./interactive.js";
import { registerMemoryPromptSection } from "./memory-prompt-section.js";
import { markOperatorExtensionCaller } from "./operator-callers.js";
import { recordOperatorTool } from "./operator-extensions/tools.js";
import { getPluginInstanceIdentity, type PluginInstanceIdentity } from "./plugin-instance.js";
import { normalizeRegisteredProvider, normalizeRegisteredProviderAttachment } from "./provider-validation.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import { withPluginRuntimePluginIdScope } from "./runtime/gateway-request-scope.js";
import { narrowPluginRun, narrowPluginSessionInput, narrowPluginSpawn } from "./runtime/plugin-session-input-origin.js";
import type { PluginRuntime } from "./runtime/types.js";
import { defaultSlotIdForKey } from "./slots.js";
import { isPluginHookName, isPromptInjectionHookName, stripPromptMutationFieldsFromLegacyHookResult } from "./types.js";
import type {
  ConnectionClientAdapterId,
  ConnectionClientCapability,
  ConnectionClientRegistration,
  ImageGenerationProviderPlugin,
  PlayerOnePluginApi,
  PlayerOnePluginChannelRegistration,
  PlayerOnePluginCliRegistrar,
  PlayerOnePluginCommandDefinition,
  PluginConversationBindingResolvedEvent,
  PlayerOnePluginHttpRouteAuth,
  PlayerOnePluginHttpRouteMatch,
  PlayerOnePluginHttpRouteHandler,
  PlayerOnePluginHttpRouteParams,
  PlayerOnePluginHookOptions,
  PlayerOnePluginGatewayMethodOptions,
  PluginGatewayMethodScope,
  MediaUnderstandingProviderPlugin,
  ProviderConnectionAttachment,
  ProviderPlugin,
  ProviderRegistrationOptions,
  PlayerOnePluginPreListenTask,
  PlayerOnePluginService,
  PlayerOnePluginToolContext,
  PlayerOnePluginToolFactory,
  PluginConfigUiHint,
  PluginDiagnostic,
  PluginBundleFormat,
  PluginFormat,
  PluginLogger,
  PluginOrigin,
  PluginKind,
  PluginRegistrationMode,
  PluginHookName,
  PluginHookHandlerMap,
  PluginHookRegistration as TypedPluginHookRegistration,
  SpeechProviderPlugin,
  WebSearchProviderPlugin,
} from "./types.js";

export type PluginToolRegistration = {
  pluginId: string;
  pluginInstance?: PluginInstanceIdentity;
  pluginName?: string;
  factory: PlayerOnePluginToolFactory;
  names: string[];
  optional: boolean;
  source: string;
  rootDir?: string;
  /** Registered by an operator package's code. Set from the plugin record, never from the call. */
  operatorExtension?: true;
};

export type PluginCliRegistration = {
  pluginId: string;
  pluginName?: string;
  register: PlayerOnePluginCliRegistrar;
  commands: string[];
  source: string;
  rootDir?: string;
};

export type PluginHttpRouteRegistration = {
  pluginId?: string;
  path: string;
  handler: PlayerOnePluginHttpRouteHandler;
  auth: PlayerOnePluginHttpRouteAuth;
  match: PlayerOnePluginHttpRouteMatch;
  source?: string;
};

export type PluginChannelRegistration = {
  pluginId: string;
  pluginName?: string;
  plugin: ChannelPlugin;
  source: string;
  rootDir?: string;
};

export type PluginChannelSetupRegistration = {
  pluginId: string;
  pluginName?: string;
  plugin: ChannelPlugin;
  source: string;
  enabled: boolean;
  rootDir?: string;
};

export type PluginProviderRegistration = {
  pluginId: string;
  pluginName?: string;
  provider: ProviderPlugin;
  source: string;
  rootDir?: string;
  /** Manifest origin of the registering plugin. Set from the plugin record, never from the call. */
  origin?: PluginOrigin;
  /** Registered by a trusted operator extension. Set from the plugin record, never from the call. */
  operatorExtension?: true;
  /** True when the operator extension explicitly replaced a lower-precedence provider registration. */
  replacesExisting?: true;
};

export type PluginProviderAttachmentRegistration = {
  pluginId: string;
  pluginName?: string;
  attachment: ProviderConnectionAttachment;
  source: string;
  rootDir?: string;
  /** Manifest origin of the registering plugin. Set from the plugin record, never from the call. */
  origin?: PluginOrigin;
  /** Registered by a trusted operator extension. Set from the plugin record, never from the call. */
  operatorExtension?: true;
};

export type PluginConnectionClientRegistration = {
  pluginId: string;
  pluginName?: string;
  client: ConnectionClientRegistration;
  source: string;
  rootDir?: string;
  /** Manifest origin of the registering plugin. Set from the plugin record, never from the call. */
  origin?: PluginOrigin;
  /** Registered by a trusted operator extension. Set from the plugin record, never from the call. */
  operatorExtension: true;
};

type PluginOwnedProviderRegistration<T extends { id: string }> = {
  pluginId: string;
  pluginName?: string;
  provider: T;
  source: string;
  rootDir?: string;
};

export type PluginSpeechProviderRegistration = PluginOwnedProviderRegistration<SpeechProviderPlugin>;
export type PluginMediaUnderstandingProviderRegistration =
  PluginOwnedProviderRegistration<MediaUnderstandingProviderPlugin>;
export type PluginImageGenerationProviderRegistration = PluginOwnedProviderRegistration<ImageGenerationProviderPlugin>;
export type PluginWebSearchProviderRegistration = PluginOwnedProviderRegistration<WebSearchProviderPlugin>;

export type PluginHookRegistration = {
  pluginId: string;
  entry: HookEntry;
  events: string[];
  source: string;
  rootDir?: string;
};

export type PluginServiceRegistration = {
  pluginId: string;
  pluginName?: string;
  service: PlayerOnePluginService;
  source: string;
  rootDir?: string;
};

export type PluginPreListenTaskRegistration = {
  pluginId: string;
  pluginName?: string;
  task: PlayerOnePluginPreListenTask;
  source: string;
  rootDir?: string;
  /** Set from the plugin record, never from the call. */
  operatorExtension: true;
};

export type PluginCommandRegistration = {
  pluginId: string;
  pluginName?: string;
  command: PlayerOnePluginCommandDefinition;
  source: string;
  rootDir?: string;
};

export type PluginConversationBindingResolvedHandlerRegistration = {
  pluginId: string;
  pluginName?: string;
  pluginRoot?: string;
  handler: (event: PluginConversationBindingResolvedEvent) => void | Promise<void>;
  source: string;
  rootDir?: string;
};

export type PluginRecord = {
  id: string;
  name: string;
  version?: string;
  description?: string;
  format?: PluginFormat;
  bundleFormat?: PluginBundleFormat;
  bundleCapabilities?: string[];
  kind?: PluginKind;
  source: string;
  rootDir?: string;
  origin: PluginOrigin;
  /** Loaded from the install's operator folder (plugins/operator-extensions). */
  operatorExtension?: boolean;
  workspaceDir?: string;
  enabled: boolean;
  status: "loaded" | "disabled" | "error";
  error?: string;
  toolNames: string[];
  hookNames: string[];
  /** Channel ids declared by the manifest, including when registration fails. */
  declaredChannelIds?: string[];
  /** Provider ids declared by the manifest (used for operator-pack manifest pinning). */
  declaredProviderIds?: string[];
  /** Provider attachment target ids declared by the manifest. */
  declaredProviderAttachments?: string[];
  /** Provider replacement target ids declared by the manifest. */
  declaredProviderReplaces?: string[];
  /** Connection client ids declared by the manifest. */
  declaredConnectionClients?: string[];
  channelIds: string[];
  providerIds: string[];
  /** Canonical provider ids this plugin attached connection modes onto. */
  attachedProviderIds?: string[];
  /** Managed connection client ids registered by this plugin. */
  connectionClientIds?: string[];
  speechProviderIds: string[];
  mediaUnderstandingProviderIds: string[];
  imageGenerationProviderIds: string[];
  webSearchProviderIds: string[];
  gatewayMethods: string[];
  cliCommands: string[];
  services: string[];
  preListenTasks?: string[];
  commands: string[];
  httpRoutes: number;
  hookCount: number;
  configSchema: boolean;
  configUiHints?: Record<string, PluginConfigUiHint>;
  configJsonSchema?: Record<string, unknown>;
};

export type PluginRegistry = {
  plugins: PluginRecord[];
  tools: PluginToolRegistration[];
  hooks: PluginHookRegistration[];
  typedHooks: TypedPluginHookRegistration[];
  channels: PluginChannelRegistration[];
  channelSetups: PluginChannelSetupRegistration[];
  providers: PluginProviderRegistration[];
  providerAttachments?: PluginProviderAttachmentRegistration[];
  connectionClients?: PluginConnectionClientRegistration[];
  speechProviders: PluginSpeechProviderRegistration[];
  mediaUnderstandingProviders: PluginMediaUnderstandingProviderRegistration[];
  imageGenerationProviders: PluginImageGenerationProviderRegistration[];
  webSearchProviders: PluginWebSearchProviderRegistration[];
  gatewayHandlers: GatewayRequestHandlers;
  gatewayMethodScopes?: Record<string, PluginGatewayMethodScope>;
  httpRoutes: PluginHttpRouteRegistration[];
  cliRegistrars: PluginCliRegistration[];
  services: PluginServiceRegistration[];
  preListenTasks?: PluginPreListenTaskRegistration[];
  commands: PluginCommandRegistration[];
  conversationBindingResolvedHandlers: PluginConversationBindingResolvedHandlerRegistration[];
  diagnostics: PluginDiagnostic[];
};

export type PluginRegistryParams = {
  logger: PluginLogger;
  coreGatewayHandlers?: GatewayRequestHandlers;
  runtime: PluginRuntime;
  // When true, skip writing to the global plugin command registry during register().
  // Used by non-activating snapshot loads to avoid leaking commands into the running runtime.
  suppressGlobalCommands?: boolean;
  /**
   * Provider ids owned by bundled plugin manifests (`providerId -> bundledPluginId`).
   * Used to refuse non-operator tenant plugins from squatting bundled provider ids
   * during scoped loads before the bundled plugin has registered.
   */
  bundledProviderOwners?: ReadonlyMap<string, string>;
};

type PluginTypedHookPolicy = {
  allowPromptInjection?: boolean;
};

const constrainLegacyPromptInjectionHook = (
  handler: PluginHookHandlerMap["before_agent_start"],
): PluginHookHandlerMap["before_agent_start"] => {
  return (event, ctx) => {
    const result = handler(event, ctx);
    if (result && typeof result === "object" && "then" in result) {
      return Promise.resolve(result).then((resolved) => stripPromptMutationFieldsFromLegacyHookResult(resolved));
    }
    return stripPromptMutationFieldsFromLegacyHookResult(result);
  };
};

export { createEmptyPluginRegistry } from "./registry-empty.js";

export function createPluginRegistry(registryParams: PluginRegistryParams) {
  const registry = createEmptyPluginRegistry();
  const coreGatewayMethods = new Set(Object.keys(registryParams.coreGatewayHandlers ?? {}));
  const bundledProviderOwners = new Map<string, string>();
  if (registryParams.bundledProviderOwners) {
    for (const [rawProviderId, ownerPluginId] of registryParams.bundledProviderOwners) {
      const normalized = normalizeProviderId(rawProviderId);
      if (normalized && ownerPluginId && !bundledProviderOwners.has(normalized)) {
        bundledProviderOwners.set(normalized, ownerPluginId);
      }
    }
  }

  const pushDiagnostic = (diag: PluginDiagnostic) => {
    registry.diagnostics.push(diag);
  };

  const registerTool = (
    record: PluginRecord,
    tool: AnyAgentTool | PlayerOnePluginToolFactory,
    opts?: { name?: string; names?: string[]; optional?: boolean },
  ) => {
    const names = opts?.names ?? (opts?.name ? [opts.name] : []);
    const optional = opts?.optional === true;
    const factory: PlayerOnePluginToolFactory =
      typeof tool === "function" ? tool : (_ctx: PlayerOnePluginToolContext) => tool;

    if (typeof tool !== "function") {
      names.push(tool.name);
    }

    const normalized = names.map((name) => name.trim()).filter(Boolean);
    if (normalized.length > 0) {
      record.toolNames.push(...normalized);
    }
    registry.tools.push({
      pluginId: record.id,
      pluginInstance: getPluginInstanceIdentity(record),
      pluginName: record.name,
      factory,
      names: normalized,
      optional,
      source: record.source,
      rootDir: record.rootDir,
      ...(record.operatorExtension ? { operatorExtension: true as const } : {}),
    });
    // An operator package's tools go into the catalogue and are granted to
    // agents (operator-extensions/tools.ts). The flag comes from the record,
    // which only the loader sets, so nothing a tenant plugin passes reaches it.
    if (record.operatorExtension) {
      recordOperatorTool({ packageId: record.id, factory, optional, source: record.source, pushDiagnostic });
    }
  };

  const registerHook = (
    record: PluginRecord,
    events: string | string[],
    handler: Parameters<typeof registerInternalHook>[1],
    opts: PlayerOnePluginHookOptions | undefined,
    config: PlayerOnePluginApi["config"],
  ) => {
    const eventList = Array.isArray(events) ? events : [events];
    const normalizedEvents = eventList.map((event) => event.trim()).filter(Boolean);
    const entry = opts?.entry ?? null;
    const name = entry?.hook.name ?? opts?.name?.trim();
    if (!name) {
      pushDiagnostic({
        level: "warn",
        pluginId: record.id,
        source: record.source,
        message: "hook registration missing name",
      });
      return;
    }
    const existingHook = registry.hooks.find((entry) => entry.entry.hook.name === name);
    if (existingHook) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `hook already registered: ${name} (${existingHook.pluginId})`,
      });
      return;
    }

    const description = entry?.hook.description ?? opts?.description ?? "";
    const hookEntry: HookEntry = entry
      ? {
          ...entry,
          hook: {
            ...entry.hook,
            name,
            description,
            source: "player-one-plugin",
            pluginId: record.id,
          },
          metadata: {
            ...entry.metadata,
            events: normalizedEvents,
          },
        }
      : {
          hook: {
            name,
            description,
            source: "player-one-plugin",
            pluginId: record.id,
            filePath: record.source,
            baseDir: path.dirname(record.source),
            handlerPath: record.source,
          },
          frontmatter: {},
          metadata: { events: normalizedEvents },
          invocation: { enabled: true },
        };

    record.hookNames.push(name);
    registry.hooks.push({
      pluginId: record.id,
      entry: hookEntry,
      events: normalizedEvents,
      source: record.source,
    });

    const hookSystemEnabled = config?.hooks?.internal?.enabled === true;
    if (!hookSystemEnabled || opts?.register === false) {
      return;
    }

    for (const event of normalizedEvents) {
      registerInternalHook(event, handler);
    }
  };

  const VALID_PLUGIN_GATEWAY_METHOD_SCOPES = new Set<string>(["operator.read", "operator.write", "operator.admin"]);

  const registerGatewayMethod = (
    record: PluginRecord,
    method: string,
    handler: GatewayRequestHandler,
    opts?: PlayerOnePluginGatewayMethodOptions,
  ) => {
    const trimmed = method.trim();
    if (!trimmed) {
      return;
    }
    if (coreGatewayMethods.has(trimmed) || registry.gatewayHandlers[trimmed]) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `gateway method already registered: ${trimmed}`,
      });
      return;
    }
    registry.gatewayHandlers[trimmed] = handler;
    record.gatewayMethods.push(trimmed);
    if (opts?.scope !== undefined) {
      if (!VALID_PLUGIN_GATEWAY_METHOD_SCOPES.has(opts.scope)) {
        pushDiagnostic({
          level: "error",
          pluginId: record.id,
          source: record.source,
          message: `invalid gateway method scope "${String(opts.scope)}" for ${trimmed}; expected operator.read, operator.write, or operator.admin`,
        });
      } else {
        (registry.gatewayMethodScopes ??= {})[trimmed] = opts.scope;
      }
    }
  };

  const describeHttpRouteOwner = (entry: PluginHttpRouteRegistration): string => {
    const plugin = entry.pluginId?.trim() || "unknown-plugin";
    const source = entry.source?.trim() || "unknown-source";
    return `${plugin} (${source})`;
  };

  const registerHttpRoute = (record: PluginRecord, params: PlayerOnePluginHttpRouteParams) => {
    const normalizedPath = normalizePluginHttpPath(params.path);
    if (!normalizedPath) {
      pushDiagnostic({
        level: "warn",
        pluginId: record.id,
        source: record.source,
        message: "http route registration missing path",
      });
      return;
    }
    if (params.auth !== "gateway" && params.auth !== "plugin") {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `http route registration missing or invalid auth: ${normalizedPath}`,
      });
      return;
    }
    const match = params.match ?? "exact";
    const overlappingRoute = findOverlappingPluginHttpRoute(registry.httpRoutes, {
      path: normalizedPath,
      match,
    });
    if (overlappingRoute && overlappingRoute.auth !== params.auth) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message:
          `http route overlap rejected: ${normalizedPath} (${match}, ${params.auth}) ` +
          `overlaps ${overlappingRoute.path} (${overlappingRoute.match}, ${overlappingRoute.auth}) ` +
          `owned by ${describeHttpRouteOwner(overlappingRoute)}`,
      });
      return;
    }
    const existingIndex = registry.httpRoutes.findIndex(
      (entry) => entry.path === normalizedPath && entry.match === match,
    );
    if (existingIndex >= 0) {
      const existing = registry.httpRoutes[existingIndex];
      if (!existing) {
        return;
      }
      if (!params.replaceExisting) {
        pushDiagnostic({
          level: "error",
          pluginId: record.id,
          source: record.source,
          message: `http route already registered: ${normalizedPath} (${match}) by ${describeHttpRouteOwner(existing)}`,
        });
        return;
      }
      if (existing.pluginId && existing.pluginId !== record.id) {
        pushDiagnostic({
          level: "error",
          pluginId: record.id,
          source: record.source,
          message: `http route replacement rejected: ${normalizedPath} (${match}) owned by ${describeHttpRouteOwner(existing)}`,
        });
        return;
      }
      registry.httpRoutes[existingIndex] = {
        pluginId: record.id,
        path: normalizedPath,
        handler: params.handler,
        auth: params.auth,
        match,
        source: record.source,
      };
      return;
    }
    record.httpRoutes += 1;
    registry.httpRoutes.push({
      pluginId: record.id,
      path: normalizedPath,
      handler: params.handler,
      auth: params.auth,
      match,
      source: record.source,
    });
  };

  const registerChannel = (
    record: PluginRecord,
    registration: PlayerOnePluginChannelRegistration | ChannelPlugin,
    mode: PluginRegistrationMode = "full",
  ) => {
    const normalized =
      typeof (registration as PlayerOnePluginChannelRegistration).plugin === "object"
        ? (registration as PlayerOnePluginChannelRegistration)
        : { plugin: registration as ChannelPlugin };
    const plugin = normalized.plugin;
    const id = typeof plugin?.id === "string" ? plugin.id.trim() : String(plugin?.id ?? "").trim();
    if (!id) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: "channel registration missing id",
      });
      return;
    }
    const existingRuntime = registry.channels.find((entry) => entry.plugin.id === id);
    if (mode !== "setup-only" && existingRuntime) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `channel already registered: ${id} (${existingRuntime.pluginId})`,
      });
      return;
    }
    const existingSetup = registry.channelSetups.find((entry) => entry.plugin.id === id);
    if (existingSetup) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `channel setup already registered: ${id} (${existingSetup.pluginId})`,
      });
      return;
    }
    record.channelIds.push(id);
    registry.channelSetups.push({
      pluginId: record.id,
      pluginName: record.name,
      plugin,
      source: record.source,
      enabled: record.enabled,
      rootDir: record.rootDir,
    });
    if (mode === "setup-only") {
      return;
    }
    registry.channels.push({
      pluginId: record.id,
      pluginName: record.name,
      plugin,
      source: record.source,
      rootDir: record.rootDir,
    });
  };

  const hasDeclaredProvider = (list: readonly string[] | undefined, normalizedId: string): boolean => {
    if (!list || list.length === 0) {
      return false;
    }
    return list.some((entry) => normalizeProviderId(entry) === normalizedId);
  };

  /** Only a trusted plugin may say which requests go out with an account's sign-in; another's declaration is ignored. */
  const takeLimitResets = (record: PluginRecord, providerId: string, from: Pick<ProviderPlugin, "limitResets">) => {
    if (from.limitResets && (record.operatorExtension === true || record.origin === "bundled")) {
      registerProviderLimitResets(providerId, from.limitResets);
    }
  };

  const registerProvider = (record: PluginRecord, provider: ProviderPlugin, opts?: ProviderRegistrationOptions) => {
    const normalizedProvider = normalizeRegisteredProvider({
      pluginId: record.id,
      source: record.source,
      provider,
      pushDiagnostic,
    });
    if (!normalizedProvider) {
      return;
    }
    const id = normalizedProvider.id;
    const normalizedId = normalizeProviderId(id);
    const wantsReplace = opts?.replace === true;

    if (wantsReplace) {
      if (!record.operatorExtension) {
        pushDiagnostic({
          level: "error",
          pluginId: record.id,
          source: record.source,
          message: `provider replacement requires a trusted operator extension: ${id}`,
        });
        return;
      }
      if (
        !hasDeclaredProvider(record.declaredProviderIds, normalizedId) ||
        !hasDeclaredProvider(record.declaredProviderReplaces, normalizedId)
      ) {
        pushDiagnostic({
          level: "error",
          pluginId: record.id,
          source: record.source,
          message: `operator provider replacement "${id}" must be declared in manifest providers and providerReplaces`,
        });
        return;
      }
      const existingIndex = registry.providers.findIndex(
        (entry) => normalizeProviderId(entry.provider.id) === normalizedId,
      );
      if (existingIndex >= 0) {
        const existing = registry.providers[existingIndex];
        if (existing && existing.operatorExtension && existing.pluginId !== record.id) {
          pushDiagnostic({
            level: "error",
            pluginId: record.id,
            source: record.source,
            message: `provider already registered by operator extension: ${id} (${existing.pluginId})`,
          });
          return;
        }
        registry.providers[existingIndex] = {
          pluginId: record.id,
          pluginName: record.name,
          provider: normalizedProvider,
          source: record.source,
          rootDir: record.rootDir,
          origin: record.origin,
          operatorExtension: true,
          replacesExisting: true,
        };
      } else {
        registry.providers.push({
          pluginId: record.id,
          pluginName: record.name,
          provider: normalizedProvider,
          source: record.source,
          rootDir: record.rootDir,
          origin: record.origin,
          operatorExtension: true,
          replacesExisting: true,
        });
      }
      if (!record.providerIds.includes(id)) {
        record.providerIds.push(id);
      }
      takeLimitResets(record, id, normalizedProvider);
      return;
    }

    if (record.operatorExtension && !hasDeclaredProvider(record.declaredProviderIds, normalizedId)) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `operator provider "${id}" is not declared in manifest providers`,
      });
      return;
    }

    const bundledOwnerPluginId = bundledProviderOwners.get(normalizedId);
    if (
      bundledOwnerPluginId &&
      record.origin !== "bundled" &&
      !record.operatorExtension &&
      !(record.origin === "config" && record.id === bundledOwnerPluginId)
    ) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `provider "${id}" is owned by bundled plugin "${bundledOwnerPluginId}" and cannot be registered by ${record.origin} plugin "${record.id}"`,
      });
      return;
    }

    const existingIndex = registry.providers.findIndex(
      (entry) => normalizeProviderId(entry.provider.id) === normalizedId,
    );
    if (existingIndex >= 0) {
      const existing = registry.providers[existingIndex];
      if (existing?.operatorExtension && existing.replacesExisting && record.origin === "bundled") {
        // Bundled registration was cleanly superseded by an operator replacement
        // that loaded earlier (operator rank -1 ahead of bundled rank 2).
        return;
      }
      if (existing && record.operatorExtension && !existing.operatorExtension && existing.origin !== "bundled") {
        // A trusted operator extension wins over a non-operator tenant plugin
        // that registered the same provider id earlier in the generation.
        registry.providers[existingIndex] = {
          pluginId: record.id,
          pluginName: record.name,
          provider: normalizedProvider,
          source: record.source,
          rootDir: record.rootDir,
          origin: record.origin,
          operatorExtension: true,
        };
        if (!record.providerIds.includes(id)) {
          record.providerIds.push(id);
        }
        takeLimitResets(record, id, normalizedProvider);
        return;
      }
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `provider already registered: ${id} (${existing?.pluginId ?? "unknown"})`,
      });
      return;
    }
    record.providerIds.push(id);
    registry.providers.push({
      pluginId: record.id,
      pluginName: record.name,
      provider: normalizedProvider,
      source: record.source,
      rootDir: record.rootDir,
      origin: record.origin,
      ...(record.operatorExtension ? { operatorExtension: true as const } : {}),
    });
    takeLimitResets(record, id, normalizedProvider);
  };

  const registerProviderAttachment = (record: PluginRecord, attachment: ProviderConnectionAttachment) => {
    const normalizedAttachment = normalizeRegisteredProviderAttachment({
      pluginId: record.id,
      source: record.source,
      attachment,
      pushDiagnostic,
    });
    if (!normalizedAttachment) {
      return;
    }
    const providerId = normalizedAttachment.providerId;
    const normalizedId = normalizeProviderId(providerId);
    const isTrustedAttachmentPlugin = record.operatorExtension === true || record.origin === "bundled";
    if (!isTrustedAttachmentPlugin) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `provider attachment requires a trusted operator extension or bundled plugin: ${providerId}`,
      });
      return;
    }
    if (!hasDeclaredProvider(record.declaredProviderAttachments, normalizedId)) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `${record.operatorExtension ? "operator " : ""}provider attachment "${providerId}" is not declared in manifest providerAttachments`,
      });
      return;
    }
    if (normalizedAttachment.harnessSignIn) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `provider attachment cannot register harnessSignIn on provider "${providerId}"`,
      });
      return;
    }
    const attachments = (registry.providerAttachments ??= []);
    const duplicate = attachments.find(
      (entry) => entry.pluginId === record.id && normalizeProviderId(entry.attachment.providerId) === normalizedId,
    );
    if (duplicate) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `provider attachment already registered by ${record.id}: ${providerId}`,
      });
      return;
    }
    record.attachedProviderIds ??= [];
    record.attachedProviderIds.push(providerId);
    attachments.push({
      pluginId: record.id,
      pluginName: record.name,
      attachment: normalizedAttachment,
      source: record.source,
      rootDir: record.rootDir,
      origin: record.origin,
      ...(record.operatorExtension ? { operatorExtension: true as const } : {}),
    });
    takeLimitResets(record, providerId, normalizedAttachment);
  };

  const VALID_CONNECTION_CLIENT_ADAPTERS: ReadonlySet<string> = new Set<ConnectionClientAdapterId>([
    "google-workspace",
    "microsoft-365",
    "onedrive",
    "dropbox",
  ]);
  const VALID_CONNECTION_CLIENT_CAPABILITIES: ReadonlySet<string> = new Set<ConnectionClientCapability>([
    "email.send",
    "calendar",
    "drive.picked",
    "storage",
  ]);
  const CONNECTION_CLIENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;

  const registerConnectionClient = (record: PluginRecord, client: ConnectionClientRegistration) => {
    const rawId = typeof client?.id === "string" ? client.id.trim().toLowerCase() : "";
    if (!record.operatorExtension) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `connection client requires a trusted operator extension: ${rawId || "<unnamed>"}`,
      });
      return;
    }
    if (!rawId || !CONNECTION_CLIENT_ID_PATTERN.test(rawId)) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `connection client id is invalid: ${rawId || "<unnamed>"}`,
      });
      return;
    }
    const declaredIds = new Set(
      (record.declaredConnectionClients ?? []).map((entry) => entry.trim().toLowerCase()).filter(Boolean),
    );
    if (!declaredIds.has(rawId)) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `operator connection client "${rawId}" is not declared in manifest connectionClients`,
      });
      return;
    }
    if (
      typeof client.mayOffer !== "function" ||
      typeof client.start !== "function" ||
      typeof client.collect !== "function" ||
      typeof client.accessToken !== "function" ||
      typeof client.revoke !== "function"
    ) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `connection client "${rawId}" is missing required methods`,
      });
      return;
    }
    if (!Array.isArray(client.adapters) || client.adapters.length === 0) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `connection client "${rawId}" must declare at least one supported adapter`,
      });
      return;
    }
    const adapters: ConnectionClientAdapterId[] = [];
    const seenAdapters = new Set<string>();
    for (const rawAdapter of client.adapters) {
      const normalized = typeof rawAdapter === "string" ? rawAdapter.trim().toLowerCase() : "";
      if (!VALID_CONNECTION_CLIENT_ADAPTERS.has(normalized)) {
        pushDiagnostic({
          level: "error",
          pluginId: record.id,
          source: record.source,
          message: `connection client "${rawId}" declared unsupported adapter "${String(rawAdapter)}"`,
        });
        return;
      }
      if (!seenAdapters.has(normalized)) {
        seenAdapters.add(normalized);
        adapters.push(normalized as ConnectionClientAdapterId);
      }
    }
    if (!client.capabilities || typeof client.capabilities !== "object" || Array.isArray(client.capabilities)) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `connection client "${rawId}" must declare capabilities per adapter`,
      });
      return;
    }
    const capabilities: Partial<Record<ConnectionClientAdapterId, readonly ConnectionClientCapability[]>> = {};
    for (const adapter of adapters) {
      const rawCaps = client.capabilities[adapter];
      if (!Array.isArray(rawCaps) || rawCaps.length === 0) {
        pushDiagnostic({
          level: "error",
          pluginId: record.id,
          source: record.source,
          message: `connection client "${rawId}" must declare capabilities for adapter "${adapter}"`,
        });
        return;
      }
      const normalizedCaps: ConnectionClientCapability[] = [];
      const seenCaps = new Set<string>();
      for (const rawCap of rawCaps) {
        const cap = typeof rawCap === "string" ? rawCap.trim() : "";
        if (!VALID_CONNECTION_CLIENT_CAPABILITIES.has(cap)) {
          pushDiagnostic({
            level: "error",
            pluginId: record.id,
            source: record.source,
            message: `connection client "${rawId}" declared unsupported capability "${String(rawCap)}" for adapter "${adapter}"`,
          });
          return;
        }
        if (!seenCaps.has(cap)) {
          seenCaps.add(cap);
          normalizedCaps.push(cap as ConnectionClientCapability);
        }
      }
      capabilities[adapter] = normalizedCaps;
    }
    const clients = (registry.connectionClients ??= []);
    const duplicate = clients.find((entry) => entry.client.id === rawId);
    if (duplicate) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `connection client already registered: ${rawId} (${duplicate.pluginId})`,
      });
      return;
    }
    record.connectionClientIds ??= [];
    record.connectionClientIds.push(rawId);
    clients.push({
      pluginId: record.id,
      pluginName: record.name,
      client: {
        ...client,
        id: rawId,
        adapters,
        capabilities,
      },
      source: record.source,
      rootDir: record.rootDir,
      origin: record.origin,
      operatorExtension: true,
    });
  };

  const registerUniqueProviderLike = <T extends { id: string }, R extends PluginOwnedProviderRegistration<T>>(params: {
    record: PluginRecord;
    provider: T;
    kindLabel: string;
    registrations: R[];
    ownedIds: string[];
  }) => {
    const id = params.provider.id.trim();
    const { record, kindLabel } = params;
    const missingLabel = `${kindLabel} registration missing id`;
    const duplicateLabel = `${kindLabel} already registered: ${id}`;
    if (!id) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: missingLabel,
      });
      return;
    }
    const existing = params.registrations.find((entry) => entry.provider.id === id);
    if (existing) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `${duplicateLabel} (${existing.pluginId})`,
      });
      return;
    }
    params.ownedIds.push(id);
    params.registrations.push({
      pluginId: record.id,
      pluginName: record.name,
      provider: params.provider,
      source: record.source,
      rootDir: record.rootDir,
    } as R);
  };

  const registerSpeechProvider = (record: PluginRecord, provider: SpeechProviderPlugin) => {
    registerUniqueProviderLike({
      record,
      provider,
      kindLabel: "speech provider",
      registrations: registry.speechProviders,
      ownedIds: record.speechProviderIds,
    });
  };

  const registerMediaUnderstandingProvider = (record: PluginRecord, provider: MediaUnderstandingProviderPlugin) => {
    registerUniqueProviderLike({
      record,
      provider,
      kindLabel: "media provider",
      registrations: registry.mediaUnderstandingProviders,
      ownedIds: record.mediaUnderstandingProviderIds,
    });
  };

  const registerImageGenerationProvider = (record: PluginRecord, provider: ImageGenerationProviderPlugin) => {
    registerUniqueProviderLike({
      record,
      provider,
      kindLabel: "image-generation provider",
      registrations: registry.imageGenerationProviders,
      ownedIds: record.imageGenerationProviderIds,
    });
  };

  const registerWebSearchProvider = (record: PluginRecord, provider: WebSearchProviderPlugin) => {
    registerUniqueProviderLike({
      record,
      provider,
      kindLabel: "web search provider",
      registrations: registry.webSearchProviders,
      ownedIds: record.webSearchProviderIds,
    });
  };

  const registerCli = (
    record: PluginRecord,
    registrar: PlayerOnePluginCliRegistrar,
    opts?: { commands?: string[] },
  ) => {
    const commands = (opts?.commands ?? []).map((cmd) => cmd.trim()).filter(Boolean);
    if (commands.length === 0) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: "cli registration missing explicit commands metadata",
      });
      return;
    }
    const existing = registry.cliRegistrars.find((entry) =>
      entry.commands.some((command) => commands.includes(command)),
    );
    if (existing) {
      const overlap = commands.find((command) => existing.commands.includes(command));
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `cli command already registered: ${overlap ?? commands[0]} (${existing.pluginId})`,
      });
      return;
    }
    record.cliCommands.push(...commands);
    registry.cliRegistrars.push({
      pluginId: record.id,
      pluginName: record.name,
      register: registrar,
      commands,
      source: record.source,
      rootDir: record.rootDir,
    });
  };

  const registerService = (record: PluginRecord, service: PlayerOnePluginService) => {
    const id = service.id.trim();
    if (!id) {
      return;
    }
    const existing = registry.services.find((entry) => entry.service.id === id);
    if (existing) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `service already registered: ${id} (${existing.pluginId})`,
      });
      return;
    }
    record.services.push(id);
    registry.services.push({
      pluginId: record.id,
      pluginName: record.name,
      service,
      source: record.source,
      rootDir: record.rootDir,
    });
  };

  const registerPreListenTask = (record: PluginRecord, task: PlayerOnePluginPreListenTask) => {
    const id = typeof task?.id === "string" ? task.id.trim() : "";
    if (!record.operatorExtension) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `pre-listen task requires a trusted operator extension: ${id || "<unnamed>"}`,
      });
      return;
    }
    if (!id) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: "pre-listen task registration missing id",
      });
      return;
    }
    if (typeof task.run !== "function") {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `pre-listen task "${id}" missing run function`,
      });
      return;
    }
    const tasks = (registry.preListenTasks ??= []);
    const existing = tasks.find((entry) => entry.task.id === id);
    if (existing) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: `pre-listen task already registered: ${id} (${existing.pluginId})`,
      });
      return;
    }
    record.preListenTasks ??= [];
    record.preListenTasks.push(id);
    tasks.push({
      pluginId: record.id,
      pluginName: record.name,
      task: { ...task, id },
      source: record.source,
      rootDir: record.rootDir,
      operatorExtension: true,
    });
  };

  const registerCommand = (record: PluginRecord, command: PlayerOnePluginCommandDefinition) => {
    const name = command.name.trim();
    if (!name) {
      pushDiagnostic({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message: "command registration missing name",
      });
      return;
    }

    // For snapshot (non-activating) loads, record the command locally without touching the
    // global plugin command registry so running runtime commands stay intact.
    // We still validate the command definition so diagnostics match the real activation path.
    // NOTE: cross-plugin duplicate command detection is intentionally skipped here because
    // snapshot registries are isolated and never write to the global command table. Conflicts
    // will surface when the plugin is loaded via the normal activation path at runtime startup.
    if (registryParams.suppressGlobalCommands) {
      const validationError = validatePluginCommandDefinition(command);
      if (validationError) {
        pushDiagnostic({
          level: "error",
          pluginId: record.id,
          source: record.source,
          message: `command registration failed: ${validationError}`,
        });
        return;
      }
    } else {
      const result = registerPluginCommand(record.id, command, {
        pluginName: record.name,
        pluginRoot: record.rootDir,
      });
      if (!result.ok) {
        pushDiagnostic({
          level: "error",
          pluginId: record.id,
          source: record.source,
          message: `command registration failed: ${result.error}`,
        });
        return;
      }
    }

    record.commands.push(name);
    registry.commands.push({
      pluginId: record.id,
      pluginName: record.name,
      command,
      source: record.source,
      rootDir: record.rootDir,
    });
  };

  const registerTypedHook = <K extends PluginHookName>(
    record: PluginRecord,
    hookName: K,
    handler: PluginHookHandlerMap[K],
    opts?: { priority?: number },
    policy?: PluginTypedHookPolicy,
  ) => {
    if (!isPluginHookName(hookName)) {
      pushDiagnostic({
        level: "warn",
        pluginId: record.id,
        source: record.source,
        message: `unknown typed hook "${String(hookName)}" ignored`,
      });
      return;
    }
    let effectiveHandler = handler;
    if (policy?.allowPromptInjection === false && isPromptInjectionHookName(hookName)) {
      if (hookName === "before_prompt_build") {
        pushDiagnostic({
          level: "warn",
          pluginId: record.id,
          source: record.source,
          message: `typed hook "${hookName}" blocked by plugins.entries.${record.id}.hooks.allowPromptInjection=false`,
        });
        return;
      }
      if (hookName === "before_agent_start") {
        pushDiagnostic({
          level: "warn",
          pluginId: record.id,
          source: record.source,
          message: `typed hook "${hookName}" prompt fields constrained by plugins.entries.${record.id}.hooks.allowPromptInjection=false`,
        });
        effectiveHandler = constrainLegacyPromptInjectionHook(
          handler as PluginHookHandlerMap["before_agent_start"],
        ) as PluginHookHandlerMap[K];
      }
    }
    record.hookCount += 1;
    registry.typedHooks.push({
      pluginId: record.id,
      pluginInstance: getPluginInstanceIdentity(record),
      hookName,
      handler: effectiveHandler,
      priority: opts?.priority,
      source: record.source,
    } as TypedPluginHookRegistration);
  };

  const registerConversationBindingResolvedHandler = (
    record: PluginRecord,
    handler: (event: PluginConversationBindingResolvedEvent) => void | Promise<void>,
  ) => {
    registry.conversationBindingResolvedHandlers.push({
      pluginId: record.id,
      pluginName: record.name,
      pluginRoot: record.rootDir,
      handler,
      source: record.source,
      rootDir: record.rootDir,
    });
  };

  const normalizeLogger = (logger: PluginLogger): PluginLogger => ({
    info: logger.info,
    warn: logger.warn,
    error: logger.error,
    debug: logger.debug,
  });

  const pluginRuntimeByInstance = new Map<PluginInstanceIdentity, PluginRuntime>();

  const resolvePluginRuntime = (record: PluginRecord): PluginRuntime => {
    const pluginInstance = getPluginInstanceIdentity(record);
    const cached = pluginRuntimeByInstance.get(pluginInstance);
    if (cached) {
      return cached;
    }
    const pluginId = record.id;
    const engram = createPluginScopedEngramRuntime(pluginInstance);
    const memorySpaces = createPluginScopedMemorySpacesRuntime(pluginInstance);
    const runtime = new Proxy(registryParams.runtime, {
      get(target, prop, receiver) {
        if (prop === "engram") {
          return engram;
        }
        if (prop === "memorySpaces") {
          return memorySpaces;
        }
        if (prop === "sessionInput") {
          // A loaded plugin states no inside origin (`plugins/runtime/plugin-session-input-origin.ts`).
          const sessionInput: PluginRuntime["sessionInput"] = Reflect.get(target, prop, receiver);
          return {
            ensureTarget: (params) => sessionInput.ensureTarget(params),
            deliver: (params) => sessionInput.deliver(narrowPluginSessionInput(params)),
            deliveryStatus: async (params) => shortenOwnerFailureIn(await sessionInput.deliveryStatus(params)),
            cancel: (params) => sessionInput.cancel(params),
          } satisfies PluginRuntime["sessionInput"];
        }
        if (prop !== "subagent") {
          return Reflect.get(target, prop, receiver);
        }
        const subagent = Reflect.get(target, prop, receiver);
        return {
          // A loaded plugin's turns are outside, whatever it states (`plugins/runtime/plugin-session-input-origin.ts`).
          run: (params) => withPluginRuntimePluginIdScope(pluginId, () => subagent.run(narrowPluginRun(params))),
          spawn: (params) => withPluginRuntimePluginIdScope(pluginId, () => subagent.spawn(narrowPluginSpawn(params))),
          // Its sends and posts too: the runtime's side reads the plugin's scope (`loadedPluginSenderTurn`).
          send: (params) => withPluginRuntimePluginIdScope(pluginId, () => subagent.send(params)),
          post: (params) => withPluginRuntimePluginIdScope(pluginId, () => subagent.post(params)),
          waitForRun: (params) => withPluginRuntimePluginIdScope(pluginId, () => subagent.waitForRun(params)),
          getSessionMessages: (params) =>
            withPluginRuntimePluginIdScope(pluginId, () => subagent.getSessionMessages(params)),
          getSessionGroup: (params) => withPluginRuntimePluginIdScope(pluginId, () => subagent.getSessionGroup(params)),
          getSession: (params) => withPluginRuntimePluginIdScope(pluginId, () => subagent.getSession(params)),
          deleteSession: (params) => withPluginRuntimePluginIdScope(pluginId, () => subagent.deleteSession(params)),
        } satisfies PluginRuntime["subagent"];
      },
    });
    pluginRuntimeByInstance.set(pluginInstance, runtime);
    return runtime;
  };

  const createApi = (
    record: PluginRecord,
    params: {
      config: PlayerOnePluginApi["config"];
      pluginConfig?: Record<string, unknown>;
      hookPolicy?: PluginTypedHookPolicy;
      registrationMode?: PluginRegistrationMode;
    },
  ): PlayerOnePluginApi => {
    const registrationMode = params.registrationMode ?? "full";
    const api: PlayerOnePluginApi = {
      id: record.id,
      name: record.name,
      version: record.version,
      description: record.description,
      source: record.source,
      rootDir: record.rootDir,
      registrationMode,
      config: params.config,
      pluginConfig: params.pluginConfig,
      runtime: resolvePluginRuntime(record),
      logger: normalizeLogger(registryParams.logger),
      registerTool: registrationMode === "full" ? (tool, opts) => registerTool(record, tool, opts) : () => {},
      registerHook:
        registrationMode === "full"
          ? (events, handler, opts) => registerHook(record, events, handler, opts, params.config)
          : () => {},
      registerHttpRoute: registrationMode === "full" ? (params) => registerHttpRoute(record, params) : () => {},
      registerChannel: (registration) => registerChannel(record, registration, registrationMode),
      registerProvider:
        registrationMode === "full" ? (provider, opts) => registerProvider(record, provider, opts) : () => {},
      registerProviderAttachment:
        registrationMode === "full" ? (attachment) => registerProviderAttachment(record, attachment) : () => {},
      registerConnectionClient:
        registrationMode === "full" ? (client) => registerConnectionClient(record, client) : () => {},
      registerSpeechProvider:
        registrationMode === "full" ? (provider) => registerSpeechProvider(record, provider) : () => {},
      registerMediaUnderstandingProvider:
        registrationMode === "full" ? (provider) => registerMediaUnderstandingProvider(record, provider) : () => {},
      registerImageGenerationProvider:
        registrationMode === "full" ? (provider) => registerImageGenerationProvider(record, provider) : () => {},
      registerWebSearchProvider:
        registrationMode === "full" ? (provider) => registerWebSearchProvider(record, provider) : () => {},
      registerGatewayMethod:
        registrationMode === "full"
          ? (method, handler, opts) => registerGatewayMethod(record, method, handler, opts)
          : () => {},
      registerCli: registrationMode === "full" ? (registrar, opts) => registerCli(record, registrar, opts) : () => {},
      registerService: registrationMode === "full" ? (service) => registerService(record, service) : () => {},
      registerPreListenTask: registrationMode === "full" ? (task) => registerPreListenTask(record, task) : () => {},
      registerInteractiveHandler:
        registrationMode === "full"
          ? (registration) => {
              const result = registerPluginInteractiveHandler(record.id, registration, {
                pluginName: record.name,
                pluginRoot: record.rootDir,
              });
              if (!result.ok) {
                pushDiagnostic({
                  level: "warn",
                  pluginId: record.id,
                  source: record.source,
                  message: result.error ?? "interactive handler registration failed",
                });
              }
            }
          : () => {},
      onConversationBindingResolved:
        registrationMode === "full"
          ? (handler) => registerConversationBindingResolvedHandler(record, handler)
          : () => {},
      registerCommand: registrationMode === "full" ? (command) => registerCommand(record, command) : () => {},
      registerContextEngine: (id, factory) => {
        if (registrationMode !== "full") {
          return;
        }
        if (id === defaultSlotIdForKey("contextEngine")) {
          pushDiagnostic({
            level: "error",
            pluginId: record.id,
            source: record.source,
            message: `context engine id reserved by core: ${id}`,
          });
          return;
        }
        const result = registerContextEngineForOwner(id, factory, `plugin:${record.id}`, {
          allowSameOwnerRefresh: true,
        });
        if (!result.ok) {
          pushDiagnostic({
            level: "error",
            pluginId: record.id,
            source: record.source,
            message: `context engine already registered: ${id} (${result.existingOwner})`,
          });
        }
      },
      registerMemoryPromptSection: (builder) => {
        if (registrationMode !== "full") {
          return;
        }
        if (record.kind !== "memory") {
          pushDiagnostic({
            level: "error",
            pluginId: record.id,
            source: record.source,
            message: "only memory plugins can register a memory prompt section",
          });
          return;
        }
        registerMemoryPromptSection(builder);
      },
      resolvePath: (input: string) => resolveUserPath(input),
      on: (hookName, handler, opts) =>
        registrationMode === "full" ? registerTypedHook(record, hookName, handler, opts, params.hookPolicy) : undefined,
    };
    // Operator-only seams check the caller at call time against this mark (`operator-callers.ts`): a guard against
    // mistakes, not a security boundary.
    if (record.operatorExtension === true) {
      markOperatorExtensionCaller(api, record.id);
    }
    return api;
  };

  return {
    registry,
    createApi,
    pushDiagnostic,
    registerTool,
    registerChannel,
    registerProvider,
    registerProviderAttachment,
    registerConnectionClient,
    registerSpeechProvider,
    registerMediaUnderstandingProvider,
    registerImageGenerationProvider,
    registerWebSearchProvider,
    registerGatewayMethod,
    registerCli,
    registerService,
    registerCommand,
    registerHook,
    registerTypedHook,
  };
}
