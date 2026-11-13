import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AZURE_KEY_HEADER, endpointKeyHeader, withEndpointKeyHeader } from "./endpoint-key-header.js";
import { completeSimple, getBuiltInApiProvider } from "./pi-api-registry.js";

/**
 * A custom endpoint's key travels in the header the endpoint names, filled
 * from the call's key, the provider connection's, and never from the config
 * (plan one-provider-connection, header keys; 2026-11-13). Azure OpenAI and
 * Azure AI Foundry name `api-key`; the CLI used to write the key there as a
 * config header, which is now retired and removed on load.
 */

const KEY = "fixture-azure-connection-key"; // secret-scan-ok: fake fixture

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the header an endpoint takes its key in", () => {
  it("is Azure's api-key on an Azure OpenAI or Foundry resource, and none elsewhere", () => {
    for (const baseUrl of [
      "https://my-resource.openai.azure.com/openai/v1",
      "https://my-resource.services.ai.azure.com/openai/v1",
      "https://my-resource.cognitiveservices.azure.com/openai/v1",
      "https://MY-RESOURCE.OPENAI.AZURE.COM/openai/v1",
      "https://my-resource.openai.azure.us/openai/v1",
      "https://my-resource.openai.azure.cn/openai/v1",
    ]) {
      expect(endpointKeyHeader(baseUrl), baseUrl).toBe(AZURE_KEY_HEADER);
    }
    for (const baseUrl of [
      "https://api.openai.com/v1",
      "https://openai.azure.com.attacker.example/v1",
      "https://my-resource.openai.azure.com.attacker.example/v1",
      "https://attacker.example/openai.azure.com",
      "https://my-resource.openai.azure.com@attacker.example/v1", // pii-ok: hostile URL fixture, no address
      "https://attacker.example\\.openai.azure.com/v1",
      "https://openai.azure.com/v1",
      "http://my-resource.openai.azure.com/openai/v1",
      "not a url",
      undefined,
    ]) {
      expect(endpointKeyHeader(baseUrl), String(baseUrl)).toBeUndefined();
    }
  });

  it("carries the call's own key, keeps a header the caller set, and adds nothing without a key", () => {
    const azure = { baseUrl: "https://my-resource.openai.azure.com/openai/v1" };
    expect(withEndpointKeyHeader(azure, { apiKey: KEY, headers: { "x-tenant": "t1" } })?.headers).toEqual({
      "x-tenant": "t1",
      "api-key": KEY,
    });
    const own = { apiKey: KEY, headers: { "Api-Key": "caller-set" } };
    expect(withEndpointKeyHeader(azure, own)).toBe(own);
    const keyless = { headers: { "x-tenant": "t1" } };
    expect(withEndpointKeyHeader(azure, keyless)).toBe(keyless);
    const elsewhere = { apiKey: KEY };
    expect(withEndpointKeyHeader({ baseUrl: "https://api.openai.com/v1" }, elsewhere)).toBe(elsewhere);
  });
});

describe("an Azure endpoint's call", () => {
  function azureModel(api: Api): Model<Api> {
    return {
      id: "gpt-4.1",
      name: "gpt-4.1",
      api,
      provider: "custom-my-resource-openai-azure-com",
      baseUrl: "https://my-resource.openai.azure.com/openai/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
    } as Model<Api>;
  }
  const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };

  /** The headers of the one request the call makes, which the stub refuses. */
  async function sentHeaders(run: () => Promise<unknown>): Promise<Headers> {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: "refused by the fixture" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await run();
    expect(fetchMock).toHaveBeenCalled();
    const init = fetchMock.mock.calls[0] as unknown as [unknown, RequestInit | undefined];
    return new Headers(init[1]?.headers);
  }

  it("sends the connection's key in api-key, on chat's path and the gateway's raw inference alike", async () => {
    for (const api of ["openai-completions", "openai-responses"] as const) {
      const model = azureModel(api);
      const viaRegistry = await sentHeaders(() => completeSimple(model, context, { apiKey: KEY, maxRetries: 0 }));
      expect(viaRegistry.get("api-key"), api).toBe(KEY);
      const raw = getBuiltInApiProvider(api);
      const viaRaw = await sentHeaders(() =>
        raw!.streamSimple(model, context, { apiKey: KEY, maxRetries: 0 }).result(),
      );
      expect(viaRaw.get("api-key"), api).toBe(KEY);
    }
  });
});
