import { resolveAuthProfileOrder } from "../../agents/auth-profiles/order.js";
import { listProfilesForProvider } from "../../agents/auth-profiles/profiles.js";
import { updateAuthProfileStoreWithLock } from "../../agents/auth-profiles/store.js";
import type { AuthProfileCredential, AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { normalizeProviderIdForAuth } from "../../agents/model-selection.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { listBundledWebSearchPluginIds } from "../../plugins/bundled-web-search-ids.js";
import {
  runSecretsApply,
  type SecretsApplyEnvironmentMigrationEntry,
  type SecretsApplyResult,
} from "../../secrets/apply.js";
import type { SecretsApplyPlan, SecretsPlanTarget } from "../../secrets/plan.js";
import { resolveConfigSecretTargetByPath } from "../../secrets/target-registry.js";
import { buildVaultBackedOAuthCredential } from "../oauth-credentials.js";
import type { VaultService } from "../service.js";
import type { VaultAuthorizationContext, VaultRef } from "../types.js";
import { VAULT_CUTOVER_MARKER } from "./cutover-marker.js";
import { candidateSourceIds, findImportedCandidateItem } from "./import.js";
import { discoverProviderCredentialCandidates, type ProviderCredentialDiscoveryInput } from "./provider-credentials.js";
import type { VaultMigrationCandidate } from "./types.js";

export { isVaultCutoverCredential, VAULT_CUTOVER_MARKER } from "./cutover-marker.js";

export interface VaultProfileCutoverRecord {
  sourceId: string;
  provider: string;
  profileId?: string;
  ref?: VaultRef;
  status: "created" | "already-configured" | "missing-import" | "failed";
}

export interface VaultProfileCutoverResult {
  records: VaultProfileCutoverRecord[];
  changed: boolean;
  applied?: SecretsApplyResult;
}

type WebSearchBinding = {
  /** The provider whose environment credential binds to the search plugin's key. */
  provider: string;
  pluginId: string;
  searchIds: readonly string[];
  /**
   * Providers whose credential binds when `provider` has none, for a search that
   * can run on another provider's key. The key stays that provider's: it binds to
   * the search config only, and never becomes a profile of `provider`.
   */
  fallbackProviders?: readonly string[];
};

const WEB_SEARCH_BINDINGS: readonly WebSearchBinding[] = [
  { provider: "brave", pluginId: "brave", searchIds: ["brave"] },
  { provider: "exa", pluginId: "exa", searchIds: ["exa"] },
  { provider: "firecrawl", pluginId: "firecrawl", searchIds: ["firecrawl"] },
  { provider: "google", pluginId: "google", searchIds: ["gemini", "google"] },
  { provider: "moonshot", pluginId: "moonshot", searchIds: ["kimi", "moonshot"] },
  // Perplexity's search also runs through an OpenRouter key. That key is an OpenRouter
  // credential (provider-env.ts lists OPENROUTER_API_KEY under openrouter alone), so it
  // binds to the search config here and to nothing of Perplexity's chat provider.
  { provider: "perplexity", pluginId: "perplexity", searchIds: ["perplexity"], fallbackProviders: ["openrouter"] },
  { provider: "tavily", pluginId: "tavily", searchIds: ["tavily"] },
];

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function environmentSourceRank(candidate: VaultMigrationCandidate): number {
  return candidate.sourceType === "process-env" ? 0 : 1;
}

function preferredEnvironmentCandidate(
  candidates: VaultMigrationCandidate[],
  provider: string,
): VaultMigrationCandidate | undefined {
  return candidates
    .filter(
      (candidate) =>
        (candidate.sourceType === "process-env" || candidate.sourceType === "config-env") &&
        candidate.providers.includes(provider),
    )
    .toSorted(
      (left, right) =>
        left.precedence - right.precedence ||
        environmentSourceRank(left) - environmentSourceRank(right) ||
        left.sourceId.localeCompare(right.sourceId),
    )[0];
}

function planTargetForPath(path: string, ref: VaultRef): SecretsPlanTarget | undefined {
  const pathSegments = path.split(".");
  const resolved = resolveConfigSecretTargetByPath(pathSegments);
  if (!resolved) {
    return undefined;
  }
  return {
    type: resolved.entry.targetType,
    path,
    pathSegments,
    ref,
  };
}

function configValueAtPath(config: PlayerOneConfig | undefined, path: string): unknown {
  let current: unknown = config;
  for (const part of path.split(".")) {
    const currentRecord = record(current);
    if (!currentRecord || !Object.hasOwn(currentRecord, part)) {
      return undefined;
    }
    current = currentRecord[part];
  }
  return current;
}

function hasConfiguredSecretValue(value: unknown): boolean {
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return Boolean(value) && typeof value === "object";
}

/** Binds observed active integration fallbacks without overriding explicit config. */
export function buildIntegrationEnvironmentVaultTargets(params: {
  config?: PlayerOneConfig;
  candidates: VaultMigrationCandidate[];
  refs: Map<string, VaultRef>;
}): SecretsPlanTarget[] {
  const targets: SecretsPlanTarget[] = [];
  const candidatesByPath = new Map<string, VaultMigrationCandidate[]>();
  for (const candidate of params.candidates) {
    if (!params.refs.has(candidate.sourceId) || !candidate.configTargets?.length) {
      continue;
    }
    for (const path of candidate.configTargets) {
      const pathCandidates = candidatesByPath.get(path) ?? [];
      pathCandidates.push(candidate);
      candidatesByPath.set(path, pathCandidates);
    }
  }
  for (const [path, pathCandidates] of candidatesByPath) {
    if (hasConfiguredSecretValue(configValueAtPath(params.config, path))) {
      continue;
    }
    const candidate = pathCandidates.toSorted(
      (left, right) =>
        left.precedence - right.precedence ||
        environmentSourceRank(left) - environmentSourceRank(right) ||
        left.sourceId.localeCompare(right.sourceId),
    )[0];
    const ref = candidate ? params.refs.get(candidate.sourceId) : undefined;
    if (!ref) {
      continue;
    }
    const target = planTargetForPath(path, ref);
    if (!target) {
      throw new Error(`No registered secret target for integration migration path ${path}.`);
    }
    targets.push(target);
  }
  return targets;
}

/** Binds configured web surfaces and observed environment-backed auto-detection. */
export function buildProviderWebVaultTargets(params: {
  config?: PlayerOneConfig;
  candidates: VaultMigrationCandidate[];
  refs: Map<string, VaultRef>;
}): SecretsPlanTarget[] {
  const tools = record(params.config?.tools);
  const web = record(tools?.web);
  const search = record(web?.search);
  const targets: SecretsPlanTarget[] = [];
  const bundledPluginIds = new Set(listBundledWebSearchPluginIds());

  const configuredSearchId = search && typeof search.provider === "string" ? search.provider.trim().toLowerCase() : "";
  const bindings = configuredSearchId
    ? WEB_SEARCH_BINDINGS.filter((binding) => binding.searchIds.includes(configuredSearchId))
    : WEB_SEARCH_BINDINGS;
  for (const binding of bindings) {
    if (!bundledPluginIds.has(binding.pluginId)) {
      continue;
    }
    const candidate = [binding.provider, ...(binding.fallbackProviders ?? [])]
      .map((provider) => preferredEnvironmentCandidate(params.candidates, provider))
      .find((found) => found !== undefined);
    const ref = candidate ? params.refs.get(candidate.sourceId) : undefined;
    if (!ref) {
      continue;
    }
    const target = planTargetForPath(`plugins.entries.${binding.pluginId}.config.webSearch.apiKey`, ref);
    if (target) {
      targets.push(target);
    }
  }

  const candidate = preferredEnvironmentCandidate(params.candidates, "firecrawl");
  const ref = candidate ? params.refs.get(candidate.sourceId) : undefined;
  const target = ref ? planTargetForPath("tools.web.fetch.firecrawl.apiKey", ref) : undefined;
  if (target) {
    targets.push(target);
  }

  return targets;
}

/** Binds observed TTS environment credentials without loading dormant providers. */
export function buildProviderTtsVaultTargets(params: {
  config?: PlayerOneConfig;
  candidates: VaultMigrationCandidate[];
  refs: Map<string, VaultRef>;
}): SecretsPlanTarget[] {
  const targets = ["elevenlabs", "openai"].flatMap((provider) => {
    const candidate = preferredEnvironmentCandidate(params.candidates, provider);
    const ref = candidate ? params.refs.get(candidate.sourceId) : undefined;
    const target = ref ? planTargetForPath(`messages.tts.${provider}.apiKey`, ref) : undefined;
    return target ? [target] : [];
  });
  const plugins = record(params.config?.plugins);
  const entries = record(plugins?.entries);
  const voiceCallEntry = record(entries?.["voice-call"]);
  const voiceCall = voiceCallEntry?.enabled === false ? undefined : record(voiceCallEntry?.config);
  if (!voiceCall) {
    return targets;
  }
  const streaming = record(voiceCall.streaming);
  const tts = record(voiceCall.tts);
  const voiceBindings = [
    ...(streaming?.enabled === true
      ? [{ provider: "openai", path: "plugins.entries.voice-call.config.streaming.openaiApiKey" }]
      : []),
    ...(tts?.enabled !== false && tts?.provider === "openai"
      ? [{ provider: "openai", path: "plugins.entries.voice-call.config.tts.openai.apiKey" }]
      : []),
    ...(tts?.enabled !== false && tts?.provider === "elevenlabs"
      ? [
          {
            provider: "elevenlabs",
            path: "plugins.entries.voice-call.config.tts.elevenlabs.apiKey",
          },
        ]
      : []),
  ];
  for (const binding of voiceBindings) {
    if (hasConfiguredSecretValue(configValueAtPath(params.config, binding.path))) {
      continue;
    }
    const candidate = preferredEnvironmentCandidate(params.candidates, binding.provider);
    const ref = candidate ? params.refs.get(candidate.sourceId) : undefined;
    const target = ref ? planTargetForPath(binding.path, ref) : undefined;
    if (target) {
      targets.push(target);
    }
  }
  return targets;
}

function environmentMigrationEntries(
  candidates: VaultMigrationCandidate[],
  refs: Map<string, VaultRef>,
): SecretsApplyEnvironmentMigrationEntry[] {
  return candidates.flatMap((candidate) => {
    if (
      !refs.has(candidate.sourceId) ||
      (candidate.sourceType !== "process-env" && candidate.sourceType !== "config-env")
    ) {
      return [];
    }
    return [
      {
        source: candidate.sourceType,
        name: candidate.environmentSource?.name ?? candidate.sourceName,
        value: (candidate.environmentSource?.rawValue ?? candidate.material).toString("utf8"),
      },
    ];
  });
}

async function validateImportedRefs(params: {
  service: VaultService;
  candidates: VaultMigrationCandidate[];
  refs: Map<string, VaultRef>;
}): Promise<void> {
  for (const candidate of params.candidates) {
    const ref = params.refs.get(candidate.sourceId);
    if (!ref) {
      continue;
    }
    for (const consumer of candidate.consumers) {
      const material = await params.service.resolveForIntegration(
        {
          principalType: "integration",
          principalId: consumer,
          consumer,
          purpose: "validate provider vault cutover",
        },
        ref.id,
      );
      if (!material.equals(candidate.material)) {
        throw new Error(`Vault validation failed for ${candidate.sourceId}.`);
      }
    }
  }
}

function authProfileProviders(candidate: VaultMigrationCandidate): string[] {
  return candidate.authProfileProviders ?? candidate.providers;
}

function credentialMetadata(
  credential: AuthProfileCredential | undefined, // secret-scan-ok
): Record<string, string> | undefined {
  if (!credential) {
    return undefined;
  }
  return credential.metadata;
}

/** The profile an earlier cutover bound `candidate` to, under its source id or an older build's. */
function existingProfileForSource(
  store: AuthProfileStore,
  provider: string,
  candidate: VaultMigrationCandidate,
): string | undefined {
  const providerKey = normalizeProviderIdForAuth(provider);
  for (const sourceId of candidateSourceIds(candidate)) {
    const found = Object.entries(store.profiles).find(([, credential]) => {
      return (
        normalizeProviderIdForAuth(credential.provider) === providerKey &&
        credentialMetadata(credential)?.vaultMigrationSource === sourceId
      );
    })?.[0];
    if (found) {
      return found;
    }
  }
  return undefined;
}

function profileSlug(candidate: VaultMigrationCandidate): string {
  return `${candidate.sourceType}-${candidate.sourceName}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 80);
}

function availableProfileId(store: AuthProfileStore, provider: string, candidate: VaultMigrationCandidate): string {
  const base = `${provider}:vault-${profileSlug(candidate)}`;
  if (!store.profiles[base]) {
    return base;
  }
  let suffix = 2;
  while (store.profiles[`${base}-${suffix}`]) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

function vaultCredential(
  provider: string,
  candidate: VaultMigrationCandidate,
  ref: VaultRef,
  cutoverMode: "legacy-bridge" | "secure",
  existing?: AuthProfileCredential,
): AuthProfileCredential {
  const metadata = {
    ...credentialMetadata(existing),
    vaultCutover: VAULT_CUTOVER_MARKER,
    vaultCutoverMode: cutoverMode,
    vaultMigrationSource: candidate.sourceId,
    legacyEnvironmentName: candidate.sourceName,
  };
  return candidate.tokenCredential
    ? {
        type: "token",
        provider,
        tokenRef: ref,
        metadata,
        ...(existing?.type === "token" && typeof existing.expires === "number" ? { expires: existing.expires } : {}),
        ...(existing && "email" in existing && existing.email ? { email: existing.email } : {}),
      }
    : candidate.oauthCredential
      ? (() => {
          if (existing?.type !== "oauth") {
            throw new Error(`OAuth profile ${candidate.sourceName} changed before vault cutover.`);
          }
          return buildVaultBackedOAuthCredential({
            credential: existing,
            ref,
            metadata,
          });
        })()
      : {
          type: "api_key",
          provider,
          keyRef: ref,
          metadata,
          ...(existing && "email" in existing && existing.email ? { email: existing.email } : {}),
        };
}

/** Applies already-imported refs to an auth store while preserving prior order. */
export function applyVaultProfilesToAuthStore(params: {
  store: AuthProfileStore;
  config?: PlayerOneConfig;
  candidates: VaultMigrationCandidate[];
  refs: Map<string, VaultRef>;
  cutoverMode?: "legacy-bridge" | "secure";
}): VaultProfileCutoverResult {
  const records: VaultProfileCutoverRecord[] = [];
  const providers = [...new Set(params.candidates.flatMap(authProfileProviders))];
  const previousOrder = new Map(
    providers.map((provider) => [
      provider,
      resolveAuthProfileOrder({
        cfg: params.config,
        store: params.store,
        provider,
      }),
    ]),
  );
  let changed = false;
  const cutoverMode = params.cutoverMode ?? "secure";

  for (const candidate of params.candidates) {
    const ref = params.refs.get(candidate.sourceId);
    for (const provider of authProfileProviders(candidate)) {
      if (!ref) {
        records.push({
          sourceId: candidate.sourceId,
          provider,
          status: "missing-import",
        });
        continue;
      }
      const existingId = existingProfileForSource(params.store, provider, candidate);
      if (existingId) {
        const existing = params.store.profiles[existingId];
        const existingRef =
          existing?.type === "api_key"
            ? existing.keyRef
            : existing?.type === "token"
              ? existing.tokenRef
              : existing?.oauthRef;
        if (
          existingRef?.source === "vault" &&
          existingRef.provider === "player-one" &&
          existingRef.id === ref.id &&
          (cutoverMode !== "secure" || existing?.metadata?.vaultCutoverMode === "secure")
        ) {
          records.push({
            sourceId: candidate.sourceId,
            provider,
            profileId: existingId,
            ref,
            status: "already-configured",
          });
          continue;
        }
      }
      const sourceProfileId =
        candidate.sourceType === "auth-profile" && params.store.profiles[candidate.sourceName]
          ? candidate.sourceName
          : undefined;
      const profileId = existingId ?? sourceProfileId ?? availableProfileId(params.store, provider, candidate);
      params.store.profiles[profileId] = vaultCredential(
        provider,
        candidate,
        ref,
        cutoverMode,
        params.store.profiles[profileId],
      );
      changed = true;
      records.push({
        sourceId: candidate.sourceId,
        provider,
        profileId,
        ref,
        status: "created",
      });
    }
  }

  params.store.order ??= {};
  for (const provider of providers) {
    const imported = records
      .filter((record) => record.provider === provider && record.profileId)
      .map((record) => record.profileId!);
    if (imported.length === 0) {
      continue;
    }
    const current = previousOrder.get(provider) ?? listProfilesForProvider(params.store, provider);
    const next = [...new Set([...current, ...imported])];
    if (JSON.stringify(params.store.order[provider]) !== JSON.stringify(next)) {
      params.store.order[provider] = next;
      changed = true;
    }
  }
  return { records, changed };
}

export async function cutoverProviderEnvironmentMigration(
  input: ProviderCredentialDiscoveryInput & {
    service: VaultService;
    context: VaultAuthorizationContext;
    agentDir?: string;
    generatedBy?: SecretsApplyPlan["generatedBy"];
  },
): Promise<VaultProfileCutoverResult> {
  const { candidates } = discoverProviderCredentialCandidates(input);
  const refs = new Map<string, VaultRef>();
  for (const candidate of candidates) {
    const item = (await findImportedCandidateItem(input.service, input.context, candidate))?.item;
    if (item) {
      refs.set(candidate.sourceId, { source: "vault", provider: "player-one", id: item.id });
    }
  }

  await validateImportedRefs({ service: input.service, candidates, refs });

  let applied: VaultProfileCutoverResult = { records: [], changed: false };
  const updated = await updateAuthProfileStoreWithLock({
    agentDir: input.agentDir,
    loadMode: "canonical-no-external-sync",
    updater: (store) => {
      applied = applyVaultProfilesToAuthStore({
        store,
        config: input.config,
        candidates,
        refs,
        cutoverMode: input.generatedBy === "automatic-vault-boot-v1" ? "legacy-bridge" : "secure",
      });
      return applied.changed;
    },
  });
  if (!updated) {
    return {
      changed: false,
      records: candidates.flatMap((candidate) =>
        candidate.providers.map((provider) => ({
          sourceId: candidate.sourceId,
          provider,
          status: "failed" as const,
        })),
      ),
    };
  }

  const targets = [
    ...buildIntegrationEnvironmentVaultTargets({
      config: input.config,
      candidates,
      refs,
    }),
    ...buildProviderWebVaultTargets({
      config: input.config,
      candidates,
      refs,
    }),
    ...buildProviderTtsVaultTargets({ config: input.config, candidates, refs }),
  ];
  const plan: SecretsApplyPlan = {
    version: 1,
    protocolVersion: 1,
    generatedAt: new Date().toISOString(),
    generatedBy: input.generatedBy ?? "manual",
    targets,
    options: {
      scrubEnv: true,
      scrubAuthProfilesForProviderTargets: false,
      scrubLegacyAuthJson: false,
    },
  };
  const appliedSecrets = await runSecretsApply({
    plan,
    env: input.env ?? process.env,
    write: true,
    expectedSourceConfig: input.config,
    environmentMigration: environmentMigrationEntries(candidates, refs),
  });
  return {
    ...applied,
    changed: applied.changed || appliedSecrets.changed,
    applied: appliedSecrets,
  };
}
