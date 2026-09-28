import { AnthropicVertex } from "@anthropic-ai/vertex-sdk";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AnthropicOptions, Model } from "@earendil-works/pi-ai";
import { clampEffortLevel, curatedEffortSpec, type EffortLevel } from "../catalog/curated-models.js";
import { resolveAnthropicVertexClientRegion, resolveAnthropicVertexProjectId } from "./anthropic-vertex-provider.js";
import { streamAnthropic } from "./pi-api-registry.js";

type AnthropicVertexEffort = NonNullable<AnthropicOptions["effort"]>;

const ANTHROPIC_VERTEX_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);

/** An effort level the Messages API takes, or undefined for one it has no word for (off, adaptive). */
function toAnthropicVertexEffort(level: EffortLevel): AnthropicVertexEffort | undefined {
  if (level === "minimal") {
    return "low";
  }
  return ANTHROPIC_VERTEX_EFFORTS.has(level) ? (level as AnthropicVertexEffort) : undefined;
}

function resolveAnthropicVertexMaxTokens(params: {
  modelMaxTokens: number | undefined;
  requestedMaxTokens: number | undefined;
}): number | undefined {
  const modelMax =
    typeof params.modelMaxTokens === "number" && Number.isFinite(params.modelMaxTokens) && params.modelMaxTokens > 0
      ? Math.floor(params.modelMaxTokens)
      : undefined;
  const requested =
    typeof params.requestedMaxTokens === "number" &&
    Number.isFinite(params.requestedMaxTokens) &&
    params.requestedMaxTokens > 0
      ? Math.floor(params.requestedMaxTokens)
      : undefined;

  if (modelMax !== undefined && requested !== undefined) {
    return Math.min(requested, modelMax);
  }
  return requested ?? modelMax;
}

/**
 * The client pi-ai sends through, carrying the request's `anthropic-beta`
 * header. pi-ai applies option headers only to a client it builds itself, never
 * to an injected one, so a beta a wrapper adds (the thinking-binding beta, #888)
 * would never reach Vertex. Only that one header is forwarded, per request; with
 * none, the client is the shared one, unchanged.
 */
function clientWithRequestBetas(
  client: AnthropicVertex,
  headers: Record<string, string | null> | undefined,
): AnthropicOptions["client"] {
  const key = Object.keys(headers ?? {}).find((name) => name.toLowerCase() === "anthropic-beta");
  const betas = key ? headers?.[key] : undefined;
  if (!betas) {
    return client as unknown as AnthropicOptions["client"];
  }
  type Create = (params: unknown, requestOptions?: { headers?: Record<string, string> }) => unknown;
  const create = client.messages.create.bind(client.messages) as unknown as Create;
  return {
    messages: {
      create: (params: unknown, requestOptions?: { headers?: Record<string, string> }) =>
        create(params, { ...requestOptions, headers: { ...requestOptions?.headers, "anthropic-beta": betas } }),
    },
  } as unknown as AnthropicOptions["client"];
}

/**
 * Create a StreamFn that routes through pi-ai's `streamAnthropic` with an
 * injected `AnthropicVertex` client.  All streaming, message conversion, and
 * event handling is handled by pi-ai — we only supply the GCP-authenticated
 * client and map SimpleStreamOptions → AnthropicOptions.
 */
export function createAnthropicVertexStreamFn(
  projectId: string | undefined,
  region: string,
  baseURL?: string,
): StreamFn {
  const client = new AnthropicVertex({
    region,
    ...(baseURL ? { baseURL } : {}),
    ...(projectId ? { projectId } : {}),
  });

  return (model, context, options) => {
    const maxTokens = resolveAnthropicVertexMaxTokens({
      modelMaxTokens: model.maxTokens,
      requestedMaxTokens: options?.maxTokens,
    });
    const opts: AnthropicOptions = {
      client: clientWithRequestBetas(client, options?.headers),
      temperature: options?.temperature,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      signal: options?.signal,
      cacheRetention: options?.cacheRetention,
      sessionId: options?.sessionId,
      headers: options?.headers,
      onPayload: options?.onPayload,
      maxRetryDelayMs: options?.maxRetryDelayMs,
      metadata: options?.metadata,
    };

    if (options?.reasoning) {
      opts.thinkingEnabled = true;
      // The row's own effort spec decides, never its id: an adaptive row takes
      // an effort level, clamped to the levels it accepts; any other row
      // (budget thinking, or an id the catalogue does not carry) takes a
      // thinking budget.
      const spec = curatedEffortSpec(model.provider, model.id);
      if (spec?.adaptive) {
        const effort = toAnthropicVertexEffort(clampEffortLevel(options.reasoning as EffortLevel, spec));
        if (effort) {
          opts.effort = effort;
        }
      } else {
        const budgets = options.thinkingBudgets;
        opts.thinkingBudgetTokens =
          (budgets && options.reasoning in budgets ? budgets[options.reasoning as keyof typeof budgets] : undefined) ??
          10000;
      }
    } else {
      opts.thinkingEnabled = false;
    }

    return streamAnthropic(model as Model<"anthropic-messages">, context, opts);
  };
}

function resolveAnthropicVertexSdkBaseUrl(baseUrl?: string): string | undefined {
  const trimmed = baseUrl?.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const url = new URL(trimmed);
    const normalizedPath = url.pathname.replace(/\/+$/, "");
    if (!normalizedPath || normalizedPath === "") {
      url.pathname = "/v1";
      return url.toString().replace(/\/$/, "");
    }
    if (!normalizedPath.endsWith("/v1")) {
      url.pathname = `${normalizedPath}/v1`;
      return url.toString().replace(/\/$/, "");
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

export function createAnthropicVertexStreamFnForModel(
  model: { baseUrl?: string },
  env: NodeJS.ProcessEnv = process.env,
): StreamFn {
  return createAnthropicVertexStreamFn(
    resolveAnthropicVertexProjectId(env),
    resolveAnthropicVertexClientRegion({
      baseUrl: model.baseUrl,
      env,
    }),
    resolveAnthropicVertexSdkBaseUrl(model.baseUrl),
  );
}

export const __testing = { clientWithRequestBetas };
