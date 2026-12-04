import { buildProbeTarget, type ProbeInput, type ProbeTarget } from "./probe.js";
import { getVirtualAccountAdapter } from "./virtual-account-adapter.js";

// Synchronous model discovery for `providers.discover` (the Admin → Accounts
// "add provider" confirm step). Where `probe.ts` answers "is this endpoint
// reachable?" with no credential and only a model COUNT, this answers "what are
// the model ids?" WITH the operator's key, so the UI can show the live list and
// let them confirm/trim before saving -- never hand-typing model ids.
//
// It reuses `buildProbeTarget` (one definition of "where does this provider's
// model list live"), so ollama probes `/api/tags` and everything else the
// OpenAI-compatible `/models`. Distinct from
// `discoverOpenAICompatibleLocalModels` (models-config.providers.discovery.ts),
// which builds full ModelDefinitionConfig rows for the background registry cache
// and deliberately no-ops under VITEST: this returns bare ids + reachability
// diagnostics for a one-shot UI call, and uses raw `fetch` so it is testable.
//
// Fail-open like the probe: a network/timeout error is reported as
// `{ reachable: false, error }`, never thrown.

export interface DiscoverResult {
  /** True when the endpoint returned any HTTP response (i.e. it is reachable). */
  reachable: boolean;
  /** HTTP status, when a response came back. */
  status?: number;
  /** 401/403: reachable but the key was missing/rejected. */
  authRequired?: boolean;
  /** Discovered model ids (deduped, trimmed). Empty on auth-required / error /
   *  genuinely-empty endpoint -- read `authRequired`/`error` to tell which. */
  models: string[];
  /** Network/abort error, or the reason there was nothing to discover. */
  error?: string;
}

function parseModelIds(kind: ProbeTarget["kind"], data: unknown): string[] {
  if (!data || typeof data !== "object") {
    return [];
  }
  const list = kind === "ollama" ? (data as { models?: unknown }).models : (data as { data?: unknown }).data;
  if (!Array.isArray(list)) {
    return [];
  }
  const ids = new Set<string>();
  for (const entry of list) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const row = entry as Record<string, unknown>;
    const raw = kind === "ollama" ? (row.name ?? row.model) : row.id;
    if (typeof raw === "string") {
      const id = raw.trim();
      if (id) {
        ids.add(id);
      }
    }
  }
  return [...ids];
}

/**
 * Discover the live model-id list for a provider connection. Sends `opts.apiKey`
 * as a bearer token when present (a just-entered key for the pre-save UI case, or
 * the stored key resolved from auth-profiles). Never throws.
 */
export async function discoverProviderModels(
  rec: ProbeInput,
  opts?: { apiKey?: string; timeoutMs?: number },
): Promise<DiscoverResult> {
  const target = buildProbeTarget(rec);
  if (!target) {
    return {
      reachable: false,
      models: [],
      error: "no operator endpoint to discover (provider uses its built-in default)",
    };
  }
  const apiKey = opts?.apiKey?.trim();
  try {
    const response = await fetch(target.url, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 8000),
    });
    const result: DiscoverResult = { reachable: true, status: response.status, models: [] };
    if (response.status === 401 || response.status === 403) {
      result.authRequired = true;
    }
    if (response.ok) {
      try {
        const ids = parseModelIds(target.kind, await response.json());
        // Let a registered virtual-account adapter filter per-account prefixed copies from its raw `/models` list.
        const adapter = getVirtualAccountAdapter(rec.type);
        result.models = adapter?.filterDiscoveredModels
          ? adapter.filterDiscoveredModels(ids.map((id) => ({ id }))).map((row) => row.id)
          : ids;
      } catch {
        // Body was not JSON; reachability is already proven, just no ids.
      }
    }
    return result;
  } catch (err) {
    return {
      reachable: false,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
