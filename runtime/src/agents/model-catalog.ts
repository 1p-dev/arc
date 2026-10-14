import {
  CURATED,
  type EffortSpec,
  effortSpecForModel,
  type GlobalGrades,
  type ProjectedGrades,
  type ProviderGrades,
  toModelEntry,
} from "../catalog/curated-models.js";
import { type PlayerOneConfig, loadConfig } from "../config/config.js";
import { MODEL_APIS, type ModelApi, type ModelCapabilityGrade } from "../config/types.models.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { augmentModelCatalogWithProviderPlugins } from "../plugins/provider-runtime.runtime.js";
import { resolvePlayerOneCodingAgentDir } from "./agent-paths.js";
import { ensurePlayerOneModelsJson } from "./models-config.js";
import { testHarnessCatalogEntries } from "./test-harness/catalog.js";
import { hasAuthForProvider } from "./tools/model-config.helpers.js";

const log = createSubsystemLogger("model-catalog");

export type ModelInputType = "text" | "image" | "document";

/** The model on this provider, as models.list carries it (`powerOff` and `onPlan`, a pick's inputs, stay in the catalogue). */
export type ModelCatalogProviderGrades = Omit<ProviderGrades, "powerOff" | "onPlan">;

/** Both groups of a model's grades, as models.list carries them. */
export type ModelCatalogGrades = { global?: GlobalGrades; provider?: ModelCatalogProviderGrades };

/** A projection's grades as models.list carries them; undefined when neither group exists. */
export function catalogGrades(grades: ProjectedGrades | undefined): ModelCatalogGrades | undefined {
  if (!grades || (!grades.global && !grades.provider)) {
    return undefined;
  }
  const provider = grades.provider
    ? (() => {
        const { powerOff: _powerOff, onPlan: _onPlan, ...shown } = grades.provider;
        return shown;
      })()
    : undefined;
  return {
    ...(grades.global ? { global: grades.global } : {}),
    ...(provider ? { provider } : {}),
  };
}

export type ModelCatalogEntry = {
  id: string;
  name: string;
  provider: string;
  api?: ModelApi;
  contextWindow?: number;
  reasoning?: boolean;
  input?: ModelInputType[];
  /**
   * Tokenizer identity from the curated catalogue. Models sharing a family
   * count tokens identically; across families a stored prompt measurement does
   * not transfer, so a switch cannot be size-checked in advance. Absent means
   * "this provider's own family" -- see curatedTokenizerFamily.
   */
  tokenizerFamily?: string;
  /** Role suitability grades from the curated catalogue (see routing/roles.ts). */
  capabilities?: Record<string, ModelCapabilityGrade>;
  /** Public release date (ISO YYYY-MM-DD) from the curated catalogue; display only. */
  releasedAt?: string;
  /** One-liner shown under the model in pickers; from the curated catalogue. */
  tagline?: string;
  /** Longer detail shown in the model adder; from the curated catalogue. */
  description?: string;
  /** The provider's default pick (one per provider); leads the implicit routing default. */
  recommended?: boolean;
  /** Most tokens one reply can write, from the curated catalogue; display
   *  only (the picker's "N out"). Never the registry's discovery default. */
  maxTokens?: number;
  /** Knowledge cutoff as the provider publishes it (YYYY-MM or YYYY-MM-DD),
   *  from the curated catalogue; display only. */
  knowledgeCutoff?: string;
  /** The provider's announced shutdown date (ISO YYYY-MM-DD), from the
   *  curated catalogue; the picker warns from it. */
  retiresOn?: string;
  /** The model's own page (https), from the curated catalogue: "Learn more". */
  docs?: string;
  /**
   * The curated catalogue's grades, in two groups, each a whole number from 0
   * to 10 on ONE scale (10 = most capable, dearest, fastest). `global`: the
   * model itself across every provider (overall, reasoning, coding, agent, the
   * reference speed on its maker's own API) with the evidence for each.
   * `provider`: the model on this provider (power at its default effort, cost
   * from its list price, speed at its quickest setting, relative cost against
   * the provider's other models) and any speed facts. A group the catalogue
   * does not have is absent, and so is `grades` on a model it does not grade.
   */
  grades?: ModelCatalogGrades;
  /** This row's PURPOSE is failure injection (fixture models like dev-fake
   *  echo-error); the test-model derivation excludes it. Key owned by canon
   *  test-model.ts; carried from the model definition in config. */
  faultInjection?: boolean;
  /** Standard USD price per million tokens for the provider surface. */
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Per-model effort surface. Stamped once at catalog assembly from the
   *  curated EffortSpec (uncurated models get the derived generic surface),
   *  so pickers and validators share one truth over the wire. */
  effort?: EffortSpec;
  /** Stamped by models.list/models.get only: the effective instance default
   *  after per-model and global config, falling back to the catalogue default. */
  configuredEffort?: EffortSpec["default"];
  /** Stamped by models.list ONLY (never set at catalog assembly): true when
   *  the model router can currently reach this model (an enabled rule chain,
   *  the catch-all default, or the implicit provider-flagship default).
   *  false = manual selection only — pickers use it to show that excluding a
   *  model from routing does not hide it (#181). Absent when routing state
   *  was unavailable at list time. */
  routed?: boolean;
  /** Stamped by models.list ONLY: true when the provider has a usable static
   *  credential source or an enabled keyless runtime auth path. This lets
   *  clients retain runtime-only providers that do not appear in onboard.status. */
  connected?: boolean;
};

type DiscoveredModel = {
  id: string;
  name?: string;
  provider: string;
  contextWindow?: number;
  reasoning?: boolean;
  input?: ModelInputType[];
};

type PiSdkModule = typeof import("./pi-model-discovery.js");

let modelCatalogPromise: Promise<ModelCatalogEntry[]> | null = null;
// Builds per process, logged on every (re)build so a boot's rebuild count is a
// grep away ("model catalog build #N") -- the catalogue-reprime-storm diagnosis
// needs exactly this number (planning/boot-config-writes-model-catalogue-
// reprime-storm.md: N cache clears are only a problem if they cause N builds).
let modelCatalogBuildCount = 0;
let hasLoggedModelCatalogError = false;
const defaultImportPiSdk = () => import("./pi-model-discovery-runtime.js");
let importPiSdk = defaultImportPiSdk;
let modelSuppressionPromise: Promise<typeof import("./model-suppression.runtime.js")> | undefined;

// Removed: NON_PI_NATIVE_MODEL_PROVIDERS gate. Config-based providers already
// have explicit model arrays — no reason to restrict which provider IDs are
// allowed. The old set only had ["deepseek", "kilocode"], silently dropping
// any other config provider (e.g. cloud-ollama).

function shouldLogModelCatalogTiming(): boolean {
  return process.env.PLAYER_ONE_DEBUG_INGRESS_TIMING === "1";
}

function loadModelSuppression() {
  modelSuppressionPromise ??= import("./model-suppression.runtime.js");
  return modelSuppressionPromise;
}

function normalizeConfiguredModelInput(input: unknown): ModelInputType[] | undefined {
  if (!Array.isArray(input)) {
    return undefined;
  }
  const normalized = input.filter(
    (item): item is ModelInputType => item === "text" || item === "image" || item === "document",
  );
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeConfiguredText(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeConfiguredModelApi(raw: unknown): ModelApi | undefined {
  return typeof raw === "string" && MODEL_APIS.includes(raw as ModelApi) ? (raw as ModelApi) : undefined;
}

function normalizeConfiguredModelCost(raw: unknown): ModelCatalogEntry["cost"] {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const values = [record.input, record.output, record.cacheRead, record.cacheWrite];
  if (!values.every((value) => typeof value === "number" && Number.isFinite(value) && value >= 0)) {
    return undefined;
  }
  return {
    input: record.input as number,
    output: record.output as number,
    cacheRead: record.cacheRead as number,
    cacheWrite: record.cacheWrite as number,
  };
}

function mergeDefinedCatalogMetadata(
  base: ModelCatalogEntry | undefined,
  override: ModelCatalogEntry,
): ModelCatalogEntry {
  if (!base) {
    return override;
  }
  const merged: ModelCatalogEntry = { ...base };
  const target = merged as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(override)) {
    // Config normalisation fills an omitted cost with zeroes. A curated price
    // is authoritative; otherwise a configured duplicate could look free.
    if (key === "cost" && base.cost !== undefined) {
      continue;
    }
    if (value !== undefined) {
      target[key] = value;
    }
  }
  if (override.name === override.id && base.name !== base.id) {
    merged.name = base.name;
  }
  return merged;
}

function normalizeConfiguredCapabilities(raw: unknown): Record<string, ModelCapabilityGrade> | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const out: Record<string, ModelCapabilityGrade> = {};
  for (const [role, grade] of Object.entries(raw as Record<string, unknown>)) {
    if (grade === "native" || grade === "limited" || grade === "unsupported") {
      out[role] = grade;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readConfiguredOptInProviderModels(config: PlayerOneConfig): ModelCatalogEntry[] {
  const providers = config.models?.providers;
  if (!providers || typeof providers !== "object") {
    return [];
  }

  const out: ModelCatalogEntry[] = [];
  for (const [providerRaw, providerValue] of Object.entries(providers)) {
    const provider = providerRaw.toLowerCase().trim();
    if (!providerValue || typeof providerValue !== "object") {
      continue;
    }

    const providerApi = normalizeConfiguredModelApi((providerValue as { api?: unknown }).api);

    const configuredModels = (providerValue as { models?: unknown }).models;
    if (!Array.isArray(configuredModels)) {
      continue;
    }

    for (const configuredModel of configuredModels) {
      if (!configuredModel || typeof configuredModel !== "object") {
        continue;
      }
      const idRaw = (configuredModel as { id?: unknown }).id;
      if (typeof idRaw !== "string") {
        continue;
      }
      const id = idRaw.trim();
      if (!id) {
        continue;
      }
      const rawName = (configuredModel as { name?: unknown }).name;
      const name = (typeof rawName === "string" ? rawName : id).trim() || id;
      const contextWindowRaw = (configuredModel as { contextWindow?: unknown }).contextWindow;
      const contextWindow = typeof contextWindowRaw === "number" && contextWindowRaw > 0 ? contextWindowRaw : undefined;
      const reasoningRaw = (configuredModel as { reasoning?: unknown }).reasoning;
      const reasoning = typeof reasoningRaw === "boolean" ? reasoningRaw : undefined;
      const input = normalizeConfiguredModelInput((configuredModel as { input?: unknown }).input);
      const capabilities = normalizeConfiguredCapabilities(
        (configuredModel as { capabilities?: unknown }).capabilities,
      );
      const releasedAt = normalizeConfiguredText((configuredModel as { releasedAt?: unknown }).releasedAt);
      const tagline = normalizeConfiguredText((configuredModel as { tagline?: unknown }).tagline);
      const description = normalizeConfiguredText((configuredModel as { description?: unknown }).description);
      const recommendedRaw = (configuredModel as { recommended?: unknown }).recommended;
      const recommended = recommendedRaw === true ? true : undefined;
      const api = normalizeConfiguredModelApi((configuredModel as { api?: unknown }).api) ?? providerApi;
      const cost = normalizeConfiguredModelCost((configuredModel as { cost?: unknown }).cost);
      const faultInjection =
        (configuredModel as { faultInjection?: unknown }).faultInjection === true ? true : undefined;
      out.push({
        id,
        name,
        provider,
        api,
        contextWindow,
        reasoning,
        input,
        capabilities,
        releasedAt,
        tagline,
        description,
        recommended,
        faultInjection,
        cost,
      });
    }
  }

  return out;
}

// Exported for tests (see model-catalog.test.ts); also called internally below.
export function mergeConfiguredOptInProviderModels(params: {
  config: PlayerOneConfig;
  models: ModelCatalogEntry[];
  // G1 fork patch (2026-06-04): config opt-in provider models now also pass
  // through provider-plugin suppression, closing a gap where only DISCOVERED
  // models (above) were curatable. Without this, a provider whose models are
  // written into `models.providers.*.models[]` (cloud-ollama, custom API-key
  // providers) bypassed every `suppressBuiltInModel` hook, so the plugin layer
  // could not prune them. The cloud-ollama setup writes 40 models with a flat
  // 200k context (openclaw#70303); easy-models suppresses the raw entries and
  // re-supplies a corrected, pruned set via augmentModelCatalog. Optional so
  // callers/tests that don't pass it keep the prior merge-everything behaviour.
  shouldSuppress?: (p: { provider: string; id: string; config: PlayerOneConfig }) => boolean;
}): void {
  const configured = readConfiguredOptInProviderModels(params.config);
  if (configured.length === 0) {
    return;
  }

  const seen = new Set(
    params.models.map((entry) => `${entry.provider.toLowerCase().trim()}::${entry.id.toLowerCase().trim()}`),
  );

  for (const entry of configured) {
    if (params.shouldSuppress?.({ provider: entry.provider, id: entry.id, config: params.config })) {
      continue;
    }
    const key = `${entry.provider.toLowerCase().trim()}::${entry.id.toLowerCase().trim()}`;
    if (seen.has(key)) {
      continue;
    }
    params.models.push(entry);
    seen.add(key);
  }
}

export function resetModelCatalogCacheForTest() {
  modelCatalogPromise = null;
  hasLoggedModelCatalogError = false;
  importPiSdk = defaultImportPiSdk;
  augmentCatalog = augmentModelCatalogWithProviderPlugins;
}

// Test seam for the provider-plugin augmentation boundary. vi.mock cannot
// reliably intercept this module's static import of the runtime wrapper
// (module linking happens before an imported harness's mocks register), so
// tests inject a stub here instead -- the same pattern as
// __setModelCatalogImportForTest below.
let augmentCatalog = augmentModelCatalogWithProviderPlugins;
export function __setModelCatalogAugmentForTest(fn?: typeof augmentModelCatalogWithProviderPlugins) {
  augmentCatalog = fn ?? augmentModelCatalogWithProviderPlugins;
}

// Runtime cache invalidation. Called when `models.*` config paths change via
// hot reload so the next models.list picks up newly configured providers
// without requiring a full runtime restart.
export function resetModelCatalogCache() {
  modelCatalogPromise = null;
  hasLoggedModelCatalogError = false;
}

// Test-only escape hatch: allow mocking the dynamic import to simulate transient failures.
export function __setModelCatalogImportForTest(loader?: () => Promise<PiSdkModule>) {
  importPiSdk = loader ?? defaultImportPiSdk;
}

export async function loadModelCatalog(params?: {
  config?: PlayerOneConfig;
  useCache?: boolean;
}): Promise<ModelCatalogEntry[]> {
  if (params?.useCache === false) {
    modelCatalogPromise = null;
  }
  if (modelCatalogPromise) {
    return modelCatalogPromise;
  }

  modelCatalogPromise = (async () => {
    modelCatalogBuildCount += 1;
    log.info(`model catalog build #${modelCatalogBuildCount} (uptime ${Math.round(process.uptime())}s)`);
    const models: ModelCatalogEntry[] = [];
    const timingEnabled = shouldLogModelCatalogTiming();
    const startMs = timingEnabled ? Date.now() : 0;
    const logStage = (stage: string, extra?: string) => {
      if (!timingEnabled) {
        return;
      }
      const suffix = extra ? ` ${extra}` : "";
      log.info(`model-catalog stage=${stage} elapsedMs=${Date.now() - startMs}${suffix}`);
    };
    const sortModels = (entries: ModelCatalogEntry[]) =>
      entries.sort((a, b) => {
        const p = a.provider.localeCompare(b.provider);
        if (p !== 0) {
          return p;
        }
        return a.name.localeCompare(b.name);
      });
    try {
      const cfg = params?.config ?? loadConfig();
      await ensurePlayerOneModelsJson(cfg);
      logStage("models-json-ready");
      // IMPORTANT: keep the dynamic import *inside* the try/catch.
      // If this fails once (e.g. during a pnpm install that temporarily swaps node_modules),
      // we must not poison the cache with a rejected promise (otherwise all channel handlers
      // will keep failing until restart).
      const piSdk = await importPiSdk();
      logStage("pi-sdk-imported");
      const agentDir = resolvePlayerOneCodingAgentDir();
      const { shouldSuppressBuiltInModel } = await loadModelSuppression();
      logStage("catalog-deps-ready");
      const authStorage = piSdk.discoverAuthStorage(agentDir);
      logStage("auth-storage-ready");
      // THE ONE PATH -- display == dispatch. Build the SAME per-run registry the
      // dispatch hot path resolves against (pi-model-discovery.discoverModels):
      // curated providers from curated-models.ts (anthropic/openai/codex always,
      // google/cloud-ollama credential-gated) PLUS custom-URL providers'
      // discovered models from the providers store + discovery cache. Before
      // model-system v2 this built a bare `new ModelRegistry(authStorage,
      // models.json)` that knew ONLY pi's bundled providers + models.json rows,
      // so (a) curated ids appeared in the picker ONLY because the player-one-models
      // augment hook re-projected them, and (b) custom-discovered providers
      // (providers.connect / discovery:true, e.g. a z.ai endpoint) dispatched
      // fine but were INVISIBLE in the picker. Building via discoverModels closes
      // both gaps in one place. Do NOT add a second, display-only registry or a
      // per-provider catalog hook -- that fragmentation is exactly what this
      // unification removed. See runtime/src/catalog/curated-models.ts.
      // discoverModels is async under pi 0.8x (ModelRuntime.create); the
      // dynamic import + cast hid the missing await from the compiler and the
      // catch below silently degraded the picker to bare config rows.
      const registry = (await piSdk.discoverModels(authStorage, agentDir)) as unknown as {
        getAll: () => Array<DiscoveredModel>;
      };
      logStage("registry-ready");
      const entries = registry.getAll();
      logStage("registry-read", `entries=${entries.length}`);
      // Display metadata to OVERLAY onto the registry rows, keyed provider::id.
      // The registry projection (toModelDefinition / toRegistryModels) carries
      // only DISPATCH fields (id/name/api/cost/context/reasoning/input), so the
      // picker's display metadata -- tagline, capability grades, release date,
      // recommended flag, the power, cost and speed grades -- comes from the curated catalogue
      // here, via the SAME toModelEntry projection the picker used to receive
      // through the (now deleted) player-one-models augment hook. Two-layer overlay:
      //   1. the curated catalogue (curated-models.ts) for every curated id, and
      //   2. operator config rows (models.providers[].models[]) layered ON TOP,
      //      so a hand-authored row still wins over a curated default.
      // A discovered registry row that matches neither stays as-is (e.g. a custom
      // z.ai endpoint's models -- shown with their discovered name + context).
      const metaByKey = new Map<string, ModelCatalogEntry>();
      for (const rows of Object.values(CURATED)) {
        for (const model of rows) {
          const projected = toModelEntry(model);
          metaByKey.set(`${projected.provider.toLowerCase()}::${projected.id.toLowerCase()}`, {
            id: projected.id,
            name: projected.name,
            provider: projected.provider,
            api: projected.api,
            contextWindow: projected.contextWindow,
            reasoning: projected.reasoning,
            input: projected.input,
            capabilities: normalizeConfiguredCapabilities(projected.capabilities),
            releasedAt: projected.releasedAt,
            tagline: projected.tagline,
            description: projected.description,
            recommended: projected.recommended,
            maxTokens: projected.maxTokens,
            knowledgeCutoff: projected.knowledgeCutoff,
            retiresOn: projected.retiresOn,
            docs: projected.docs,
            grades: catalogGrades(projected.grades),
            cost: projected.cost,
            tokenizerFamily: projected.tokenizerFamily,
          });
        }
      }
      // The test harness is not curated, so what its models do is declared by
      // the harness itself, and only while PLAYER_ONE_TEST_HARNESS_PROVIDER=1: its
      // chat rows make no images, and its avatar image model (not on the chat
      // registry) is emitted below like any other image-generation row.
      for (const entry of testHarnessCatalogEntries()) {
        metaByKey.set(`${entry.provider.toLowerCase()}::${entry.id.toLowerCase()}`, entry);
      }
      for (const entry of readConfiguredOptInProviderModels(cfg)) {
        const key = `${entry.provider.toLowerCase()}::${entry.id.toLowerCase()}`;
        metaByKey.set(key, mergeDefinedCatalogMetadata(metaByKey.get(key), entry));
      }
      for (const entry of entries) {
        const id = (entry?.id ?? "").trim();
        if (!id) {
          continue;
        }
        const provider = (entry?.provider ?? "").trim();
        if (!provider) {
          continue;
        }
        if (shouldSuppressBuiltInModel({ provider, id, config: cfg })) {
          continue;
        }
        const curated = metaByKey.get(`${provider.toLowerCase()}::${id.toLowerCase()}`);
        // Display name: a REAL discovered name wins (operator-configured rows
        // like kilocode keep the registry's label); the curated config name
        // only replaces a bare id-as-name (the injected-row case: the row's id
        // shown as its name becomes the row's display name).
        const discoveredName = (entry?.name ?? id).trim() || id;
        const name = (discoveredName === id ? curated?.name : undefined) ?? discoveredName;
        const contextWindow =
          typeof entry?.contextWindow === "number" && entry.contextWindow > 0 ? entry.contextWindow : undefined;
        const reasoning = typeof entry?.reasoning === "boolean" ? entry.reasoning : undefined;
        const input = Array.isArray(entry?.input) ? entry.input : undefined;
        models.push({
          id,
          name,
          provider,
          api: curated?.api,
          contextWindow,
          reasoning,
          input,
          capabilities: curated?.capabilities,
          releasedAt: curated?.releasedAt,
          tagline: curated?.tagline,
          description: curated?.description,
          recommended: curated?.recommended,
          // From the catalogue, not the registry row: discovery fills an
          // unknown output limit with a default, which is not the model's.
          maxTokens: curated?.maxTokens,
          knowledgeCutoff: curated?.knowledgeCutoff,
          retiresOn: curated?.retiresOn,
          docs: curated?.docs,
          grades: curated?.grades,
          cost: curated?.cost,
          tokenizerFamily: curated?.tokenizerFamily,
        });
      }
      // The curated catalogue is the single list of sanctioned models, but the
      // discovery loop above can only surface CHAT-dispatchable rows. Specialist
      // curated rows (image-generation specialists like fal, chat providers'
      // image models, and judgment models like TypeSafe's Jev) are never
      // chat-discovered, so emit them straight from the catalogue here --
      // gated, like every other curated provider, on the provider being
      // connected (env key or auth-profile), so e.g. fal appears only once
      // FAL_KEY is set. Dedup against rows the discovery loop already produced.
      const emittedKeys = new Set(models.map((m) => `${m.provider.toLowerCase()}::${m.id.toLowerCase()}`));
      for (const [key, meta] of metaByKey) {
        if (
          emittedKeys.has(key) ||
          (meta.capabilities?.image !== "native" && meta.capabilities?.judgement !== "native") ||
          !hasAuthForProvider({ provider: meta.provider, agentDir })
        ) {
          continue;
        }
        models.push(meta);
        emittedKeys.add(key);
      }
      mergeConfiguredOptInProviderModels({
        config: cfg,
        models,
        shouldSuppress: shouldSuppressBuiltInModel,
      });
      logStage("configured-models-merged", `entries=${models.length}`);
      const supplemental = await augmentCatalog({
        config: cfg,
        env: process.env,
        context: {
          config: cfg,
          agentDir,
          env: process.env,
          entries: [...models],
        },
      });
      if (supplemental.length > 0) {
        const byKey = new Map(
          models.map((entry) => [`${entry.provider.toLowerCase().trim()}::${entry.id.toLowerCase().trim()}`, entry]),
        );
        for (const entry of supplemental) {
          const key = `${entry.provider.toLowerCase().trim()}::${entry.id.toLowerCase().trim()}`;
          const existing = byKey.get(key);
          if (existing) {
            // The row already exists (live-discovered, e.g. Google /models or
            // pi built-ins). Don't drop the curated supplemental -- OVERLAY
            // the metadata discovery can't know, mirroring the config-row
            // overlay above. Without this, Gemini/Grok rows ship without
            // their agentic grades, power, cost and speed, and descriptions.
            existing.name = existing.name === existing.id ? (entry.name ?? existing.name) : existing.name;
            existing.capabilities ??= entry.capabilities;
            existing.api ??= entry.api;
            existing.releasedAt ??= entry.releasedAt;
            existing.tagline ??= entry.tagline;
            existing.description ??= entry.description;
            existing.recommended ??= entry.recommended;
            existing.grades ??= entry.grades;
            existing.cost ??= entry.cost;
            existing.contextWindow ??= entry.contextWindow;
            continue;
          }
          models.push(entry);
          byKey.set(key, entry);
        }
      }
      logStage("plugin-models-merged", `entries=${models.length}`);

      if (models.length === 0) {
        // If we found nothing, don't cache this result so we can try again.
        modelCatalogPromise = null;
      }

      // Stamp the per-model effort surface once, at the end, so every entry —
      // curated, discovered or configured — carries it over the wire (curated
      // rows get their spec, dated snapshots resolve fuzzily, everything else
      // derives a generic surface from `reasoning`).
      for (const entry of models) {
        entry.effort ??= effortSpecForModel({
          provider: entry.provider,
          id: entry.id,
          reasoning: entry.reasoning,
        });
      }

      const sorted = sortModels(models);
      logStage("complete", `entries=${sorted.length}`);
      return sorted;
    } catch (error) {
      if (!hasLoggedModelCatalogError) {
        hasLoggedModelCatalogError = true;
        log.warn(`Failed to load model catalog: ${String(error)}`);
      }
      // Don't poison the cache on transient dependency/filesystem issues.
      modelCatalogPromise = null;
      if (models.length > 0) {
        return sortModels(models);
      }
      return [];
    }
  })();

  return modelCatalogPromise;
}

/**
 * Check if a model supports image input based on its catalog entry.
 */
export function modelSupportsVision(entry: ModelCatalogEntry | undefined): boolean {
  return entry?.input?.includes("image") ?? false;
}

/**
 * Check if a model supports native document/PDF input based on its catalog entry.
 */
export function modelSupportsDocument(entry: ModelCatalogEntry | undefined): boolean {
  return entry?.input?.includes("document") ?? false;
}

/**
 * Find a model in the catalog by provider and model ID.
 */
export function findModelInCatalog(
  catalog: ModelCatalogEntry[],
  provider: string,
  modelId: string,
): ModelCatalogEntry | undefined {
  const normalizedProvider = provider.toLowerCase().trim();
  const normalizedModelId = modelId.toLowerCase().trim();
  return catalog.find(
    (entry) => entry.provider.toLowerCase() === normalizedProvider && entry.id.toLowerCase() === normalizedModelId,
  );
}
