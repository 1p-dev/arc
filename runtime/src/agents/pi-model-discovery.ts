import fs from "node:fs";
import path from "node:path";
import type { Api, Credential, CredentialInfo, CredentialStore, Provider } from "@earendil-works/pi-ai";
import { ModelRegistry } from "@earendil-works/pi-coding-agent/core/model-registry";
import { ModelRuntime } from "@earendil-works/pi-coding-agent/core/model-runtime";
import {
  curatedCanonicalContextWindowMatch,
  curatedProviderApi,
  curatedRowIdForSpelling,
  curatedRowsForProvider,
  isCuratedProvider,
  type CuratedModel,
} from "../catalog/curated-models.js";
import {
  isHandWiredCuratedProvider,
  registerCuratedProviders,
  type CuratedRegistryProvider,
} from "../catalog/register-curated-providers.js";
import type { ModelApi, ModelDefinitionConfig } from "../config/types.models.js";
import {
  describeProviderRouterUpstreams,
  enrichProviderDiscoveredModels,
  resolveProviderWireBaseUrls,
} from "../plugins/provider-runtime.js";
import { ensureAuthProfileStore } from "./auth-profiles.js";
import { getApiProvider } from "./pi-api-registry.js";
import { resolvePiCredentialMapFromStore, type PiCredentialMap } from "./pi-auth-credentials.js";
import { loadPiNativeRuntimeProviders, loadPiRadiusProviderFactory } from "./pi-native-providers.js";
import { normalizeProviderIdForAuth } from "./provider-id.js";
import {
  getDiscoveredClaudeListedNames,
  getDiscoveredModels,
  getDiscoveredRawModels,
  maybeRefreshProviderDiscovery,
} from "./providers/discovery-cache.js";
import { isGitHubCopilotProvider } from "./providers/github-copilot-api.js";
import { copilotServedModels } from "./providers/github-copilot-models.js";
import { isCuratedKnownProvider, KNOWN_PROVIDERS } from "./providers/known-providers.js";
import { stripEffortFromModelName } from "./providers/effort-variant-folding.js";
import { getCachedRouterCapabilities } from "./providers/router-capabilities.js";
import {
  clearDiscoveredModelMetadata,
  retainDiscoveredModelMetadataFor,
  setDiscoveredModelMetadata,
} from "./providers/router-feature-carry.js";
import { getRouterManagementView } from "./providers/router-management-view.js";
import { splitCanonicalRef } from "./providers/router-model-map.js";
import {
  buildRouterEffortDefinitions,
  buildRouterModelNames,
  checkRouterListedNames,
  uniqueRouterRowNames,
} from "./providers/router-model-names.js";
import {
  filterSameOriginWireBaseUrls,
  getOwnWireBaseUrl,
  isSupportedModelApi,
  resolveSameOriginUrl,
} from "./providers/router-origin-guard.js";
import type { DiscoveredRouterModelRaw, EnrichedRouterModel } from "./providers/router-provider.types.js";
import {
  clearRouterUpstreams,
  makerCompanyOfCanonicalRef,
  makerCompanyOfOwnedBy,
  sanitizeRouterUpstreams,
  setRouterUpstreams,
  upstreamIdsForModel,
  upstreamTagForModel,
} from "./providers/router-upstreams.js";
import { isCredentialKey } from "./providers/schema.js";
import { readProviders } from "./providers/store.js";
import { registerVirtualAccountProviders } from "./providers/virtual-account-models.js";
import { registerTestHarnessProvider } from "./test-harness/registry.js";

export { ModelRegistry };

/**
 * In-memory pi-ai CredentialStore seeded from auth-profiles. Replaces the old
 * AuthStorage in-memory shim: pi 0.8x takes a caller-supplied CredentialStore
 * via ModelRuntime.create, so the version-probing adapter is gone. Dispatch
 * auth still resolves per request through auth-profiles; this store exists so
 * pi's availability/auth-status surfaces see the same credentials, and so the
 * runtime API key override keeps its old synchronous write path.
 */
export class AuthProfilesCredentialStore implements CredentialStore {
  private readonly credentials = new Map<string, Credential>();
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(initial: PiCredentialMap) {
    for (const [provider, credential] of Object.entries(initial)) {
      this.credentials.set(provider, credential as Credential);
    }
  }

  /** Serialize modify()/delete() per provider so refreshes cannot interleave. */
  private enqueue<T>(providerId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(providerId) ?? Promise.resolve();
    const next = prev.then(task, task);
    this.chains.set(
      providerId,
      next.catch(() => undefined),
    );
    return next;
  }

  read(providerId: string): Promise<Credential | undefined> {
    return Promise.resolve(this.credentials.get(providerId));
  }

  list(): Promise<readonly CredentialInfo[]> {
    return Promise.resolve(
      [...this.credentials.entries()].map(([providerId, credential]) => ({
        providerId,
        type: credential.type,
      })),
    );
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    return this.enqueue(providerId, async () => {
      const next = await fn(this.credentials.get(providerId));
      if (next === undefined) {
        this.credentials.delete(providerId);
      } else {
        this.credentials.set(providerId, next);
      }
      return next;
    });
  }

  delete(providerId: string): Promise<void> {
    return this.enqueue(providerId, async () => {
      this.credentials.delete(providerId);
    });
  }

  /**
   * Synchronous runtime override, preserved from the old AuthStorage shim:
   * run/compact resolve the per-request key from auth-profiles and inject it
   * here so pi request preparation sees it immediately.
   */
  setRuntimeApiKey(provider: string, apiKey: string): void {
    this.credentials.set(provider, { type: "api_key", key: apiKey });
  }
}

/**
 * Registry facade handed to callers. pi 0.8x's ModelRegistry wraps a
 * ModelRuntime; createAgentSession wants the runtime itself, so carry it
 * (and the seeded credential store) alongside the synchronous facade.
 */
export class DiscoveredModelRegistry extends ModelRegistry {
  constructor(
    readonly modelRuntime: ModelRuntime,
    readonly profileCredentials: AuthProfilesCredentialStore, // secret-scan-ok: type annotation only
  ) {
    super(modelRuntime);
  }
}

export type DiscoverModelsOptions = {
  deferInitialRefresh?: boolean;
  /** Override API lookup for callers that need an immutable transport surface. */
  apiProviderResolver?: (api: Api) => Pick<Provider, "stream" | "streamSimple"> | undefined;
  /** Disable extension/custom-provider background refresh at hard trust boundaries. */
  refreshProviderDiscovery?: boolean;
};

const DEFER_MODEL_RUNTIME_BOOTSTRAP_ENV = "PLAYER_ONE_PI_DEFER_MODEL_RUNTIME_BOOTSTRAP";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scrubLegacyStaticAuthJsonEntries(pathname: string): void {
  if (process.env.PLAYER_ONE_AUTH_STORE_READONLY === "1") {
    return;
  }
  if (!fs.existsSync(pathname)) {
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(pathname, "utf8")) as unknown;
  } catch {
    return;
  }
  if (!isRecord(parsed)) {
    return;
  }

  let changed = false;
  for (const [provider, value] of Object.entries(parsed)) {
    if (!isRecord(value)) {
      continue;
    }
    if (value.type !== "api_key") {
      continue;
    }
    delete parsed[provider];
    changed = true;
  }

  if (!changed) {
    return;
  }

  if (Object.keys(parsed).length === 0) {
    fs.rmSync(pathname, { force: true });
    return;
  }

  fs.writeFileSync(pathname, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  fs.chmodSync(pathname, 0o600);
}

function resolvePiCredentials(agentDir: string): PiCredentialMap {
  const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
  return resolvePiCredentialMapFromStore(store);
}

// The generic gate, for every curated provider not wired by hand in
// register-curated-providers.ts. A provider registers when it has all three:
// a catalogue file (isCuratedProvider), a KNOWN_PROVIDERS entry marked
// curated (which gives its connection), and a connection: an auth profile for
// its id. A key in the environment is never one (operator, 2026-11-12; plan
// one-provider-connection, phase 7): the Accounts page imports it with one
// click, which makes it a connection. A provider joins by getting those three
// things; nothing here names it.
function resolveGenericCuratedProviders(
  stored: PiCredentialMap,
  servedModelsOf: (provider: string) => ReadonlySet<string> | undefined = () => undefined,
): CuratedRegistryProvider[] {
  const providers: CuratedRegistryProvider[] = [];
  for (const known of Object.values(KNOWN_PROVIDERS)) {
    if (!known.curated || isHandWiredCuratedProvider(known.id) || !isCuratedProvider(known.id)) {
      continue;
    }
    // Ids compare through the auth-id normaliser, so a plan variant and its
    // base provider share one credential (a key stored as `<base>:default`
    // lights up the plan's rows, and the other way round).
    const authId = normalizeProviderIdForAuth(known.id);
    const hasProfile = Object.keys(stored).some((id) => normalizeProviderIdForAuth(id) === authId);
    // An entry that names no API leaves it to the catalogue (#867).
    const api = known.api ?? curatedProviderApi(known.id);
    if (hasProfile && api) {
      const servedModelIds = servedModelsOf(known.id);
      providers.push({
        id: known.id,
        baseUrl: known.baseUrl,
        api,
        ...(known.baseUrlByApi ? { baseUrlByApi: known.baseUrlByApi } : {}),
        ...(servedModelIds ? { servedModelIds } : {}),
      });
    }
  }
  return providers;
}

// Decide which auth-gated curated providers to register (google, xai, zai,
// moonshot, kimi, cloud-ollama and the generic gate). They are registered only
// when the provider is connected (an auth profile), so resolution is
// behaviour-neutral on instances that never connected them (matching the boot
// injector): with no connection, their model ids fall through to the dynamic
// path. A key in the environment, an inline config key or the retired
// cloud-ollama key file never counts (plan one-provider-connection, phase 7).
// The store read is mtime-cached, so cheap on the per-run dispatch path.
// Fail-open: any error => fixed providers only.
/** Exported for tests: the registration gate's source order is the contract. */
export function resolveCuratedProviderGates(agentDir: string): {
  registerGoogle: boolean;
  registerXai: boolean;
  registerZai: boolean;
  registerMoonshot: boolean;
  registerKimi: boolean;
  cloudOllamaApiKey?: string;
  gatedProviders: CuratedRegistryProvider[];
} {
  try {
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    const credentials = resolvePiCredentialMapFromStore(store); // secret-scan-ok: a typed runtime value, not a literal
    // The models an account is served, where its provider says so per account (GitHub Copilot's plan).
    const servedModelsOf = (provider: string) =>
      isGitHubCopilotProvider(provider) ? copilotServedModels(store) : undefined;
    const cloudOllamaCredential = credentials["cloud-ollama"]; // secret-scan-ok: credential object read, not a literal secret
    const cloudOllamaKey = cloudOllamaCredential?.type === "api_key" ? cloudOllamaCredential.key.trim() : "";
    return {
      registerGoogle: Boolean(credentials.google),
      // xai: the xai:default profile (an OAuth subscription or an API key).
      registerXai: Boolean(credentials.xai),
      // zai (Global / CN / Coding-Plan share the zai:default profile; the "z-ai" alias is also accepted).
      registerZai: Boolean(credentials.zai || credentials["z-ai"]),
      // moonshot (open platform, .ai + .cn endpoints share the moonshot:default profile).
      registerMoonshot: Boolean(credentials.moonshot),
      // kimi (Kimi Code subscription; the kimi-code / kimi-coding aliases are also accepted).
      registerKimi: Boolean(credentials.kimi || credentials["kimi-code"] || credentials["kimi-coding"]),
      ...(cloudOllamaKey ? { cloudOllamaApiKey: cloudOllamaKey } : {}), // secret-scan-ok: the connection's own key
      gatedProviders: resolveGenericCuratedProviders(credentials, servedModelsOf),
    };
  } catch {
    // fail-open: register the fixed providers only
  }
  return {
    registerGoogle: false,
    registerXai: false,
    registerZai: false,
    registerMoonshot: false,
    registerKimi: false,
    gatedProviders: [],
  };
}

// Compatibility helpers for pi-coding-agent 0.50+ (discover* helpers removed).
// The name predates pi 0.8x: what is "discovered" is the auth-profiles
// credential snapshot, returned as a pi-ai CredentialStore.
export function discoverAuthStorage(agentDir: string): AuthProfilesCredentialStore {
  const credentials = resolvePiCredentials(agentDir);
  const authPath = path.join(agentDir, "auth.json");
  scrubLegacyStaticAuthJsonEntries(authPath);
  return new AuthProfilesCredentialStore(credentials);
}

// Inert per-provider key for discovered custom-URL providers (model-system v2
// step 6). Like the curated registration, real dispatch auth flows through
// auth-profiles; this only satisfies validateProviderConfig (which requires a
// key for a non-empty models[]). authHeader is never set, so it is not sent.
const DISCOVERED_REGISTRATION_API_KEY = "player-one-discovered-registration"; // pragma: allowlist secret

type DiscoveredProviderConfigInput = Parameters<ModelRegistry["registerProvider"]>[1];

/**
 * Register custom-URL providers' DISCOVERED models into the per-run registry from
 * the stale-while-revalidate cache (model-system v2 step 6). A discovery=true
 * provider's models live in the discovery cache, not in the config -- this is
 * how they resolve via registry.find(). Sync (reads the
 * cache + store, no network); a background refresh is kicked separately. Fail-open.
 */
const DISCOVERED_FALLBACK_CONTEXT_WINDOW = 128_000;
const DISCOVERED_FALLBACK_OUTPUT_LIMIT = 8_192;
const ZERO_DISCOVERED_COST: ModelDefinitionConfig["cost"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

const FORBIDDEN_ENRICHED_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "cookie",
  "set-cookie",
  "origin",
  "referer",
  "x-forwarded-host",
  "x-forwarded-for",
  "forwarded",
]);

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function normalizeDiscoveredCost(cost: unknown): ModelDefinitionConfig["cost"] | undefined {
  if (!cost || typeof cost !== "object") {
    return undefined;
  }
  const c = cost as Record<string, unknown>;
  const values = [c.input, c.output, c.cacheRead, c.cacheWrite];
  if (!values.every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0)) {
    return undefined;
  }
  return {
    input: c.input as number,
    output: c.output as number,
    cacheRead: c.cacheRead as number,
    cacheWrite: c.cacheWrite as number,
  };
}

function isAllZeroCost(cost: ModelDefinitionConfig["cost"]): boolean {
  return cost.input === 0 && cost.output === 0 && cost.cacheRead === 0 && cost.cacheWrite === 0;
}

/**
 * Strips credential headers (`isCredentialKey`) and HTTP framing/ambient-auth
 * headers from an extension's `EnrichedRouterModel.headers`.
 */
export function sanitizeEnrichedModelHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers || typeof headers !== "object") {
    return undefined;
  }
  const safe: Record<string, string> = {};
  let count = 0;
  for (const [rawName, rawValue] of Object.entries(headers)) {
    if (typeof rawName !== "string" || typeof rawValue !== "string") {
      continue;
    }
    const name = rawName.trim();
    if (!name || /[\r\n]/.test(name) || /[\r\n]/.test(rawValue)) {
      continue;
    }
    if (FORBIDDEN_ENRICHED_HEADER_NAMES.has(name.toLowerCase()) || isCredentialKey(name)) {
      continue;
    }
    safe[name] = rawValue;
    count += 1;
  }
  return count > 0 ? safe : undefined;
}

const ROUTER_EFFORT_CEILINGS: ReadonlySet<string> = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

function isRouterEffortCeiling(value: unknown): value is NonNullable<EnrichedRouterModel["effortCeiling"]> {
  return typeof value === "string" && ROUTER_EFFORT_CEILINGS.has(value);
}

function lookupVerifiedCuratedRow(
  canonicalRef: string | undefined,
): { canonicalRef: string; row: CuratedModel } | undefined {
  if (!canonicalRef) {
    return undefined;
  }
  const parts = splitCanonicalRef(canonicalRef);
  if (!parts) {
    return undefined;
  }
  const resolvedId = curatedRowIdForSpelling(parts.provider, parts.modelId) ?? parts.modelId;
  const row = curatedRowsForProvider(parts.provider).find(
    (candidate) => candidate.id.toLowerCase() === resolvedId.toLowerCase(),
  );
  if (!row) {
    return undefined;
  }
  return { canonicalRef: `${row.provider}/${row.id}`, row };
}

/**
 * Validates and sanitizes rows returned by a router extension's
 * `enrichDiscoveredModels` hook against `rawModels`, the signed curated
 * catalogue, and `anchorBaseUrl`:
 * - drops invented model ids not present in `rawModels` (and duplicates);
 * - verifies `canonicalRef` against the signed catalogue;
 * - clamps `contextWindow` / `maxTokens` so hooks cannot invent or inflate them;
 * - never accepts hook-invented `capabilities` (only signed-catalogue grades);
 * - keeps `baseUrl` strictly on `anchorBaseUrl`'s origin;
 * - strips credential and framing headers.
 */
export function sanitizeEnrichedRouterModels(params: {
  anchorBaseUrl: string;
  defaultApi: ModelApi;
  rawModels: readonly DiscoveredRouterModelRaw[];
  enriched: readonly EnrichedRouterModel[];
  wireBaseUrls?: Partial<Record<ModelApi, string>>;
}): EnrichedRouterModel[] {
  const rawById = new Map<string, DiscoveredRouterModelRaw>();
  for (const raw of params.rawModels) {
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (id && !rawById.has(id.toLowerCase())) {
      rawById.set(id.toLowerCase(), raw);
    }
  }
  const safeWires = filterSameOriginWireBaseUrls(params.anchorBaseUrl, params.wireBaseUrls);
  const seen = new Set<string>();
  const out: EnrichedRouterModel[] = [];

  for (const model of params.enriched) {
    const rawId = typeof model.id === "string" ? model.id.trim() : "";
    if (!rawId) {
      continue;
    }
    const key = rawId.toLowerCase();
    const rawModel = rawById.get(key);
    if (!rawModel || seen.has(key)) {
      continue;
    }
    seen.add(key);

    const verifiedCanonical = lookupVerifiedCuratedRow(model.canonicalRef);
    const canonicalRow = verifiedCanonical?.row;
    const canonicalRef = verifiedCanonical?.canonicalRef;
    const mappingStatus = canonicalRef ? model.mappingStatus : "unmapped";

    const rawContext = isPositiveFinite(rawModel.contextWindow) ? rawModel.contextWindow : undefined;
    const canonicalContext =
      (isPositiveFinite(canonicalRow?.contextWindow) ? canonicalRow.contextWindow : undefined) ??
      (rawContext === undefined
        ? curatedCanonicalContextWindowMatch(rawModel.id, { ownedBy: rawModel.ownedBy })?.contextWindow
        : undefined);
    const maxAllowedContext = Math.max(rawContext ?? 0, canonicalContext ?? 0);
    const contextWindowKnown = maxAllowedContext > 0;
    const extensionReportedContext =
      model.contextWindowKnown !== false && isPositiveFinite(model.contextWindow) ? model.contextWindow : undefined;
    const contextWindow = contextWindowKnown
      ? extensionReportedContext !== undefined && extensionReportedContext <= maxAllowedContext
        ? extensionReportedContext
        : (rawContext ?? canonicalContext ?? DISCOVERED_FALLBACK_CONTEXT_WINDOW)
      : DISCOVERED_FALLBACK_CONTEXT_WINDOW;

    const rawOutputLimit = isPositiveFinite(rawModel.maxTokens) ? rawModel.maxTokens : undefined;
    const canonicalOutputLimit = isPositiveFinite(canonicalRow?.maxTokens) ? canonicalRow.maxTokens : undefined;
    const maxAllowedOutput = Math.max(rawOutputLimit ?? 0, canonicalOutputLimit ?? 0);
    const maxOutputKnown = maxAllowedOutput > 0;
    const outputLimit = maxOutputKnown
      ? isPositiveFinite(model.maxTokens) && model.maxTokens <= maxAllowedOutput
        ? model.maxTokens
        : (rawOutputLimit ?? canonicalOutputLimit ?? DISCOVERED_FALLBACK_OUTPUT_LIMIT)
      : DISCOVERED_FALLBACK_OUTPUT_LIMIT;

    const safeDefaultApi: ModelApi = isSupportedModelApi(params.defaultApi) ? params.defaultApi : "openai-completions";
    const hasExplicitApi = model.api !== undefined;
    const explicitApi = isSupportedModelApi(model.api) ? model.api : undefined;
    const api: ModelApi = explicitApi ?? safeDefaultApi;
    const wireBaseUrl = getOwnWireBaseUrl(safeWires, api);
    const safeBaseUrl =
      (!hasExplicitApi || explicitApi !== undefined
        ? resolveSameOriginUrl(params.anchorBaseUrl, model.baseUrl)
        : undefined) ?? (wireBaseUrl ? resolveSameOriginUrl(params.anchorBaseUrl, wireBaseUrl) : undefined);
    const safeHeaders = sanitizeEnrichedModelHeaders(model.headers);

    let costMode = model.costMode;
    let costUnknown = model.costUnknown;
    if (costMode === "canonical" && !canonicalRow?.cost) {
      costMode = "unknown";
      costUnknown = true;
    }
    const reportedCost = normalizeDiscoveredCost(model.cost);
    const rawReportedCost = normalizeDiscoveredCost(rawModel.cost);
    let cost: ModelDefinitionConfig["cost"];
    if (costUnknown === true) {
      cost = { ...ZERO_DISCOVERED_COST };
    } else if (!reportedCost) {
      cost = { ...ZERO_DISCOVERED_COST };
      if (costMode !== "zero") {
        costUnknown = true;
      }
    } else if (isAllZeroCost(reportedCost) && costMode !== "zero" && !rawReportedCost && !canonicalRow?.cost) {
      cost = { ...ZERO_DISCOVERED_COST };
      costUnknown = true;
    } else {
      cost = reportedCost;
    }

    const canonicalInput = canonicalRow?.input?.filter(
      (modality): modality is "text" | "image" => modality === "text" || modality === "image",
    );
    const rawName =
      (typeof model.name === "string" && model.name.trim()) || rawModel.displayName || rawModel.name || rawModel.id;
    const name = rawName === rawModel.id ? rawName : stripEffortFromModelName(rawName);
    const routerEffortLevels =
      canonicalRef && Array.isArray(model.routerEffortLevels)
        ? model.routerEffortLevels.filter(isRouterEffortCeiling)
        : undefined;
    out.push({
      id: rawModel.id,
      name,
      api,
      ...(safeBaseUrl ? { baseUrl: safeBaseUrl } : {}),
      reasoning:
        typeof model.reasoning === "boolean" ? model.reasoning : Boolean(canonicalRow?.reasoning ?? rawModel.reasoning),
      input:
        Array.isArray(model.input) && model.input.length > 0
          ? model.input
          : canonicalInput && canonicalInput.length > 0
            ? canonicalInput
            : (rawModel.input ?? ["text"]),
      cost,
      contextWindow,
      maxTokens: outputLimit, // secret-scan-ok: model output token limit field
      ...(model.compat ? { compat: model.compat } : {}),
      ...(safeHeaders ? { headers: safeHeaders } : {}),
      ...(canonicalRef ? { canonicalRef } : {}),
      ...(mappingStatus ? { mappingStatus } : {}),
      contextWindowKnown,
      maxTokensKnown: maxOutputKnown, // secret-scan-ok: model output token limit known flag
      ...(costUnknown !== undefined ? { costUnknown } : {}),
      ...(costMode ? { costMode } : {}),
      ...(model.billing ? { billing: model.billing } : {}),
      ...(model.pinnedEffort ? { pinnedEffort: model.pinnedEffort } : {}),
      // A ceiling only means something on a matched row, whose canonical ladder it cuts.
      ...(canonicalRef && isRouterEffortCeiling(model.effortCeiling) ? { effortCeiling: model.effortCeiling } : {}),
      ...(canonicalRef && model.effortWithoutOff === true ? { effortWithoutOff: true } : {}),
      ...(routerEffortLevels && routerEffortLevels.length > 0 ? { routerEffortLevels } : {}),
      ...(canonicalRef && model.variant === true ? { variant: true } : {}),
      // Capabilities come strictly from the signed curated catalogue; hooks can never self-promote.
      ...(canonicalRow?.capabilities ? { capabilities: canonicalRow.capabilities } : {}),
      ...(model.routerCapabilities ? { routerCapabilities: model.routerCapabilities } : {}),
    });
  }

  return out;
}

/** Exported for tests. */
export function registerDiscoveredProviders(registry: Pick<ModelRegistry, "registerProvider">): void {
  let providers: ReturnType<typeof readProviders>;
  try {
    providers = readProviders();
  } catch {
    return;
  }
  // Every pass reads every router afresh, so a disabled or removed router keeps no declaration.
  clearRouterUpstreams();
  // ...and no rows: whatever router this pass does not record again is dropped after it (review P1-4).
  // A pass that throws part way drops nothing: the routers it never reached are not known to be gone.
  const recorded = new Set<string>();
  registerEachDiscoveredProvider(registry, providers, recorded);
  retainDiscoveredModelMetadataFor(recorded);
}

function registerEachDiscoveredProvider(
  registry: Pick<ModelRegistry, "registerProvider">,
  providers: ReturnType<typeof readProviders>,
  recorded: Set<string>,
): void {
  for (const rec of providers) {
    if (!rec.discovery || !rec.enabled || !rec.baseUrl) {
      continue;
    }
    // A curated built-in's models are its catalogue rows, registered above by
    // registerCuratedProviders. This runs after it and would REPLACE them with
    // whatever the live /models returns, so a store record connected with
    // discovery on before the provider was curated is skipped here, whatever
    // its stored flag says.
    if (isCuratedKnownProvider(rec.id)) {
      continue;
    }
    const discovered = getDiscoveredModels(rec.id);
    if (discovered.length === 0) {
      continue;
    }
    const defaultApi: ModelApi = isSupportedModelApi(rec.api) ? rec.api : "openai-completions";
    const wireBaseUrls = filterSameOriginWireBaseUrls(
      rec.baseUrl,
      resolveProviderWireBaseUrls({
        provider: rec.id,
        baseUrl: rec.baseUrl,
      }),
    );
    // Any name the router's own `/models` answer carries is checked like every router name before anyone reads it (B-4).
    const rawModels = checkRouterListedNames(getDiscoveredRawModels(rec.id));
    // Core's stripped view of the router's management API, when a key is linked and the last read succeeded (B-2).
    const management = getRouterManagementView(rec.id);
    // What the router says about its own ids, checked here before the hook sees it (B-4): names that fit their ids,
    // and the effort a channel defines for ids only it serves.
    const routerNames = buildRouterModelNames({
      listed: rawModels,
      ...(management ? { management } : {}),
      ...(management ? {} : { claudeListed: getDiscoveredClaudeListedNames(rec.id) }),
    });
    const routerEffort = buildRouterEffortDefinitions(management);
    const rawEnriched =
      rawModels.length > 0
        ? enrichProviderDiscoveredModels({
            provider: rec.id,
            context: {
              provider: rec.id,
              baseUrl: rec.baseUrl,
              defaultApi,
              models: rawModels,
              ...(wireBaseUrls ? { wireBaseUrls } : {}),
              ...(getCachedRouterCapabilities(rec.id)
                ? { routerCapabilities: getCachedRouterCapabilities(rec.id) }
                : {}),
              ...(Object.keys(routerNames).length > 0 ? { routerNames } : {}),
              ...(Object.keys(routerEffort).length > 0 ? { routerEffort } : {}),
            },
          })
        : undefined;
    const sanitized =
      rawEnriched && rawEnriched.length > 0
        ? sanitizeEnrichedRouterModels({
            anchorBaseUrl: rec.baseUrl,
            defaultApi,
            rawModels,
            enriched: rawEnriched,
            wireBaseUrls,
          })
        : undefined;
    clearDiscoveredModelMetadata(rec.id);
    recorded.add(rec.id);
    // What is behind the router (plan-v2 B0), checked and kept with discovery;
    // each row's upstreams and its tag come from it, never from the row hook.
    // A declaration that throws costs only this router's declaration.
    let upstreams: ReturnType<typeof sanitizeRouterUpstreams> = [];
    try {
      upstreams =
        rawModels.length > 0
          ? sanitizeRouterUpstreams(
              describeProviderRouterUpstreams({
                provider: rec.id,
                context: {
                  provider: rec.id,
                  baseUrl: rec.baseUrl,
                  models: rawModels,
                  ...(management ? { management } : {}),
                },
              }),
              rawModels.map((raw) => raw.id),
            )
          : [];
    } catch {
      upstreams = [];
    }
    setRouterUpstreams(rec.id, upstreams);
    // No two rows of one group read the same (B-4): the pickers group a router's rows by upstream.
    const enriched = sanitized
      ? uniqueRouterRowNames(sanitized, (id) => upstreamIdsForModel(upstreams, id))
      : undefined;
    const ownedByById = new Map(rawModels.map((raw) => [raw.id, raw.ownedBy] as const));
    try {
      if (enriched && enriched.length > 0) {
        for (const model of enriched) {
          const servedBy = upstreamIdsForModel(upstreams, model.id);
          // The maker from the catalogue, else from the router's own `owned_by` for a row the catalogue doesn't know.
          const upstreamTag = upstreamTagForModel(
            upstreams,
            model.id,
            makerCompanyOfCanonicalRef(model.canonicalRef) ?? makerCompanyOfOwnedBy(ownedByById.get(model.id)),
          );
          setDiscoveredModelMetadata(rec.id, model.id, {
            ...(model.canonicalRef ? { canonicalRef: model.canonicalRef } : {}),
            ...(model.mappingStatus ? { mappingStatus: model.mappingStatus } : {}),
            ...(model.contextWindowKnown !== undefined ? { contextWindowKnown: model.contextWindowKnown } : {}),
            ...(model.maxTokensKnown !== undefined ? { maxTokensKnown: model.maxTokensKnown } : {}),
            ...(model.costUnknown !== undefined ? { costUnknown: model.costUnknown } : {}),
            ...(model.costMode ? { costMode: model.costMode } : {}),
            ...(model.billing ? { billing: model.billing } : {}),
            ...(model.pinnedEffort ? { pinnedEffort: model.pinnedEffort } : {}),
            ...(model.effortCeiling ? { effortCeiling: model.effortCeiling } : {}),
            ...(model.effortWithoutOff ? { effortWithoutOff: true } : {}),
            ...(model.routerEffortLevels?.length ? { routerEffortLevels: model.routerEffortLevels } : {}),
            ...(model.variant ? { variant: true } : {}),
            ...(servedBy.length > 0 ? { upstreams: servedBy } : {}),
            ...(upstreamTag ? { upstream: upstreamTag } : {}),
            ...(model.capabilities ? { capabilities: model.capabilities } : {}),
            ...(model.routerCapabilities ? { routerCapabilities: model.routerCapabilities } : {}),
          });
        }
        registry.registerProvider(rec.id, {
          baseUrl: rec.baseUrl,
          api: defaultApi as DiscoveredProviderConfigInput["api"],
          apiKey: DISCOVERED_REGISTRATION_API_KEY, // secret-scan-ok: inert registration marker
          models: enriched.map((model) => {
            const api: ModelApi = isSupportedModelApi(model.api) ? model.api : defaultApi;
            const wireBaseUrl = getOwnWireBaseUrl(wireBaseUrls, api);
            const resolvedBaseUrl =
              resolveSameOriginUrl(rec.baseUrl, model.baseUrl) ??
              (wireBaseUrl ? resolveSameOriginUrl(rec.baseUrl, wireBaseUrl) : undefined);
            return {
              id: model.id,
              name: model.name,
              api: api as DiscoveredProviderConfigInput["api"],
              ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {}),
              reasoning: model.reasoning,
              input: model.input,
              // Placeholder {0,0,0,0} keeps pi-ai's unguarded calculateCost safe when costUnknown;
              // session-cost-usage.ts ignores placeholder zero totals for costUnknown models.
              cost: model.costUnknown === true ? { ...ZERO_DISCOVERED_COST } : model.cost,
              contextWindow: model.contextWindow,
              maxTokens: model.maxTokens, // secret-scan-ok: model output token limit field
              ...(model.compat ? { compat: model.compat } : {}),
              ...(model.headers ? { headers: model.headers } : {}),
            };
          }) as NonNullable<DiscoveredProviderConfigInput["models"]>,
        });
      } else {
        const rawById = new Map<string, DiscoveredRouterModelRaw>();
        for (const raw of rawModels) {
          const id = typeof raw.id === "string" ? raw.id.trim().toLowerCase() : "";
          if (id && !rawById.has(id)) {
            rawById.set(id, raw);
          }
        }
        const resolvedDiscovered = discovered.map((model) => {
          if (model.contextWindowKnown !== false) {
            return model;
          }
          const raw = rawById.get(model.id.trim().toLowerCase());
          const matched = curatedCanonicalContextWindowMatch(model.id, { ownedBy: raw?.ownedBy });
          if (!matched) {
            return model;
          }
          return {
            ...model,
            contextWindow: matched.contextWindow,
            contextWindowKnown: true,
          };
        });
        for (const model of resolvedDiscovered) {
          if (
            model.canonicalRef ||
            model.contextWindowKnown !== undefined ||
            model.maxTokensKnown === false ||
            model.costUnknown === true
          ) {
            setDiscoveredModelMetadata(rec.id, model.id, {
              ...(model.canonicalRef ? { canonicalRef: model.canonicalRef } : {}),
              ...(model.contextWindowKnown !== undefined ? { contextWindowKnown: model.contextWindowKnown } : {}),
              ...(model.maxTokensKnown !== undefined ? { maxTokensKnown: model.maxTokensKnown } : {}),
              ...(model.costUnknown !== undefined ? { costUnknown: model.costUnknown } : {}),
            });
          }
        }
        registry.registerProvider(rec.id, {
          baseUrl: rec.baseUrl,
          api: defaultApi as DiscoveredProviderConfigInput["api"],
          apiKey: DISCOVERED_REGISTRATION_API_KEY, // secret-scan-ok: inert registration marker
          models: resolvedDiscovered.map((model) => {
            const api: ModelApi | undefined = isSupportedModelApi(model.api)
              ? model.api
              : isSupportedModelApi(rec.api)
                ? rec.api
                : undefined;
            const wireBaseUrl = getOwnWireBaseUrl(wireBaseUrls, api);
            const resolvedBaseUrl = wireBaseUrl ? resolveSameOriginUrl(rec.baseUrl, wireBaseUrl) : undefined;
            return {
              id: model.id,
              name: model.name,
              api: api as DiscoveredProviderConfigInput["api"],
              ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {}),
              reasoning: model.reasoning,
              input: model.input,
              // Placeholder {0,0,0,0} keeps pi-ai's unguarded calculateCost safe when costUnknown;
              // session-cost-usage.ts ignores placeholder zero totals for costUnknown models.
              cost: model.costUnknown === true ? { ...ZERO_DISCOVERED_COST } : model.cost,
              contextWindow: model.contextWindow,
              maxTokens: model.maxTokens, // secret-scan-ok: model output token limit field
            };
          }) as NonNullable<DiscoveredProviderConfigInput["models"]>,
        });
      }
    } catch (err) {
      console.error(
        `[discovered-registry] failed to register ${rec.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

// THE ONE PATH. This builds the per-run model registry shared by BOTH surfaces:
//   - DISPATCH: resolveModelWithRegistry (model.ts) resolves a model to run.
//   - DISPLAY:  loadModelCatalog (model-catalog.ts) builds models.list / the
//               picker via this SAME function, then overlays curated display
//               metadata. (It used to build a bare `new ModelRegistry(...)`,
//               which is why custom-discovered providers were invisible.)
// Production models therefore come from exactly two registrations below --
// curated (curated-models.ts) + custom-URL discovered (providers store +
// discovery cache). The explicitly gated player-one-test-harness registration is a
// dev-only fixture on this same registry path. Do NOT add a display-only
// registry or per-provider catalog hook; that fragmentation is what the
// model-system v2 unification removed.
export async function discoverModels(
  credentials: AuthProfilesCredentialStore, // secret-scan-ok: type annotation only
  agentDir: string,
  options: DiscoverModelsOptions = {},
): Promise<DiscoveredModelRegistry> {
  const deferInitialRefresh =
    options.deferInitialRefresh ?? (process.env[DEFER_MODEL_RUNTIME_BOOTSTRAP_ENV] ?? "").trim() === "1";
  // Player One owns the catalogue and API registry. The fixed native set preserves
  // provider auth behavior only; it is not a second source of picker rows.
  // Omitting either injection activates Pi's lazy stock providers/all fallback.
  // Network model refresh stays off, matching the old models.json-only path.
  const [nativeProviders, radiusProviderFactory] = await Promise.all([
    loadPiNativeRuntimeProviders(),
    loadPiRadiusProviderFactory(),
  ]);
  const runtime = await ModelRuntime.create({
    credentials,
    modelsPath: path.join(agentDir, "models.json"),
    allowModelNetwork: false,
    nativeProviders,
    // Radius providers pi builds from models.json refuse pi's refresh too (#14).
    radiusProviderFactory,
    apiProviderResolver: options.apiProviderResolver ?? getApiProvider,
    ...(deferInitialRefresh ? { deferInitialRefresh: true } : {}),
  });
  const registry = new DiscoveredModelRegistry(runtime, credentials);
  // Register the curated providers from the runtime catalogue so curated model
  // ids resolve via registry.find() with no 1p.json row (model-system v2
  // stage 2). Behaviour-neutral while the boot injector still runs -- inline
  // config rows win resolution first. Fail-open inside the helper. google and
  // cloud-ollama register only when a real credential exists (stage 5 gate).
  registerCuratedProviders(registry, resolveCuratedProviderGates(agentDir));
  // Dev-only protocol harness. It is a runtime-owned registration rather than
  // an 1p.json row, and is absent unless its explicit environment gate is
  // enabled. All three shipped wire adapters share one loopback server.
  try {
    registerTestHarnessProvider(registry);
  } catch (err) {
    console.error(`[test-harness] provider registration failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Register custom-URL providers' discovered models from the cache (step 6), so
  // their models resolve even when the config carries no rows for them.
  registerDiscoveredProviders(registry);
  // Register synthesized virtual-account models (e.g. `google-antigravity/<id>`
  // where the curated catalogue holds `"models": []`) from stored `via` accounts.
  try {
    const authStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    registerVirtualAccountProviders(registry, authStore);
  } catch (err) {
    console.error(
      `[virtual-account-registry] registration failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (deferInitialRefresh) {
    if (typeof runtime.finishBootstrap !== "function") {
      throw new Error("Deferred Pi model bootstrap was requested, but the pinned runtime patch is missing.");
    }
    await runtime.finishBootstrap({ allowNetwork: false });
  }
  // Top up the discovery cache in the background when stale -- never blocks here.
  if (options.refreshProviderDiscovery !== false) {
    maybeRefreshProviderDiscovery();
  }
  return registry;
}

/**
 * pi 0.8x gates AgentSession.prompt on the model's provider being known to the
 * ModelRuntime (hasConfiguredAuth/checkAuth); a stored credential alone is not
 * enough for a provider the runtime has never heard of. Models resolved from
 * inline 1p.json rows or plugin dynamic hooks are exactly that case, so
 * register a minimal provider row before a session runs. Real request auth
 * still flows through auth-profiles into stream options; the inert key only
 * satisfies provider-config validation, mirroring the discovered-provider
 * registration above.
 */
export async function ensureRuntimeAuthForModel(
  registry: DiscoveredModelRegistry,
  model: {
    provider: string;
    id: string;
    name?: string;
    api?: string;
    baseUrl?: string;
    reasoning?: boolean;
    input?: unknown;
    cost?: unknown;
    contextWindow?: number;
    maxTokens?: number;
  },
): Promise<void> {
  const runtime = registry.modelRuntime;
  try {
    if (runtime.hasConfiguredAuth(model.provider)) {
      return;
    }
    if ((await runtime.checkAuth(model.provider)) !== undefined) {
      return;
    }
    runtime.registerProvider(model.provider, {
      baseUrl: model.baseUrl,
      api: (model.api ?? "openai-completions") as DiscoveredProviderConfigInput["api"],
      apiKey: DISCOVERED_REGISTRATION_API_KEY, // secret-scan-ok: inert registration marker
      models: [
        {
          id: model.id,
          name: model.name ?? model.id,
          api: model.api,
          reasoning: model.reasoning ?? false,
          input: model.input ?? ["text"],
          cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: model.contextWindow ?? 128_000,
          maxTokens: model.maxTokens ?? 8_192, // secret-scan-ok: model row field
        },
      ] as NonNullable<DiscoveredProviderConfigInput["models"]>,
    });
  } catch (err) {
    // Fail-open: a registration problem must not block the run; the provider
    // call itself will surface any real auth failure.
    console.error(
      `[pi-model-discovery] ensureRuntimeAuthForModel(${model.provider}) failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * Wire pi 0.8x's per-call api-key resolution to the auth-profiles credential
 * store. pi 0.61's agent loop resolved options.apiKey from AuthStorage before
 * every provider call, which is how the runtime keys injected by run/compact
 * (setRuntimeApiKey) reached the wire. 0.8x replaced that with an Agent-level
 * getApiKey callback that createAgentSession leaves unset, so a custom
 * streamFunction chain would otherwise dispatch with no key at all.
 */
export function installRuntimeApiKeyResolver(
  agent: { getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined },
  credentials: AuthProfilesCredentialStore, // secret-scan-ok: type annotation only
): void {
  agent.getApiKey = async (provider: string) => {
    const credential = await credentials.read(provider);
    if (!credential) {
      return undefined;
    }
    return credential.type === "api_key" ? credential.key : credential.access;
  };
}
