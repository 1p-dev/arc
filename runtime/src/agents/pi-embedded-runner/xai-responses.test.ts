import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  type Api,
  type AssistantMessageEvent,
  type Context,
  createAssistantMessageEventStream,
  type Model,
} from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent/core/model-registry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import playerOneModelsPlugin from "../../../extensions/player-one-models/index.js";
import {
  __xaiResponsesFallbackTesting as fallbackTesting,
  createXaiResponsesFallbackWrapper,
} from "../../../extensions/xai/stream.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { fixtureModel, realCatalogue } from "../../../test/helpers/models.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([playerOneModelsPlugin]);
import { curatedProviderApi, toModelDefinition } from "../../catalog/curated-models.js";
import { buildAssistantMessageWithZeroUsage, buildStreamErrorAssistantMessage } from "../stream-message-shared.js";
import { resolveModelWithRegistry } from "./model.js";
import { createOpenAIResponsesContextManagementWrapper } from "./openai-stream-wrappers.js";

/**
 * xAI on the Responses API (#867): the agent's cache key reaches it, the
 * instance's configured API wins at dispatch, and an account the Responses
 * surface refuses falls back to Chat Completions without the turn seeing the
 * refused attempt.
 */

const MODEL_ID = fixtureModel("api-flagship").id;

function model(provider: string, api: Api, baseUrl?: string): Model<Api> {
  return { provider, api, id: MODEL_ID, ...(baseUrl ? { baseUrl } : {}) } as Model<Api>;
}

describe("prompt-cache fields on a Responses request", () => {
  function patchedPayload(target: Model<Api>): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      input: [],
      prompt_cache_key: "player-one-agent-key",
      prompt_cache_retention: "24h",
    };
    const base: StreamFn = (m, _context, options) => {
      void options?.onPayload?.(payload, m);
      return createAssistantMessageEventStream();
    };
    void createOpenAIResponsesContextManagementWrapper(base, undefined)(target, { messages: [] } as Context, {});
    return payload;
  }

  it("keeps the key for xAI and drops the retention it does not document", () => {
    const payload = patchedPayload(model("xai", "openai-responses", "https://api.x.ai/v1"));
    expect(payload.prompt_cache_key).toBe("player-one-agent-key");
    expect(payload).not.toHaveProperty("prompt_cache_retention");
  });

  it("still strips both for any other OpenAI-compatible host, and keeps both for OpenAI's own", () => {
    const other = patchedPayload(model("some-proxy", "openai-responses", "https://proxy.example.com/v1"));
    expect(other).not.toHaveProperty("prompt_cache_key");
    expect(other).not.toHaveProperty("prompt_cache_retention");

    const openai = patchedPayload(model("openai", "openai-responses", "https://api.openai.com/v1"));
    expect(openai.prompt_cache_key).toBe("player-one-agent-key");
    expect(openai.prompt_cache_retention).toBe("24h");
  });
});

describe("xAI's API at dispatch", () => {
  const row = realCatalogue.recommended("xai").row;
  const registryModel = {
    ...toModelDefinition(row),
    provider: "xai",
    baseUrl: "https://api.x.ai/v1",
  } as unknown as Model<Api>;
  const registry = {
    find: (provider: string, id: string) => (provider === "xai" && id === row.id ? registryModel : null),
  } as unknown as ModelRegistry;
  const runtimeHooks = {
    prepareProviderDynamicModel: async () => {},
    runProviderDynamicModel: () => undefined,
    normalizeProviderResolvedModelWithPlugin: () => undefined,
  };

  it("is the catalogue's where the instance's config names none", () => {
    const resolved = resolveModelWithRegistry({
      provider: "xai",
      modelId: row.id,
      modelRegistry: registry,
      runtimeHooks,
    });
    expect(curatedProviderApi("xai")).toBe(row.api);
    expect(resolved?.api).toBe(curatedProviderApi("xai"));
  });

  it("is the instance's configured models.providers.xai.api where it names one", () => {
    for (const api of ["openai-responses", "openai-completions"] as const) {
      const resolved = resolveModelWithRegistry({
        provider: "xai",
        modelId: row.id,
        modelRegistry: registry,
        runtimeHooks,
        cfg: { models: { providers: { xai: { baseUrl: "https://api.x.ai/v1", api, models: [] } } } } as never,
      });
      expect(resolved?.api).toBe(api);
    }
  });
});

describe("the Responses refusal fallback", () => {
  type Call = { api: string };
  let calls: Call[];

  const responsesModel = model("xai", "openai-responses", "https://api.x.ai/v1");

  function stream(events: AssistantMessageEvent[]) {
    const out = createAssistantMessageEventStream();
    queueMicrotask(() => {
      for (const event of events) {
        out.push(event);
      }
      out.end();
    });
    return out;
  }

  function refusal(status: number): AssistantMessageEvent {
    return {
      type: "error",
      reason: "error",
      error: buildStreamErrorAssistantMessage({
        model: responsesModel,
        errorMessage: `OpenAI API error (${status}): The caller does not have permission to execute the specified operation.`,
      }),
    };
  }

  function completed(api: string): AssistantMessageEvent[] {
    const message = buildAssistantMessageWithZeroUsage({
      model: { ...responsesModel, api },
      content: [{ type: "text", text: "ok" }],
      stopReason: "stop",
    });
    return [
      { type: "start", partial: message },
      { type: "done", reason: "stop", message },
    ];
  }

  /** A provider stack whose Responses answer is `responses`, and whose Chat Completions answer succeeds. */
  function stack(responses: AssistantMessageEvent[]): StreamFn {
    return (m) => {
      calls.push({ api: String(m.api) });
      return m.api === "openai-responses" ? stream(responses) : stream(completed(String(m.api)));
    };
  }

  async function drain(fn: StreamFn, target: Model<Api> = responsesModel): Promise<AssistantMessageEvent[]> {
    const seen: AssistantMessageEvent[] = [];
    for await (const event of await fn(target, { messages: [] } as Context, {})) {
      seen.push(event);
    }
    return seen;
  }

  beforeEach(() => {
    calls = [];
    fallbackTesting.resetRefusedProfilesForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retries on Chat Completions when the first event is a 403, and the turn sees only the retry", async () => {
    const warn = vi.fn();
    const fn = createXaiResponsesFallbackWrapper(stack([refusal(403)]), { authProfileId: "xai:default", onWarn: warn });

    const seen = await drain(fn);

    expect(calls.map((c) => c.api)).toEqual(["openai-responses", "openai-completions"]);
    expect(seen.map((e) => e.type)).toEqual(["start", "done"]);
    expect(seen.some((e) => e.type === "error")).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("xai:default");
  });

  it("stays on Chat Completions for that profile, and logs once", async () => {
    const warn = vi.fn();
    const fn = createXaiResponsesFallbackWrapper(stack([refusal(403)]), { authProfileId: "xai:default", onWarn: warn });
    await drain(fn);
    calls = [];

    await drain(fn);

    expect(calls.map((c) => c.api)).toEqual(["openai-completions"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(fallbackTesting.isProfileOnCompletionsForTest("xai:default")).toBe(true);
    // Another profile is not affected.
    const other = createXaiResponsesFallbackWrapper(stack(completed("openai-responses")), {
      authProfileId: "xai:work",
    });
    calls = [];
    await drain(other);
    expect(calls.map((c) => c.api)).toEqual(["openai-responses"]);
  });

  it("never retries once any event reached the turn, even a 403", async () => {
    const started = completed("openai-responses")[0];
    const fn = createXaiResponsesFallbackWrapper(stack([started, refusal(403)]), { authProfileId: "xai:default" });

    const seen = await drain(fn);

    expect(calls.map((c) => c.api)).toEqual(["openai-responses"]);
    expect(seen.map((e) => e.type)).toEqual(["start", "error"]);
    expect(fallbackTesting.isProfileOnCompletionsForTest("xai:default")).toBe(false);
  });

  it("passes any other failure through, and leaves every other provider and API alone", async () => {
    const fn = createXaiResponsesFallbackWrapper(stack([refusal(500)]), { authProfileId: "xai:default" });
    const seen = await drain(fn);
    expect(calls.map((c) => c.api)).toEqual(["openai-responses"]);
    expect(seen.map((e) => e.type)).toEqual(["error"]);

    calls = [];
    await drain(fn, model("xai", "openai-completions", "https://api.x.ai/v1"));
    await drain(fn, model("openai", "openai-responses", "https://api.openai.com/v1"));
    expect(calls.map((c) => c.api)).toEqual(["openai-completions", "openai-responses"]);
    expect(fallbackTesting.isProfileOnCompletionsForTest("xai:default")).toBe(false);
  });
});
