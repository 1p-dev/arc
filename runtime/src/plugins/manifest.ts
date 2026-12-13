import fs from "node:fs";
import type { ProviderRouterCapabilities } from "../agents/providers/router-provider.types.js";
import type { AgentUseProviderFacts } from "../canon/agent-use.js";
import { resolvePluginManifestPathIn } from "../canon/plugin-manifest-filename.js";
import { MANIFEST_KEY, readPackageManifestBlock } from "../compat/legacy-names.js";
import { matchBoundaryFileOpenFailure, openBoundaryFileSync } from "../infra/boundary-file-read.js";
import { isRecord } from "../utils.js";
import type {
  PluginConfigUiHint,
  PluginKind,
  ProviderAuthKind,
  ProviderConnectCardAuth,
  ProviderConnectCardMeta,
  ProviderHeaderChipMode,
  ProviderSignInCapabilities,
  ProviderUiMeta,
  ProviderUsageAuthMode,
  ProviderUsageMetadata,
} from "./types.js";

/**
 * The manifest filename is a canon fact (`canon/plugin-manifest-filename.ts`).
 * Re-exported here so the plugins domain keeps one import site for it.
 */
export { PLAYER_ONE_PLUGIN_MANIFEST_FILENAME, hasPluginManifestIn } from "../canon/plugin-manifest-filename.js";

export type PluginManifest = {
  id: string;
  configSchema: Record<string, unknown>;
  enabledByDefault?: boolean;
  kind?: PluginKind;
  channels?: string[];
  providers?: string[];
  /**
   * Canonical provider ids this operator extension attaches connection modes
   * and hooks onto via `api.registerProviderAttachment(...)`.
   */
  providerAttachments?: string[];
  /**
   * Canonical provider ids this operator extension replaces wholesale via
   * `api.registerProvider(provider, { replace: true })`.
   */
  providerReplaces?: string[];
  /**
   * Connection client ids this operator extension registers via
   * `api.registerConnectionClient(...)`.
   */
  connectionClients?: string[];
  /** Cheap provider-auth env lookup without booting plugin runtime. */
  providerAuthEnvVars?: Record<string, string[]>;
  /**
   * The plugin's provider catalog (or discovery) hook can contribute with no
   * credential and no `models.providers` entry, such as a local server probe.
   * The models.json build loads every other bundled provider plugin only when
   * one of its providers has a credential or config (#824).
   */
  providerCatalogWithoutAuth?: boolean;
  /**
   * The plugin registers a `messagesForward` hook on at least one of its
   * providers. Bundled provider plugins without this flag are skipped by
   * `resolveProviderMessagesForward` from manifests alone without loading JS;
   * `provider-manifest-parity.contract.test.ts` pins it to the registration.
   */
  providerMessagesForward?: boolean;
  /**
   * The plugin registers a `responsesForward` hook on at least one of its
   * providers. Bundled and operator plugins without this flag are skipped by
   * `resolveProviderResponsesForward` from manifests alone without loading JS;
   * `provider-manifest-parity.contract.test.ts` pins it to the registration.
   */
  providerResponsesForward?: boolean;
  /**
   * The plugin registers a `buildMissingAuthMessage` hook on at least one of
   * its providers (`T-1204`). Bundled and operator plugins without this flag
   * are skipped on missing-key errors without loading JS;
   * `provider-manifest-parity.contract.test.ts` pins it to the registration.
   */
  providerMissingAuthMessage?: boolean;
  /**
   * The plugin registers `validateConnectionWrite` or `validateCredential` on
   * at least one of its providers. Bundled and operator plugins without this
   * flag are skipped during connection checks without loading JS.
   */
  providerConnectChecks?: boolean;
  /**
   * Lightweight Add-Account connect card metadata read from manifests without
   * loading plugin JS, merged across base + `providerAttachments` in
   * `providers.available`.
   */
  connectCards?: ProviderConnectCardMeta[];
  /**
   * Lightweight UI presentation metadata (display name, logo, family id, header
   * chip mode) keyed by provider id (or a single object on single-provider
   * manifests), read from manifests without loading plugin JS.
   */
  uiMeta?: Record<string, ProviderUiMeta>;
  /**
   * The label of each provider the plugin registers, keyed by provider id, and
   * so the providers it registers. `providers.available` answers from the
   * manifests instead of loading every provider plugin (#824);
   * `provider-manifest-parity.contract.test.ts` pins it to the registration.
   */
  providerLabels?: Record<string, string>;
  /**
   * Cheap usage-meter metadata keyed by provider id so usage auth enumeration
   * and cooldown meter selection do not cold-load unconfigured plugins.
   */
  providerUsage?: Record<string, ProviderUsageMetadata>;
  /**
   * Cheap sign-in, device-flow, account-identity, OAuth-refresh, machine own-sign-in,
   * and CLI-projection capability metadata keyed by provider id so sign-in routing,
   * status backfill, and boot prewarming never cold-load unrelated bundled plugins.
   */
  providerSignIn?: Record<string, ProviderSignInCapabilities>;
  /**
   * Cheap "Let my agents use it" switch defaults and notes keyed by provider id
   * so `agentUseProviderFacts` answers from manifests without loading bundled plugins.
   */
  providerAgentUse?: Record<string, AgentUseProviderFacts>;
  /**
   * How each provider's accounts come to be, keyed by provider id. `managed: true` says only the provider's own
   * service writes its accounts (Player One Trial's come from the plan check alone): every hand-made write naming it
   * is refused (`isManagedAccountsProvider`, plugins/providers.ts), whatever surface it comes through.
   */
  providerAccounts?: Record<string, ProviderAccountsFacts>;
  /**
   * Cheap router-provider capability flags keyed by provider id (`wireBaseUrls`,
   * `enrichDiscoveredModels`, `probeRouterCapabilities`, `describeUpstreams`, `perKeyModels`) so core skips bundled
   * plugins without router hooks from manifests alone without cold-loading JS.
   */
  providerRouter?: Record<string, ProviderRouterCapabilities>;
  /**
   * Cheap onboarding/auth-choice metadata used by config validation, CLI help,
   * and non-runtime auth-choice routing before provider runtime loads.
   */
  providerAuthChoices?: PluginManifestProviderAuthChoice[];
  skills?: string[];
  name?: string;
  description?: string;
  version?: string;
  uiHints?: Record<string, PluginConfigUiHint>;
};

export type PluginManifestProviderAuthChoice = {
  /** Provider id owned by this manifest entry. */
  provider: string;
  /** Provider auth method id that this choice should dispatch to. */
  method: string;
  /** The auth method's kind, as the plugin registers it (read without loading the plugin). */
  kind?: ProviderAuthKind;
  /** Stable auth-choice id used by onboarding and other CLI auth flows. */
  choiceId: string;
  /** Optional user-facing choice label/hint for grouped onboarding UI. */
  choiceLabel?: string;
  choiceHint?: string;
  /** Optional grouping metadata for auth-choice pickers. */
  groupId?: string;
  groupLabel?: string;
  groupHint?: string;
  /** Optional CLI flag metadata for one-flag auth flows such as API keys. */
  optionKey?: string;
  cliFlag?: string;
  cliOption?: string;
  cliDescription?: string;
  /**
   * Interactive onboarding surfaces where this auth choice should appear.
   * Defaults to `["text-inference"]` when omitted.
   */
  onboardingScopes?: PluginManifestOnboardingScope[];
};

export type PluginManifestOnboardingScope = "text-inference" | "image-generation";

export type PluginManifestLoadResult =
  | { ok: true; manifest: PluginManifest; manifestPath: string }
  | { ok: false; error: string; manifestPath: string };

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter(Boolean);
}

function normalizeStringListRecord(value: unknown): Record<string, string[]> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const normalized: Record<string, string[]> = {};
  for (const [key, rawValues] of Object.entries(value)) {
    const providerId = typeof key === "string" ? key.trim() : "";
    if (!providerId) {
      continue;
    }
    const values = normalizeStringList(rawValues);
    if (values.length === 0) {
      continue;
    }
    normalized[providerId] = values;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

const PROVIDER_AUTH_KINDS: ReadonlySet<string> = new Set<ProviderAuthKind>([
  "oauth",
  "api_key",
  "token",
  "device_code",
  "custom",
]);

function isProviderAuthKind(value: string): value is ProviderAuthKind {
  return PROVIDER_AUTH_KINDS.has(value);
}

function normalizeStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const normalized: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    const trimmedKey = key.trim();
    const trimmedValue = typeof entry === "string" ? entry.trim() : "";
    if (trimmedKey && trimmedValue) {
      normalized[trimmedKey] = trimmedValue;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

const PROVIDER_USAGE_AUTH_MODES: ReadonlySet<string> = new Set<ProviderUsageAuthMode>([
  "oauth-accounts",
  "api-key",
  "router-management",
]);

function isProviderUsageAuthMode(value: string): value is ProviderUsageAuthMode {
  return PROVIDER_USAGE_AUTH_MODES.has(value);
}

function normalizeProviderUsage(value: unknown): Record<string, ProviderUsageMetadata> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const normalized: Record<string, ProviderUsageMetadata> = {};
  for (const [key, entry] of Object.entries(value)) {
    const providerId = key.trim();
    if (!providerId || !isRecord(entry)) {
      continue;
    }
    const authMode =
      typeof entry.authMode === "string" && isProviderUsageAuthMode(entry.authMode) ? entry.authMode : null;
    if (!authMode) {
      continue;
    }
    const usageKind = entry.usageKind === "cpa-key-billing" ? entry.usageKind : undefined;
    normalized[providerId] = {
      authMode,
      ...(entry.cooldownMeter === false ? { cooldownMeter: false } : {}),
      ...(entry.signInOnlyMeter === true ? { signInOnlyMeter: true } : {}),
      ...(usageKind ? { usageKind } : {}),
    };
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeProviderSignIn(value: unknown): Record<string, ProviderSignInCapabilities> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const normalized: Record<string, ProviderSignInCapabilities> = {};
  for (const [key, entry] of Object.entries(value)) {
    const providerId = key.trim();
    if (!providerId || !isRecord(entry)) {
      continue;
    }
    const harnessSignIn = typeof entry.harnessSignIn === "string" ? entry.harnessSignIn.trim() : "";
    const cliProjection = normalizeStringList(entry.cliProjection);
    const caps: ProviderSignInCapabilities = {
      ...(entry.webOAuth === true ? { webOAuth: true } : {}),
      ...(entry.deviceSignIn === true ? { deviceSignIn: true } : {}),
      ...(entry.accountIdentity === true ? { accountIdentity: true } : {}),
      ...(entry.refreshOAuth === true ? { refreshOAuth: true } : {}),
      ...(harnessSignIn ? { harnessSignIn } : {}),
      ...(cliProjection.length > 0 ? { cliProjection } : {}),
    };
    if (Object.keys(caps).length > 0) {
      normalized[providerId] = caps;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** What a manifest says about how a provider's accounts come to be. */
export type ProviderAccountsFacts = { managed?: true };

function normalizeProviderAccounts(value: unknown): Record<string, ProviderAccountsFacts> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const normalized: Record<string, ProviderAccountsFacts> = {};
  for (const [key, entry] of Object.entries(value)) {
    const providerId = key.trim();
    if (providerId && isRecord(entry) && entry.managed === true) {
      normalized[providerId] = { managed: true };
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeProviderAgentUse(value: unknown): Record<string, AgentUseProviderFacts> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const normalized: Record<string, AgentUseProviderFacts> = {};
  for (const [key, entry] of Object.entries(value)) {
    const providerId = key.trim();
    if (!providerId || !isRecord(entry)) {
      continue;
    }
    const byDefault = entry.default === "on" || entry.default === "off" ? entry.default : undefined;
    const note = typeof entry.note === "string" && entry.note.trim() ? entry.note.trim() : undefined;
    let noteLinks: AgentUseProviderFacts["noteLinks"];
    if (isRecord(entry.noteLinks)) {
      const label = typeof entry.noteLinks.label === "string" ? entry.noteLinks.label.trim() : "";
      const urls = normalizeStringList(entry.noteLinks.urls);
      if (label && urls.length > 0) {
        noteLinks = { label, urls };
      }
    }
    if (!byDefault && !note) {
      continue;
    }
    normalized[providerId] = {
      ...(byDefault ? { default: byDefault } : {}),
      ...(note ? { note } : {}),
      ...(note && noteLinks ? { noteLinks } : {}),
    };
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function normalizeProviderRouter(value: unknown): Record<string, ProviderRouterCapabilities> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const normalized: Record<string, ProviderRouterCapabilities> = {};
  for (const [key, entry] of Object.entries(value)) {
    const providerId = key.trim();
    if (!providerId || !isRecord(entry)) {
      continue;
    }
    const caps: ProviderRouterCapabilities = {
      ...(entry.wireBaseUrls === true ? { wireBaseUrls: true } : {}),
      ...(entry.enrichDiscoveredModels === true ? { enrichDiscoveredModels: true } : {}),
      ...(entry.probeRouterCapabilities === true ? { probeRouterCapabilities: true } : {}),
      ...(entry.describeUpstreams === true ? { describeUpstreams: true } : {}),
      ...(entry.perKeyModels === true ? { perKeyModels: true } : {}),
    };
    if (Object.keys(caps).length > 0) {
      normalized[providerId] = caps;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeProviderAuthChoices(value: unknown): PluginManifestProviderAuthChoice[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const normalized: PluginManifestProviderAuthChoice[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      continue;
    }
    const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
    const method = typeof entry.method === "string" ? entry.method.trim() : "";
    const kind = typeof entry.kind === "string" && isProviderAuthKind(entry.kind) ? entry.kind : undefined;
    const choiceId = typeof entry.choiceId === "string" ? entry.choiceId.trim() : "";
    if (!provider || !method || !choiceId) {
      continue;
    }
    const choiceLabel = typeof entry.choiceLabel === "string" ? entry.choiceLabel.trim() : "";
    const choiceHint = typeof entry.choiceHint === "string" ? entry.choiceHint.trim() : "";
    const groupId = typeof entry.groupId === "string" ? entry.groupId.trim() : "";
    const groupLabel = typeof entry.groupLabel === "string" ? entry.groupLabel.trim() : "";
    const groupHint = typeof entry.groupHint === "string" ? entry.groupHint.trim() : "";
    const optionKey = typeof entry.optionKey === "string" ? entry.optionKey.trim() : "";
    const cliFlag = typeof entry.cliFlag === "string" ? entry.cliFlag.trim() : "";
    const cliOption = typeof entry.cliOption === "string" ? entry.cliOption.trim() : "";
    const cliDescription = typeof entry.cliDescription === "string" ? entry.cliDescription.trim() : "";
    const onboardingScopes = normalizeStringList(entry.onboardingScopes).filter(
      (scope): scope is PluginManifestOnboardingScope => scope === "text-inference" || scope === "image-generation",
    );
    normalized.push({
      provider,
      method,
      ...(kind ? { kind } : {}),
      choiceId,
      ...(choiceLabel ? { choiceLabel } : {}),
      ...(choiceHint ? { choiceHint } : {}),
      ...(groupId ? { groupId } : {}),
      ...(groupLabel ? { groupLabel } : {}),
      ...(groupHint ? { groupHint } : {}),
      ...(optionKey ? { optionKey } : {}),
      ...(cliFlag ? { cliFlag } : {}),
      ...(cliOption ? { cliOption } : {}),
      ...(cliDescription ? { cliDescription } : {}),
      ...(onboardingScopes.length > 0 ? { onboardingScopes } : {}),
    });
  }
  return normalized.length > 0 ? normalized : undefined;
}

const PROVIDER_CONNECT_CARD_AUTH_VALUES = new Set<ProviderConnectCardAuth>([
  "api_key",
  "oauth",
  "device_code",
  "token",
  "keyless",
  "assistant_setup",
]);

const PROVIDER_HEADER_CHIP_MODES = new Set<ProviderHeaderChipMode>(["usage", "token-count", "sign-in", "none"]);

function isProviderConnectCardAuth(value: string): value is ProviderConnectCardAuth {
  return PROVIDER_CONNECT_CARD_AUTH_VALUES.has(value as ProviderConnectCardAuth);
}

function isProviderHeaderChipMode(value: string): value is ProviderHeaderChipMode {
  return PROVIDER_HEADER_CHIP_MODES.has(value as ProviderHeaderChipMode);
}

function normalizeHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function normalizeConnectCardEntry(entry: unknown, fallbackProvider?: string): ProviderConnectCardMeta | undefined {
  if (!isRecord(entry)) {
    return undefined;
  }
  const cardId = typeof entry.cardId === "string" ? entry.cardId.trim() : "";
  const title = typeof entry.title === "string" ? entry.title.trim() : "";
  const rawAuth = typeof entry.auth === "string" ? entry.auth.trim() : "";
  if (!cardId || !title || !isProviderConnectCardAuth(rawAuth)) {
    return undefined;
  }
  const provider = (typeof entry.provider === "string" ? entry.provider.trim() : "") || fallbackProvider || "";
  const subtitle = typeof entry.subtitle === "string" ? entry.subtitle.trim() : "";
  const oauthProviderLabel = typeof entry.oauthProviderLabel === "string" ? entry.oauthProviderLabel.trim() : "";
  const deviceVerifyUrl = normalizeHttpsUrl(entry.deviceVerifyUrl);
  const docsUrl = normalizeHttpsUrl(entry.docsUrl);
  const termsUrl = normalizeHttpsUrl(entry.termsUrl);
  const hiddenFromAdd = entry.hiddenFromAdd === true;
  const coveredByPlatformTerms = entry.coveredByPlatformTerms === true;
  const quickAdd = entry.quickAdd === true;
  const quickAddOrder =
    typeof entry.quickAddOrder === "number" && Number.isFinite(entry.quickAddOrder) ? entry.quickAddOrder : undefined;

  return {
    cardId,
    ...(provider ? { provider } : {}),
    title,
    ...(subtitle ? { subtitle } : {}),
    auth: rawAuth,
    ...(quickAdd ? { quickAdd } : {}),
    ...(quickAddOrder !== undefined ? { quickAddOrder } : {}),
    ...(oauthProviderLabel ? { oauthProviderLabel } : {}),
    ...(deviceVerifyUrl ? { deviceVerifyUrl } : {}),
    ...(docsUrl ? { docsUrl } : {}),
    ...(termsUrl ? { termsUrl } : {}),
    ...(hiddenFromAdd ? { hiddenFromAdd } : {}),
    ...(coveredByPlatformTerms ? { coveredByPlatformTerms } : {}),
  };
}

function normalizeConnectCards(value: unknown, defaultProvider?: string): ProviderConnectCardMeta[] | undefined {
  if (Array.isArray(value)) {
    const normalized: ProviderConnectCardMeta[] = [];
    for (const entry of value) {
      const card = normalizeConnectCardEntry(entry, defaultProvider);
      if (card) {
        normalized.push(card);
      }
    }
    return normalized.length > 0 ? normalized : undefined;
  }
  if (isRecord(value)) {
    const normalized: ProviderConnectCardMeta[] = [];
    for (const [providerId, entries] of Object.entries(value)) {
      const trimmedProvider = providerId.trim();
      if (!trimmedProvider || !Array.isArray(entries)) {
        continue;
      }
      for (const entry of entries) {
        const card = normalizeConnectCardEntry(entry, trimmedProvider);
        if (card) {
          normalized.push(card);
        }
      }
    }
    return normalized.length > 0 ? normalized : undefined;
  }
  return undefined;
}

function normalizeSingleUiMeta(value: unknown): ProviderUiMeta | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const displayName = typeof value.displayName === "string" ? value.displayName.trim() : "";
  const logo = typeof value.logo === "string" ? value.logo.trim() : "";
  const familyId = typeof value.familyId === "string" ? value.familyId.trim() : "";
  const rawMode = typeof value.headerChipMode === "string" ? value.headerChipMode.trim() : "";
  const headerChipMode = isProviderHeaderChipMode(rawMode) ? rawMode : undefined;
  const meta: ProviderUiMeta = {
    ...(displayName ? { displayName } : {}),
    ...(logo ? { logo } : {}),
    ...(familyId ? { familyId } : {}),
    ...(headerChipMode ? { headerChipMode } : {}),
  };
  return Object.keys(meta).length > 0 ? meta : undefined;
}

const SINGLE_UI_META_KEYS = new Set(["displayName", "logo", "familyId", "headerChipMode"]);

function normalizeUiMeta(value: unknown, defaultProvider?: string): Record<string, ProviderUiMeta> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    return undefined;
  }
  const looksLikeSingleMeta = entries.every(([key, entryVal]) => SINGLE_UI_META_KEYS.has(key) && !isRecord(entryVal));
  if (looksLikeSingleMeta) {
    if (!defaultProvider) {
      return undefined;
    }
    const single = normalizeSingleUiMeta(value);
    return single ? { [defaultProvider]: single } : undefined;
  }
  const normalized: Record<string, ProviderUiMeta> = {};
  for (const [key, entry] of entries) {
    const providerId = key.trim();
    if (!providerId) {
      continue;
    }
    const meta = normalizeSingleUiMeta(entry);
    if (meta) {
      normalized[providerId] = meta;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function resolvePluginManifestPath(rootDir: string): string {
  return resolvePluginManifestPathIn(rootDir);
}

export function loadPluginManifest(rootDir: string, rejectHardlinks = true): PluginManifestLoadResult {
  const manifestPath = resolvePluginManifestPath(rootDir);
  const opened = openBoundaryFileSync({
    absolutePath: manifestPath,
    rootPath: rootDir,
    boundaryLabel: "plugin root",
    rejectHardlinks,
  });
  if (!opened.ok) {
    return matchBoundaryFileOpenFailure(opened, {
      path: () => ({
        ok: false,
        error: `plugin manifest not found: ${manifestPath}`,
        manifestPath,
      }),
      fallback: (failure) => ({
        ok: false,
        error: `unsafe plugin manifest path: ${manifestPath} (${failure.reason})`,
        manifestPath,
      }),
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(opened.fd, "utf-8")) as unknown;
  } catch (err) {
    return {
      ok: false,
      error: `failed to parse plugin manifest: ${String(err)}`,
      manifestPath,
    };
  } finally {
    fs.closeSync(opened.fd);
  }
  if (!isRecord(raw)) {
    return { ok: false, error: "plugin manifest must be an object", manifestPath };
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) {
    return { ok: false, error: "plugin manifest requires id", manifestPath };
  }
  const configSchema = isRecord(raw.configSchema) ? raw.configSchema : null;
  if (!configSchema) {
    return { ok: false, error: "plugin manifest requires configSchema", manifestPath };
  }

  const kind = typeof raw.kind === "string" ? (raw.kind as PluginKind) : undefined;
  const enabledByDefault = raw.enabledByDefault === true;
  const name = typeof raw.name === "string" ? raw.name.trim() : undefined;
  const description = typeof raw.description === "string" ? raw.description.trim() : undefined;
  const version = typeof raw.version === "string" ? raw.version.trim() : undefined;
  const channels = normalizeStringList(raw.channels);
  const providers = normalizeStringList(raw.providers);
  const providerAttachments = normalizeStringList(raw.providerAttachments);
  const providerReplaces = normalizeStringList(raw.providerReplaces);
  const connectionClients = normalizeStringList(raw.connectionClients);
  const providerAuthEnvVars = normalizeStringListRecord(raw.providerAuthEnvVars);
  const providerCatalogWithoutAuth = raw.providerCatalogWithoutAuth === true;
  const providerMessagesForward = raw.providerMessagesForward === true;
  const providerResponsesForward = raw.providerResponsesForward === true;
  const providerMissingAuthMessage = raw.providerMissingAuthMessage === true;
  const providerConnectChecks = raw.providerConnectChecks === true;
  const providerLabels = normalizeStringRecord(raw.providerLabels);
  const providerUsage = normalizeProviderUsage(raw.providerUsage);
  const providerSignIn = normalizeProviderSignIn(raw.providerSignIn);
  const providerAgentUse = normalizeProviderAgentUse(raw.providerAgentUse);
  const providerAccounts = normalizeProviderAccounts(raw.providerAccounts);
  const providerRouter = normalizeProviderRouter(raw.providerRouter);
  const providerAuthChoices = normalizeProviderAuthChoices(raw.providerAuthChoices);
  const singleTargetProvider =
    providers.length === 1
      ? providers[0]
      : providers.length === 0 && providerAttachments.length === 1
        ? providerAttachments[0]
        : undefined;
  const connectCards = normalizeConnectCards(raw.connectCards, singleTargetProvider);
  const uiMeta = normalizeUiMeta(raw.uiMeta, singleTargetProvider);
  const skills = normalizeStringList(raw.skills);

  let uiHints: Record<string, PluginConfigUiHint> | undefined;
  if (isRecord(raw.uiHints)) {
    uiHints = raw.uiHints as Record<string, PluginConfigUiHint>;
  }

  return {
    ok: true,
    manifest: {
      id,
      configSchema,
      ...(enabledByDefault ? { enabledByDefault } : {}),
      kind,
      channels,
      providers,
      ...(providerAttachments.length > 0 ? { providerAttachments } : {}),
      ...(providerReplaces.length > 0 ? { providerReplaces } : {}),
      ...(connectionClients.length > 0 ? { connectionClients } : {}),
      providerAuthEnvVars,
      ...(providerCatalogWithoutAuth ? { providerCatalogWithoutAuth } : {}),
      ...(providerMessagesForward ? { providerMessagesForward } : {}),
      ...(providerResponsesForward ? { providerResponsesForward } : {}),
      ...(providerMissingAuthMessage ? { providerMissingAuthMessage } : {}),
      ...(providerConnectChecks ? { providerConnectChecks } : {}),
      ...(providerLabels ? { providerLabels } : {}),
      ...(providerUsage ? { providerUsage } : {}),
      ...(providerSignIn ? { providerSignIn } : {}),
      ...(providerAgentUse ? { providerAgentUse } : {}),
      ...(providerAccounts ? { providerAccounts } : {}),
      ...(providerRouter ? { providerRouter } : {}),
      providerAuthChoices,
      ...(connectCards ? { connectCards } : {}),
      ...(uiMeta ? { uiMeta } : {}),
      skills,
      name,
      description,
      version,
      uiHints,
    },
    manifestPath,
  };
}

// package.json "player-one" metadata (used for setup/catalog)
export type PluginPackageChannel = {
  id?: string;
  label?: string;
  selectionLabel?: string;
  detailLabel?: string;
  docsPath?: string;
  docsLabel?: string;
  blurb?: string;
  order?: number;
  aliases?: string[];
  preferOver?: string[];
  systemImage?: string;
  selectionDocsPrefix?: string;
  selectionDocsOmitLabel?: boolean;
  selectionExtras?: string[];
  showConfigured?: boolean;
  quickstartAllowFrom?: boolean;
  forceAccountBinding?: boolean;
  preferSessionLookupForAnnounceTarget?: boolean;
};

export type PluginPackageInstall = {
  npmSpec?: string;
  localPath?: string;
  defaultChoice?: "npm" | "local";
  minHostVersion?: string;
};

export type PlayerOnePackageStartup = {
  /**
   * Opt-in for channel plugins whose `setupEntry` fully covers the runtime
   * startup surface needed before the server starts listening.
   */
  deferConfiguredChannelFullLoadUntilAfterListen?: boolean;
  /**
   * Opt-in for a bundled channel plugin whose channel id is not one of the
   * built-in chat channels, so it has no static setup catalogue entry: the
   * runtime registers it at startup whenever it is enabled, before any account
   * exists, so its catalogue metadata and config hot-reload rule are present.
   */
  registerChannelBeforeConfigured?: boolean;
};

export type PlayerOnePackageManifest = {
  extensions?: string[];
  setupEntry?: string;
  channel?: PluginPackageChannel;
  install?: PluginPackageInstall;
  startup?: PlayerOnePackageStartup;
};

export const DEFAULT_PLUGIN_ENTRY_CANDIDATES = ["index.ts", "index.js", "index.mjs", "index.cjs"] as const;

export type PackageExtensionResolution =
  | { status: "ok"; entries: string[] }
  | { status: "missing"; entries: [] }
  | { status: "empty"; entries: [] };

export type ManifestKey = typeof MANIFEST_KEY;

export type PackageManifest = {
  name?: string;
  version?: string;
  description?: string;
} & Partial<Record<ManifestKey, PlayerOnePackageManifest>>;

export function getPackageManifestMetadata(
  manifest: PackageManifest | undefined,
): PlayerOnePackageManifest | undefined {
  return readPackageManifestBlock<PlayerOnePackageManifest>(manifest);
}

export function resolvePackageExtensionEntries(manifest: PackageManifest | undefined): PackageExtensionResolution {
  const raw = getPackageManifestMetadata(manifest)?.extensions;
  if (!Array.isArray(raw)) {
    return { status: "missing", entries: [] };
  }
  const entries = raw.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter(Boolean);
  if (entries.length === 0) {
    return { status: "empty", entries: [] };
  }
  return { status: "ok", entries };
}
