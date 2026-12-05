import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAnthropicBetas } from "../../../extensions/anthropic/stream.js";
import { curatedModelParams, curatedRowsForProvider } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { closeUsageDb, setUsageDbPathForTests } from "../../gateway/usage-db/database.js";
import {
  listUsageEvents,
  recordUsageEvent,
  summariseCostUsageRollups,
  sumUsageEvents,
} from "../../gateway/usage-db/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { clearProviderRuntimeHookCache } from "../../plugins/provider-runtime.js";
import { estimateUsageCost } from "../../utils/usage-format.js";
import { rowWire } from "../providers/row-wire.js";
import { withRequestContract } from "../request-contract.js";
import { normalizeUsage } from "../usage.js";
import { resolveCacheRetention } from "./anthropic-stream-wrappers.js";
import { applyExtraParamsToAgent } from "./extra-params.js";
import { resolvePromptCacheLifetime } from "./prompt-cache-lifetime.js";
import { appliesAnthropicNativeCacheControl } from "./proxy-stream-wrappers.js";
import { createRunToolPlan } from "./run-tool-plan.js";

// Direct-provider byte-identical parity pins for A-1128-06 Step 1.
//
// Proves every existing direct-provider path (Anthropic, Anthropic Vertex,
// OpenAI, OpenAI Codex, Google, Amazon Bedrock, OpenRouter, xAI, Ollama,
// Claude Code turns through /proxy/anthropic, and stored/logged usage totals)
// produces identical outbound requests, headers, lifetimes, contracts and
// totals before and after the router-provider changes, across default config,
// `plugins.enabled: false`, and `plugins.entries.anthropic.enabled: false`.

const proxyInference = vi.hoisted(() => ({ list: vi.fn() }));
const proxyAccounts = vi.hoisted(() => ({
  list: [] as Array<{ profileId?: string; apiKey: string; isProbe?: boolean }>,
}));

vi.mock("../../gateway/protocol-proxy-inference.js", () => ({
  listProtocolProxyModels: proxyInference.list,
  resolveProtocolProxyModel: vi.fn(),
  runProtocolProxyModel: vi.fn(),
}));

vi.mock("../../gateway/protocol-proxy-account-walk.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../gateway/protocol-proxy-account-walk.js")>();
  return {
    ...actual,
    createAccountWalk: () => {
      let index = 0;
      return {
        next: async () =>
          index < proxyAccounts.list.length ? { isProbe: false, ...proxyAccounts.list[index++] } : undefined,
        attempts: () => index,
        store: { version: 1, profiles: {} },
        agentDir: "/test/agent",
        liftRestriction: () => {},
      };
    },
  };
});

const parityReport: Record<string, unknown> = {};

function canonicalSort(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalSort);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
      const next = (value as Record<string, unknown>)[key];
      if (next !== undefined) {
        out[key] = canonicalSort(next);
      }
    }
    return out;
  }
  return value;
}

function recordParity(name: string, value: unknown): void {
  parityReport[name] = canonicalSort(value);
}

function curatedRow(provider: string, predicate?: (row: ReturnType<typeof curatedRowsForProvider>[number]) => boolean) {
  const rows = curatedRowsForProvider(provider);
  const found = predicate ? rows.find(predicate) : rows[0];
  if (!found) {
    throw new Error(`Missing curated row for ${provider}`);
  }
  return found;
}

function makeModel(
  provider: string,
  row: { id: string; name: string; api?: string; contextWindow?: number; maxTokens?: number; reasoning?: boolean },
  baseUrl: string,
): Model<Api> {
  return {
    id: row.id,
    name: row.name,
    provider,
    api: (row.api ?? "openai-completions") as Api,
    baseUrl,
    reasoning: row.reasoning ?? true,
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: row.contextWindow ?? 200_000,
    maxTokens: row.maxTokens ?? 16_384, // secret-scan-ok: model output token limit
  } as unknown as Model<Api>;
}

async function captureWrappedRequest(params: {
  provider: string;
  model: Model<Api>;
  cfg?: PlayerOneConfig;
  extraParamsOverride?: Record<string, unknown>;
  thinkingLevel?: "off" | "low" | "medium" | "high" | "max" | "adaptive";
  apiKey?: string;
  useToolPlan?: boolean;
}) {
  let capturedPayload: unknown;
  let capturedOptions: Record<string, unknown> | undefined;
  let capturedHeaders: Record<string, string | null> | undefined;

  const baseStreamFn: StreamFn = (model, _context, options) => {
    const opts = (options ?? {}) as SimpleStreamOptions & Record<string, unknown>;
    capturedOptions = {
      cacheRetention: opts.cacheRetention,
      transport: opts.transport,
      temperature: opts.temperature,
      maxTokens: opts.maxTokens, // secret-scan-ok: model output token limit
      hasPromptCacheKey: typeof opts.promptCacheKey === "string" && opts.promptCacheKey.length > 0,
    };
    capturedHeaders = opts.headers ? { ...opts.headers } : undefined;
    const payload: Record<string, unknown> =
      model.api === "anthropic-messages"
        ? {
            model: model.id,
            max_tokens: 4096,
            system: [{ type: "text", text: "You are a helpful assistant." }],
            tools: [
              { name: "read", description: "Read file", input_schema: { type: "object", properties: {} } },
              { name: "exec", description: "Run cmd", input_schema: { type: "object", properties: {} } },
            ],
            messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
          }
        : model.api === "openai-responses" || model.api === "openai-codex-responses"
          ? {
              model: model.id,
              input: [{ role: "user", content: "Hello" }],
              prompt_cache_key: "session-initial",
              reasoning: { effort: "medium" },
              max_output_tokens: 4096,
            }
          : {
              model: model.id,
              messages: [{ role: "user", content: "Hello" }],
              max_tokens: 4096,
            };
    const next = opts.onPayload?.(payload, model);
    capturedPayload = next ?? payload;
    return {
      async *[Symbol.asyncIterator]() {},
      result: async () => ({}),
    } as unknown as ReturnType<StreamFn>;
  };

  const agent: { streamFn?: StreamFn } = { streamFn: baseStreamFn };
  const toolPlan = params.useToolPlan
    ? createRunToolPlan({
        kernel: ["read"],
        deferred: ["exec"],
        enabled: true,
        fingerprint: "parity-fp",
      })
    : undefined;

  const appliedParams = applyExtraParamsToAgent(
    agent,
    params.cfg,
    params.provider,
    params.model.id,
    params.extraParamsOverride,
    params.thinkingLevel,
    "main",
    undefined,
    toolPlan,
  );

  const contractOpts = withRequestContract(params.model, {
    apiKey: params.apiKey ?? "sk-test-direct-key", // secret-scan-ok: test fixture
    sessionId: "parity-session-1",
    maxTokens: 4096,
  } as SimpleStreamOptions);

  const context: Context = {
    systemPrompt: "You are a helpful assistant.",
    messages: [{ role: "user", content: "Hello", timestamp: 1 }],
  };
  void agent.streamFn?.(params.model, context, contractOpts);

  return {
    appliedParams,
    options: capturedOptions,
    headers: capturedHeaders,
    payload: capturedPayload,
  };
}

function makeIncomingReq(body: string, headers: Record<string, string> = {}): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json", ...headers };
  req.push(body);
  req.complete = true;
  req.push(null);
  return req;
}

type FakeRes = ServerResponse & {
  headerMap: Map<string, string | number | string[]>;
  bodyText: () => string;
  settled: Promise<void>;
};

function makeFakeRes(): FakeRes {
  const chunks: Buffer[] = [];
  const headerMap = new Map<string, string | number | string[]>();
  let headersSent = false;
  let done!: () => void;
  const settled = new Promise<void>((resolve) => {
    done = resolve;
  });
  const writable = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });
  writable.once("finish", done);
  const res = writable as unknown as FakeRes;
  res.statusCode = 200;
  res.headerMap = headerMap;
  res.settled = settled;
  res.setHeader = ((name: string, value: number | string | readonly string[]) => {
    headerMap.set(name.toLowerCase(), value as string | number | string[]);
    return res;
  }) as unknown as FakeRes["setHeader"];
  res.getHeader = (name: string) => headerMap.get(name.toLowerCase());
  Object.defineProperty(res, "headersSent", { get: () => headersSent });
  res.flushHeaders = () => {
    headersSent = true;
  };
  res.bodyText = () => Buffer.concat(chunks).toString("utf8");
  return res;
}

describe("direct-provider byte-identical parity (A-1128-06)", () => {
  let tmpDir = "";

  beforeEach(() => {
    vi.unstubAllGlobals();
    clearProviderRuntimeHookCache();
    tmpDir = mkdtempSync(join(tmpdir(), "direct-parity-"));
    setPlayerOneDbPathForTests(join(tmpDir, "1p.db"));
    setUsageDbPathForTests(join(tmpDir, "usage.db"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearProviderRuntimeHookCache();
    closeUsageDb();
    closePlayerOneDb();
    setUsageDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    rmSync(tmpDir, { recursive: true, force: true });
    const outPath = process.env.PARITY_SNAPSHOT_OUT?.trim();
    if (outPath) {
      const json = `${JSON.stringify(canonicalSort(parityReport), null, 2)}\n`;
      writeFileSync(outPath, json, "utf8");
    }
  });

  it("preserves direct Anthropic requests across default, plugins-off, and disabled anthropic plugin", async () => {
    const opus = curatedRow("anthropic", (r) => r.id.includes("opus"));
    const sonnet = curatedRow("anthropic", (r) => r.id.includes("sonnet"));
    const configs: Array<{ label: string; cfg: PlayerOneConfig }> = [
      { label: "default", cfg: {} },
      { label: "plugins_off", cfg: { plugins: { enabled: false } } },
      { label: "anthropic_disabled", cfg: { plugins: { entries: { anthropic: { enabled: false } } } } },
    ];

    const results: Record<string, unknown> = {};
    for (const { label, cfg } of configs) {
      clearProviderRuntimeHookCache();
      const opusModel = makeModel("anthropic", opus, "https://api.anthropic.com");
      const sonnetModel = makeModel("anthropic", sonnet, "https://api.anthropic.com");
      const opusRun = await captureWrappedRequest({
        provider: "anthropic",
        model: opusModel,
        cfg,
        thinkingLevel: "high",
        useToolPlan: true,
        extraParamsOverride: { anthropicBeta: "interleaved-thinking-2025-05-14" },
      });
      const sonnetOAuthRun = await captureWrappedRequest({
        provider: "anthropic",
        model: sonnetModel,
        cfg,
        thinkingLevel: "medium",
        apiKey: "sk-ant-oat01-parity-fixture-token", // secret-scan-ok: test fixture
      });
      results[label] = {
        appliesNativeCache: appliesAnthropicNativeCacheControl("anthropic", opus.id),
        retentionDefault: resolveCacheRetention(undefined, "anthropic"),
        retentionLong: resolveCacheRetention({ cacheRetention: "long" }, "anthropic"),
        betas: resolveAnthropicBetas({ anthropicBeta: "interleaved-thinking-2025-05-14" }, "anthropic", opus.id),
        lifetime: resolvePromptCacheLifetime({
          provider: "anthropic",
          modelId: opus.id,
          api: "anthropic-messages",
          requestParams: curatedModelParams("anthropic", opus.id),
        }),
        opusRun,
        sonnetOAuthRun,
      };
    }

    expect(results.default).toEqual(results.plugins_off);
    expect(results.default).toEqual(results.anthropic_disabled);
    recordParity("anthropic_direct", results);
  }, 240_000);

  it("preserves non-Anthropic direct providers (Vertex, OpenAI, Codex, Google, Bedrock, OpenRouter, xAI, Ollama)", async () => {
    const vertexRow = curatedRow("anthropic-vertex");
    const openaiRow = curatedRow("openai", (r) => r.api === "openai-responses");
    const codexRow = curatedRow("openai-codex");
    const googleRow = curatedRow("google");
    const bedrockClaude = curatedRow("amazon-bedrock", (r) => r.id.toLowerCase().includes("claude"));
    const openrouterClaude = curatedRow("openrouter", (r) => r.id.toLowerCase().includes("claude"));
    const xaiRow = curatedRow("xai");

    const snapshot = {
      vertex: {
        appliesNativeCache: appliesAnthropicNativeCacheControl("anthropic-vertex", vertexRow.id),
        retention: resolveCacheRetention(undefined, "anthropic-vertex"),
        betas: resolveAnthropicBetas({ anthropicBeta: "test-beta" }, "anthropic-vertex", vertexRow.id),
        lifetime: resolvePromptCacheLifetime({
          provider: "anthropic-vertex",
          modelId: vertexRow.id,
          api: "anthropic-messages",
          requestParams: curatedModelParams("anthropic-vertex", vertexRow.id),
        }),
        run: await captureWrappedRequest({
          provider: "anthropic-vertex",
          model: makeModel("anthropic-vertex", vertexRow, "https://us-central1-aiplatform.googleapis.com"),
          thinkingLevel: "high",
          useToolPlan: true,
        }),
      },
      openai: {
        retention: resolveCacheRetention(undefined, "openai"),
        lifetime: resolvePromptCacheLifetime({
          provider: "openai",
          modelId: openaiRow.id,
          api: "openai-responses",
          requestParams: curatedModelParams("openai", openaiRow.id),
        }),
        run: await captureWrappedRequest({
          provider: "openai",
          model: makeModel("openai", openaiRow, "https://api.openai.com/v1"),
          thinkingLevel: "high",
        }),
      },
      openaiCodex: {
        run: await captureWrappedRequest({
          provider: "openai-codex",
          model: makeModel("openai-codex", codexRow, "https://chatgpt.com/backend-api"),
          thinkingLevel: "high",
        }),
      },
      google: {
        run: await captureWrappedRequest({
          provider: "google",
          model: makeModel("google", googleRow, "https://generativelanguage.googleapis.com/v1beta"),
          thinkingLevel: "high",
        }),
      },
      bedrock: {
        retentionUnset: resolveCacheRetention(undefined, "amazon-bedrock"),
        retentionLong: resolveCacheRetention({ cacheRetention: "long" }, "amazon-bedrock"),
        lifetime: resolvePromptCacheLifetime({
          provider: "amazon-bedrock",
          modelId: bedrockClaude.id,
          api: "bedrock-converse-stream",
          requestParams: undefined,
        }),
      },
      openrouter: {
        appliesNativeCache: appliesAnthropicNativeCacheControl("openrouter", openrouterClaude.id),
        retention: resolveCacheRetention({ cacheRetention: "long" }, "openrouter"),
        lifetime: resolvePromptCacheLifetime({
          provider: "openrouter",
          modelId: openrouterClaude.id,
          api: openrouterClaude.api ?? "openai-completions",
          requestParams: undefined,
        }),
      },
      xai: {
        run: await captureWrappedRequest({
          provider: "xai",
          model: makeModel("xai", xaiRow, "https://api.x.ai/v1"),
          thinkingLevel: "high",
        }),
      },
      ollama: {
        lifetime: resolvePromptCacheLifetime({
          provider: "cloud-ollama",
          modelId: "llama3",
          api: "ollama",
          requestParams: undefined,
        }),
        wire: rowWire({
          provider: "ollama",
          row: { api: "ollama", baseUrl: "http://127.0.0.1:11434" },
          connection: { api: "ollama", baseUrl: "http://127.0.0.1:11434" },
        }),
      },
      rowWireCurated: rowWire({
        provider: "anthropic",
        row: { api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
        connection: { api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
      }),
    };

    expect(snapshot.vertex.appliesNativeCache).toBe(true);
    expect(snapshot.openrouter.appliesNativeCache).toBe(false);
    expect(snapshot.openai.retention).toBe("short");
    recordParity("non_anthropic_direct", snapshot);
  });

  it("preserves configured 1p-provider anthropic-messages Claude 5.5 rows (1M + image)", async () => {
    const p1Model = makeModel(
      "1p-provider",
      {
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        api: "anthropic-messages",
        contextWindow: 1_000_000,
        maxTokens: 128_000, // secret-scan-ok: model output token limit
        reasoning: true,
      },
      "https://providers.1p.dev",
    );
    const p1Cfg: PlayerOneConfig = {
      models: {
        providers: {
          "1p-provider": {
            baseUrl: "https://providers.1p.dev",
            api: "anthropic-messages",
            models: [
              {
                id: "claude-opus-5-5",
                name: "Claude Opus 5.5",
                api: "anthropic-messages",
                reasoning: true,
                input: ["text", "image"],
                cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8 },
                contextWindow: 1_000_000,
                maxTokens: 128_000, // secret-scan-ok: model output token limit
              },
            ],
          },
        },
      },
    };
    const run = await captureWrappedRequest({
      provider: "1p-provider",
      model: p1Model,
      cfg: p1Cfg,
      thinkingLevel: "high",
    });
    const wire = rowWire({
      provider: "1p-provider",
      row: { api: "anthropic-messages", baseUrl: "https://providers.1p.dev" },
      connection: { api: "anthropic-messages", baseUrl: "https://providers.1p.dev" },
    });
    expect(wire).toEqual({ api: "anthropic-messages", baseUrl: "https://providers.1p.dev" });
    recordParity("configured_1p_provider_anthropic_messages", { wire, run });
  });

  it("preserves a Claude Code turn through /proxy/anthropic across default, plugins-off, and disabled anthropic", async () => {
    const claudeModel = {
      provider: "anthropic",
      id: "claude-sonnet-4-6",
      name: "Claude Sonnet 4.6",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.example",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 200_000,
      maxTokens: 64_000,
    } as Model<"anthropic-messages">;

    proxyInference.list.mockResolvedValue([
      {
        id: "anthropic/claude-sonnet-4-6",
        model: claudeModel,
        apiKey: "sk-ant-api-parity-key", // secret-scan-ok: test fixture
        stream: vi.fn(),
      },
    ]);

    const replyBody = JSON.stringify({
      id: "msg_parity",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 120, output_tokens: 15, cache_read_input_tokens: 40, cache_creation_input_tokens: 25 },
    });

    const claudeCodeBody = JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 1024,
      system: [
        {
          type: "text",
          text: "You are Claude Code, Anthropic's official CLI for Claude.",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ],
      tools: [
        {
          name: "Bash",
          description: "Run bash",
          input_schema: { type: "object", properties: { command: { type: "string" } } },
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ],
      thinking: { type: "enabled", budget_tokens: 4096 },
      messages: [{ role: "user", content: [{ type: "text", text: "Check status" }] }],
    });

    const { handleProtocolProxyAnthropicForwardRequest } =
      await import("../../gateway/protocol-proxy-anthropic-strict.js");

    const cases: Array<{ label: string; cfg: PlayerOneConfig; apiKey: string }> = [
      {
        label: "oauth_default",
        cfg: {},
        apiKey: "sk-ant-oat01-parity-claude-code", // secret-scan-ok: test fixture
      },
      {
        label: "oauth_plugins_off",
        cfg: { plugins: { enabled: false } },
        apiKey: "sk-ant-oat01-parity-claude-code", // secret-scan-ok: test fixture
      },
      {
        label: "oauth_anthropic_disabled",
        cfg: { plugins: { entries: { anthropic: { enabled: false } } } },
        apiKey: "sk-ant-oat01-parity-claude-code", // secret-scan-ok: test fixture
      },
      {
        label: "apikey_default",
        cfg: {},
        apiKey: "sk-ant-api-parity-key", // secret-scan-ok: test fixture
      },
    ];

    const captured: Record<string, unknown> = {};
    for (const testCase of cases) {
      clearProviderRuntimeHookCache();
      proxyAccounts.list = [{ profileId: `anthropic:${testCase.label}`, apiKey: testCase.apiKey }]; // secret-scan-ok: test fixture
      const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
      vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
        calls.push({
          url,
          headers: (init.headers ?? {}) as Record<string, string>,
          body: typeof init.body === "string" ? init.body : "",
        });
        const encoder = new TextEncoder();
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          text: () => Promise.resolve(replyBody),
          body: (async function* () {
            yield encoder.encode(replyBody);
          })(),
        } as unknown as Response);
      });

      const req = makeIncomingReq(claudeCodeBody, {
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "interleaved-thinking-2025-05-14",
        authorization: "Bearer ek_caller_harness_key",
      });
      const res = makeFakeRes();
      await handleProtocolProxyAnthropicForwardRequest(req, res, { cfg: testCase.cfg });
      if (res.writableEnded) {
        await res.settled;
      }

      expect(res.statusCode).toBe(200);
      expect(calls).toHaveLength(1);
      captured[testCase.label] = {
        url: calls[0]?.url,
        headers: canonicalSort(calls[0]?.headers),
        bodySha256: createHash("sha256")
          .update(calls[0]?.body ?? "")
          .digest("hex"),
        bodyExact: calls[0]?.body === claudeCodeBody,
      };
    }

    expect(captured.oauth_default).toEqual(captured.oauth_plugins_off);
    expect(captured.oauth_default).toEqual(captured.oauth_anthropic_disabled);
    recordParity("claude_code_proxy_anthropic", captured);
  });

  it("preserves stored and logged usage normalization and rollup totals", () => {
    const anthropicUsage = normalizeUsage({
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_input_tokens: 5000,
      cache_creation_input_tokens: 800,
    });
    const openAiResponsesUsage = normalizeUsage({
      input_tokens: 3000,
      output_tokens: 400,
      input_tokens_details: { cached_tokens: 1200, cache_write_tokens: 300 },
    });
    const openAiChatUsage = normalizeUsage({
      prompt_tokens: 2000,
      completion_tokens: 150,
      prompt_tokens_details: { cached_tokens: 500 },
    });
    const piFlatUsage = normalizeUsage({
      input: 900,
      output: 100,
      cacheRead: 400,
      cacheWrite: 200,
      total: 1600,
    });

    const cost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 6 };
    const anthropicCost = estimateUsageCost({ usage: anthropicUsage, cost });
    expect(anthropicCost).toBeCloseTo(0.0123, 8);

    const now = Date.UTC(2026, 10, 28, 12, 0, 0);
    recordUsageEvent({
      source: "session-turn",
      subjectId: "main",
      model: "anthropic/claude-sonnet-5-5",
      tokens: {
        input: anthropicUsage?.input ?? 0,
        output: anthropicUsage?.output ?? 0,
        cacheRead: anthropicUsage?.cacheRead ?? 0,
        cacheWrite: anthropicUsage?.cacheWrite ?? 0,
        costUsd: anthropicCost ?? 0,
      },
      eventKey: "parity-event-1",
      now,
    });

    const page = listUsageEvents({ source: "session-turn" });
    const sums = sumUsageEvents({ source: "session-turn" });
    const rollups = summariseCostUsageRollups({ startMs: now - 3600_000, endMs: now + 3600_000 });

    const usageSnapshot = {
      anthropicUsage,
      openAiResponsesUsage,
      openAiChatUsage,
      piFlatUsage,
      anthropicCost,
      eventTotalTokens: page.events[0]?.totalTokens, // secret-scan-ok: usage count
      eventCacheWriteTokens: page.events[0]?.cacheWriteTokens, // secret-scan-ok: usage count
      sums,
      rollupTotals: rollups.totals,
    };

    expect(sums.cacheWriteTokens).toBe(800);
    expect(rollups.totals.cacheWrite).toBe(800);
    expect(rollups.totals.totalTokens).toBe(7000);
    recordParity("stored_logged_usage", usageSnapshot);
  });
});
