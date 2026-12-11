import * as providerAuth from "player-one/plugin-sdk/provider-auth";
import { openaiCodexDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "player-one/plugin-sdk/virtual-account-adapter";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../cliproxy/src/virtual-account-errors.js";
import { buildOpenAICodexImageGenerationProvider } from "./codex-image-generation-provider.js";

/** A ChatGPT access token is a JWT whose auth claim carries the account id. */
function fakeCodexAccessToken(accountId?: string): string {
  const claims = accountId
    ? { "https://api.openai.com/auth": { chatgpt_account_id: accountId } }
    : { "https://api.openai.com/auth": {} };
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  return `header.${payload}.signature`;
}

function sseStream(events: unknown[]): string {
  return `${events.map((event) => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
}

function imageDoneEvent(result: string, extra: Record<string, unknown> = {}) {
  return {
    type: "response.output_item.done",
    item: {
      id: "ig_1",
      type: "image_generation_call",
      status: "generating",
      action: "generate",
      output_format: "png",
      result,
      ...extra,
    },
  };
}

function mockCodexAuth(accountId?: string) {
  return vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
    apiKey: fakeCodexAccessToken(accountId),
    source: "profile:openai-codex",
    mode: "oauth",
  });
}

describe("OpenAI Codex image-generation provider", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
  });

  it("generates PNG buffers from the ChatGPT Responses stream", async () => {
    const resolveApiKeySpy = mockCodexAuth("acct-123");
    const b64 = Buffer.from("png-data").toString("base64");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      text: async () =>
        sseStream([
          { type: "response.created" },
          { type: "response.image_generation_call.partial_image", partial_image_b64: b64 },
          imageDoneEvent(b64, { revised_prompt: "revised", size: "1254x1254" }),
          { type: "response.completed", response: { status: "completed", output: [] } },
        ]),
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = buildOpenAICodexImageGenerationProvider();
    const authStore = { version: 1, profiles: {} };
    const result = await provider.generateImage({
      provider: "openai-codex",
      model: "gpt-image-2",
      prompt: "draw a cat",
      cfg: {},
      authStore,
    });

    expect(resolveApiKeySpy).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai-codex", store: authStore }),
    );

    const expectedHostModel = openaiCodexDefaultModelRef()?.split("/")[1];
    expect(expectedHostModel).toBeTruthy();

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(init.headers["chatgpt-account-id"]).toBe("acct-123");
    expect(init.headers.authorization).toMatch(/^Bearer header\./);

    const body = JSON.parse(init.body);
    expect(body.model).toBe(expectedHostModel);
    // The backend rejects stream:false with a 400, so this is load-bearing.
    expect(body.stream).toBe(true);
    expect(body.store).toBe(false);
    expect(body.tools).toEqual([{ type: "image_generation", output_format: "png" }]);

    // Only the completed item becomes an image; the partial_image frame repeats
    // the same bytes mid-render and must not surface as a second asset.
    expect(result.images).toHaveLength(1);
    expect(result.images[0].buffer.toString()).toBe("png-data");
    expect(result.images[0].mimeType).toBe("image/png");
    expect(result.images[0].revisedPrompt).toBe("revised");
    expect(result.model).toBe("gpt-image-2");
  });

  it("sends reference images as input_image content for edits", async () => {
    mockCodexAuth("acct-123");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => sseStream([imageDoneEvent(Buffer.from("edited").toString("base64"), { action: "edit" })]),
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = buildOpenAICodexImageGenerationProvider();
    const result = await provider.generateImage({
      provider: "openai-codex",
      model: "gpt-image-2",
      prompt: "make it blue",
      cfg: {},
      inputImages: [{ buffer: Buffer.from("ref-bytes"), mimeType: "image/png" }],
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.input[0].content).toEqual([
      { type: "input_text", text: "make it blue" },
      {
        type: "input_image",
        image_url: `data:image/png;base64,${Buffer.from("ref-bytes").toString("base64")}`,
      },
    ]);
    expect(result.images[0].buffer.toString()).toBe("edited");
  });

  it("fails clearly when the credential carries no account id claim", async () => {
    mockCodexAuth(undefined);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const provider = buildOpenAICodexImageGenerationProvider();
    await expect(
      provider.generateImage({
        provider: "openai-codex",
        model: "gpt-image-2",
        prompt: "draw a cat",
        cfg: {},
      }),
    ).rejects.toThrow(/chatgpt_account_id/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports a text-only answer as a failed generation rather than returning nothing", async () => {
    mockCodexAuth("acct-123");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        text: async () =>
          sseStream([
            {
              type: "response.output_item.done",
              item: { type: "message", role: "assistant", content: [] },
            },
            { type: "response.completed", response: { status: "completed", output: [] } },
          ]),
      }),
    );

    const provider = buildOpenAICodexImageGenerationProvider();
    await expect(
      provider.generateImage({
        provider: "openai-codex",
        model: "gpt-image-2",
        prompt: "something refused",
        cfg: {},
      }),
    ).rejects.toThrow(/no image/i);
  });

  it("surfaces the stream error message when the response fails mid-stream", async () => {
    mockCodexAuth("acct-123");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        text: async () => sseStream([{ type: "response.failed", error: { message: "moderation_blocked" } }]),
      }),
    );

    const provider = buildOpenAICodexImageGenerationProvider();
    await expect(
      provider.generateImage({
        provider: "openai-codex",
        model: "gpt-image-2",
        prompt: "blocked",
        cfg: {},
      }),
    ).rejects.toThrow(/moderation_blocked/);
  });

  it("does not advertise geometry overrides the ChatGPT surface ignores", () => {
    // Verified live 2026-08-13: requesting size 1024x1536 / quality high still
    // returned 1254x1254 / low. Declaring support would promise the caller
    // something the backend silently drops.
    const { capabilities } = buildOpenAICodexImageGenerationProvider();
    expect(capabilities.generate.supportsSize).toBe(false);
    expect(capabilities.generate.supportsAspectRatio).toBe(false);
    expect(capabilities.generate.supportsResolution).toBe(false);
    expect(capabilities.edit.enabled).toBe(true);
  });

  it("routes virtual via openai-codex accounts through resolveOutboundTransport with a single Authorization header and host model on /v1/responses", async () => {
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    const expectedHostModel = openaiCodexDefaultModelRef()?.split("/")[1];
    expect(expectedHostModel).toBeTruthy();
    const clientKey = "cpa-opaque-client-key-not-a-jwt"; // secret-scan-ok: unit test fixture
    vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
      apiKey: clientKey,
      profileId: "openai-codex:via:cliproxy:a6",
      source: "profile:openai-codex:via:cliproxy:a6",
      mode: "api-key",
    });
    const b64 = Buffer.from("via-png").toString("base64");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(sseStream([imageDoneEvent(b64)]), {
        status: 200,
        headers: { "content-type": "text/event-stream", "x-cpa-trace-id": "20261204000000-abcdef0123456789-req-66" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const authStore = {
      version: 1,
      profiles: {
        "cliproxy:default": {
          type: "api_key" as const,
          provider: "cliproxy",
          key: clientKey,
        },
        "openai-codex:via:cliproxy:a6": {
          type: "api_key" as const,
          provider: "openai-codex",
          key: clientKey,
          accountKind: "subscription" as const,
          servedModels: [expectedHostModel!, "gpt-image-2"],
          servedKinds: ["chat" as const, "image-generation" as const],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a6",
            ref: "auth-codex-6",
            label: "CLIProxyAPI",
          },
        },
      },
    };

    const provider = buildOpenAICodexImageGenerationProvider();
    const result = await provider.generateImage({
      provider: "openai-codex",
      model: "gpt-image-2",
      prompt: "draw a lighthouse",
      cfg: { models: { providers: { cliproxy: { baseUrl: "http://127.0.0.1:8317/v1", models: [] } } } },
      authStore,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8317/v1/responses");
    const headers = init.headers as Record<string, string>;
    expect(headers["chatgpt-account-id"]).toBeUndefined();
    // Regression guard (T-1205 Bug A1): `transport.headers` carries `Authorization`
    // (capital A); merging with lowercase `authorization` used to produce BOTH keys,
    // which Node's `new Headers()` joins into `Bearer <k>, Bearer <k>` -> 401.
    const authHeaderKeys = Object.keys(headers).filter((k) => k.toLowerCase() === "authorization");
    expect(authHeaderKeys).toEqual(["authorization"]);
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${clientKey}`);
    // Regression guard (T-1205 Bug A2): `/v1/responses` must receive the Codex chat
    // host model (`a6/<hostModel>`), never `a6/gpt-image-2` (rejected with 503).
    const body = JSON.parse(String(init.body)) as {
      model: string;
      tools: Array<{ type: string; output_format: string }>;
    };
    expect(body.model).toBe(`a6/${expectedHostModel}`);
    expect(body.model).not.toBe("a6/gpt-image-2");
    expect(body.tools).toEqual([{ type: "image_generation", output_format: "png" }]);
    expect(result.images).toHaveLength(1);
    expect(result.images[0].buffer.toString()).toBe("via-png");
    expect(result.model).toBe("gpt-image-2");
  });

  it("preserves reference-image edits over virtual via openai-codex transport with a single Authorization header", async () => {
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    const expectedHostModel = openaiCodexDefaultModelRef()?.split("/")[1];
    expect(expectedHostModel).toBeTruthy();
    const clientKey = "cpa-edit-client-key"; // secret-scan-ok: unit test fixture
    vi.spyOn(providerAuth, "resolveApiKeyForProvider").mockResolvedValue({
      apiKey: clientKey,
      profileId: "openai-codex:via:cliproxy:a6",
      source: "profile:openai-codex:via:cliproxy:a6",
      mode: "api-key",
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(sseStream([imageDoneEvent(Buffer.from("via-edited").toString("base64"), { action: "edit" })]), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const authStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key" as const, provider: "cliproxy", key: clientKey },
        "openai-codex:via:cliproxy:a6": {
          type: "api_key" as const,
          provider: "openai-codex",
          key: clientKey,
          accountKind: "subscription" as const,
          servedModels: [expectedHostModel!, "gpt-image-2"],
          servedKinds: ["chat" as const, "image-generation" as const],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a6",
            ref: "auth-codex-6",
            label: "CLIProxyAPI",
          },
        },
      },
    };

    const provider = buildOpenAICodexImageGenerationProvider();
    const result = await provider.generateImage({
      provider: "openai-codex",
      model: "gpt-image-2",
      prompt: "turn into a poster",
      cfg: { models: { providers: { cliproxy: { baseUrl: "http://127.0.0.1:8317/v1", models: [] } } } },
      authStore,
      inputImages: [{ buffer: Buffer.from("ref-photo"), mimeType: "image/jpeg" }],
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8317/v1/responses");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${clientKey}`);
    const body = JSON.parse(String(init.body)) as {
      model: string;
      input: Array<{ content: unknown[] }>;
    };
    expect(body.model).toBe(`a6/${expectedHostModel}`);
    expect(body.input[0]?.content).toEqual([
      { type: "input_text", text: "turn into a poster" },
      {
        type: "input_image",
        image_url: `data:image/jpeg;base64,${Buffer.from("ref-photo").toString("base64")}`,
      },
    ]);
    expect(result.images[0]?.buffer.toString()).toBe("via-edited");
  });
});
