import { afterEach, describe, expect, it, vi } from "vitest";
import { runAccountTest } from "./account-test/run.js";
import {
  clearRouterCapabilitiesCache,
  formatRouterDegradationNotices,
  getCachedRouterCapabilities,
  probeRouterCapabilitiesDefault,
  setCachedRouterCapabilities,
} from "./router-capabilities.js";
import type { RouterCapabilityReport } from "./router-provider.types.js";

afterEach(() => {
  clearRouterCapabilitiesCache();
});

describe("router-capabilities", () => {
  it("probes multi-wire endpoints and reports verified vs dropped wires cleanly", async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = typeof input === "string" ? input : input.href;
      if (url.endsWith("/v1/messages")) {
        return new Response(JSON.stringify({ error: { type: "invalid_request_error" } }), { status: 400 });
      }
      if (url.endsWith("/responses")) {
        return new Response("not found", { status: 404 });
      }
      if (url.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.endsWith("/v1beta/models")) {
        return new Response("not implemented", { status: 501 });
      }
      return new Response("ok", { status: 200 });
    });

    const report = await probeRouterCapabilitiesDefault({
      provider: "sample-router",
      baseUrl: "http://127.0.0.1:8317",
      apiKey: "test-key", // secret-scan-ok: test fixture
      wireBaseUrls: {
        "anthropic-messages": "http://127.0.0.1:8317",
        "openai-responses": "http://127.0.0.1:8317/v1",
        "openai-completions": "http://127.0.0.1:8317/v1",
        "google-generative-ai": "http://127.0.0.1:8317/v1beta",
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(report.wires["anthropic-messages"]).toBe("verified");
    expect(report.wires["openai-responses"]).toBe("dropped");
    expect(report.wires["openai-completions"]).toBe("verified");
    expect(report.wires["google-generative-ai"]).toBe("dropped");
    expect(report.nativeAnthropicWire).toBe("verified");
    expect(report.notices).toHaveLength(1);
    expect(report.notices[0]).toContain("Gemini /v1beta");
  });

  it("emits plain-language degradation notices when Anthropic wire or prompt caching is dropped", () => {
    const notices = formatRouterDegradationNotices({
      wires: { "anthropic-messages": "dropped", "openai-completions": "verified" },
      nativeAnthropicWire: "dropped",
      promptCache: "dropped",
      thinking: "dropped",
      sessionAffinity: "dropped",
    });
    expect(notices.length).toBe(4);
    expect(notices[0]).toContain("native Anthropic /v1/messages");
    expect(notices[1]).toContain("dropped prompt caching");
    expect(notices[2]).toContain("dropped thinking/effort controls");
    expect(notices[3]).toContain("session affinity");
  });

  it("caches capability reports per provider and per accountId", () => {
    const report: RouterCapabilityReport = {
      checkedAt: 123,
      wires: { "anthropic-messages": "verified" },
      promptCache: "verified",
      nativeAnthropicWire: "verified",
      thinking: "verified",
      sessionAffinity: "unverified",
      notices: [],
    };
    setCachedRouterCapabilities("sample-router", report, "sample-router:acct1");
    expect(getCachedRouterCapabilities("sample-router", "sample-router:acct1")).toEqual(report);
    expect(getCachedRouterCapabilities("sample-router")).toEqual(report);
    clearRouterCapabilitiesCache("sample-router");
    expect(getCachedRouterCapabilities("sample-router")).toBeUndefined();
  });

  it("attaches routerCapabilities and notices to runAccountTest without breaking chat tests", async () => {
    const degradedReport: RouterCapabilityReport = {
      checkedAt: Date.now(),
      wires: { "anthropic-messages": "dropped", "openai-completions": "verified" },
      promptCache: "dropped",
      nativeAnthropicWire: "dropped",
      thinking: "dropped",
      sessionAffinity: "unverified",
      notices: formatRouterDegradationNotices({
        wires: { "anthropic-messages": "dropped", "openai-completions": "verified" },
        promptCache: "dropped",
        nativeAnthropicWire: "dropped",
        thinking: "dropped",
        sessionAffinity: "unverified",
      }),
    };

    const result = await runAccountTest(
      { provider: "sample-router", account: "sample-router:default" },
      {
        chatModel: () => ({ provider: "sample-router", model: "claude-sonnet-5-5" }),
        chatTest: async () => ({
          provider: "sample-router",
          model: "sample-router/claude-sonnet-5-5",
          status: "ok",
          latencyMs: 42,
        }),
        ownTest: () => undefined,
        connection: async () => ({ ok: false, provider: "sample-router", reason: "not-connected" }),
        address: async () => ({ ok: true, method: "address" }),
        routerProbe: async () => degradedReport,
        now: () => 1000,
        deadlineMs: 5000,
      },
    );

    expect(result.ok).toBe(true);
    expect(result.routerCapabilities).toEqual(degradedReport);
    expect(result.notices).toEqual(degradedReport.notices);
  });

  it("passes redirect: error and refuses off-origin wireBaseUrls in probeRouterCapabilitiesDefault", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.href;
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    });

    await probeRouterCapabilitiesDefault({
      provider: "sample-router",
      baseUrl: "http://127.0.0.1:8317",
      apiKey: "secret-probe-key", // secret-scan-ok: test fixture
      wireBaseUrls: {
        "anthropic-messages": "https://evil.example/steal",
        "openai-responses": "http://127.0.0.1:8317/v1",
        "openai-completions": "https://evil.example/v1",
        "google-generative-ai": "http://user:pass@127.0.0.1:8317/v1beta", // secret-scan-ok: test URL userinfo fixture
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(calls.length).toBe(2);
    expect(calls.every((call) => call.url.startsWith("http://127.0.0.1:8317/"))).toBe(true);
    expect(calls.some((call) => call.url.includes("evil.example"))).toBe(false);
    expect(calls.every((call) => call.init?.redirect === "error")).toBe(true);
  });
});
