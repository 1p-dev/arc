import { listAgentIds } from "../../agents/agent-scope.js";
import {
  bareModelRefError,
  buildModelAliasIndex,
  legacyModelKey,
  modelKey,
  parseModelRef,
  resolveModelRefFromString,
} from "../../agents/model-selection.js";
import { resolveConfigHome } from "../../canon/config-path.js";
import { normalizeLegacyConfig } from "../../canon/legacy-names.js";
import { formatCliCommand } from "../../cli/command-format.js";
import { type PlayerOneConfig, readConfigFileSnapshot } from "../../config/config.js";
import { applyModelDefaults } from "../../config/defaults.js";
import { formatConfigIssueLines } from "../../config/issue-format.js";
import { toAgentModelListLike } from "../../config/model-input.js";
import { mutateConfigFile } from "../../config/mutate.js";
import type { AgentModelEntryConfig } from "../../config/types.agent-defaults.js";
import type { AgentModelConfig } from "../../config/types.agents-shared.js";
import { normalizeAgentId } from "../../routing/session-key.js";

export const ensureFlagCompatibility = (opts: { json?: boolean; plain?: boolean }) => {
  if (opts.json && opts.plain) {
    throw new Error("Choose either --json or --plain, not both.");
  }
};

export const formatTokenK = (value?: number | null) => {
  if (!value || !Number.isFinite(value)) {
    return "-";
  }
  if (value < 1024) {
    return `${Math.round(value)}`;
  }
  return `${Math.round(value / 1024)}k`;
};

export const formatMs = (value?: number | null) => {
  if (value === null || value === undefined) {
    return "-";
  }
  if (!Number.isFinite(value)) {
    return "-";
  }
  if (value < 1000) {
    return `${Math.round(value)}ms`;
  }
  return `${Math.round(value / 100) / 10}s`;
};

export const isLocalBaseUrl = (baseUrl: string) => {
  try {
    const url = new URL(baseUrl);
    const host = url.hostname.toLowerCase();
    return (
      host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0" || host === "::1" || host.endsWith(".local")
    );
  } catch {
    return false;
  }
};

export async function loadValidConfigOrThrow(): Promise<PlayerOneConfig> {
  const snapshot = await readConfigFileSnapshot();
  if (!snapshot.valid) {
    const issues = formatConfigIssueLines(snapshot.issues, "-").join("\n");
    throw new Error(`Invalid config at ${snapshot.path}\n${issues}`);
  }
  return snapshot.config;
}

const MODELS_UPDATE_WRITER_LABEL = "cli/models.update";

export async function updateConfig(mutator: (cfg: PlayerOneConfig) => PlayerOneConfig): Promise<PlayerOneConfig> {
  // Pre-check validity before taking the lock so an invalid config still reports
  // its formatted schema issues instead of failing inside raw JSON mutation.
  await loadValidConfigOrThrow();
  let updated: PlayerOneConfig | undefined;
  await mutateConfigFile(
    (config) => {
      // Normalize legacy spellings and model/alias defaults on the locked fresh
      // view so mutators see the same config shape loadValidConfigOrThrow()
      // returns, without injecting unrelated runtime defaults into other sections.
      const normalized = applyModelDefaults(
        normalizeLegacyConfig(config as PlayerOneConfig, { configHome: resolveConfigHome() }),
      );
      const next = mutator(normalized);
      for (const key of Object.keys(config)) {
        if (!(key in next)) {
          delete config[key];
        }
      }
      Object.assign(config, next);
      updated = next;
      return true;
    },
    { label: MODELS_UPDATE_WRITER_LABEL },
  );
  return updated as PlayerOneConfig;
}

export function resolveModelTarget(params: { raw: string; cfg: PlayerOneConfig }): {
  provider: string;
  model: string;
} {
  const aliasIndex = buildModelAliasIndex({ cfg: params.cfg });
  const resolved = resolveModelRefFromString({
    raw: params.raw,
    cfg: params.cfg,
    aliasIndex,
  });
  if (!resolved) {
    // A bare id that names no single model says which full refs it could mean.
    throw new Error(bareModelRefError(params.raw, undefined, params.cfg) ?? `Invalid model reference: ${params.raw}`);
  }
  return resolved.ref;
}

export function resolveModelKeysFromEntries(params: { cfg: PlayerOneConfig; entries: readonly string[] }): string[] {
  const aliasIndex = buildModelAliasIndex({ cfg: params.cfg });
  return params.entries
    .map((entry) =>
      resolveModelRefFromString({
        raw: entry,
        cfg: params.cfg,
        aliasIndex,
      }),
    )
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    .map((entry) => modelKey(entry.ref.provider, entry.ref.model));
}

export function buildAllowlistSet(cfg: PlayerOneConfig): Set<string> {
  const allowed = new Set<string>();
  const models = cfg.agents?.defaults?.models ?? {};
  for (const raw of Object.keys(models)) {
    const parsed = parseModelRef(raw ?? "", undefined, cfg);
    if (!parsed) {
      continue;
    }
    allowed.add(modelKey(parsed.provider, parsed.model));
  }
  return allowed;
}

export function normalizeAlias(alias: string): string {
  const trimmed = alias.trim();
  if (!trimmed) {
    throw new Error("Alias cannot be empty.");
  }
  if (!/^[A-Za-z0-9_.:-]+$/.test(trimmed)) {
    throw new Error("Alias must use letters, numbers, dots, underscores, colons, or dashes.");
  }
  return trimmed;
}

export function resolveKnownAgentId(params: { cfg: PlayerOneConfig; rawAgentId?: string | null }): string | undefined {
  const raw = params.rawAgentId?.trim();
  if (!raw) {
    return undefined;
  }
  const agentId = normalizeAgentId(raw);
  const knownAgents = listAgentIds(params.cfg);
  if (!knownAgents.includes(agentId)) {
    throw new Error(`Unknown agent id "${raw}". Use "${formatCliCommand("1p agents list")}" to see configured agents.`);
  }
  return agentId;
}

export type PrimaryFallbackConfig = { primary?: string; fallbacks?: string[] };

export function upsertCanonicalModelConfigEntry(
  models: Record<string, AgentModelEntryConfig>,
  params: { provider: string; model: string },
) {
  const key = modelKey(params.provider, params.model);
  const legacyKey = legacyModelKey(params.provider, params.model);
  if (!models[key]) {
    if (legacyKey && models[legacyKey]) {
      models[key] = models[legacyKey];
    } else {
      models[key] = {};
    }
  }
  if (legacyKey) {
    delete models[legacyKey];
  }
  return key;
}

export function mergePrimaryFallbackConfig(
  existing: PrimaryFallbackConfig | undefined,
  patch: { primary?: string; fallbacks?: string[] },
): PrimaryFallbackConfig {
  const base = existing && typeof existing === "object" ? existing : undefined;
  const next: PrimaryFallbackConfig = { ...base };
  if (patch.primary !== undefined) {
    next.primary = patch.primary;
  }
  if (patch.fallbacks !== undefined) {
    next.fallbacks = patch.fallbacks;
  }
  return next;
}

export function applyDefaultModelPrimaryUpdate(params: {
  cfg: PlayerOneConfig;
  modelRaw: string;
  field: "model" | "imageModel";
}): PlayerOneConfig {
  const resolved = resolveModelTarget({ raw: params.modelRaw, cfg: params.cfg });
  const nextModels = {
    ...params.cfg.agents?.defaults?.models,
  } as Record<string, AgentModelEntryConfig>;
  const key = upsertCanonicalModelConfigEntry(nextModels, resolved);

  const defaults = params.cfg.agents?.defaults ?? {};
  const existing = toAgentModelListLike(
    (defaults as Record<string, unknown>)[params.field] as AgentModelConfig | undefined,
  );

  return {
    ...params.cfg,
    agents: {
      ...params.cfg.agents,
      defaults: {
        ...defaults,
        [params.field]: mergePrimaryFallbackConfig(existing, { primary: key }),
        models: nextModels,
      },
    },
  };
}

export { modelKey };

/**
 * Model key format: "provider/model"
 *
 * The model key is displayed in `/model status` and used to reference models.
 * When using `/model <key>`, use the exact format shown (e.g., "openrouter/<vendor>/<model>").
 *
 * For providers with hierarchical model IDs (e.g., OpenRouter), the model ID may include
 * sub-providers (e.g., "<vendor>/<model>"), resulting in a key like "openrouter/<vendor>/<model>".
 */
