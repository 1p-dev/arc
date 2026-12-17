import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Message, Model, Tool } from "@earendil-works/pi-ai";
import { streamAnthropic } from "@earendil-works/pi-ai/compat";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import playerOneProviderPlugin, {
  buildPlayerOneProvider,
  PLAYER_ONE_PROVIDER_BASE_URL,
} from "../../../extensions/player-one-provider/index.js";
import playerOneTrialPlugin from "../../../extensions/player-one-trial/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import {
  PLAYER_ONE_AI_MODEL_ID,
  PLAYER_ONE_PROVIDER_ID,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
} from "../../canon/player-one-plans.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import { getCachedGatewayModelPricing } from "../../gateway/model-pricing-cache.js";
import { estimateTokensFromText } from "../../sessions/tokenizer-calibration.js";
import {
  clearDiscoveredModelMetadata,
  resolveCuratedCanonicalTarget,
  setDiscoveredModelMetadata,
} from "../providers/discovered-model-metadata.js";
import { applyPlayerOnePlanModel } from "../providers/player-one-plan-models.js";
import {
  resolveTurnToolDispatch,
  resolveTurnToolPlan,
  type ToolVisibilityTurnInputs,
} from "../tools/policy/turn-allow-list.js";
import { createWhoamiTool } from "../tools/whoami-tool.js";
import { applyExtraParamsToAgent } from "./extra-params.js";
import { resolvePromptCacheLifetime } from "./prompt-cache-lifetime.js";
import { appliesAnthropicNativeCacheControl } from "./proxy-stream-wrappers.js";
import { isRunToolPlanActive } from "./run-tool-plan.js";
import { modelSupportsDeferredToolUniverse } from "./run/attempt.js";
import { withFinalSystemContextForCache } from "./system-prompt-cache-context.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
vi.mock("../auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/onboard-status.js")>()),
  checkOnboardStatus: () => ({
    hasCredentials: true,
    sources: [],
    providers: [
      {
        id: "player-one-trial:plan-trial",
        provider: "player-one-trial",
        type: "api_key",
        source: "profile",
        customName: "Player One · Trial",
        billing: "included",
      },
    ],
    accountOrder: {},
    lastGood: { "player-one-trial": "player-one-trial:plan-trial" },
  }),
}));
vi.mock("../auth-profiles/account-identity.js", () => ({ backfillAccountProfiles: async () => undefined }));
vi.mock("../tools/model-routing-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/model-routing-status.js")>()),
  readRoutingUnavailableModels: async () => [],
}));
useBundledProviderPlugins([
  playerOneProviderPlugin,
  playerOneTrialPlugin,
  anthropicPlugin,
  anthropicSubscriptionPlugin,
]);

/**
 * Regression test for T-1202 (the plan row's prompt grew when its model changed).
 *
 * Root cause on main before the fix:
 * 1. `buildPlayerOneAiRow` stripped `inheritsFrom` (to keep the real model out of
 *    the catalogue row) while copying `compat.supportsDeferredToolUniverse: true`
 *    from the real row.
 * 2. `attempt.ts` enabled `RunToolPlan` from `compat.supportsDeferredToolUniverse`
 *    alone and appended all ~219 deferred tool schemas (~170k tokens) to the request.
 * 3. `extra-params.ts` and `proxy-stream-wrappers.ts` checked
 *    `resolveEffectiveModelIdentity`, which read `row.inheritsFrom` -> `isDelegated: false`
 *    -> skipped `createAnthropicNativeCacheControlWrapper` -> sent all 222 tools
 *    WITHOUT `defer_loading: true` and with default 5m `cache_control`, writing
 *    ~200k cache tokens instead of ~32k.
 *
 * Under Option B:
 * - `player-one-ai` resolves its canonical ref privately in-process for its
 *   caching, system split, tool breakpoint and cache lifetime,
 *   without leaking the real model name on the row, RPCs, pricing or `whoami`.
 * - `supportsDeferredToolUniverse` is dropped on the masked `player-one-ai` plan
 *   row until `defer_loading` billing through `providers.1p.dev` is proven (while
 *   unmasked `player-one-provider` rows remain unchanged from main), and
 *   `modelSupportsDeferredToolUniverse` shares the wire wrapper's exact gate so
 *   no plan or self-hosted route can ever emit un-deferred schemas.
 */

/** Player One Trial: the masked plan row `player-one-trial/player-one-ai` and its plan account. */
const TRIAL = PLAYER_ONE_TRIAL_PROVIDER_ID;
/** Player One Provider: its own unmasked, real-named rows. */
const PROV = PLAYER_ONE_PROVIDER_ID;
const KERNEL = ["context_search", "tools_load", "skills_load"];
const DEFERRED_COUNT = 219;
const DEFERRED_NAMES = Array.from({ length: DEFERRED_COUNT }, (_, i) => `tool_deferred_${String(i).padStart(3, "0")}`);
const ALL_NAMES = [...KERNEL, ...DEFERRED_NAMES];

// Realistic sizes matching the main agent's fresh webchat prompt measured on a test runner:
// ~48 KB shared prefix + ~24 KB terminal block (~28.9k tokens), and ~1.9 KB per tool schema.
const SHARED_SYSTEM_PROMPT = `## Shared nano skills\n${"Shared operator guidance line for prompt assembly. ".repeat(940)}`;
const TERMINAL_SYSTEM_PROMPT = `## Role and agent context\n${"Role and channel guidance line for fresh webchat. ".repeat(480)}`;
const FULL_SYSTEM_PROMPT = `${SHARED_SYSTEM_PROMPT}\n\n${TERMINAL_SYSTEM_PROMPT}`;
const FIRST_TURN_MESSAGES: Message[] = [{ role: "user", content: "Hello there how are you", timestamp: 1 }];

function makeTool(name: string): Tool {
  const padding = `Schema guidance for ${name}: `.repeat(20);
  return {
    name,
    description: `Tool ${name}. ${padding}`,
    parameters: Type.Object({
      action: Type.String({ description: `Action to perform with ${name}. ${padding}` }),
      target: Type.Optional(Type.String({ description: `Target path or id for ${name}. ${padding}` })),
      options: Type.Optional(
        Type.Object({
          dryRun: Type.Optional(Type.Boolean({ description: "Preview without writing." })),
          limit: Type.Optional(Type.Number({ description: "Maximum results to return." })),
        }),
      ),
    }),
  };
}

const TOOL_BY_NAME = new Map<string, Tool>(ALL_NAMES.map((name) => [name, makeTool(name)]));

function buildVisibilityInputs(): ToolVisibilityTurnInputs {
  return {
    agentId: "main",
    isSandbox: false,
    effective: { forceLoaded: KERNEL, hinted: [] },
    allowlist: ALL_NAMES,
    toolPolicy: null,
    loadedTools: [],
    registryToolNames: [...ALL_NAMES].toSorted(),
    modeForcedTools: [],
  };
}

type CapturedWirePayload = {
  model?: string;
  system?: Array<{ type: string; text: string; cache_control?: { type: string; ttl?: string } }>;
  tools?: Array<{ name: string; defer_loading?: boolean; cache_control?: { type: string; ttl?: string } }>;
  messages?: unknown[];
};

async function captureAnthropicWirePayload(params: { provider: string; modelId: string; baseUrl: string }): Promise<{
  payload: CapturedWirePayload;
  requestParams: Record<string, unknown> | undefined;
  supportsDeferred: boolean;
}> {
  const row = curatedRowsForProvider(params.provider).find((entry) => entry.id === params.modelId);
  if (!row) {
    throw new Error(`missing curated row for ${params.provider}/${params.modelId}`);
  }
  const supportsDeferred = modelSupportsDeferredToolUniverse({
    provider: params.provider,
    id: params.modelId,
    api: row.api,
    compat: row.compat,
  } as Parameters<typeof modelSupportsDeferredToolUniverse>[0]);

  const inputs = buildVisibilityInputs();
  const options = { supportsDeferredToolUniverse: supportsDeferred, senderIsOwner: true };
  const dispatch = resolveTurnToolDispatch(inputs, options);
  const plan = resolveTurnToolPlan(inputs, options);

  const attachedNames = isRunToolPlanActive(plan)
    ? [...dispatch.kernel, ...plan.deferred.filter((name) => !dispatch.kernel.includes(name))]
    : [...dispatch.kernel];
  const tools = attachedNames.map((name) => TOOL_BY_NAME.get(name)!);

  const model: Model<"anthropic-messages"> = {
    id: params.modelId,
    name: row.name,
    api: "anthropic-messages",
    provider: params.provider,
    baseUrl: params.baseUrl,
    reasoning: row.reasoning,
    input: row.input.filter((item): item is "text" | "image" => item === "text" || item === "image"),
    cost: row.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: row.contextWindow ?? 200_000,
    maxTokens: row.maxTokens ?? 8_192, // secret-scan-ok: output token cap
    compat: row.compat as Model<"anthropic-messages">["compat"],
  };

  let captured: CapturedWirePayload | undefined;
  const transport: StreamFn = (m, context, streamOptions) =>
    streamAnthropic(m as Model<"anthropic-messages">, context, streamOptions as never);
  const agent = { streamFn: transport };
  const requestParams = applyExtraParamsToAgent(
    agent,
    undefined,
    params.provider,
    params.modelId,
    undefined,
    "low",
    "main",
    undefined,
    plan,
  );

  const context: Context = withFinalSystemContextForCache(
    {
      systemPrompt: FULL_SYSTEM_PROMPT,
      messages: FIRST_TURN_MESSAGES,
      tools,
    },
    TERMINAL_SYSTEM_PROMPT,
  );

  const abortController = new AbortController();
  const stream = await agent.streamFn(model, context, {
    apiKey: "sk-ant-test-fixture", // secret-scan-ok: test fixture
    signal: abortController.signal,
    onPayload: (payload) => {
      captured = JSON.parse(JSON.stringify(payload)) as CapturedWirePayload;
      abortController.abort();
    },
  });
  await stream.result().catch(() => undefined);
  if (!captured) {
    throw new Error(`no Anthropic payload captured for ${params.provider}/${params.modelId}`);
  }
  return { payload: captured, requestParams, supportsDeferred };
}

function estimateBilledCachedTokens(payload: CapturedWirePayload): {
  immediateToolCount: number;
  deferredToolCount: number;
  immediateToolTokens: number;
  systemTokens: number;
  cachedPrefixTokens: number;
} {
  const tools = payload.tools ?? [];
  const immediateTools = tools.filter((t) => t.defer_loading !== true);
  const deferredTools = tools.filter((t) => t.defer_loading === true);
  const immediateToolTokens =
    immediateTools.length > 0 ? estimateTokensFromText(JSON.stringify(immediateTools), "anthropic-4.7+") : 0;
  const systemText = (payload.system ?? []).map((block) => block.text).join("\n\n");
  const systemTokens = estimateTokensFromText(systemText, "anthropic-4.7+"); // secret-scan-ok: token count
  return {
    immediateToolCount: immediateTools.length,
    deferredToolCount: deferredTools.length,
    immediateToolTokens,
    systemTokens,
    cachedPrefixTokens: immediateToolTokens + systemTokens, // secret-scan-ok: token count
  };
}

afterEach(() => {
  applyPlayerOnePlanModel(undefined);
  clearDiscoveredModelMetadata();
});

describe("T-1202: Player One AI first-turn prompt size does not blow up", () => {
  it("keeps the masked row at the ~32k baseline (3 kernel tools, 1h cache, 2-block system split)", async () => {
    applyPlayerOnePlanModel({
      planId: "trial",
      displayName: "Player One AI",
      model: { ref: "anthropic/claude-haiku-5-5", tools: [] },
    });
    const haiku = await captureAnthropicWirePayload({
      provider: TRIAL,
      modelId: PLAYER_ONE_AI_MODEL_ID,
      baseUrl: PLAYER_ONE_PROVIDER_BASE_URL,
    });
    const haikuCounts = estimateBilledCachedTokens(haiku.payload);
    const haikuLifetime = resolvePromptCacheLifetime({
      provider: TRIAL,
      modelId: PLAYER_ONE_AI_MODEL_ID,
      api: "anthropic-messages",
      requestParams: haiku.requestParams,
    });

    applyPlayerOnePlanModel({
      planId: "trial",
      displayName: "Player One AI",
      model: { ref: "anthropic/claude-sonnet-5-5", tools: [] },
    });
    const sonnet = await captureAnthropicWirePayload({
      provider: TRIAL,
      modelId: PLAYER_ONE_AI_MODEL_ID,
      baseUrl: PLAYER_ONE_PROVIDER_BASE_URL,
    });
    const sonnetCounts = estimateBilledCachedTokens(sonnet.payload);
    const sonnetLifetime = resolvePromptCacheLifetime({
      provider: TRIAL,
      modelId: PLAYER_ONE_AI_MODEL_ID,
      api: "anthropic-messages",
      requestParams: sonnet.requestParams,
    });

    // Neither example model sends the 219 un-deferred tools (~200k).
    expect(haiku.supportsDeferred).toBe(false);
    expect(sonnet.supportsDeferred).toBe(false);
    expect(haikuCounts.immediateToolCount).toBe(KERNEL.length);
    expect(sonnetCounts.immediateToolCount).toBe(KERNEL.length);
    expect(sonnetCounts.deferredToolCount).toBe(0);
    expect(sonnetCounts.cachedPrefixTokens).toBe(haikuCounts.cachedPrefixTokens);
    expect(sonnetCounts.cachedPrefixTokens).toBeLessThan(40_000);

    // The 1h caching, 2-block system split, tool breakpoint and 1h lifetime all work on the plan row.
    expect(appliesAnthropicNativeCacheControl(TRIAL, PLAYER_ONE_AI_MODEL_ID, "anthropic-messages")).toBe(true);
    expect(haikuLifetime).toBe(3_600_000);
    expect(sonnetLifetime).toBe(3_600_000);
    expect(sonnet.payload.system).toHaveLength(2);
    expect(sonnet.payload.system?.[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(sonnet.payload.system?.[1]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(sonnet.payload.tools?.[KERNEL.length - 1]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("keeps deferred tool loading and 1h caching intact on Player One Provider's own rows", async () => {
    const p1Models = buildPlayerOneProvider().models;
    const sonnetRow = p1Models.find((m: { id: string }) => m.id === "claude-sonnet-5-5");
    expect(sonnetRow?.compat?.supportsDeferredToolUniverse).toBe(true);

    const unmasked = await captureAnthropicWirePayload({
      provider: PROV,
      modelId: "claude-sonnet-5-5",
      baseUrl: PLAYER_ONE_PROVIDER_BASE_URL,
    });
    const counts = estimateBilledCachedTokens(unmasked.payload);
    expect(unmasked.supportsDeferred).toBe(true);
    expect(counts.immediateToolCount).toBe(KERNEL.length);
    expect(counts.deferredToolCount).toBe(DEFERRED_COUNT);
    expect(counts.cachedPrefixTokens).toBeLessThan(40_000);
    expect(
      resolvePromptCacheLifetime({
        provider: PROV,
        modelId: "claude-sonnet-5-5",
        api: "anthropic-messages",
        requestParams: unmasked.requestParams,
      }),
    ).toBe(3_600_000);
    expect(unmasked.payload.system).toHaveLength(2);
    expect(unmasked.payload.tools?.[KERNEL.length - 1]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(
      unmasked.payload.tools?.slice(KERNEL.length).every((t) => t.defer_loading === true && !t.cache_control),
    ).toBe(true);
  });

  it("keeps deferred tool loading intact on direct anthropic/claude-sonnet-5-5", async () => {
    const direct = await captureAnthropicWirePayload({
      provider: "anthropic",
      modelId: "claude-sonnet-5-5",
      baseUrl: "https://api.anthropic.com",
    });
    const counts = estimateBilledCachedTokens(direct.payload);
    expect(direct.supportsDeferred).toBe(true);
    expect(counts.immediateToolCount).toBe(KERNEL.length);
    expect(counts.deferredToolCount).toBe(DEFERRED_COUNT);
    expect(counts.cachedPrefixTokens).toBeLessThan(40_000);
    expect(direct.payload.tools?.[KERNEL.length - 1]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(direct.payload.tools?.slice(KERNEL.length).every((t) => t.defer_loading === true && !t.cache_control)).toBe(
      true,
    );
  });

  it("never leaks the real model name on the catalogue row, pricing cache or whoami while private canonical ref is active", async () => {
    applyPlayerOnePlanModel({
      planId: "trial",
      displayName: "Player One AI",
      model: { ref: "anthropic/claude-sonnet-5-5", tools: [] },
    });

    // Private delegation works internally for cache/wire wrappers...
    const target = resolveCuratedCanonicalTarget(TRIAL, PLAYER_ONE_AI_MODEL_ID);
    expect(target?.provider).toBe("anthropic");

    // ...while the internal catalogue row carries no inheritsFrom, no supportsDeferredToolUniverse,
    // and no real model name (internal dispatch fields like api/tokenizerFamily are stripped by
    // withoutPlanModelIdentity on RPCs, tested in pi-model-discovery.player-one-plan.test.ts).
    const row = curatedRowsForProvider(TRIAL)[0];
    expect(row?.inheritsFrom).toBeUndefined();
    expect(row?.compat?.supportsDeferredToolUniverse).toBeFalsy();
    expect(JSON.stringify(row)).not.toMatch(/sonnet|opus|haiku|claude-|Claude/iu);

    // Pricing lookup stays empty (never resolves canonical list price for the plan row).
    expect(getCachedGatewayModelPricing({ provider: TRIAL, model: PLAYER_ONE_AI_MODEL_ID })).toBeUndefined();

    // whoami reports only player-one-trial/player-one-ai and never names the real model.
    const whoamiTool = createWhoamiTool({
      modelProvider: TRIAL,
      modelId: PLAYER_ONE_AI_MODEL_ID,
      authProfileId: `${TRIAL}:plan-trial`,
    });
    const whoami = await whoamiTool.execute("call-1", {});
    expect(whoami).toMatchObject({ status: "ok", provider: TRIAL, model: PLAYER_ONE_AI_MODEL_ID });
    expect(JSON.stringify(whoami)).not.toMatch(/sonnet|claude|anthropic/iu);
  });

  it("blocks deferred tool universe on non-Anthropic wires and self-hosted routes that cannot apply defer_loading", () => {
    const flagged = { supportsDeferredToolUniverse: true };
    // Non-Anthropic wires even when compat sets the flag
    for (const api of [
      "openai-completions",
      "openai-responses",
      "google-generative-ai",
      "bedrock-converse-stream",
    ] as const) {
      expect(
        modelSupportsDeferredToolUniverse({
          provider: "self-hosted",
          id: "claude-sonnet-5-5",
          api,
          compat: flagged,
        } as Parameters<typeof modelSupportsDeferredToolUniverse>[0]),
        api,
      ).toBe(false);
    }
    // Anthropic Vertex never runs RunToolPlan
    expect(
      modelSupportsDeferredToolUniverse({
        provider: "anthropic-vertex",
        id: "claude-sonnet-5-5",
        api: "anthropic-messages",
        compat: flagged,
      } as Parameters<typeof modelSupportsDeferredToolUniverse>[0]),
    ).toBe(false);
    // Custom self-hosted anthropic-messages proxy (interim cache path leaves RunToolPlan off)
    expect(
      modelSupportsDeferredToolUniverse({
        provider: "my-custom-proxy",
        id: "claude-sonnet-5-5",
        api: "anthropic-messages",
        compat: flagged,
      } as Parameters<typeof modelSupportsDeferredToolUniverse>[0]),
    ).toBe(false);
    // Delegated router whose capabilities drop nativeAnthropicWire or promptCache
    setDiscoveredModelMetadata("cliproxy", "claude-sonnet-5-5", {
      canonicalRef: "anthropic/claude-sonnet-5-5",
      routerCapabilities: {
        checkedAt: 1,
        wires: {},
        nativeAnthropicWire: "dropped",
        promptCache: "verified",
        thinking: "verified",
        sessionAffinity: "unverified",
        notices: [],
      },
    });
    expect(
      modelSupportsDeferredToolUniverse({
        provider: "cliproxy",
        id: "claude-sonnet-5-5",
        api: "anthropic-messages",
        compat: flagged,
      } as Parameters<typeof modelSupportsDeferredToolUniverse>[0]),
    ).toBe(false);
    // Non-curated router provider stays fail-closed even if compat flags it
    // (virtual accounts run directly on canonical provider: "anthropic").
    expect(
      modelSupportsDeferredToolUniverse({
        provider: "cliproxy",
        id: "claude-sonnet-5-5",
        api: "anthropic-messages",
        compat: flagged,
      } as Parameters<typeof modelSupportsDeferredToolUniverse>[0]),
    ).toBe(false);
    // Same router on a non-Anthropic wire still fails closed
    expect(
      modelSupportsDeferredToolUniverse({
        provider: "cliproxy",
        id: "claude-sonnet-5-5",
        api: "openai-completions",
        compat: flagged,
      } as Parameters<typeof modelSupportsDeferredToolUniverse>[0]),
    ).toBe(false);
    // Canonical Anthropic (direct or via virtual account) with the flag stays enabled
    expect(
      modelSupportsDeferredToolUniverse({
        provider: "anthropic",
        id: "claude-sonnet-5-5",
        api: "anthropic-messages",
        compat: flagged,
      } as Parameters<typeof modelSupportsDeferredToolUniverse>[0]),
    ).toBe(true);
  });
});
