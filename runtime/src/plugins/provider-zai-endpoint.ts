import { fetchWithTimeout } from "../utils/fetch-timeout.js";
import {
  ZAI_CN_BASE_URL,
  ZAI_CODING_CN_BASE_URL,
  ZAI_CODING_GLOBAL_BASE_URL,
  ZAI_GLOBAL_BASE_URL,
  zaiDefaultModelId,
} from "./provider-model-definitions.js";

export type ZaiEndpointId = "global" | "cn" | "coding-global" | "coding-cn";

export type ZaiDetectedEndpoint = {
  endpoint: ZaiEndpointId;
  /** Provider baseUrl to store in config. */
  baseUrl: string;
  /** Recommended default model id for that endpoint. */
  modelId: string;
  /** Human-readable note explaining the choice. */
  note: string;
};

type ProbeResult =
  | { ok: true }
  | {
      ok: false;
      status?: number;
      errorCode?: string;
      errorMessage?: string;
    };

async function probeZaiChatCompletions(params: {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  timeoutMs: number;
  fetchFn?: typeof fetch;
}): Promise<ProbeResult> {
  try {
    const res = await fetchWithTimeout(
      `${params.baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${params.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: params.modelId,
          stream: false,
          max_tokens: 1,
          messages: [{ role: "user", content: "ping" }],
        }),
      },
      params.timeoutMs,
      params.fetchFn,
    );

    if (res.ok) {
      return { ok: true };
    }

    let errorCode: string | undefined;
    let errorMessage: string | undefined;
    try {
      const json = (await res.json()) as {
        error?: { code?: unknown; message?: unknown };
        msg?: unknown;
        message?: unknown;
      };
      const code = json?.error?.code;
      const msg = json?.error?.message ?? json?.msg ?? json?.message;
      if (typeof code === "string") {
        errorCode = code;
      } else if (typeof code === "number") {
        errorCode = String(code);
      }
      if (typeof msg === "string") {
        errorMessage = msg;
      }
    } catch {
      // ignore
    }

    return { ok: false, status: res.status, errorCode, errorMessage };
  } catch {
    return { ok: false };
  }
}

export async function detectZaiEndpoint(params: {
  apiKey: string;
  endpoint?: ZaiEndpointId;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<ZaiDetectedEndpoint | null> {
  // Never auto-probe in vitest; it would create flaky network behavior.
  if (process.env.VITEST && !params.fetchFn) {
    return null;
  }

  // The catalogue's recommended Z.AI row, read now. With none there is
  // nothing to probe for, so detection answers nothing.
  const ZAI_DEFAULT_MODEL_ID = zaiDefaultModelId();
  if (!ZAI_DEFAULT_MODEL_ID) {
    return null;
  }

  const timeoutMs = params.timeoutMs ?? 5_000;
  const probeCandidates = (() => {
    const generalDefault = [
      {
        endpoint: "global" as const,
        baseUrl: ZAI_GLOBAL_BASE_URL,
        modelId: ZAI_DEFAULT_MODEL_ID,
        note: `Verified ${ZAI_DEFAULT_MODEL_ID} on global endpoint.`,
      },
      {
        endpoint: "cn" as const,
        baseUrl: ZAI_CN_BASE_URL,
        modelId: ZAI_DEFAULT_MODEL_ID,
        note: `Verified ${ZAI_DEFAULT_MODEL_ID} on cn endpoint.`,
      },
    ];
    const generalFallback = [
      {
        endpoint: "global" as const,
        baseUrl: ZAI_GLOBAL_BASE_URL,
        modelId: "glm-5",
        note: `Global endpoint verified, but this key does not expose ${ZAI_DEFAULT_MODEL_ID}. Defaulting to GLM-5.`,
      },
      {
        endpoint: "cn" as const,
        baseUrl: ZAI_CN_BASE_URL,
        modelId: "glm-5",
        note: `CN endpoint verified, but this key does not expose ${ZAI_DEFAULT_MODEL_ID}. Defaulting to GLM-5.`,
      },
    ];
    const codingDefault = [
      {
        endpoint: "coding-global" as const,
        baseUrl: ZAI_CODING_GLOBAL_BASE_URL,
        modelId: ZAI_DEFAULT_MODEL_ID,
        note: `Verified ${ZAI_DEFAULT_MODEL_ID} on coding-global endpoint.`,
      },
      {
        endpoint: "coding-cn" as const,
        baseUrl: ZAI_CODING_CN_BASE_URL,
        modelId: ZAI_DEFAULT_MODEL_ID,
        note: `Verified ${ZAI_DEFAULT_MODEL_ID} on coding-cn endpoint.`,
      },
    ];
    const codingGlm5Fallback = [
      {
        endpoint: "coding-global" as const,
        baseUrl: ZAI_CODING_GLOBAL_BASE_URL,
        modelId: "glm-5",
        note: `Coding Plan endpoint verified, but this key/plan does not expose ${ZAI_DEFAULT_MODEL_ID} there. Defaulting to GLM-5.`,
      },
      {
        endpoint: "coding-cn" as const,
        baseUrl: ZAI_CODING_CN_BASE_URL,
        modelId: "glm-5",
        note: `Coding Plan CN endpoint verified, but this key/plan does not expose ${ZAI_DEFAULT_MODEL_ID} there. Defaulting to GLM-5.`,
      },
    ];
    const codingLegacyFallback = [
      {
        endpoint: "coding-global" as const,
        baseUrl: ZAI_CODING_GLOBAL_BASE_URL,
        modelId: "glm-4.7",
        note: "Coding Plan endpoint verified, but this key/plan exposes neither the current default nor GLM-5. Defaulting to GLM-4.7.",
      },
      {
        endpoint: "coding-cn" as const,
        baseUrl: ZAI_CODING_CN_BASE_URL,
        modelId: "glm-4.7",
        note: "Coding Plan CN endpoint verified, but this key/plan exposes neither the current default nor GLM-5. Defaulting to GLM-4.7.",
      },
    ];

    const general = [
      ...generalDefault.filter((candidate) => candidate.endpoint === "global"),
      ...generalFallback.filter((candidate) => candidate.endpoint === "global"),
      ...generalDefault.filter((candidate) => candidate.endpoint === "cn"),
      ...generalFallback.filter((candidate) => candidate.endpoint === "cn"),
    ];
    const coding = [
      ...codingDefault.filter((candidate) => candidate.endpoint === "coding-global"),
      ...codingGlm5Fallback.filter((candidate) => candidate.endpoint === "coding-global"),
      ...codingLegacyFallback.filter((candidate) => candidate.endpoint === "coding-global"),
      ...codingDefault.filter((candidate) => candidate.endpoint === "coding-cn"),
      ...codingGlm5Fallback.filter((candidate) => candidate.endpoint === "coding-cn"),
      ...codingLegacyFallback.filter((candidate) => candidate.endpoint === "coding-cn"),
    ];

    switch (params.endpoint) {
      case "global":
        return general.filter((candidate) => candidate.endpoint === "global");
      case "cn":
        return general.filter((candidate) => candidate.endpoint === "cn");
      case "coding-global":
        return coding.filter((candidate) => candidate.endpoint === "coding-global");
      case "coding-cn":
        return coding.filter((candidate) => candidate.endpoint === "coding-cn");
      default:
        return [...general, ...coding];
    }
  })();

  for (const candidate of probeCandidates) {
    const result = await probeZaiChatCompletions({
      baseUrl: candidate.baseUrl,
      apiKey: params.apiKey,
      modelId: candidate.modelId,
      timeoutMs,
      fetchFn: params.fetchFn,
    });
    if (result.ok) {
      return candidate;
    }
  }

  return null;
}
