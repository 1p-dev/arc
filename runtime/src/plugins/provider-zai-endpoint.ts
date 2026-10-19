import { curatedRowsForProvider } from "../catalog/curated-models.js";
import { withTimeout } from "../infra/timeout.js";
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

async function readZaiError(res: Response): Promise<{ errorCode?: string; errorMessage?: string }> {
  try {
    const json = (await res.json()) as {
      error?: { code?: unknown; message?: unknown };
      msg?: unknown;
      message?: unknown;
    };
    const code = json?.error?.code;
    const msg = json?.error?.message ?? json?.msg ?? json?.message;
    return {
      errorCode: typeof code === "string" ? code : typeof code === "number" ? String(code) : undefined,
      errorMessage: typeof msg === "string" ? msg : undefined,
    };
  } catch {
    return {};
  }
}

async function probeZaiChatCompletions(params: {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  timeoutMs: number;
  fetchFn?: typeof fetch;
}): Promise<ProbeResult> {
  const fetchFn = params.fetchFn ?? fetch;
  try {
    // The deadline covers reading the error reply, not only its headers.
    return await withTimeout(
      async (signal): Promise<ProbeResult> => {
        const res = await fetchFn(`${params.baseUrl}/chat/completions`, {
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
          signal,
        });
        if (res.ok) {
          return { ok: true };
        }
        return { ok: false, status: res.status, ...(await readZaiError(res)) };
      },
      { timeoutMs: params.timeoutMs, label: "Z.AI endpoint probe" },
    );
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

  // What to probe with, read from the catalogue now: the recommended Z.AI row
  // first, then every other current row in catalogue order, so a key or plan
  // that lacks the recommended model still finds one it has. With no rows there
  // is nothing to probe for, so detection answers nothing.
  const recommended = zaiDefaultModelId();
  const modelIds = [
    ...(recommended ? [recommended] : []),
    ...curatedRowsForProvider("zai")
      .filter((row) => row.api !== undefined && row.id !== recommended)
      .map((row) => row.id),
  ];
  if (modelIds.length === 0) {
    return null;
  }

  const timeoutMs = params.timeoutMs ?? 5_000;
  const endpoints: Array<{ endpoint: ZaiEndpointId; baseUrl: string; label: string }> = [
    { endpoint: "global", baseUrl: ZAI_GLOBAL_BASE_URL, label: "Global endpoint" },
    { endpoint: "cn", baseUrl: ZAI_CN_BASE_URL, label: "CN endpoint" },
    { endpoint: "coding-global", baseUrl: ZAI_CODING_GLOBAL_BASE_URL, label: "Coding Plan endpoint" },
    { endpoint: "coding-cn", baseUrl: ZAI_CODING_CN_BASE_URL, label: "Coding Plan CN endpoint" },
  ];
  const probeCandidates: ZaiDetectedEndpoint[] = endpoints
    .filter((entry) => !params.endpoint || entry.endpoint === params.endpoint)
    .flatMap((entry) =>
      modelIds.map((modelId) => ({
        endpoint: entry.endpoint,
        baseUrl: entry.baseUrl,
        modelId,
        note:
          modelId === modelIds[0]
            ? `Verified ${modelId} on ${entry.endpoint} endpoint.`
            : `${entry.label} verified, but this key or plan does not expose ${modelIds[0]} there. Defaulting to ${modelId}.`,
      })),
    );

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
