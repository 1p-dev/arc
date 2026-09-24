import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { detectZaiEndpoint } from "./zai-endpoint-detect.js";

// Detection probes with Z.AI's recommended catalogue row first, then each other
// current row in catalogue order. Both are read by role.
const ZAI_DEFAULT_MODEL_ID = realCatalogue.recommended("zai").id;
const ZAI_OTHER_MODEL_ID = realCatalogue.where(
  "a dispatchable zai row that is not the recommended one",
  (row) => row.provider === "zai" && row.api !== undefined && row.id !== ZAI_DEFAULT_MODEL_ID,
).id;

type FetchResponse = { status: number; body?: unknown };

function makeFetch(map: Record<string, FetchResponse>) {
  return (async (url: string, init?: RequestInit) => {
    const rawBody = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const entry = map[`${url}::${rawBody?.model ?? ""}`] ?? map[url];
    if (!entry) {
      throw new Error(`unexpected url: ${url} model=${String(rawBody?.model ?? "")}`);
    }
    const json = entry.body ?? {};
    return new Response(JSON.stringify(json), {
      status: entry.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

describe("detectZaiEndpoint", () => {
  it("resolves preferred/fallback endpoints and null when probes fail", async () => {
    const scenarios: Array<{
      endpoint?: "global" | "cn" | "coding-global" | "coding-cn";
      responses: Record<string, { status: number; body?: unknown }>;
      expected: { endpoint: string; modelId: string } | null;
    }> = [
      {
        responses: {
          [`https://api.z.ai/api/paas/v4/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: {
            status: 200,
          },
        },
        expected: { endpoint: "global", modelId: ZAI_DEFAULT_MODEL_ID },
      },
      {
        responses: {
          [`https://api.z.ai/api/paas/v4/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: {
            status: 404,
            body: { error: { message: "not found" } },
          },
          [`https://api.z.ai/api/paas/v4/chat/completions::${ZAI_OTHER_MODEL_ID}`]: {
            status: 404,
            body: { error: { message: "not found" } },
          },
          [`https://open.bigmodel.cn/api/paas/v4/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: {
            status: 200,
          },
        },
        expected: { endpoint: "cn", modelId: ZAI_DEFAULT_MODEL_ID },
      },
      {
        responses: {
          [`https://api.z.ai/api/paas/v4/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: {
            status: 404,
          },
          [`https://api.z.ai/api/paas/v4/chat/completions::${ZAI_OTHER_MODEL_ID}`]: { status: 404 },
          [`https://open.bigmodel.cn/api/paas/v4/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: {
            status: 404,
          },
          [`https://open.bigmodel.cn/api/paas/v4/chat/completions::${ZAI_OTHER_MODEL_ID}`]: { status: 404 },
          [`https://api.z.ai/api/coding/paas/v4/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: {
            status: 200,
          },
        },
        expected: { endpoint: "coding-global", modelId: ZAI_DEFAULT_MODEL_ID },
      },
      {
        endpoint: "coding-global",
        responses: {
          [`https://api.z.ai/api/coding/paas/v4/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: {
            status: 404,
            body: { error: { message: `${ZAI_DEFAULT_MODEL_ID} unavailable` } },
          },
          [`https://api.z.ai/api/coding/paas/v4/chat/completions::${ZAI_OTHER_MODEL_ID}`]: { status: 200 },
        },
        expected: { endpoint: "coding-global", modelId: ZAI_OTHER_MODEL_ID },
      },
      {
        endpoint: "coding-cn",
        responses: {
          [`https://open.bigmodel.cn/api/coding/paas/v4/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: {
            status: 200,
          },
        },
        expected: { endpoint: "coding-cn", modelId: ZAI_DEFAULT_MODEL_ID },
      },
      {
        endpoint: "coding-cn",
        responses: {
          [`https://open.bigmodel.cn/api/coding/paas/v4/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: {
            status: 404,
            body: { error: { message: `${ZAI_DEFAULT_MODEL_ID} unavailable` } },
          },
          [`https://open.bigmodel.cn/api/coding/paas/v4/chat/completions::${ZAI_OTHER_MODEL_ID}`]: {
            status: 200,
          },
        },
        expected: { endpoint: "coding-cn", modelId: ZAI_OTHER_MODEL_ID },
      },
      {
        responses: {
          [`https://api.z.ai/api/paas/v4/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: {
            status: 401,
          },
          [`https://api.z.ai/api/paas/v4/chat/completions::${ZAI_OTHER_MODEL_ID}`]: { status: 401 },
          [`https://open.bigmodel.cn/api/paas/v4/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: {
            status: 401,
          },
          [`https://open.bigmodel.cn/api/paas/v4/chat/completions::${ZAI_OTHER_MODEL_ID}`]: { status: 401 },
          [`https://api.z.ai/api/coding/paas/v4/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: {
            status: 401,
          },
          [`https://api.z.ai/api/coding/paas/v4/chat/completions::${ZAI_OTHER_MODEL_ID}`]: { status: 401 },
          [`https://open.bigmodel.cn/api/coding/paas/v4/chat/completions::${ZAI_DEFAULT_MODEL_ID}`]: {
            status: 401,
          },
          [`https://open.bigmodel.cn/api/coding/paas/v4/chat/completions::${ZAI_OTHER_MODEL_ID}`]: { status: 401 },
        },
        expected: null,
      },
    ];

    for (const scenario of scenarios) {
      const detected = await detectZaiEndpoint({
        apiKey: "sk-test", // pragma: allowlist secret
        ...(scenario.endpoint ? { endpoint: scenario.endpoint } : {}),
        fetchFn: makeFetch(scenario.responses),
      });

      if (scenario.expected === null) {
        expect(detected).toBeNull();
      } else {
        expect(detected?.endpoint).toBe(scenario.expected.endpoint);
        expect(detected?.modelId).toBe(scenario.expected.modelId);
      }
    }
  });
});
