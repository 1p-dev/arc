import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import { createProviderApiKeyAuthMethod } from "player-one/plugin-sdk/provider-auth-api-key";
import { applyProviderConfigWithDefaultModels, type PlayerOneConfig } from "player-one/plugin-sdk/provider-onboard";
import { probeRouterCapabilitiesDefault } from "player-one/plugin-sdk/router-provider";
import { registerVirtualAccountAdapter } from "player-one/plugin-sdk/virtual-account-adapter";
import { cliProxyConnectionProblem } from "./src/connection-check.js";
import { readCliProxyManagement } from "./src/management-read.js";
import { assignCliProxyAccountPrefixes } from "./src/management-write.js";
import {
  enrichCliProxyDiscoveredModels,
  generateCliProxyModelAliasesYaml,
  getBundledCliProxyModelMap,
  loadCliProxyOperatorModelMap,
  parseCliProxyOperatorModelMap,
  parseCliProxyPluginConfig,
  type CliProxyCostModeInput,
  type CliProxyInstanceConfig,
  type CliProxyOperatorModelMap,
  type CliProxyPluginConfig,
} from "./src/model-map.js";
import { buildCliProxyMessagesForward, buildCliProxyResponsesForward } from "./src/proxy-forward.js";
import {
  applyCliProxySessionAffinity,
  createCliProxyStreamWrapper,
  resolveCliProxyAffinityKey,
} from "./src/stream-wrappers.js";
import { describeCliProxyUpstreams } from "./src/upstreams.js";
import { fetchCliProxyUsageSnapshot } from "./src/usage.js";
import { fetchCliProxyAccountUsageSnapshot } from "./src/vendor-usage.js";
import { createCliProxyVirtualAccountAdapter } from "./src/virtual-account-adapter.js";
import {
  buildCliProxyWireBaseUrls,
  CLIPROXY_DEFAULT_BASE_URL,
  CLIPROXY_PROVIDER_ID,
  normalizeCliProxyRootUrl,
} from "./src/wires.js";

export {
  applyCliProxySessionAffinity,
  buildCliProxyWireBaseUrls,
  CLIPROXY_DEFAULT_BASE_URL,
  CLIPROXY_PROVIDER_ID,
  createCliProxyStreamWrapper,
  createCliProxyVirtualAccountAdapter,
  enrichCliProxyDiscoveredModels,
  generateCliProxyModelAliasesYaml,
  getBundledCliProxyModelMap,
  loadCliProxyOperatorModelMap,
  normalizeCliProxyRootUrl,
  parseCliProxyOperatorModelMap,
  parseCliProxyPluginConfig,
  resolveCliProxyAffinityKey,
  type CliProxyCostModeInput,
  type CliProxyInstanceConfig,
  type CliProxyOperatorModelMap,
  type CliProxyPluginConfig,
};

function readOwnProviderBaseUrl(cfg: PlayerOneConfig | undefined, providerId: string): string | undefined {
  const providers = cfg?.models?.providers;
  if (!providers || !Object.hasOwn(providers, providerId)) {
    return undefined;
  }
  const trimmed = providers[providerId]?.baseUrl?.trim();
  return trimmed || undefined;
}

function applyCliProxyConfig(cfg: PlayerOneConfig, defaultBaseUrl: string): PlayerOneConfig {
  const existingBaseUrl = readOwnProviderBaseUrl(cfg, CLIPROXY_PROVIDER_ID);
  return applyProviderConfigWithDefaultModels(cfg, {
    agentModels: { ...cfg.agents?.defaults?.models },
    providerId: CLIPROXY_PROVIDER_ID,
    api: "openai-completions",
    baseUrl: existingBaseUrl || defaultBaseUrl,
    defaultModels: [],
  });
}

export default definePluginEntry({
  id: CLIPROXY_PROVIDER_ID,
  name: "CLIProxyAPI",
  description: "Bundled CLIProxyAPI router provider plugin (multi-wire, model mapping, session affinity)",
  register(api) {
    const pluginConfig = parseCliProxyPluginConfig(api.pluginConfig);
    const defaultBaseUrl = pluginConfig.baseUrl ?? CLIPROXY_DEFAULT_BASE_URL;

    api.registerProvider({
      id: CLIPROXY_PROVIDER_ID,
      label: "CLIProxyAPI",
      docsPath: "/providers",
      auth: [
        createProviderApiKeyAuthMethod({
          providerId: CLIPROXY_PROVIDER_ID,
          methodId: "api-key",
          label: "CLIProxyAPI API key",
          hint: "Client key stored in the Vault (connects to your CLIProxyAPI router)",
          optionKey: "cliproxyApiKey",
          flagName: "--cliproxy-api-key",
          envVar: "",
          promptMessage: "Enter CLIProxyAPI client API key",
          expectedProviders: [CLIPROXY_PROVIDER_ID],
          applyConfig: (cfg) => applyCliProxyConfig(cfg, defaultBaseUrl),
          wizard: {
            choiceId: "cliproxy-api-key",
            choiceLabel: "CLIProxyAPI API key",
            groupId: CLIPROXY_PROVIDER_ID,
            groupLabel: "CLIProxyAPI",
            groupHint: "Client key stored in the Vault (connects to your CLIProxyAPI router)",
          },
        }),
      ],
      catalog: {
        order: "simple",
        run: async (ctx) => {
          const apiKey = ctx.resolveProviderApiKey(CLIPROXY_PROVIDER_ID).apiKey; // secret-scan-ok: resolved runtime provider key
          if (!apiKey) {
            return null;
          }
          const configuredBaseUrl = readOwnProviderBaseUrl(ctx.config, CLIPROXY_PROVIDER_ID);
          return {
            provider: {
              baseUrl: configuredBaseUrl || defaultBaseUrl,
              api: "openai-completions",
              apiKey,
              models: [],
            },
          };
        },
      },
      wireBaseUrls: (baseUrl) => buildCliProxyWireBaseUrls(baseUrl),
      enrichDiscoveredModels: (ctx) =>
        enrichCliProxyDiscoveredModels(ctx, {
          pluginConfig,
        }),
      describeUpstreams: (ctx) => describeCliProxyUpstreams(ctx),
      // What is behind the router from its management API (router plan v2, B-2): core calls this only on the bundled
      // owner of the `"router-management"` usage below, with the key it resolved and a fetch it guards.
      readRouterManagement: async (ctx) => await readCliProxyManagement(ctx),
      // The one management write (A-1201-12): names unnamed accounts once, after the owner's confirm, on the same
      // terms as the read.
      assignRouterAccountPrefixes: async (ctx) => await assignCliProxyAccountPrefixes(ctx),
      probeRouterCapabilities: (ctx) =>
        probeRouterCapabilitiesDefault({
          ...ctx,
          wireBaseUrls: ctx.wireBaseUrls ?? buildCliProxyWireBaseUrls(ctx.baseUrl),
        }),
      // A derived account (cliproxy:a1) sends its own prefix, so only that account behind the router answers.
      wrapStreamFn: (ctx) => createCliProxyStreamWrapper(ctx.streamFn, ctx.routerAccount),
      messagesForward: buildCliProxyMessagesForward(),
      responsesForward: buildCliProxyResponsesForward(),
      ...({
        validateConnectionWrite: (write: Parameters<typeof cliProxyConnectionProblem>[0]) =>
          cliProxyConnectionProblem(write),
      } as Record<string, unknown>),
      // Usage from the router's management API (router plan v2, B-5a). Core resolves the management key the router
      // panel linked and hands it, with that row's root, only to this hook; there is no resolveUsageAuth, so the chat
      // client key is never read for usage.
      usage: { authMode: "router-management", cooldownMeter: false },
      fetchUsageSnapshot: async (ctx) =>
        ctx.routerAccount
          ? await fetchCliProxyAccountUsageSnapshot({
              provider: ctx.provider,
              token: ctx.token,
              routerRoot: ctx.routerRoot,
              routerAccount: ctx.routerAccount,
              routerManagementHeldUntil: ctx.routerManagementHeldUntil,
              timeoutMs: ctx.timeoutMs,
              fetchFn: ctx.fetchFn,
              ...(ctx.now ? { now: ctx.now } : {}),
            })
          : await fetchCliProxyUsageSnapshot({
              token: ctx.token,
              routerRoot: ctx.routerRoot,
              routerManagementHeldUntil: ctx.routerManagementHeldUntil,
              timeoutMs: ctx.timeoutMs,
              fetchFn: ctx.fetchFn,
              ...(ctx.now ? { now: ctx.now } : {}),
            }),
    });
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
  },
});
