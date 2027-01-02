import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { SELF_HOSTED_DEFAULT_MAX_TOKENS } from "../self-hosted-provider-defaults.js";

// A run's model row comes from the registry, which a provider with a live list fills once its list is read. Without it
// the row is made up: text only, a guessed window, a short longest answer. The run waits for the list first.
const state = vi.hoisted(() => ({
  listThere: false,
  steps: [] as string[],
  waits: [] as Array<{ provider: string; signal?: AbortSignal }>,
}));

const LISTED_ROW = {
  id: "a6/claude-haiku-5-5",
  name: "a6/claude-haiku-5-5",
  provider: "demorouter",
  api: "openai-completions",
  baseUrl: "http://10.9.8.7:8000/v1",
  reasoning: false,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 64_000,
};

vi.mock("../pi-model-discovery.js", () => ({
  discoverAuthStorage: () => ({ mocked: true }),
  discoverModels: async () => {
    state.steps.push("registry");
    return { find: () => (state.listThere ? { ...LISTED_ROW } : null) };
  },
}));
vi.mock("../providers/discovery-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../providers/discovery-cache.js")>()),
  waitForProviderList: async (provider: string, opts?: { signal?: AbortSignal }) => {
    state.steps.push("wait");
    state.waits.push({ provider, ...(opts?.signal ? { signal: opts.signal } : {}) });
    state.listThere = true;
  },
}));
vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  normalizeProviderResolvedModelWithPlugin: () => undefined,
  prepareProviderDynamicModel: async () => {},
  resolveProviderRuntimePlugin: () => undefined,
  runProviderDynamicModel: () => undefined,
  resolveProviderBuiltInModelSuppression: () => undefined,
}));

const cfg = {
  models: {
    providers: {
      demorouter: { baseUrl: "http://10.9.8.7:8000/v1", api: "openai-completions", models: [] },
    },
  },
} as unknown as PlayerOneConfig;

describe("resolveModelAsync for a run on a provider with a live list", () => {
  beforeEach(() => {
    state.listThere = false;
    state.steps = [];
    state.waits = [];
  });

  it("takes the model's real row in the first message: window, longest answer and pictures", async () => {
    const { resolveModelAsync } = await import("./model.js");

    const { model, error } = await resolveModelAsync("demorouter", "a6/claude-haiku-5-5", "/tmp/agent", cfg, {
      waitForProviderList: {},
    });

    expect(error).toBeUndefined();
    expect(state.steps).toEqual(["wait", "registry"]);
    expect(model).toMatchObject({ contextWindow: 200_000, maxTokens: 64_000 });
    expect(model?.input).toContain("image");
  });

  it("makes the row up when nothing waits for the list: text only, 8,192 tokens at most", async () => {
    const { resolveModelAsync } = await import("./model.js");

    const { model } = await resolveModelAsync("demorouter", "a6/claude-haiku-5-5", "/tmp/agent", cfg);

    expect(state.waits).toEqual([]);
    expect(model?.input).toEqual(["text"]);
    expect(model?.maxTokens).toBe(SELF_HOSTED_DEFAULT_MAX_TOKENS);
  });

  it("hands the turn's stop signal to the wait", async () => {
    const { resolveModelAsync } = await import("./model.js");
    const stop = new AbortController();

    await resolveModelAsync("demorouter", "a6/claude-haiku-5-5", "/tmp/agent", cfg, {
      waitForProviderList: { signal: stop.signal },
    });

    expect(state.waits).toEqual([{ provider: "demorouter", signal: stop.signal }]);
  });

  it("does not wait when the caller brings its own registry", async () => {
    const { resolveModelAsync } = await import("./model.js");

    await resolveModelAsync("demorouter", "a6/claude-haiku-5-5", "/tmp/agent", cfg, {
      waitForProviderList: {},
      modelRegistry: { find: () => null } as never,
    });

    expect(state.waits).toEqual([]);
  });
});
