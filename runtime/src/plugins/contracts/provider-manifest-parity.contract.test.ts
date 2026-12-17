import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { createCapturedPluginRegistration } from "../captured-registration.js";
import { isCatalogueHookProviderId, ownsConnectableProviderType } from "../catalogue-hook-providers.js";
import { loadPluginManifestRegistry } from "../manifest-registry.js";
import { registerProviders } from "./testkit.js";

// `providers.available` lists the bundled providers from their manifests
// (#824): each provider's label (`providerLabels`) and its auth kinds (each
// auth choice's `kind`), without loading the plugin. Those facts live twice,
// in the manifest and in the plugin's own registration, so this holds the two
// equal for every bundled plugin that owns a provider type: the same provider
// ids, the same labels, and the same auth methods with the same kinds.

const allBundledManifests = loadPluginManifestRegistry({}).plugins.filter((plugin) => plugin.origin === "bundled");
const manifests = allBundledManifests.filter((plugin) => ownsConnectableProviderType(plugin.providers));
const attachmentManifests = allBundledManifests.filter((plugin) => (plugin.providerAttachments?.length ?? 0) > 0);

const cases: Array<{
  pluginId: string;
  manifest: (typeof manifests)[number];
  registered: Array<{
    id: string;
    label: string;
    methods: string[];
    usage?: unknown;
    hasUsageSnapshot: boolean;
    hasMessagesForward: boolean;
    hasResponsesForward: boolean;
    hasMissingAuthMessage: boolean;
    hasConnectChecks: boolean;
    signIn?: {
      webOAuth?: true;
      deviceSignIn?: true;
      accountIdentity?: true;
      refreshOAuth?: true;
      harnessSignIn?: string;
      cliProjection?: string[];
    };
    agentUse?: unknown;
    router?: {
      wireBaseUrls?: true;
      enrichDiscoveredModels?: true;
      probeRouterCapabilities?: true;
      describeUpstreams?: true;
      perKeyModels?: true;
    };
  }>;
}> = [];
for (const manifest of manifests) {
  const module = (await import(pathToFileURL(manifest.source).href)) as {
    default: Parameters<typeof registerProviders>[0];
  };
  cases.push({
    pluginId: manifest.id,
    manifest,
    registered: registerProviders(module.default)
      .filter((provider) => !isCatalogueHookProviderId(provider.id))
      .map((provider) => {
        const cliProjectionList = provider.cliProjection
          ? (Array.isArray(provider.cliProjection) ? provider.cliProjection : [provider.cliProjection])
              .map((entry) => entry.harness.trim().toLowerCase())
              .filter(Boolean)
          : [];
        const signIn = {
          ...(provider.webOAuth ? { webOAuth: true as const } : {}),
          ...(provider.deviceSignIn ? { deviceSignIn: true as const } : {}),
          ...(typeof provider.fetchAccountIdentity === "function" ? { accountIdentity: true as const } : {}),
          ...(typeof provider.refreshOAuth === "function" ? { refreshOAuth: true as const } : {}),
          ...(provider.harnessSignIn?.harness ? { harnessSignIn: provider.harnessSignIn.harness } : {}),
          ...(cliProjectionList.length > 0 ? { cliProjection: cliProjectionList } : {}),
        };
        const agentUse = provider.agentUseSwitch ?? provider.harnessSignIn?.agentUseSwitch;
        const router = {
          ...(typeof provider.wireBaseUrls === "function" ? { wireBaseUrls: true as const } : {}),
          ...(typeof provider.enrichDiscoveredModels === "function" ? { enrichDiscoveredModels: true as const } : {}),
          ...(typeof provider.probeRouterCapabilities === "function" ? { probeRouterCapabilities: true as const } : {}),
          ...(typeof provider.describeUpstreams === "function" ? { describeUpstreams: true as const } : {}),
          ...(provider.perKeyModels === true ? { perKeyModels: true as const } : {}),
        };
        return {
          id: provider.id,
          label: provider.label,
          methods: (provider.auth ?? []).map((method) => `${method.id}:${method.kind}`).toSorted(),
          usage: provider.usage,
          hasUsageSnapshot: typeof provider.fetchUsageSnapshot === "function",
          hasMessagesForward: provider.messagesForward !== undefined,
          hasResponsesForward: provider.responsesForward !== undefined,
          hasMissingAuthMessage: typeof provider.buildMissingAuthMessage === "function",
          hasConnectChecks:
            typeof provider.validateConnectionWrite === "function" || typeof provider.validateCredential === "function",
          ...(Object.keys(signIn).length > 0 ? { signIn } : {}),
          ...(agentUse ? { agentUse } : {}),
          ...(Object.keys(router).length > 0 ? { router } : {}),
        };
      }),
  });
}

describe("bundled provider manifests match their registrations", () => {
  it("covers the bundled provider plugins", () => {
    expect(cases.length).toBeGreaterThan(20);
  });

  for (const entry of cases) {
    it(`${entry.pluginId}: labels, auth kinds, usage metadata, sign-in capabilities, and agent-use facts`, () => {
      const labels = entry.manifest.providerLabels ?? {};
      expect(Object.keys(labels).toSorted()).toEqual(entry.registered.map((provider) => provider.id).toSorted());
      const choices = entry.manifest.providerAuthChoices ?? [];
      const manifestUsage = entry.manifest.providerUsage ?? {};
      const manifestSignIn = entry.manifest.providerSignIn ?? {};
      const manifestAgentUse = entry.manifest.providerAgentUse ?? {};
      const manifestRouter = entry.manifest.providerRouter ?? {};
      for (const provider of entry.registered) {
        expect(labels[provider.id]).toBe(provider.label);
        const manifestMethods = [
          ...new Set(
            choices
              .filter((choice) => choice.provider === provider.id)
              .map((choice) => `${choice.method}:${choice.kind ?? "(no kind)"}`),
          ),
        ].toSorted();
        expect(manifestMethods, `${entry.pluginId}/${provider.id} auth choices`).toEqual(provider.methods);
        if (provider.hasUsageSnapshot || provider.usage) {
          expect(provider.usage, `${entry.pluginId}/${provider.id} registration usage metadata`).toBeDefined();
          expect(manifestUsage[provider.id], `${entry.pluginId}/${provider.id} manifest providerUsage`).toEqual(
            provider.usage,
          );
        } else {
          expect(
            manifestUsage[provider.id],
            `${entry.pluginId}/${provider.id} unexpected providerUsage`,
          ).toBeUndefined();
        }
        if (provider.signIn) {
          expect(manifestSignIn[provider.id], `${entry.pluginId}/${provider.id} manifest providerSignIn`).toEqual(
            provider.signIn,
          );
        } else {
          expect(
            manifestSignIn[provider.id],
            `${entry.pluginId}/${provider.id} unexpected providerSignIn`,
          ).toBeUndefined();
        }
        if (provider.agentUse) {
          expect(manifestAgentUse[provider.id], `${entry.pluginId}/${provider.id} manifest providerAgentUse`).toEqual(
            provider.agentUse,
          );
        } else {
          expect(
            manifestAgentUse[provider.id],
            `${entry.pluginId}/${provider.id} unexpected providerAgentUse`,
          ).toBeUndefined();
        }
        if (provider.router) {
          expect(manifestRouter[provider.id], `${entry.pluginId}/${provider.id} manifest providerRouter`).toEqual(
            provider.router,
          );
        } else {
          expect(
            manifestRouter[provider.id],
            `${entry.pluginId}/${provider.id} unexpected providerRouter`,
          ).toBeUndefined();
        }
      }
      // A choice for a provider the plugin does not register lists nothing
      // and dispatches nowhere.
      expect(choices.filter((choice) => !(choice.provider in labels)).map((choice) => choice.choiceId)).toEqual([]);
      expect(Object.keys(manifestUsage).filter((providerId) => !(providerId in labels))).toEqual([]);
      // `providerMessagesForward` lets `resolveProviderMessagesForward` skip bundled
      // plugins that carry no hook without loading JS.
      expect(entry.manifest.providerMessagesForward === true).toBe(
        entry.registered.some((provider) => provider.hasMessagesForward),
      );
      expect(entry.manifest.providerResponsesForward === true).toBe(
        entry.registered.some((provider) => provider.hasResponsesForward),
      );
      expect(entry.manifest.providerMissingAuthMessage === true).toBe(
        entry.registered.some((provider) => provider.hasMissingAuthMessage),
      );
      expect(entry.manifest.providerConnectChecks === true).toBe(
        entry.registered.some((provider) => provider.hasConnectChecks),
      );
      expect(Object.keys(manifestSignIn).filter((providerId) => !(providerId in labels))).toEqual([]);
      expect(Object.keys(manifestAgentUse).filter((providerId) => !(providerId in labels))).toEqual([]);
      expect(Object.keys(manifestRouter).filter((providerId) => !(providerId in labels))).toEqual([]);
    });
  }
});

const attachmentCases: Array<{
  pluginId: string;
  manifest: (typeof attachmentManifests)[number];
  registered: Array<{
    providerId: string;
    methods: string[];
    usage?: unknown;
    hasUsageSnapshot: boolean;
    hasMessagesForward: boolean;
    hasResponsesForward: boolean;
    hasMissingAuthMessage: boolean;
    hasConnectChecks: boolean;
    signIn?: {
      webOAuth?: true;
      deviceSignIn?: true;
      accountIdentity?: true;
      refreshOAuth?: true;
      cliProjection?: string[];
    };
    agentUse?: unknown;
  }>;
}> = [];
for (const manifest of attachmentManifests) {
  const module = (await import(pathToFileURL(manifest.source).href)) as {
    default: { register: (api: ReturnType<typeof createCapturedPluginRegistration>["api"]) => void };
  };
  const captured = createCapturedPluginRegistration();
  module.default.register(captured.api);
  attachmentCases.push({
    pluginId: manifest.id,
    manifest,
    registered: captured.providerAttachments.map((attachment) => {
      const cliProjectionList = attachment.cliProjection
        ? (Array.isArray(attachment.cliProjection) ? attachment.cliProjection : [attachment.cliProjection])
            .map((entry) => entry.harness.trim().toLowerCase())
            .filter(Boolean)
        : [];
      const signIn = {
        ...(attachment.webOAuth ? { webOAuth: true as const } : {}),
        ...(attachment.deviceSignIn ? { deviceSignIn: true as const } : {}),
        ...(typeof attachment.fetchAccountIdentity === "function" ? { accountIdentity: true as const } : {}),
        ...(typeof attachment.refreshOAuth === "function" ? { refreshOAuth: true as const } : {}),
        ...(cliProjectionList.length > 0 ? { cliProjection: cliProjectionList } : {}),
      };
      return {
        providerId: attachment.providerId,
        methods: (attachment.auth ?? []).map((method) => `${method.id}:${method.kind}`).toSorted(),
        usage: attachment.usage,
        hasUsageSnapshot: typeof attachment.fetchUsageSnapshot === "function",
        hasMessagesForward: attachment.messagesForward !== undefined,
        hasResponsesForward: attachment.responsesForward !== undefined,
        hasMissingAuthMessage: typeof attachment.buildMissingAuthMessage === "function",
        hasConnectChecks:
          typeof attachment.validateConnectionWrite === "function" ||
          typeof attachment.validateCredential === "function",
        ...(Object.keys(signIn).length > 0 ? { signIn } : {}),
        ...(attachment.agentUseSwitch ? { agentUse: attachment.agentUseSwitch } : {}),
      };
    }),
  });
}

describe("bundled provider attachment manifests match their registrations", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "covers the bundled subscription attachment plugins",
    () => {
      expect(attachmentCases.map((entry) => entry.pluginId).toSorted()).toEqual([
        "anthropic-subscription",
        "xai-subscription",
      ]);
    },
  );

  for (const entry of attachmentCases) {
    it(`${entry.pluginId}: providerAttachments, auth kinds, usage metadata, sign-in capabilities, and forward flags`, () => {
      const targets = (entry.manifest.providerAttachments ?? []).toSorted();
      expect(targets).toEqual(entry.registered.map((att) => att.providerId).toSorted());
      const targetSet = new Set(targets);
      const choices = entry.manifest.providerAuthChoices ?? [];
      const manifestUsage = entry.manifest.providerUsage ?? {};
      const manifestSignIn = entry.manifest.providerSignIn ?? {};
      const manifestAgentUse = entry.manifest.providerAgentUse ?? {};
      for (const att of entry.registered) {
        const manifestMethods = [
          ...new Set(
            choices
              .filter((choice) => choice.provider === att.providerId)
              .map((choice) => `${choice.method}:${choice.kind ?? "(no kind)"}`),
          ),
        ].toSorted();
        expect(manifestMethods, `${entry.pluginId}/${att.providerId} auth choices`).toEqual(att.methods);
        if (att.hasUsageSnapshot || att.usage) {
          expect(att.usage, `${entry.pluginId}/${att.providerId} usage metadata`).toBeDefined();
          expect(manifestUsage[att.providerId], `${entry.pluginId}/${att.providerId} manifest providerUsage`).toEqual(
            att.usage,
          );
        } else {
          expect(manifestUsage[att.providerId]).toBeUndefined();
        }
        if (att.signIn) {
          expect(manifestSignIn[att.providerId], `${entry.pluginId}/${att.providerId} manifest providerSignIn`).toEqual(
            att.signIn,
          );
        } else {
          expect(manifestSignIn[att.providerId]).toBeUndefined();
        }
        if (att.agentUse) {
          expect(
            manifestAgentUse[att.providerId],
            `${entry.pluginId}/${att.providerId} manifest providerAgentUse`,
          ).toEqual(att.agentUse);
        } else {
          expect(manifestAgentUse[att.providerId]).toBeUndefined();
        }
      }
      expect(choices.filter((choice) => !targetSet.has(choice.provider)).map((choice) => choice.choiceId)).toEqual([]);
      expect(Object.keys(manifestUsage).filter((providerId) => !targetSet.has(providerId))).toEqual([]);
      expect(Object.keys(manifestSignIn).filter((providerId) => !targetSet.has(providerId))).toEqual([]);
      expect(Object.keys(manifestAgentUse).filter((providerId) => !targetSet.has(providerId))).toEqual([]);
      expect(entry.manifest.providerMessagesForward === true).toBe(
        entry.registered.some((att) => att.hasMessagesForward),
      );
      expect(entry.manifest.providerResponsesForward === true).toBe(
        entry.registered.some((att) => att.hasResponsesForward),
      );
      expect(entry.manifest.providerMissingAuthMessage === true).toBe(
        entry.registered.some((att) => att.hasMissingAuthMessage),
      );
      expect(entry.manifest.providerConnectChecks === true).toBe(entry.registered.some((att) => att.hasConnectChecks));
    });
  }
});

describe("connectCards[].coveredByPlatformTerms on bundled provider manifests", () => {
  it.skipIf(!isOptionalAddonPresent("player-one-provider") || !isOptionalAddonPresent("player-one-trial"))(
    "is set only on Player One's own provider manifests and absent on every third-party provider",
    () => {
      const covered = manifests
        .filter((manifest) => (manifest.connectCards ?? []).some((card) => card.coveredByPlatformTerms === true))
        .map((manifest) => manifest.id)
        .toSorted();
      expect(covered).toEqual(["player-one-provider", "player-one-trial"]);
    },
  );
});
