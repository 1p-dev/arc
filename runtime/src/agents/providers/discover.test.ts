import { afterEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { discoverProviderModels } from "./discover.js";
import { clearVirtualAccountAdaptersForTests, registerVirtualAccountAdapter } from "./virtual-account-adapter.js";

// discover.ts uses raw `fetch` (unlike discoverOpenAICompatibleLocalModels, which
// no-ops under VITEST), so a stubbed fetch exercises the real parse + diagnostics.

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("discoverProviderModels", () => {
  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    vi.unstubAllGlobals();
  });

  it("parses OpenAI-compatible /models ids", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ data: [{ id: "model-a" }, { id: "model-b" }] })),
    );
    const result = await discoverProviderModels({
      type: "openai_compat",
      api: "openai-completions",
      baseUrl: "http://h/v1",
    });
    expect(result).toMatchObject({ reachable: true, status: 200 });
    expect(result.models).toEqual(["model-a", "model-b"]);
  });

  it("parses native Ollama /api/tags names", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ models: [{ name: "llama3" }, { name: "qwen2" }] })),
    );
    const result = await discoverProviderModels({
      type: "ollama",
      baseUrl: "http://localhost:11434",
    });
    expect(result.models).toEqual(["llama3", "qwen2"]);
  });

  it("dedupes and trims ids, dropping blanks", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ data: [{ id: " a " }, { id: "a" }, { id: "" }, {}] })),
    );
    const result = await discoverProviderModels({ type: "openai_compat", baseUrl: "http://h/v1" });
    expect(result.models).toEqual(["a"]);
  });

  it("sends the apiKey as a bearer token when provided", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ data: [{ id: "x" }] }));
    vi.stubGlobal("fetch", fetchMock);
    await discoverProviderModels({ type: "openai_compat", baseUrl: "http://h/v1" }, { apiKey: "sk-secret" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://h/v1/models");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-secret");
  });

  it("omits the Authorization header when no key is given", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ data: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await discoverProviderModels({ type: "openai_compat", baseUrl: "http://h/v1" });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.headers).toBeUndefined();
  });

  it("flags 401 as authRequired with no models", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 401 })),
    );
    const result = await discoverProviderModels({ type: "openai_compat", baseUrl: "http://h/v1" });
    expect(result).toMatchObject({ reachable: true, status: 401, authRequired: true });
    expect(result.models).toEqual([]);
  });

  it("reports a network failure as not reachable (never throws)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    const result = await discoverProviderModels({ type: "openai_compat", baseUrl: "http://h/v1" });
    expect(result.reachable).toBe(false);
    expect(result.error).toMatch(/ECONNREFUSED/);
    expect(result.models).toEqual([]);
  });

  it("returns 'no endpoint' for a curated provider with no operator baseUrl", async () => {
    const result = await discoverProviderModels({ type: "anthropic" });
    expect(result.reachable).toBe(false);
    expect(result.error).toMatch(/no operator endpoint/);
    expect(result.models).toEqual([]);
  });

  it("lists a CLIProxyAPI router's models once, without its per-account prefixed copies (router S4)", async () => {
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
    const data = { data: [{ id: "claude-opus-5-5" }, { id: "a1/claude-opus-5-5" }, { id: "meta/llama-3" }] };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(data)),
    );
    const router = await discoverProviderModels({
      type: "cliproxy",
      api: "openai-completions",
      baseUrl: "http://h/v1",
    });
    expect(router.models).toEqual(["claude-opus-5-5", "meta/llama-3"]);
    const other = await discoverProviderModels({
      type: "openai_compat",
      api: "openai-completions",
      baseUrl: "http://h/v1",
    });
    expect(other.models).toEqual(["claude-opus-5-5", "a1/claude-opus-5-5", "meta/llama-3"]);
  });
});
