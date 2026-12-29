import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it } from "vitest";
import type { RouterCapabilityReport } from "../../src/plugin-sdk/router-provider.js";
import { createCapturedPluginRegistration } from "../../src/plugins/captured-registration.js";
import cliproxyPlugin, {
  buildCliProxyWireBaseUrls,
  CLIPROXY_DEFAULT_BASE_URL,
  CLIPROXY_PROVIDER_ID,
  createCliProxyStreamWrapper,
  enrichCliProxyDiscoveredModels,
  generateCliProxyModelAliasesYaml,
  getBundledCliProxyModelMap,
  loadCliProxyOperatorModelMap,
  normalizeCliProxyRootUrl,
  parseCliProxyOperatorModelMap,
  parseCliProxyPluginConfig,
  resolveCliProxyAffinityKey,
} from "./index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("cliproxy wire URL mapping", () => {
  it("normalizes root, /v1, /openai/v1, /v1/messages, /v1/responses, and /v1beta onto one same-origin map", () => {
    const expected = {
      "anthropic-messages": "http://127.0.0.1:8317",
      "openai-responses": "http://127.0.0.1:8317/v1",
      "openai-completions": "http://127.0.0.1:8317/v1",
      "google-generative-ai": "http://127.0.0.1:8317/v1beta",
    };

    for (const input of [
      "http://127.0.0.1:8317",
      "http://127.0.0.1:8317/",
      "http://127.0.0.1:8317/v1",
      "http://127.0.0.1:8317/v1/",
      "http://127.0.0.1:8317/openai/v1",
      "http://127.0.0.1:8317/v1/messages",
      "http://127.0.0.1:8317/v1/responses",
      "http://127.0.0.1:8317/v1/chat/completions",
      "http://127.0.0.1:8317/v1beta",
      "http://127.0.0.1:8317/v1beta/models",
    ]) {
      expect(buildCliProxyWireBaseUrls(input), input).toEqual(expected);
    }
  });

  it("preserves reverse-proxy path prefixes while staying strictly same-origin", () => {
    expect(buildCliProxyWireBaseUrls("https://router.example.com/cpa/v1/")).toEqual({
      "anthropic-messages": "https://router.example.com/cpa",
      "openai-responses": "https://router.example.com/cpa/v1",
      "openai-completions": "https://router.example.com/cpa/v1",
      "google-generative-ai": "https://router.example.com/cpa/v1beta",
    });
  });

  it("fails closed on non-http(s) URLs, embedded credentials, and malformed inputs", () => {
    for (const bad of [
      "",
      "   ",
      "not-a-url",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "http://user:pass@127.0.0.1:8317/v1", // secret-scan-ok: hostile URL fixture
      "https://token@router.example.com/v1", // secret-scan-ok: hostile URL fixture
    ]) {
      expect(normalizeCliProxyRootUrl(bad), bad).toBeUndefined();
      expect(buildCliProxyWireBaseUrls(bad), bad).toEqual({});
    }
  });
});

describe("cliproxy model mapping, operator overrides, and cost modes", () => {
  it("keeps unknown cost explicitly unknown by default and never fabricates $0.00", () => {
    const stateDir = makeTempDir("cliproxy-state-");
    const bundled = getBundledCliProxyModelMap();
    expect(bundled.entries.length).toBeGreaterThan(10);
    // Bundled map must not fabricate canonical or zero pricing on its own.
    expect(bundled.entries.every((entry) => entry.costMode === undefined)).toBe(true);

    const enriched = enrichCliProxyDiscoveredModels(
      {
        provider: CLIPROXY_PROVIDER_ID,
        baseUrl: CLIPROXY_DEFAULT_BASE_URL,
        models: [
          { id: "claude-opus-5-6", ownedBy: "anthropic" },
          { id: "claude-opus-4-6", ownedBy: "anthropic" },
          { id: "claude-sonnet-5-5(high)", ownedBy: "anthropic" },
          { id: "gpt-6.3-astra", ownedBy: "openai" },
          { id: "gpt-6.2-astra", ownedBy: "openai" },
          { id: "gemini-4-neon", ownedBy: "google" },
          { id: "local-qwen-32b", ownedBy: "local" },
        ],
      },
      { stateDir },
    );

    const opus = enriched.find((row) => row.id === "claude-opus-5-6");
    expect(opus?.canonicalRef).toBe("anthropic/claude-opus-5-6");
    expect(opus?.api).toBe("anthropic-messages");
    expect(opus?.baseUrl).toBe("http://127.0.0.1:8317");
    expect(opus?.contextWindowKnown).toBe(true);
    expect(opus?.costUnknown).toBe(true);
    expect(opus?.costMode).toBe("unknown");
    expect(opus?.manualOnly).toBeUndefined();

    // Opus 4.6 is superseded since catalogue revision 236: still listed, but it maps to no current row and is not
    // manual-only (GPT-6.3 Astra below carries that).
    const opus46 = enriched.find((row) => row.id === "claude-opus-4-6");
    expect(opus46).toBeDefined();
    expect(opus46?.canonicalRef).toBeUndefined();
    expect(opus46?.manualOnly).toBeUndefined();

    const sonnetHigh = enriched.find((row) => row.id === "claude-sonnet-5-5(high)");
    expect(sonnetHigh?.canonicalRef).toBe("anthropic/claude-sonnet-5-5");
    expect(sonnetHigh?.pinnedEffort).toBe("high");
    expect(sonnetHigh?.api).toBe("anthropic-messages");
    expect(sonnetHigh?.costUnknown).toBe(true);

    const gpt63 = enriched.find((row) => row.id === "gpt-6.3-astra");
    expect(gpt63?.canonicalRef).toBe("openai/gpt-6.3-astra");
    expect(gpt63?.api).toBe("openai-responses");
    expect(gpt63?.baseUrl).toBe("http://127.0.0.1:8317/v1");
    expect(gpt63?.contextWindowKnown).toBe(true);
    expect(gpt63?.costUnknown).toBe(true);
    expect(gpt63?.manualOnly).toBe(true);

    const gpt = enriched.find((row) => row.id === "gpt-6.2-astra");
    expect(gpt?.canonicalRef).toBe("openai/gpt-6.2-astra");
    expect(gpt?.api).toBe("openai-responses");
    expect(gpt?.baseUrl).toBe("http://127.0.0.1:8317/v1");
    expect(gpt?.costUnknown).toBe(true);
    expect(gpt?.manualOnly).toBeUndefined();

    // Unprobed Gemini falls back to openai-completions until /v1beta is verified.
    const gemini = enriched.find((row) => row.id === "gemini-4-neon");
    expect(gemini?.canonicalRef).toBe("google/gemini-4-neon");
    expect(gemini?.api).toBe("openai-completions");
    expect(gemini?.baseUrl).toBe("http://127.0.0.1:8317/v1");

    // Unmapped local model stays visible with no invented context window or price.
    const local = enriched.find((row) => row.id === "local-qwen-32b");
    expect(local?.mappingStatus).toBe("unmapped");
    expect(local?.canonicalRef).toBeUndefined();
    expect(local?.contextWindowKnown).toBe(false);
    expect(local?.costUnknown).toBe(true);
    expect(local?.costMode).toBe("unknown");
  });

  it("enables native Gemini /v1beta once probed verified and degrades cleanly when wires drop", () => {
    const stateDir = makeTempDir("cliproxy-caps-");
    const verifiedReport: RouterCapabilityReport = {
      checkedAt: Date.now(),
      wires: {
        "anthropic-messages": "verified",
        "openai-responses": "verified",
        "openai-completions": "verified",
        "google-generative-ai": "verified",
      },
      promptCache: "verified",
      nativeAnthropicWire: "verified",
      thinking: "verified",
      sessionAffinity: "verified",
      notices: [],
    };
    const [geminiVerified] = enrichCliProxyDiscoveredModels(
      {
        provider: CLIPROXY_PROVIDER_ID,
        baseUrl: "http://127.0.0.1:8317/v1",
        models: [{ id: "gemini-4-neon", ownedBy: "google" }],
        routerCapabilities: verifiedReport,
      },
      { stateDir },
    );
    expect(geminiVerified?.api).toBe("google-generative-ai");
    expect(geminiVerified?.baseUrl).toBe("http://127.0.0.1:8317/v1beta");

    const droppedReport: RouterCapabilityReport = {
      ...verifiedReport,
      nativeAnthropicWire: "dropped",
      wires: {
        "anthropic-messages": "dropped",
        "openai-responses": "dropped",
        "openai-completions": "verified",
        "google-generative-ai": "dropped",
      },
    };
    const degraded = enrichCliProxyDiscoveredModels(
      {
        provider: CLIPROXY_PROVIDER_ID,
        baseUrl: "http://127.0.0.1:8317/v1",
        models: [
          { id: "claude-opus-5-5", ownedBy: "anthropic" },
          { id: "gpt-6.2-astra", ownedBy: "openai" },
          { id: "gemini-4-neon", ownedBy: "google" },
        ],
        routerCapabilities: droppedReport,
      },
      { stateDir },
    );
    for (const row of degraded) {
      expect(row.api).toBe("openai-completions");
      expect(row.baseUrl).toBe("http://127.0.0.1:8317/v1");
    }
  });

  it("supports plan, canonical, and override cost modes from operator override store and plugin config", () => {
    const stateDir = makeTempDir("cliproxy-overrides-");
    const mapDir = path.join(stateDir, "router-model-maps");
    fs.mkdirSync(mapDir, { recursive: true });
    fs.writeFileSync(
      path.join(mapDir, "cliproxy.json"),
      JSON.stringify({
        version: 1,
        entries: [
          {
            routerId: "my-claude-alias",
            canonical: "anthropic/claude-opus-5-6",
            wire: "anthropic-messages",
            costMode: "canonical",
          },
          {
            routerId: "claude-sonnet-5-5",
            canonical: "anthropic/claude-sonnet-5-5",
            costMode: "plan",
          },
          {
            routerId: "gpt-6.2-astra",
            canonical: "openai/gpt-6.2-astra",
            costMode: "override",
            costOverride: { input: 1.5, output: 6, cacheRead: 0.2, cacheWrite: 1.8 },
          },
          {
            routerId: "local-custom-70b",
            costMode: "override",
            costOverride: { input: 0.4, output: 0.8, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      }),
    );

    const enriched = enrichCliProxyDiscoveredModels(
      {
        provider: CLIPROXY_PROVIDER_ID,
        baseUrl: "http://127.0.0.1:8317/v1",
        models: [
          { id: "my-claude-alias" },
          { id: "claude-sonnet-5-5(high)" },
          { id: "gpt-6.2-astra" },
          { id: "local-custom-70b" },
          { id: "unpriced-local" },
        ],
      },
      { stateDir },
    );

    const opus = enriched.find((m) => m.id === "my-claude-alias");
    expect(opus?.mappingStatus).toBe("override");
    expect(opus?.canonicalRef).toBe("anthropic/claude-opus-5-6");
    expect(opus?.costMode).toBe("canonical");
    expect(opus?.costUnknown).toBe(false);
    expect(opus?.cost.input).toBeGreaterThan(0);

    const sonnet = enriched.find((m) => m.id === "claude-sonnet-5-5(high)");
    expect(sonnet?.costMode).toBe("zero");
    expect(sonnet?.costUnknown).toBe(false);
    expect(sonnet?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(sonnet?.billing).toEqual({ mode: "plan", label: "In your plan" });

    const gpt = enriched.find((m) => m.id === "gpt-6.2-astra");
    expect(gpt?.costMode).toBe("override");
    expect(gpt?.costUnknown).toBe(false);
    expect(gpt?.cost).toEqual({ input: 1.5, output: 6, cacheRead: 0.2, cacheWrite: 1.8 });

    const localOverride = enriched.find((m) => m.id === "local-custom-70b");
    expect(localOverride?.costMode).toBe("override");
    expect(localOverride?.costUnknown).toBe(false);
    expect(localOverride?.cost).toEqual({ input: 0.4, output: 0.8, cacheRead: 0, cacheWrite: 0 });

    const unpriced = enriched.find((m) => m.id === "unpriced-local");
    expect(unpriced?.costMode).toBe("unknown");
    expect(unpriced?.costUnknown).toBe(true);

    // Instance-level plugin config `costMode: "plan"` applies cleanly per named instance
    // while `canonical` still leaves unmapped models unknown (never $0).
    const pluginConfig = parseCliProxyPluginConfig({
      instances: {
        "cliproxy-flat": { costMode: "plan", billingLabel: "Home lab" },
        "cliproxy-api": { costMode: "canonical" },
      },
    });
    const [flatRow] = enrichCliProxyDiscoveredModels(
      {
        provider: "cliproxy-flat",
        baseUrl: "http://127.0.0.1:8318/v1",
        models: [{ id: "claude-opus-5-5" }],
      },
      { stateDir, pluginConfig },
    );
    expect(flatRow?.costUnknown).toBe(false);
    expect(flatRow?.costMode).toBe("zero");
    expect(flatRow?.billing).toEqual({ mode: "plan", label: "Home lab" });

    const [unmappedCanonical] = enrichCliProxyDiscoveredModels(
      {
        provider: "cliproxy-api",
        baseUrl: "https://router.example.com/v1",
        models: [{ id: "mystery-model" }],
      },
      { stateDir, pluginConfig },
    );
    expect(unmappedCanonical?.costUnknown).toBe(true);
    expect(unmappedCanonical?.costMode).toBe("unknown");
  });

  it("rejects unsupported wire values and uses own-key-only lookups for config and discovered models", () => {
    const parsed = parseCliProxyOperatorModelMap({
      version: 1,
      entries: [
        { routerId: "bad-canonical-wire", canonical: "openai/gpt-6.2-astra", wire: "unsupported-wire" },
        { routerId: "non-cliproxy-wire", canonical: "anthropic/claude-opus-5-5", wire: "bedrock-converse-stream" },
        { routerId: "proto-wire", canonical: "openai/gpt-6.2-astra", wire: "constructor" },
        { routerId: "unmapped-bad-wire-only", wire: "unsupported-wire" },
        { routerId: "valid-wire", canonical: "openai/gpt-6.2-astra", wire: "openai-responses" },
      ],
    });
    expect(parsed).toBeDefined();
    expect(parsed?.config.entries.find((e) => e.routerId === "bad-canonical-wire")?.wire).toBeUndefined();
    expect(parsed?.config.entries.find((e) => e.routerId === "non-cliproxy-wire")?.wire).toBeUndefined();
    expect(parsed?.config.entries.find((e) => e.routerId === "proto-wire")?.wire).toBeUndefined();
    expect(parsed?.config.entries.find((e) => e.routerId === "valid-wire")?.wire).toBe("openai-responses");
    expect(parsed?.unmappedOverrides.has("unmapped-bad-wire-only")).toBe(false);

    // Prototype keys in provider id, discovered model id, ownedBy, or defaultApi must never hit Object.prototype.
    const pluginConfig = parseCliProxyPluginConfig({
      instances: {
        cliproxy: {
          costMode: "unknown",
          costOverrides: {
            "priced-model": { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          },
        },
      },
    });
    const enriched = enrichCliProxyDiscoveredModels(
      {
        provider: "toString",
        baseUrl: "http://127.0.0.1:8317/v1",
        defaultApi: "constructor" as never,
        models: [
          { id: "toString", ownedBy: "constructor", api: "unsupported-wire" as never },
          { id: "valueOf", ownedBy: "toString" },
        ],
      },
      { pluginConfig, operatorMap: parsed },
    );

    expect(enriched).toHaveLength(2);
    for (const row of enriched) {
      expect(row.api).toBe("openai-completions");
      expect(row.baseUrl).toBe("http://127.0.0.1:8317/v1");
      expect(row.costUnknown).toBe(true);
      expect(row.costMode).toBe("unknown");
      expect(row.mappingStatus).toBe("unmapped");
    }

    // Even when targeting the configured instance with prototype-named discovered models,
    // costOverrides lookup stays strictly own-key only.
    const onConfigured = enrichCliProxyDiscoveredModels(
      {
        provider: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        models: [{ id: "toString" }, { id: "constructor" }],
      },
      { pluginConfig, operatorMap: parsed },
    );
    expect(onConfigured.every((row) => row.costUnknown === true && row.costMode === "unknown")).toBe(true);
  });

  it("refuses path traversal, symlinks, and oversized operator override files", () => {
    const stateDir = makeTempDir("cliproxy-hostile-");
    const mapDir = path.join(stateDir, "router-model-maps");
    fs.mkdirSync(mapDir, { recursive: true });

    const outsideFile = path.join(stateDir, "secret.json");
    fs.writeFileSync(
      outsideFile,
      JSON.stringify({ version: 1, entries: [{ routerId: "a", canonical: "anthropic/claude-opus-5-5" }] }),
    );
    fs.symlinkSync(outsideFile, path.join(mapDir, "symlinked.json"));

    expect(loadCliProxyOperatorModelMap("../secret", stateDir)).toBeUndefined();
    expect(loadCliProxyOperatorModelMap("a/b", stateDir)).toBeUndefined();
    expect(loadCliProxyOperatorModelMap("a\\b", stateDir)).toBeUndefined();
    expect(loadCliProxyOperatorModelMap("symlinked", stateDir)).toBeUndefined();

    fs.writeFileSync(path.join(mapDir, "oversized.json"), " ".repeat(300 * 1024));
    expect(loadCliProxyOperatorModelMap("oversized", stateDir)).toBeUndefined();
  });

  it("generates reverse CLIProxyAPI oauth-model-alias YAML from mapped models", () => {
    const yaml = generateCliProxyModelAliasesYaml({
      enrichedModels: [
        { id: "my-opus", canonicalRef: "anthropic/claude-opus-5-5" },
        { id: "claude-sonnet-5-5", canonicalRef: "anthropic/claude-sonnet-5-5" },
        { id: "openai-flagship", canonicalRef: "openai/gpt-6.2-astra" },
        { id: "local-unmapped", canonicalRef: undefined },
      ],
    });
    expect(yaml).toBe(
      [
        "oauth-model-alias:",
        "  anthropic:",
        '    - name: "my-opus"',
        '      alias: "claude-opus-5-5"',
        "  openai:",
        '    - name: "openai-flagship"',
        '      alias: "gpt-6.2-astra"',
        "",
      ].join("\n"),
    );

    const withIdentity = generateCliProxyModelAliasesYaml({
      enrichedModels: [{ id: "claude-sonnet-5-5", canonicalRef: "anthropic/claude-sonnet-5-5" }],
      includeIdentity: true,
    });
    expect(withIdentity).toContain('- name: "claude-sonnet-5-5"');
  });
});

describe("cliproxy stream wrapper (SSE-only Responses + session affinity)", () => {
  it("forces transport: sse on openai-responses and restores prompt_cache_key after outer strips", () => {
    let seenTransport: unknown;
    let finalPayload: Record<string, unknown> | undefined;

    const baseStream: StreamFn = (model, _ctx, options) => {
      seenTransport = options?.transport;
      const payload: Record<string, unknown> = { model: model.id, prompt_cache_key: "old" };
      options?.onPayload?.(payload, model);
      finalPayload = payload;
      return {} as ReturnType<StreamFn>;
    };

    const wrapped = createCliProxyStreamWrapper(baseStream);
    wrapped(
      { id: "gpt-6.2-astra", api: "openai-responses", provider: "cliproxy" } as Parameters<StreamFn>[0],
      { messages: [] } as Parameters<StreamFn>[1],
      {
        transport: "websocket",
        promptCacheKey: "player-one-stable-key",
        // Simulates core's outer createOpenAIResponsesContextManagementWrapper deleting prompt_cache_key.
        onPayload: (payload) => {
          delete (payload as Record<string, unknown>).prompt_cache_key;
        },
      } as Parameters<StreamFn>[2],
    );

    expect(seenTransport).toBe("sse");
    expect(finalPayload?.prompt_cache_key).toBe("player-one-stable-key");
  });

  it("injects metadata.user_id on anthropic-messages (not x-session-id) without clobbering existing metadata or cache_control", () => {
    let seenHeaders: Record<string, string> | undefined;
    let finalPayload: Record<string, unknown> | undefined;

    const baseStream: StreamFn = (model, _ctx, options) => {
      seenHeaders = options?.headers as Record<string, string> | undefined;
      const payload: Record<string, unknown> = {
        model: model.id,
        system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
        metadata: { trace: "keep-me" },
      };
      options?.onPayload?.(payload, model);
      finalPayload = payload;
      return {} as ReturnType<StreamFn>;
    };

    const wrapped = createCliProxyStreamWrapper(baseStream);
    wrapped(
      { id: "claude-opus-5-5", api: "anthropic-messages", provider: "cliproxy" } as Parameters<StreamFn>[0],
      { messages: [] } as Parameters<StreamFn>[1],
      { promptCacheKey: "player-one-claude-affinity" } as Parameters<StreamFn>[2],
    );

    expect(seenHeaders?.["x-session-id"]).toBeUndefined();
    expect(seenHeaders?.authorization).toBeUndefined();
    expect(seenHeaders?.["x-api-key"]).toBeUndefined();
    expect(finalPayload?.metadata).toEqual({ trace: "keep-me", user_id: "player-one-claude-affinity" });
    expect(finalPayload?.thinking).toEqual({ type: "adaptive" });
    expect(finalPayload?.output_config).toEqual({ effort: "high" });
  });

  it("leaves google-generative-ai payloads untouched and does not overwrite caller metadata.user_id", () => {
    const seenPayloads: Record<string, unknown>[] = [];
    const baseStream: StreamFn = (model, _ctx, options) => {
      const payload: Record<string, unknown> =
        model.api === "anthropic-messages" ? { metadata: { user_id: "explicit-user" } } : { contents: [] };
      options?.onPayload?.(payload, model);
      seenPayloads.push(payload);
      return {} as ReturnType<StreamFn>;
    };

    const wrapped = createCliProxyStreamWrapper(baseStream);
    wrapped(
      { id: "gemini-4-neon", api: "google-generative-ai", provider: "cliproxy" } as Parameters<StreamFn>[0],
      { messages: [] } as Parameters<StreamFn>[1],
      { promptCacheKey: "player-one-gemini" } as Parameters<StreamFn>[2],
    );
    wrapped(
      { id: "claude-opus-5-5", api: "anthropic-messages", provider: "cliproxy" } as Parameters<StreamFn>[0],
      { messages: [] } as Parameters<StreamFn>[1],
      { promptCacheKey: "player-one-claude" } as Parameters<StreamFn>[2],
    );

    expect(seenPayloads[0]).toEqual({ contents: [] });
    expect(seenPayloads[1]).toEqual({ metadata: { user_id: "explicit-user" } });
  });

  it("uses the chat's session id before the agent-wide key, which only a caller with no session gets", () => {
    expect(resolveCliProxyAffinityKey({ sessionId: "chat-1", promptCacheKey: "agent-key" })).toBe("chat-1");
    expect(resolveCliProxyAffinityKey({ sessionId: " ", promptCacheKey: "agent-key" })).toBe("agent-key");
    expect(resolveCliProxyAffinityKey({ promptCacheKey: "agent-key" })).toBe("agent-key");
    expect(resolveCliProxyAffinityKey({})).toBeUndefined();
  });

  it.each([
    { api: "anthropic-messages", id: "claude-opus-5-5", affinity: { metadata: { user_id: "player-one-async" } } },
    { api: "openai-completions", id: "gpt-6", affinity: { prompt_cache_key: "player-one-async" } },
    { api: "openai-responses", id: "gpt-6", affinity: { prompt_cache_key: "player-one-async" } },
  ] as const)("$api: applies affinity to the payload an async outer hook settles on", async ({ api, id, affinity }) => {
    const sent: Array<Promise<unknown>> = [];
    // As pi-ai's wires do: await the hook, and send what it returns or else the payload it was given.
    const baseStream: StreamFn = (model, _ctx, options) => {
      const payload: Record<string, unknown> = { model: model.id };
      sent.push(Promise.resolve(options?.onPayload?.(payload, model)).then((next) => next ?? payload));
      return {} as ReturnType<StreamFn>;
    };
    const send = (onPayload: (payload: unknown) => Promise<unknown>) =>
      createCliProxyStreamWrapper(baseStream)(
        { id, api, provider: "cliproxy" } as Parameters<StreamFn>[0],
        { messages: [] } as Parameters<StreamFn>[1],
        { promptCacheKey: "player-one-async", onPayload } as Parameters<StreamFn>[2],
      );

    void send(async (payload) => {
      await Promise.resolve();
      return { ...(payload as Record<string, unknown>), replaced: true };
    });
    void send(async (payload) => {
      await Promise.resolve();
      (payload as Record<string, unknown>).edited = true;
    });

    const [replaced, edited] = await Promise.all(sent);
    expect(replaced).toEqual({ model: id, replaced: true, ...affinity });
    expect(edited).toEqual({ model: id, edited: true, ...affinity });
  });
});

describe("cliproxy plugin registration contract", () => {
  it("registers unrestricted CLIProxyAPI provider with no network calls when unauthenticated", async () => {
    const captured = createCapturedPluginRegistration();
    cliproxyPlugin.register(captured.api);
    expect(captured.providers).toHaveLength(1);
    const provider = captured.providers[0];
    expect(provider.id).toBe("cliproxy");
    expect(provider.label).toBe("CLIProxyAPI");
    expect(provider.agentUseSwitch).toBeUndefined();
    expect(typeof provider.wireBaseUrls).toBe("function");
    expect(typeof provider.enrichDiscoveredModels).toBe("function");
    expect(typeof provider.probeRouterCapabilities).toBe("function");
    expect(typeof provider.wrapStreamFn).toBe("function");

    const catalogResult = await provider.catalog?.run({
      config: {},
      agentDir: "",
      env: {},
      resolveProviderApiKey: () => ({ apiKey: undefined, discoveryApiKey: undefined }),
      resolveProviderAuth: () => ({ apiKey: undefined, discoveryApiKey: undefined, mode: "none", source: "none" }),
    });
    expect(catalogResult).toBeNull();
  });
});
