import { resolveOllamaApiBase } from "../ollama-models.js";
import { normalizeCliProxyBaseUrl } from "./cliproxy-wire.js";
import { providerDeclaresRouterDiscovery } from "./router-discovery.js";

// Connectivity probe for `providers.test`. A real, side-effect-free reachability
// check against the provider's endpoint: hit its model-list route and report
// what came back. No credential is sent (credentials live in auth-profiles, not
// here), so a 401/403 still proves the endpoint is reachable -- it is reported
// as auth-required rather than as a failure.
//
// This is most useful for custom-URL providers (local ollama / openai_compat /
// vllm / sglang) where the operator typed an endpoint and wants to confirm it.
// Curated providers carry no operator baseUrl (they use the built-in default),
// so there is nothing to probe -- `buildProbeTarget` returns null and the
// handler reports that plainly.

export interface ProbeTarget {
  url: string;
  /** Which list shape to parse a model count from. */
  kind: "ollama" | "openai-compatible";
}

export interface ProbeResult {
  /** True when the endpoint returned any HTTP response (i.e. it is reachable). */
  reachable: boolean;
  /** HTTP status, when a response came back. */
  status?: number;
  /** 401/403: reachable but the endpoint wants a credential. */
  authRequired?: boolean;
  /** Parsed model count on a 2xx with a recognisable list body. */
  modelCount?: number;
  /** Network/abort error, or the reason there was nothing to probe. */
  error?: string;
}

export type ProbeInput = { type: string; api?: string; baseUrl?: string };

/**
 * Resolve the endpoint to probe, or null when there is nothing operator-set to
 * test (curated providers on their built-in default). Native Ollama probes its
 * root API (`/api/tags`); everything else is treated as OpenAI-compatible and
 * probes `{base}/models`. `cloud-ollama` is a curated provider, NOT native
 * Ollama, so the match on "ollama" is exact.
 */
export function buildProbeTarget(rec: ProbeInput): ProbeTarget | null {
  const type = (rec.type || "").toLowerCase();
  const api = (rec.api || "").toLowerCase();
  const isNativeOllama = type === "ollama" || api === "ollama";
  // Bedrock's runtime endpoint has no `/models` (its model list is the signed
  // control-plane ListFoundationModels call), so a GET there could only fail.
  // The account probe (account-probe.ts) tests a Bedrock connection instead.
  if (type === "amazon-bedrock" || api === "bedrock-converse-stream") {
    return null;
  }

  let base = rec.baseUrl?.trim().replace(/\/+$/, "");
  if (!base) {
    if (!isNativeOllama) {
      return null;
    }
    base = resolveOllamaApiBase(undefined);
  } else if (isNativeOllama) {
    // Strip a trailing /v1 -- the native API lives at the root.
    base = resolveOllamaApiBase(base);
  } else if (providerDeclaresRouterDiscovery({ id: type })) {
    base = normalizeCliProxyBaseUrl(base) ?? base;
  }

  return isNativeOllama
    ? { url: `${base}/api/tags`, kind: "ollama" }
    : { url: `${base}/models`, kind: "openai-compatible" };
}

function countModels(kind: ProbeTarget["kind"], data: unknown): number | undefined {
  if (!data || typeof data !== "object") {
    return undefined;
  }
  const list = kind === "ollama" ? (data as { models?: unknown }).models : (data as { data?: unknown }).data;
  return Array.isArray(list) ? list.length : undefined;
}

/**
 * Probe a provider connection. Never throws -- a network failure is reported as
 * `{ reachable: false, error }`, matching the fail-open spirit of the store.
 */
export async function probeProviderConnection(rec: ProbeInput, opts?: { timeoutMs?: number }): Promise<ProbeResult> {
  const target = buildProbeTarget(rec);
  if (!target) {
    return {
      reachable: false,
      error: "no operator endpoint to probe (provider uses its built-in default)",
    };
  }
  try {
    const response = await fetch(target.url, {
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 5000),
    });
    const result: ProbeResult = { reachable: true, status: response.status };
    if (response.status === 401 || response.status === 403) {
      result.authRequired = true;
    }
    if (response.ok) {
      try {
        const count = countModels(target.kind, await response.json());
        if (typeof count === "number") {
          result.modelCount = count;
        }
      } catch {
        // Body was not JSON; reachability is already proven.
      }
    }
    return result;
  } catch (err) {
    return { reachable: false, error: err instanceof Error ? err.message : String(err) };
  }
}
