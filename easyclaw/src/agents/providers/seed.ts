import type { OpenClawConfig } from "../../config/config.js";
import { isCredentialKey } from "./schema.js";
import { getProvider, type ProviderRecord, upsertProvider } from "./store.js";

/**
 * Seeding migration for the providers store (model-system v2; see
 * planning/providers/providers-store-design.md). Projects the existing
 * `cfg.models.providers` CONNECTION map into connection-only store records, so
 * existing tenants get store-backed connections without re-entering anything
 * (operator decision: silent auto-seed).
 *
 * Two invariants, both load-bearing:
 *  - NO credentials reach the store. Keys live in auth-profiles / the
 *    credentials-file pattern, never here (apiKey + any credential-keyed header
 *    are dropped via isCredentialKey -- the same definition the RPC write-
 *    boundary uses).
 *  - NO model rows. Curated/discovered models come from the gateway catalogue
 *    and the per-run registry, not from connection.
 *
 * Behaviour-neutral by construction: the connection overlay does config-wins, so
 * a seeded record changes nothing while the config still carries that provider,
 * and supplies the connection for one the config does not. Nothing removes the
 * config copy: a provider block an operator wrote stays, and keeps winning.
 *
 * `planProviderSeed` is pure (no I/O) so it is throwaway-config unit-testable;
 * `seedProvidersStore` is the idempotent, fail-open boot wrapper.
 */

/** A store record minus `position` -- the store appends/orders that itself. */
export type ProviderSeedRecord = Omit<ProviderRecord, "position">;

/**
 * Curated / cloud providers: their model lists are the gateway's STATIC
 * catalogue, so they never live-discover (decision 2 -- this explicitly
 * includes cloud-ollama, which is a static curated set, not a discovered one).
 */
const STATIC_PROVIDER_TYPES = new Set<string>([
  "anthropic",
  "openai",
  "openai-codex",
  "google",
  "cloud-ollama",
  "xai",
  "bedrock",
  "openrouter",
]);

/**
 * Custom-URL providers: the operator points them at an arbitrary endpoint, so
 * their models must be discovered live (`discovery = true`; the fetch is wired
 * in step 6, gated on this flag).
 */
const CUSTOM_URL_PROVIDER_TYPES = new Set<string>(["ollama", "openai_compat", "vllm", "sglang"]);

/** Config fields that are not connection meta: model rows come from the
 *  catalogue; baseUrl/api are promoted to first-class record columns. */
const NON_META_FIELDS = new Set<string>(["models", "baseUrl", "api"]);

interface ProviderClassification {
  type: string;
  discovery: boolean;
}

/** Strip a multi-account suffix when deriving the type ("anthropic:work" ->
 *  "anthropic"); harmless when the id carries no suffix. */
function baseTypeOf(id: string): string {
  const colon = id.indexOf(":");
  return colon > 0 ? id.slice(0, colon) : id;
}

/**
 * Derive a provider's type + discovery flag from its id and config entry. The
 * functionally load-bearing output is `discovery` (it gates live model fetches);
 * `type` is a descriptive label for probe routing and the UI. discovery=true is
 * reserved for custom-URL providers ONLY.
 */
export function classifyProvider(
  id: string,
  entry: { api?: unknown; baseUrl?: unknown },
): ProviderClassification {
  const base = baseTypeOf(id);
  if (STATIC_PROVIDER_TYPES.has(base)) {
    return { type: base, discovery: false };
  }
  if (CUSTOM_URL_PROVIDER_TYPES.has(base)) {
    return { type: base, discovery: true };
  }
  // A custom operator id (e.g. "m5"): recognise a custom-URL provider by its
  // dispatch api + a configured endpoint. ollama -> ollama; an openai-compatible
  // endpoint with a baseUrl -> openai_compat. Anything else stays static (no
  // surprise network discovery; the operator can flip it on via the UI/RPC).
  const api = typeof entry.api === "string" ? entry.api : undefined;
  const hasBaseUrl = typeof entry.baseUrl === "string" && entry.baseUrl.trim().length > 0;
  if (api === "ollama") {
    return { type: "ollama", discovery: true };
  }
  if (hasBaseUrl && api === "openai-completions") {
    return { type: "openai_compat", discovery: true };
  }
  return { type: base, discovery: false };
}

/**
 * Build the non-secret connection meta for a provider entry: every config field
 * except the model rows, the promoted baseUrl/api, and anything credential-ish.
 * `headers` is kept but filtered to its non-credential entries (auth headers are
 * dropped). Returns undefined when nothing safe remains.
 */
function buildMeta(entry: Record<string, unknown>): Record<string, unknown> | undefined {
  const meta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (NON_META_FIELDS.has(key) || isCredentialKey(key)) {
      continue;
    }
    if (key === "headers" && value && typeof value === "object" && !Array.isArray(value)) {
      const safeHeaders: Record<string, unknown> = {};
      for (const [headerKey, headerValue] of Object.entries(value as Record<string, unknown>)) {
        if (!isCredentialKey(headerKey)) {
          safeHeaders[headerKey] = headerValue;
        }
      }
      if (Object.keys(safeHeaders).length > 0) {
        meta.headers = safeHeaders;
      }
      continue;
    }
    meta[key] = value;
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

/**
 * Pure planner: project `cfg.models.providers` into connection-only seed records
 * (no credentials, no model rows). Order follows the config's object iteration
 * order. Safe on a malformed / partial config (missing models, non-object
 * entries are skipped).
 */
export function planProviderSeed(cfg: OpenClawConfig): ProviderSeedRecord[] {
  const providers = cfg.models?.providers;
  if (!providers || typeof providers !== "object") {
    return [];
  }
  const records: ProviderSeedRecord[] = [];
  for (const [id, raw] of Object.entries(providers)) {
    if (!raw || typeof raw !== "object") {
      continue;
    }
    const entry = raw as Record<string, unknown>;
    const { type, discovery } = classifyProvider(id, entry);
    const baseUrl =
      typeof entry.baseUrl === "string" && entry.baseUrl.trim().length > 0
        ? entry.baseUrl
        : undefined;
    const api =
      typeof entry.api === "string" && entry.api.trim().length > 0 ? entry.api : undefined;
    records.push({ id, type, baseUrl, api, enabled: true, discovery, meta: buildMeta(entry) });
  }
  return records;
}

export interface SeedResult {
  /** Provider ids newly inserted into the store. */
  seeded: string[];
  /** Provider ids already present -- left untouched (idempotent). */
  skipped: string[];
}

/**
 * Idempotent, fail-open store seeding from config, for a SILENT gateway boot
 * step. Inserts ONLY providers the store lacks, so it never clobbers an operator
 * edit made via the UI/RPC and a re-run is a no-op. Per-provider failures are
 * swallowed (best-effort) -- seeding must never crash-loop boot. New records
 * omit `position`, so the store appends them after any existing ones.
 */
export function seedProvidersStore(cfg: OpenClawConfig): SeedResult {
  const seeded: string[] = [];
  const skipped: string[] = [];
  for (const record of planProviderSeed(cfg)) {
    try {
      if (getProvider(record.id)) {
        skipped.push(record.id);
        continue;
      }
      upsertProvider(record, "seed");
      seeded.push(record.id);
    } catch {
      // best-effort: one provider failing must not abort the rest of the seed
    }
  }
  return { seeded, skipped };
}
