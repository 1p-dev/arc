import type { ModelApi } from "../../config/types.models.js";
import { withTimeout } from "../../infra/timeout.js";
import { normalizeProviderId } from "../provider-id.js";
import { resolveSameOriginUrl } from "./router-origin-guard.js";
import type {
  ProviderProbeRouterCapabilitiesContext,
  RouterCapabilityReport,
  RouterCapabilityStatus,
} from "./router-provider.types.js";

const DEFAULT_PROBE_TIMEOUT_MS = 8_000;

const capabilityCache = new Map<string, RouterCapabilityReport>();

function cacheKey(provider: string, accountId?: string): string {
  const p = normalizeProviderId(provider) || provider.trim().toLowerCase();
  const a = accountId?.trim();
  return a ? `${p}::${a}` : p;
}

export function setCachedRouterCapabilities(
  provider: string,
  report: RouterCapabilityReport,
  accountId?: string,
): void {
  capabilityCache.set(cacheKey(provider), report);
  if (accountId?.trim()) {
    capabilityCache.set(cacheKey(provider, accountId), report);
  }
}

export function getCachedRouterCapabilities(provider: string, accountId?: string): RouterCapabilityReport | undefined {
  if (accountId?.trim()) {
    const exact = capabilityCache.get(cacheKey(provider, accountId));
    if (exact) {
      return exact;
    }
  }
  return capabilityCache.get(cacheKey(provider));
}

export function clearRouterCapabilitiesCache(provider?: string): void {
  if (!provider) {
    capabilityCache.clear();
    return;
  }
  const prefix = normalizeProviderId(provider) || provider.trim().toLowerCase();
  for (const key of capabilityCache.keys()) {
    if (key === prefix || key.startsWith(`${prefix}::`)) {
      capabilityCache.delete(key);
    }
  }
}

/**
 * Plain-language degradation notices for Accounts (`providers.testAccount`) and
 * `whoami` whenever a router translates wires or drops features instead of
 * carrying them natively.
 */
export function formatRouterDegradationNotices(
  report: Pick<
    RouterCapabilityReport,
    "wires" | "promptCache" | "nativeAnthropicWire" | "thinking" | "sessionAffinity"
  >,
): string[] {
  const notices: string[] = [];
  if (report.nativeAnthropicWire === "dropped") {
    notices.push(
      "This router does not expose a native Anthropic /v1/messages endpoint; Claude requests fall back to a translated wire and lose native 1-hour prompt caching and adaptive thinking controls.",
    );
  }
  if (report.promptCache === "dropped") {
    notices.push("This router dropped prompt caching; repeated turns will not reuse cached prefixes.");
  }
  if (report.thinking === "dropped") {
    notices.push("This router dropped thinking/effort controls; models run without Arc's adaptive effort levels.");
  }
  if (report.sessionAffinity === "dropped") {
    notices.push(
      "This router does not keep session affinity; pooled accounts may rotate mid-session and miss prompt caches.",
    );
  }
  if (report.wires["google-generative-ai"] === "dropped") {
    notices.push(
      "This router does not expose a native Gemini /v1beta endpoint; Gemini models fall back to OpenAI Chat Completions.",
    );
  }
  return notices;
}

async function probeWireSurface(params: {
  url: string;
  apiKey?: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  fetchImpl: typeof fetch;
}): Promise<RouterCapabilityStatus> {
  try {
    const headers: Record<string, string> = { ...params.headers };
    const key = params.apiKey?.trim();
    if (key && !headers.authorization && !headers["x-api-key"]) {
      headers.authorization = `Bearer ${key}`;
    }
    const response = await params.fetchImpl(params.url, {
      method: params.method,
      headers,
      ...(params.body !== undefined ? { body: params.body } : {}),
      redirect: "error",
      signal: params.signal,
    });
    // 404 or 405 means the router does not expose that wire path at all.
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return "dropped";
    }
    // 2xx or a structured 400/422 validation error (from our empty probe body) proves
    // the wire endpoint exists and accepts requests on that route.
    if (response.ok || response.status === 400 || response.status === 422) {
      return "verified";
    }
    return "unverified";
  } catch {
    return "unverified";
  }
}

/**
 * Reusable default router capability probe exported via `player-one/plugin-sdk/router-provider`.
 * Probes declared per-wire URLs without sending live prompts or leaking keys.
 */
export async function probeRouterCapabilitiesDefault(
  ctx: ProviderProbeRouterCapabilitiesContext,
): Promise<RouterCapabilityReport> {
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const root = ctx.baseUrl.trim().replace(/\/+$/, "");
  const wiresMap = ctx.wireBaseUrls ?? {};
  const wires: Partial<Record<ModelApi, RouterCapabilityStatus>> = {};

  await withTimeout(
    async (signal) => {
      const anthropicBase = resolveSameOriginUrl(root, wiresMap["anthropic-messages"])?.replace(/\/+$/, "");
      if (anthropicBase) {
        wires["anthropic-messages"] = await probeWireSurface({
          url: `${anthropicBase}/v1/messages`,
          apiKey: ctx.apiKey,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "anthropic-version": "2023-06-01",
            ...(ctx.apiKey?.trim() ? { "x-api-key": ctx.apiKey.trim() } : {}),
          },
          body: "{}",
          signal,
          fetchImpl,
        });
      }

      const openAiResponsesBase = resolveSameOriginUrl(root, wiresMap["openai-responses"])?.replace(/\/+$/, "");
      if (openAiResponsesBase) {
        wires["openai-responses"] = await probeWireSurface({
          url: `${openAiResponsesBase}/responses`,
          apiKey: ctx.apiKey,
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
          signal,
          fetchImpl,
        });
      }

      const openAiCompatBase =
        resolveSameOriginUrl(root, wiresMap["openai-completions"])?.replace(/\/+$/, "") ||
        (resolveSameOriginUrl(root, root) ? `${root}/v1` : undefined);
      if (openAiCompatBase) {
        wires["openai-completions"] = await probeWireSurface({
          url: `${openAiCompatBase}/models`,
          apiKey: ctx.apiKey,
          method: "GET",
          signal,
          fetchImpl,
        });
      }

      const googleBase = resolveSameOriginUrl(root, wiresMap["google-generative-ai"])?.replace(/\/+$/, "");
      if (googleBase) {
        wires["google-generative-ai"] = await probeWireSurface({
          url: `${googleBase}/models`,
          apiKey: ctx.apiKey,
          method: "GET",
          signal,
          fetchImpl,
        });
      }
    },
    { timeoutMs, signal: ctx.signal, label: `probeRouterCapabilities:${ctx.provider}` },
  );

  const nativeAnthropicWire: RouterCapabilityStatus = wires["anthropic-messages"] ?? "unverified";
  const promptCache: RouterCapabilityStatus = nativeAnthropicWire === "dropped" ? "dropped" : "unverified";
  const thinking: RouterCapabilityStatus = nativeAnthropicWire === "dropped" ? "dropped" : "unverified";
  const sessionAffinity: RouterCapabilityStatus = "unverified";

  const report: RouterCapabilityReport = {
    checkedAt: Date.now(),
    wires,
    promptCache,
    nativeAnthropicWire,
    thinking,
    sessionAffinity,
    notices: [],
  };
  report.notices = formatRouterDegradationNotices(report);
  return report;
}
