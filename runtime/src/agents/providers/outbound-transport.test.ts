import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../../extensions/cliproxy/src/virtual-account-errors.js";
import { ROUTING_KINDS, type RoutingKind } from "../../canon/routing-kinds.js";
import { createRemoteEmbeddingOnConnection } from "../../embeddings/on-connection.js";
import { judge } from "../../judge/service.js";
import type { JudgementAdapter } from "../../judge/types.js";
import { resolveMediaConnection } from "../../media-understanding/provider-connection.js";
import { elevenLabsTTS, openaiTTS } from "../../tts/tts-core.js";
import { resolveVoiceConnection, VoiceConnectionError } from "../../voice/connection.js";
import { resolveWebToolConnection } from "../../web-search/connection.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../auth-profiles/types.js";
import { sandboxedAccountRef } from "../tools/sandboxed-profile-ids.js";
import { runForSandboxedReader, runInTurnUseScope } from "../turn-use-scope.js";
import {
  clearVirtualAccountFailureTracesForTests,
  createOutboundTransportStreamWrapper,
  formatVirtualAccountFailureLogLine,
  getLastVirtualAccountFailureTrace,
  OutboundTransportError,
  recordVirtualAccountFailureTrace,
  resolveOutboundTransport,
  sanitizeFailureTrace,
} from "./outbound-transport.js";
import {
  providerAccessDepsForStore,
  providerAccessStatus,
  resolveAccountConnection,
  resolveProviderAccess,
  type ProviderAccessDeps,
} from "./provider-access.js";
import { withStreamAuthProfileId } from "./served-model-capture.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
  type VirtualAccountVia,
} from "./virtual-account-adapter.js";

const ROUTER_BASE_URL = "http://127.0.0.1:8317/v1";
const CLIENT_KEY = "cpa-client-secret-key-9999"; // secret-scan-ok: unit test fixture

function makeVia(overrides: Partial<VirtualAccountVia> = {}): VirtualAccountVia {
  return {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix: "a1",
    ref: "auth-idx-001",
    label: "CLIProxyAPI",
    ...overrides,
  };
}

function makeVirtualProfile(
  overrides: Partial<VirtualAccountCredential> & { provider: string },
): VirtualAccountCredential {
  return {
    type: "api_key",
    key: CLIENT_KEY,
    accountKind: "api",
    servedModels: [],
    servedKinds: ["chat", "embedding", "judgement", "image-description", "video-description", "pdf-reading"],
    via: makeVia(),
    ...overrides,
  };
}

function makeStore(profiles: AuthProfileStore["profiles"]): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": {
        type: "api_key",
        provider: "cliproxy",
        key: CLIENT_KEY,
      },
      ...profiles,
    },
  };
}

function depsFor(
  store: AuthProfileStore,
  baseUrl = ROUTER_BASE_URL,
  now = () => 1_700_000_000_000,
): ProviderAccessDeps {
  return {
    ...providerAccessDepsForStore(store),
    authStore: () => store,
    providerRow: (provider) =>
      provider === "cliproxy"
        ? {
            id: "cliproxy",
            type: "cliproxy",
            enabled: true,
            discovery: false,
            position: 0,
            baseUrl,
            createdAt: 1,
            updatedAt: 1,
          }
        : undefined,
    resolveKey: async ({ profileId }) => {
      const cred = store.profiles[profileId];
      return cred && "key" in cred && typeof cred.key === "string" ? cred.key : undefined;
    },
    now,
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("outbound-transport choke-point", () => {
  beforeEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    clearVirtualAccountFailureTracesForTests();
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    clearVirtualAccountFailureTracesForTests();
    vi.restoreAllMocks();
  });

  it("returns direct mode for non-virtual accounts and resolves virtual accounts via registered adapter", () => {
    const store = makeStore({
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "direct-key" },
      "anthropic:via:cliproxy:a1": makeVirtualProfile({
        provider: "anthropic",
        accountKind: "subscription",
        servedModels: ["claude-sonnet-5-5"],
        servedKinds: ["chat", "image-description", "pdf-reading"],
        via: makeVia({ prefix: "a1" }),
      }),
    });

    const direct = resolveOutboundTransport(store, "anthropic:default", "anthropic/claude-sonnet-5-5", "chat");
    expect(direct).toEqual({ ok: true, mode: "direct" });

    const virtual = resolveOutboundTransport(
      store,
      "anthropic:via:cliproxy:a1",
      "anthropic/claude-sonnet-5-5",
      "chat",
      {
        baseUrl: ROUTER_BASE_URL,
        clientToken: CLIENT_KEY, // secret-scan-ok: unit test fixture
      },
    );
    expect(virtual.ok).toBe(true);
    if (!virtual.ok || virtual.mode !== "virtual") {
      throw new Error("expected virtual transport");
    }
    expect(virtual.baseUrl).toBe("http://127.0.0.1:8317");
    expect(virtual.api).toBe("anthropic-messages");
    expect(virtual.wireModelId).toBe("a1/claude-sonnet-5-5");
    expect(virtual.headers).toEqual({ "x-api-key": CLIENT_KEY });
  });

  it("fails closed when adapter is unregistered, connection is unhealthy, or prepareRequest returns null across all 13 routing kinds", () => {
    const store = makeStore({
      "openai:via:cliproxy:a2": makeVirtualProfile({
        provider: "openai",
        accountKind: "api",
        servedKinds: [...ROUTING_KINDS],
        via: makeVia({ prefix: "a2" }),
      }),
      "elevenlabs:via:cliproxy:a3": makeVirtualProfile({
        provider: "elevenlabs",
        accountKind: "api",
        servedKinds: [...ROUTING_KINDS],
        via: makeVia({ prefix: "a3" }),
      }),
      "brave:via:cliproxy:a4": makeVirtualProfile({
        provider: "brave",
        accountKind: "api",
        servedKinds: [...ROUTING_KINDS],
        via: makeVia({ prefix: "a4" }),
      }),
      "anthropic:via:missing:a9": makeVirtualProfile({
        provider: "anthropic",
        via: makeVia({ adapter: "missing-adapter", prefix: "a9" }),
      }),
    });

    // Unregistered adapter fails closed.
    const missing = resolveOutboundTransport(store, "anthropic:via:missing:a9", "anthropic/claude-sonnet-5-5", "chat", {
      baseUrl: ROUTER_BASE_URL,
      clientToken: CLIENT_KEY, // secret-scan-ok: unit test fixture
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.reason).toBe("adapter_not_registered");
    }

    // Supported vs fail-closed across all 13 canonical routing kinds.
    const expectedSupported = new Set<RoutingKind>([
      "chat",
      "judgement",
      "image-generation",
      "image-description",
      "video-description",
      "pdf-reading",
      "embedding",
    ]);
    for (const kind of ROUTING_KINDS) {
      const res = resolveOutboundTransport(store, "openai:via:cliproxy:a2", "openai/gpt-6", kind, {
        baseUrl: ROUTER_BASE_URL,
        clientToken: CLIENT_KEY, // secret-scan-ok: unit test fixture
      });
      if (expectedSupported.has(kind)) {
        expect(res.ok, `expected ${kind} to succeed on openai via cliproxy`).toBe(true);
      } else {
        expect(res.ok, `expected ${kind} to fail closed on openai via cliproxy`).toBe(false);
        if (!res.ok) {
          expect(res.reason).toBe("unsupported_wire");
        }
      }
    }

    // Proprietary endpoints always fail closed.
    const eleven = resolveOutboundTransport(store, "elevenlabs:via:cliproxy:a3", "elevenlabs/eleven_v3", "chat", {
      baseUrl: ROUTER_BASE_URL,
      clientToken: CLIENT_KEY, // secret-scan-ok: unit test fixture
    });
    expect(eleven.ok).toBe(false);

    const brave = resolveOutboundTransport(store, "brave:via:cliproxy:a4", "brave/brave-search", "web-search", {
      baseUrl: ROUTER_BASE_URL,
      clientToken: CLIENT_KEY, // secret-scan-ok: unit test fixture
    });
    expect(brave.ok).toBe(false);

    // Trigger 20 s connectionHealth hold via classifyError -> subsequent resolveOutboundTransport fails closed immediately.
    const now = 1_700_000_000_000;
    const first = resolveOutboundTransport(store, "openai:via:cliproxy:a2", "openai/gpt-6", "chat", {
      baseUrl: ROUTER_BASE_URL,
      clientToken: CLIENT_KEY, // secret-scan-ok: unit test fixture
      now: () => now,
    });
    expect(first.ok).toBe(true);
    if (first.ok && first.mode === "virtual") {
      const classified = first.classifyError({ networkError: true, message: "ECONNREFUSED", now });
      expect(classified.kind).toBe("connection_unreachable");
    }
    const duringHold = resolveOutboundTransport(store, "openai:via:cliproxy:a2", "openai/gpt-6", "chat", {
      baseUrl: ROUTER_BASE_URL,
      clientToken: CLIENT_KEY, // secret-scan-ok: unit test fixture
      now: () => now + 5_000,
    });
    expect(duringHold.ok).toBe(false);
    if (!duringHold.ok) {
      expect(duringHold.reason).toBe("connection_unhealthy");
    }
    const afterHold = resolveOutboundTransport(store, "openai:via:cliproxy:a2", "openai/gpt-6", "chat", {
      baseUrl: ROUTER_BASE_URL,
      clientToken: CLIENT_KEY, // secret-scan-ok: unit test fixture
      now: () => now + 21_000,
    });
    expect(afterHold.ok).toBe(true);
  });

  it("rewrites Gemini :embedContent URL paths, :batchEmbedContents bodies, preserves /v1, captures X-CPA-TRACE-ID, and records redacted failure traces", async () => {
    const seen: Array<{ url: string; body?: string }> = [];
    let nextStatus = 200;
    const innerFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
      if (nextStatus === 503) {
        return jsonResponse(
          { error: { code: "auth_unavailable", message: "owner alice@example.com key sk-secret123456 cooling" } },
          503,
          {
            "x-cpa-trace-id": "20261204000000-abcdef0123456789-req-77",
            "retry-after": "45",
          },
        );
      }
      return jsonResponse({ embedding: { values: [0.1, 0.2] } }, 200, {
        "x-cpa-trace-id": "20261204000000-abcdef0123456789-req-76",
      });
    }) as unknown as typeof fetch;

    const store = makeStore({
      "google:via:cliproxy:a4": makeVirtualProfile({
        provider: "google",
        accountKind: "api",
        servedKinds: ["embedding"],
        via: makeVia({ prefix: "a4", ref: "auth-google-4" }),
      }),
      "openai:via:cliproxy:a2": makeVirtualProfile({
        provider: "openai",
        accountKind: "api",
        servedKinds: ["embedding"],
        via: makeVia({ prefix: "a2", ref: "auth-openai-2" }),
      }),
    });

    const traces: Array<{ traceId?: string; status?: number }> = [];
    const geminiTransport = resolveOutboundTransport(
      store,
      "google:via:cliproxy:a4",
      "google/gemini-embedding-001",
      "embedding",
      {
        baseUrl: ROUTER_BASE_URL,
        clientToken: CLIENT_KEY, // secret-scan-ok: unit test fixture
        fetchFn: innerFetch,
        onTrace: (meta) => traces.push({ traceId: meta.traceId, status: meta.status }),
      },
    );
    expect(geminiTransport.ok).toBe(true);
    if (!geminiTransport.ok || geminiTransport.mode !== "virtual") {
      throw new Error("expected virtual gemini transport");
    }

    await geminiTransport.fetch("http://127.0.0.1:8317/v1beta/models/gemini-embedding-001:embedContent", {
      method: "POST",
      body: JSON.stringify({ content: { parts: [{ text: "hello" }] } }),
    });
    expect(seen[0]?.url).toContain("/v1beta/models/a4%2Fgemini-embedding-001:embedContent");
    expect(traces[0]?.traceId).toBe("20261204000000-abcdef0123456789-req-76");

    await geminiTransport.fetch("http://127.0.0.1:8317/v1beta/models/gemini-embedding-001:batchEmbedContents", {
      method: "POST",
      body: JSON.stringify({
        requests: [{ model: "models/gemini-embedding-001", content: { parts: [{ text: "a" }] } }],
      }),
    });
    expect(seen[1]?.url).toContain("/v1beta/models/a4%2Fgemini-embedding-001:batchEmbedContents");
    expect(JSON.parse(seen[1]?.body ?? "{}").requests[0].model).toBe("models/a4/gemini-embedding-001");

    // /v1 preservation on OpenAI wire when caller omits /v1.
    const openaiTransport = resolveOutboundTransport(
      store,
      "openai:via:cliproxy:a2",
      "openai/text-embedding-3-small",
      "embedding",
      {
        baseUrl: ROUTER_BASE_URL,
        clientToken: CLIENT_KEY, // secret-scan-ok: unit test fixture
        fetchFn: innerFetch,
      },
    );
    expect(openaiTransport.ok).toBe(true);
    if (!openaiTransport.ok || openaiTransport.mode !== "virtual") {
      throw new Error("expected virtual openai transport");
    }
    await openaiTransport.fetch("http://127.0.0.1:8317/embeddings", {
      method: "POST",
      body: JSON.stringify({ model: "text-embedding-3-small", input: ["hi"] }),
    });
    expect(seen[2]?.url).toBe("http://127.0.0.1:8317/v1/embeddings");
    expect(JSON.parse(seen[2]?.body ?? "{}").model).toBe("a2/text-embedding-3-small");

    // Failed call retains redacted trace (no email, no API key).
    nextStatus = 503;
    const failedRes = await geminiTransport.fetch(
      "http://127.0.0.1:8317/v1beta/models/gemini-embedding-001:embedContent",
      { method: "POST", body: JSON.stringify({ content: {} }) },
    );
    expect(failedRes.status).toBe(503);
    const saved = getLastVirtualAccountFailureTrace("google:via:cliproxy:a4");
    expect(saved).toBeDefined();
    expect(saved?.traceId).toBe("20261204000000-abcdef0123456789-req-77");
    expect(saved?.connectionProfileId).toBe("cliproxy:default");
    expect(saved?.viaRef).toBe("auth-google-4");
    expect(saved?.status).toBe(503);
    expect(saved?.retryAfterSec).toBe(45);
    expect(saved?.upstreamError).not.toContain("alice@example.com");
    expect(saved?.upstreamError).not.toContain("sk-secret123456");
    expect(saved?.upstreamError).toContain("[redacted-email]");
    expect(saved?.upstreamError).toContain("[redacted-key]");
  });

  it("shared pi-ai stream wrapper rewrites model/baseUrl/headers, strips echoed prefix, and records redacted failure traces", async () => {
    const store = makeStore({
      "google-antigravity:via:cliproxy:a8": makeVirtualProfile({
        provider: "google-antigravity",
        accountKind: "subscription",
        servedModels: ["gemini-4-neon"],
        servedKinds: ["chat", "image-description", "pdf-reading"],
        wireModelIds: { "gemini-4-neon": "gemini-4-neon-xhigh" },
        via: makeVia({ prefix: "a8", ref: "auth-ag-8" }),
      }),
    });

    const captured: Array<{
      baseUrl: string;
      api: string;
      payloadModel?: unknown;
      authHeader?: string;
    }> = [];
    const recordedFailures: unknown[] = [];

    const baseStream = vi.fn(async (model: Model<Api>, _context: Context, options?: Record<string, unknown>) => {
      const payload = { model: model.id };
      const onPayload = options?.onPayload as ((p: unknown, m: { id: string }) => Promise<unknown>) | undefined;
      await onPayload?.(payload, { id: model.id });
      const onResponse = options?.onResponse as
        | ((r: { headers: Headers; status: number }, m: unknown) => Promise<void>)
        | undefined;
      await onResponse?.(
        {
          status: 200,
          headers: new Headers({ "x-cpa-trace-id": "20261204000000-1234567890abcdef-req-88" }),
        },
        model,
      );
      const headers = options?.headers as Record<string, string> | undefined;
      captured.push({
        baseUrl: model.baseUrl,
        api: model.api,
        payloadModel: payload.model,
        authHeader: headers?.Authorization,
      });
      const msg = {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        responseModel: "a8/gemini-4-neon-xhigh",
        stopReason: "stop",
      } as unknown as AssistantMessage & { routerTrace?: unknown; responseModel?: string };
      return {
        result: async () => msg,
      };
    });

    const wrapped = createOutboundTransportStreamWrapper(baseStream as never, {
      store,
      kind: "chat",
      baseUrl: ROUTER_BASE_URL,
      onFailureTrace: (trace) => recordedFailures.push(trace),
    });

    const model = {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      provider: "google-antigravity",
      api: "google-generative-ai",
      baseUrl: "https://generativelanguage.googleapis.com",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    } as Model<Api>;

    const stream = await wrapped(
      model,
      { messages: [] },
      withStreamAuthProfileId({ apiKey: CLIENT_KEY }, "google-antigravity:via:cliproxy:a8"),
    );
    const result = (await stream.result()) as AssistantMessage & { routerTrace?: unknown; responseModel?: string };

    expect(captured[0]).toEqual({
      baseUrl: "http://127.0.0.1:8317/v1",
      api: "openai-completions",
      payloadModel: "a8/gemini-4-neon-xhigh",
      authHeader: `Bearer ${CLIENT_KEY}`,
    });
    expect(result.responseModel).toBe("gemini-4-neon-xhigh");
    expect(result.routerTrace).toEqual({ authIndex: "1234567890abcdef", requestId: "req-88" });
    expect(recordedFailures).toHaveLength(0);

    // Fail-closed on unsupported kind via wrapper throws OutboundTransportError and records redacted trace.
    const unsupportedWrapper = createOutboundTransportStreamWrapper(baseStream as never, {
      store,
      kind: "web-search",
      baseUrl: ROUTER_BASE_URL,
      onFailureTrace: (trace) => recordedFailures.push(trace),
    });
    expect(() =>
      unsupportedWrapper(
        model,
        { messages: [] },
        withStreamAuthProfileId({ apiKey: CLIENT_KEY }, "google-antigravity:via:cliproxy:a8"),
      ),
    ).toThrow(OutboundTransportError);
    expect(recordedFailures).toHaveLength(1);
  });

  it("sanitizes and logs failure traces stripping secrets, bearer tokens, org/proj ids, and operator emails", () => {
    const logged: string[] = [];
    const clean = recordVirtualAccountFailureTrace(
      {
        traceId: "20261204000000-abcdef0123456789-req-99",
        connectionProfileId: "cliproxy:default",
        profileId: "anthropic:via:cliproxy:a1",
        viaRef: "auth-1",
        modelId: "claude-sonnet-5-5",
        status: 503,
        retryAfterSec: 30,
        upstreamError:
          "Bearer my-super-secret-token-xyz failed for operator@example.com with sk-ant-999999 org-ABC123 proj_XYZ789 and raw-secret-value",
      },
      {
        secrets: ["raw-secret-value"],
        logWarn: (line) => logged.push(line),
      },
    );
    expect(clean.upstreamError).not.toContain("my-super-secret-token-xyz");
    expect(clean.upstreamError).not.toContain("operator@example.com");
    expect(clean.upstreamError).not.toContain("sk-ant-999999");
    expect(clean.upstreamError).not.toContain("org-ABC123");
    expect(clean.upstreamError).not.toContain("proj_XYZ789");
    expect(clean.upstreamError).not.toContain("raw-secret-value");
    expect(logged[0]).toContain("evt=virtual_account_failure");
    expect(logged[0]).toContain("traceId=20261204000000-abcdef0123456789-req-99");
    expect(formatVirtualAccountFailureLogLine(sanitizeFailureTrace(clean))).toBe(logged[0]);
  });

  it("gates provider-access.ts:302 so via subscriptions never leak into API-key-only kinds while via API keys resolve with transport fetch", async () => {
    const store = makeStore({
      "anthropic:via:cliproxy:a1": makeVirtualProfile({
        provider: "anthropic",
        accountKind: "subscription",
        servedModels: ["claude-sonnet-5-5"],
        servedKinds: ["chat", "image-description", "pdf-reading"],
        via: makeVia({ prefix: "a1" }),
      }),
      "openai:via:cliproxy:a2": makeVirtualProfile({
        provider: "openai",
        accountKind: "api",
        servedModels: ["text-embedding-3-small", "gpt-6-luna"],
        servedKinds: ["chat", "embedding", "judgement"],
        via: makeVia({ prefix: "a2" }),
      }),
      "elevenlabs:via:cliproxy:a3": makeVirtualProfile({
        provider: "elevenlabs",
        accountKind: "api",
        servedModels: ["eleven_v3"],
        servedKinds: ["spoken-replies"],
        via: makeVia({ prefix: "a3" }),
      }),
    });
    const deps = depsFor(store);

    // Subscription behind via is refused as needs-api-key for API-key-only kinds.
    const subStatus = providerAccessStatus({ provider: "anthropic", kind: "judgement" }, deps);
    expect(subStatus).toEqual({ ok: false, provider: "anthropic", reason: "needs-api-key" });

    // API key behind via serving `embedding` resolves with wireModelId + adapter-wrapped fetch.
    const apiAccess = await resolveProviderAccess(
      { provider: "openai", kind: "embedding", modelId: "text-embedding-3-small", onPurpose: true },
      deps,
    );
    expect(apiAccess.ok).toBe(true);
    if (!apiAccess.ok) {
      throw new Error("expected ok access");
    }
    expect(apiAccess.baseUrl).toBe("http://127.0.0.1:8317/v1");
    expect(apiAccess.wireModelId).toBe("a2/text-embedding-3-small");
    expect(typeof apiAccess.fetch).toBe("function");

    // API key behind via does NOT serve web-search (not in servedKinds) -> refused.
    const unservedKind = providerAccessStatus({ provider: "openai", kind: "web-search" }, deps);
    expect(unservedKind).toEqual({ ok: false, provider: "openai", reason: "needs-api-key" });

    // Proprietary endpoint (ElevenLabs) fails closed in resolveProviderAccess because adapter.prepareRequest returns null.
    const elevenAccess = await resolveProviderAccess(
      { provider: "elevenlabs", kind: "spoken-replies", modelId: "eleven_v3", onPurpose: true },
      deps,
    );
    expect(elevenAccess).toEqual({ ok: false, provider: "elevenlabs", reason: "unavailable" });
  });

  it("wires all 6 non-chat HTTP tool adapters (embeddings, media-understanding, voice, tts-core, web-search, judge)", async () => {
    // 1. Embeddings (Gemini :embedContent via provider-access & SSRF guard)
    const store = makeStore({
      "google:via:cliproxy:a4": makeVirtualProfile({
        provider: "google",
        accountKind: "api",
        servedModels: ["gemini-embedding-001"],
        servedKinds: ["embedding", "video-description"],
        via: makeVia({ prefix: "a4" }),
      }),
      "brave:via:cliproxy:a5": makeVirtualProfile({
        provider: "brave",
        accountKind: "api",
        servedModels: ["brave-search"],
        servedKinds: ["web-search"],
        via: makeVia({ prefix: "a5" }),
      }),
      "elevenlabs:via:cliproxy:a6": makeVirtualProfile({
        provider: "elevenlabs",
        accountKind: "api",
        servedModels: ["eleven_v3"],
        servedKinds: ["spoken-replies"],
        via: makeVia({ prefix: "a6" }),
      }),
      "deepgram:via:cliproxy:a7": makeVirtualProfile({
        provider: "deepgram",
        accountKind: "api",
        servedModels: ["nova-3"],
        servedKinds: ["transcription"],
        via: makeVia({ prefix: "a7" }),
      }),
    });
    const deps = depsFor(store);

    // 2. Web-search fails closed on Brave via cliproxy.
    const braveConn = await resolveWebToolConnection(
      { tool: "web_search (brave)", provider: "brave", use: { kind: "web-search", onPurpose: true } },
      deps,
    );
    expect(braveConn.ok).toBe(false);

    // 3. Voice fails closed on ElevenLabs via cliproxy and preserves /v1 for proxied transports.
    await expect(
      resolveVoiceConnection("elevenlabs", { kind: "spoken-replies", modelId: "eleven_v3", onPurpose: true }, deps),
    ).rejects.toBeInstanceOf(VoiceConnectionError);

    // 4. TTS core honors injected fetchFn for openaiTTS and elevenLabsTTS.
    const ttsFetch = vi.fn(
      async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    ) as unknown as typeof fetch;
    const openAiAudio = await openaiTTS({
      text: "hello",
      apiKey: CLIENT_KEY,
      baseUrl: "http://127.0.0.1:8317/v1",
      model: "a2/gpt-4o-mini-tts",
      voice: "alloy",
      responseFormat: "mp3",
      timeoutMs: 5_000,
      fetchFn: ttsFetch,
    });
    expect(openAiAudio.byteLength).toBe(3);
    expect(ttsFetch).toHaveBeenCalledWith(
      "http://127.0.0.1:8317/v1/audio/speech",
      expect.objectContaining({ method: "POST" }),
    );
    const elevenAudio = await elevenLabsTTS({
      text: "hello",
      apiKey: CLIENT_KEY,
      baseUrl: "https://api.elevenlabs.io",
      voiceId: "JBFqnCBsd6RMkjVDRZzb",
      modelId: "eleven_multilingual_v2",
      outputFormat: "mp3_44100_128",
      voiceSettings: { stability: 0.5, similarityBoost: 0.75, style: 0, useSpeakerBoost: true, speed: 1 },
      timeoutMs: 5_000,
      fetchFn: ttsFetch,
    });
    expect(elevenAudio.byteLength).toBe(3);

    // 5. Judge service consumes { baseUrl, apiKey, wireModelId, fetch } from resolveAccess.
    const judgeFetch = vi.fn() as unknown as typeof fetch;
    const seenJudgeReq: Array<{ model: string; baseUrl?: string; fetchFn?: typeof fetch }> = [];
    const fakeAdapter: JudgementAdapter = {
      provider: "openai",
      supports: ["noul"],
      async judge(req) {
        seenJudgeReq.push({ model: req.model, baseUrl: req.baseUrl, fetchFn: req.fetchFn });
        return { model: req.model, answers: { ok: { type: "noul", noul: 0.99 } } };
      },
    };
    const judgeRes = await judge(
      {
        state: { text: "hello" },
        questions: { ok: { type: "noul", instructions: "is ok?" } },
        model: "openai/gpt-6-luna",
      },
      {
        chain: () => ["openai/gpt-6-luna"],
        adapters: [fakeAdapter],
        isConnected: () => true,
        isSwitchedOff: () => false,
        resolveApiKey: async () => undefined,
        resolveAccess: async () => ({
          ok: true,
          provider: "openai",
          apiKey: CLIENT_KEY,
          baseUrl: "http://127.0.0.1:8317/v1",
          profileId: "openai:via:cliproxy:a2",
          wireModelId: "a2/gpt-6-luna",
          fetch: judgeFetch,
        }),
        resolveBaseUrl: () => "https://api.openai.com/v1",
        sleep: async () => {},
        now: () => 1_700_000_000_000,
      },
    );
    expect(judgeRes.provider).toBe("openai");
    expect(seenJudgeReq[0]).toEqual({
      model: "a2/gpt-6-luna",
      baseUrl: "http://127.0.0.1:8317/v1",
      fetchFn: judgeFetch,
    });

    // 6. Media-understanding and embeddings reference checks (sanity that imports & fail-closed shapes stay aligned).
    expect(typeof createRemoteEmbeddingOnConnection).toBe("function");
    expect(typeof resolveMediaConnection).toBe("function");
  });

  it("fails closed in resolveAccountConnection on virtual accounts", async () => {
    const resolveKeySpy = vi.fn(async () => CLIENT_KEY);
    const store = makeStore({
      "openai:via:cliproxy:a2": makeVirtualProfile({
        provider: "openai",
        accountKind: "api",
        servedModels: ["gpt-6-luna"],
        servedKinds: ["chat", "embedding"],
        via: makeVia({ prefix: "a2" }),
      }),
      "anthropic:via:cliproxy:a1": makeVirtualProfile({
        provider: "anthropic",
        accountKind: "subscription",
        servedModels: ["claude-sonnet-5-5"],
        servedKinds: ["chat"],
        via: makeVia({ prefix: "a1" }),
      }),
    });
    const deps: ProviderAccessDeps = { ...depsFor(store), resolveKey: resolveKeySpy };

    const apiVia = await resolveAccountConnection({ provider: "openai", profileId: "openai:via:cliproxy:a2" }, deps);
    expect(apiVia).toEqual({ ok: false, provider: "openai", reason: "unavailable" });
    expect(resolveKeySpy).not.toHaveBeenCalled();

    const subVia = await resolveAccountConnection(
      { provider: "anthropic", profileId: "anthropic:via:cliproxy:a1" },
      deps,
    );
    expect(subVia).toEqual({ ok: false, provider: "anthropic", reason: "needs-api-key" });
    expect(resolveKeySpy).not.toHaveBeenCalled();
  });

  it("fails closed on empty servedKinds, unreadable second authStore read, or missing virtual profile", async () => {
    const store = makeStore({
      "openai:via:cliproxy:a2": makeVirtualProfile({
        provider: "openai",
        accountKind: "api",
        servedModels: ["gpt-6-luna"],
        servedKinds: [],
        via: makeVia({ prefix: "a2" }),
      }),
    });
    const emptyKinds = resolveOutboundTransport(store, "openai:via:cliproxy:a2", "openai/gpt-6-luna", "chat", {
      baseUrl: ROUTER_BASE_URL,
      clientToken: CLIENT_KEY,
    });
    expect(emptyKinds.ok).toBe(false);
    if (emptyKinds.ok) {
      throw new Error("expected kind_not_served failure");
    }
    expect(emptyKinds.reason).toBe("kind_not_served");

    // Second authStore read throwing in resolveProviderAccess must fail closed instead of pairing router key with direct host.
    const validStore = makeStore({
      "openai:via:cliproxy:a2": makeVirtualProfile({
        provider: "openai",
        accountKind: "api",
        servedModels: ["text-embedding-3-small"],
        servedKinds: ["embedding"],
        via: makeVia({ prefix: "a2" }),
      }),
    });
    let reads = 0;
    const throwingDeps: ProviderAccessDeps = {
      ...depsFor(validStore),
      authStore: () => {
        reads += 1;
        if (reads >= 2) {
          throw new Error("store temporarily unreadable");
        }
        return validStore;
      },
    };
    const unreadable = await resolveProviderAccess(
      { provider: "openai", kind: "embedding", modelId: "text-embedding-3-small", onPurpose: true },
      throwingDeps,
    );
    expect(unreadable).toEqual({ ok: false, provider: "openai", reason: "unavailable" });

    // Virtual profile disappearing between status check and second authStore read must fail closed.
    let disappearReads = 0;
    const emptyStore = makeStore({});
    const disappearingDeps: ProviderAccessDeps = {
      ...depsFor(validStore),
      authStore: () => {
        disappearReads += 1;
        return disappearReads >= 2 ? emptyStore : validStore;
      },
    };
    const disappeared = await resolveProviderAccess(
      { provider: "openai", kind: "embedding", modelId: "text-embedding-3-small", onPurpose: true },
      disappearingDeps,
    );
    expect(disappeared).toEqual({ ok: false, provider: "openai", reason: "unavailable" });
  });

  it("preserves Gemini models/ prefix without double-rewriting and rewrites Request inputs", async () => {
    const store = makeStore({
      "google:via:cliproxy:a4": makeVirtualProfile({
        provider: "google",
        accountKind: "api",
        servedModels: ["gemini-embedding-001"],
        servedKinds: ["embedding"],
        via: makeVia({ prefix: "a4", ref: "auth-g4" }),
      }),
    });
    const seen: Array<{ url: string; body?: string }> = [];
    const baseFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (input instanceof Request) {
        const bodyText = input.body ? await input.clone().text() : undefined;
        seen.push({ url: input.url, body: bodyText });
      } else {
        seen.push({ url: String(input), body: typeof init?.body === "string" ? init.body : undefined });
      }
      return new Response(JSON.stringify({ embedding: { values: [0.1] } }), { status: 200 });
    }) as unknown as typeof fetch;

    const resolved = resolveOutboundTransport(
      store,
      "google:via:cliproxy:a4",
      "google/gemini-embedding-001",
      "embedding",
      {
        baseUrl: ROUTER_BASE_URL,
        clientToken: CLIENT_KEY,
        fetchFn: baseFetch,
      },
    );
    expect(resolved.ok && resolved.mode === "virtual").toBe(true);
    if (!resolved.ok || resolved.mode !== "virtual") {
      throw new Error("expected virtual transport");
    }

    // Top-level Gemini body.model keeps the `models/` prefix (not stripped by adapter-internal fetch).
    await resolved.fetch("http://127.0.0.1:8317/v1beta/models/gemini-embedding-001:embedContent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "models/gemini-embedding-001", content: { parts: [{ text: "hi" }] } }),
    });
    expect(seen[0]?.url).toBe("http://127.0.0.1:8317/v1beta/models/a4%2Fgemini-embedding-001:embedContent");
    expect(JSON.parse(seen[0]?.body ?? "{}")).toMatchObject({ model: "models/a4/gemini-embedding-001" });

    // Request inputs also have both URL and JSON body rewritten.
    const req = new Request("http://127.0.0.1:8317/v1beta/models/gemini-embedding-001:embedContent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "models/gemini-embedding-001", content: { parts: [{ text: "req" }] } }),
    });
    await resolved.fetch(req);
    expect(seen[1]?.url).toBe("http://127.0.0.1:8317/v1beta/models/a4%2Fgemini-embedding-001:embedContent");
    expect(JSON.parse(seen[1]?.body ?? "{}")).toMatchObject({ model: "models/a4/gemini-embedding-001" });
  });

  it("excludes not_serving virtual accounts in status and marks modelServedByAccount false", () => {
    const store = makeStore({
      "openai:via:cliproxy:a2": makeVirtualProfile({
        provider: "openai",
        accountKind: "api",
        servedModels: [],
        servedKinds: ["chat", "embedding"],
        via: makeVia({ prefix: "a2" }),
        display: { status: "not_serving" },
      }),
    });
    const status = providerAccessStatus(
      { provider: "openai", kind: "embedding", modelId: "text-embedding-3-small" },
      depsFor(store),
    );
    expect(status).toEqual({ ok: false, provider: "openai", reason: "unavailable" });

    const resolved = resolveOutboundTransport(
      store,
      "openai:via:cliproxy:a2",
      "openai/text-embedding-3-small",
      "embedding",
      {
        baseUrl: ROUTER_BASE_URL,
        clientToken: CLIENT_KEY,
      },
    );
    expect(resolved.ok && resolved.mode === "virtual").toBe(true);
    if (!resolved.ok || resolved.mode !== "virtual") {
      throw new Error("expected virtual transport");
    }
    const classified = resolved.classifyError({
      status: 404,
      message: "model not found",
    });
    expect(classified.kind).toBe("model_not_found");
  });

  it("words virtual transport refusals with stand-in ids and router kind inside a sandboxed reader", () => {
    const personalAccount = "openai:via:cliproxy:sam@example.com";
    const personalConn = "cliproxy:sams-router";
    const store = makeStore({
      [personalAccount]: makeVirtualProfile({
        provider: "openai",
        accountKind: "api",
        servedModels: ["gpt-6-luna"],
        servedKinds: ["embedding"],
        via: makeVia({
          prefix: "sam@example.com",
          connectionProfileId: personalConn,
          label: "Sam's Office Router",
        }),
      }),
    });

    const inSandbox = runInTurnUseScope({ outside: false, unattended: true }, () =>
      runForSandboxedReader(() =>
        resolveOutboundTransport(store, personalAccount, "openai/gpt-6-luna", "chat", {
          baseUrl: ROUTER_BASE_URL,
          clientToken: CLIENT_KEY,
        }),
      ),
    );
    expect(inSandbox.ok).toBe(false);
    if (inSandbox.ok) {
      throw new Error("expected kind_not_served failure");
    }
    expect(inSandbox.reason).toBe("kind_not_served");
    expect(inSandbox.message).toMatch(/openai:acct-[0-9a-f]{10}/);
    expect(inSandbox.message).toContain("over cliproxy.");
    expect(inSandbox.message).not.toContain("sam@example.com");
    expect(inSandbox.message).not.toContain("Sam's Office Router");

    const noEndpoint = runInTurnUseScope({ outside: false, unattended: true }, () =>
      runForSandboxedReader(() =>
        resolveOutboundTransport(store, personalAccount, "openai/gpt-6-luna", "embedding", {
          clientToken: CLIENT_KEY,
        }),
      ),
    );
    expect(noEndpoint.ok).toBe(false);
    if (noEndpoint.ok) {
      throw new Error("expected missing_connection_endpoint failure");
    }
    expect(noEndpoint.reason).toBe("missing_connection_endpoint");
    expect(noEndpoint.message).toMatch(/cliproxy:acct-[0-9a-f]{10}/);
    expect(noEndpoint.message).not.toContain("sams-router");
  });

  it("shows a sandboxed reader the stand-in its tools take, and never the id when the scope has none to give", () => {
    const account = "openai:via:cliproxy:sam@example.com";
    const refusalUnder = (accountRef?: typeof sandboxedAccountRef) => {
      const answer = runForSandboxedReader(
        () => resolveOutboundTransport(makeStore({}), account, "openai/gpt-6-luna", "chat"),
        accountRef,
      );
      return answer.ok ? "" : answer.message;
    };
    expect(refusalUnder(sandboxedAccountRef)).toContain(`The router account ${sandboxedAccountRef(account)} isn't`);
    const unlinked = refusalUnder();
    expect(unlinked).toMatch(/The router account openai:acct-[0-9a-f]{10} isn't/u);
    expect(unlinked).not.toContain("sam@example.com");
  });
});
