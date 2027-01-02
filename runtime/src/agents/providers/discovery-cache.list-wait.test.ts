import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelDefinitionConfig } from "../../config/types.models.js";

// A run on a model that comes from a live list waits for its own provider's first list, so that it never runs on a
// made-up row. These drive the real wait over a stand-in for the endpoint's answer.
type Report = (failure: { kind: string; status?: number; detail: string }) => void;
type Answer = (params: { onFailure?: Report }) => Promise<unknown[]>;

const mocks = vi.hoisted(() => ({
  records: [] as ProviderRecord[],
  /** What an address answers, per provider id (the label the read carries). */
  answers: new Map<string, Answer>(),
  reads: [] as string[],
  info: vi.fn(),
  resetCatalogue: vi.fn(),
}));

vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  readProviders: () => mocks.records,
}));
vi.mock("../models-config.providers.discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../models-config.providers.discovery.js")>()),
  discoverOpenAICompatibleLocalModels: async (params: { label: string; onFailure?: Report }) => {
    mocks.reads.push(params.label);
    return (await mocks.answers.get(params.label)?.(params)) ?? [];
  },
}));
vi.mock("../model-catalog.runtime.js", () => ({ resetModelCatalogCache: mocks.resetCatalogue }));
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ warn: vi.fn(), debug: vi.fn(), info: mocks.info, error: vi.fn() }),
}));

import {
  getDiscoveredModels,
  hasDiscoveredModelList,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
  waitForProviderList,
} from "./discovery-cache.js";
import type { ProviderRecord } from "./store.js";

const model = (id: string): ModelDefinitionConfig => ({
  id,
  name: id,
  reasoning: false,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 64_000,
});

const rec = (id: string): ProviderRecord => ({
  type: "openai_compat",
  id,
  baseUrl: "http://10.9.8.7:8000",
  api: "openai-completions",
  enabled: true,
  discovery: true,
  position: 0,
});

/** An address that answers its list. */
const lists =
  (...ids: string[]) =>
  async () =>
    ids.map(model);
/** An address that can't be reached: the read reports it, as a refused connection does. */
const dead =
  (failure: Parameters<Report>[0] = { kind: "error", detail: "fetch failed" }): Answer =>
  async (params) => {
    params.onFailure?.(failure);
    return [];
  };

describe("waiting for a provider's list before its run", () => {
  beforeEach(() => {
    mocks.records = [rec("demorouter")];
    mocks.answers.clear();
    mocks.reads.length = 0;
    mocks.info.mockReset();
    mocks.resetCatalogue.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetDiscoveryCacheForTests();
  });

  it("ends as soon as the list is there, with the catalogue the run reads reset", async () => {
    mocks.answers.set("demorouter", lists("a6/claude-haiku-5-5"));

    await waitForProviderList("demorouter");

    expect(getDiscoveredModels("demorouter").map((m) => m.id)).toEqual(["a6/claude-haiku-5-5"]);
    expect(mocks.reads).toEqual(["demorouter"]);
    expect(mocks.resetCatalogue).toHaveBeenCalledTimes(1);
  });

  it("reads a provider whose first read failed at the start, inside the back-off of that failure", async () => {
    mocks.answers.set("demorouter", dead());
    await refreshProviderDiscovery({ providers: [rec("demorouter")], now: Date.now() });
    expect(hasDiscoveredModelList("demorouter")).toBe(false);
    // Back again: but the failure holds the provider back for 30 s.
    mocks.answers.set("demorouter", lists("a6/claude-haiku-5-5"));

    await waitForProviderList("demorouter");

    expect(hasDiscoveredModelList("demorouter")).toBe(true);
    expect(mocks.reads).toEqual(["demorouter", "demorouter"]);
  });

  it.each([401, 403])("never asks a key the endpoint refused (%i) any faster", async (status) => {
    mocks.answers.set("demorouter", dead({ kind: "auth", status, detail: `HTTP ${status}` }));
    await refreshProviderDiscovery({ providers: [rec("demorouter")], now: Date.now() });
    mocks.answers.set("demorouter", lists("a6/claude-haiku-5-5"));

    await waitForProviderList("demorouter");

    expect(mocks.reads).toEqual(["demorouter"]);
    expect(hasDiscoveredModelList("demorouter")).toBe(false);
  });

  it("with an address that stays dead: one wait, then on, and not again within 30 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    mocks.answers.set("demorouter", dead());

    await waitForProviderList("demorouter");
    await waitForProviderList("demorouter");
    await waitForProviderList("demorouter");

    expect(mocks.reads).toEqual(["demorouter"]);
    // One line, with the provider's id and the time it waited: no address, no key.
    expect(mocks.info).toHaveBeenCalledTimes(1);
    const line = String(mocks.info.mock.calls[0]?.[0]);
    expect(line).toContain("provider=demorouter");
    expect(line).toMatch(/waitedMs=\d+/);
    expect(line).not.toContain("10.9.8.7");

    // Thirty seconds on, the next message waits once more.
    vi.setSystemTime(1_000_000 + 31_000);
    await waitForProviderList("demorouter");
    expect(mocks.reads.length).toBe(2);
  });

  it("gives up after 8 s on an address that never answers, and goes on", async () => {
    vi.useFakeTimers();
    mocks.answers.set("demorouter", () => new Promise(() => {}));

    const waited = waitForProviderList("demorouter");
    await vi.advanceTimersByTimeAsync(7_999);
    let over = false;
    void waited.then(() => {
      over = true;
    });
    await Promise.resolve();
    expect(over).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waited;

    expect(hasDiscoveredModelList("demorouter")).toBe(false);
    expect(String(mocks.info.mock.calls[0]?.[0])).toContain("waitedMs=8000");
  });

  it("shares one read between messages that arrive together, and every one of them waits for it", async () => {
    let answer: (models: unknown[]) => void = () => {};
    mocks.answers.set("demorouter", () => new Promise((resolve) => (answer = resolve)));

    const first = waitForProviderList("demorouter");
    const second = waitForProviderList("demorouter");
    await Promise.resolve();
    let secondOver = false;
    void second.then(() => {
      secondOver = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(secondOver).toBe(false);
    answer([model("a6/claude-haiku-5-5")]);
    await Promise.all([first, second]);

    expect(mocks.reads).toEqual(["demorouter"]);
    expect(hasDiscoveredModelList("demorouter")).toBe(true);
  });

  it("never waits for another provider, nor for one that has its list", async () => {
    mocks.records = [rec("demorouter"), rec("listed")];
    mocks.answers.set("listed", lists("known"));
    await refreshProviderDiscovery({ providers: [rec("listed")], now: Date.now() });
    mocks.reads.length = 0;
    mocks.answers.set("demorouter", () => new Promise(() => {}));

    // A chat on a provider that isn't a live list (a subscription), and one whose list is there.
    await waitForProviderList("anthropic");
    await waitForProviderList("listed");

    expect(mocks.reads).toEqual([]);
  });

  it("ends at this provider's list, not at the end of a pass that is still reading another", async () => {
    mocks.records = [rec("demorouter"), rec("slow")];
    let release: (models: unknown[]) => void = () => {};
    mocks.answers.set("demorouter", lists("a6/claude-haiku-5-5"));
    mocks.answers.set("slow", () => new Promise((resolve) => (release = resolve)));
    const pass = refreshProviderDiscovery({ providers: mocks.records, now: Date.now() });
    // The waiter is in place before the pass reads anything.

    await waitForProviderList("demorouter");

    // The pass is still on the slow provider, and what a run reads next already has this one's list in it.
    expect(hasDiscoveredModelList("slow")).toBe(false);
    expect(getDiscoveredModels("demorouter").map((m) => m.id)).toEqual(["a6/claude-haiku-5-5"]);
    expect(mocks.resetCatalogue).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    release([model("late")]);
    await pass;
    expect(hasDiscoveredModelList("slow")).toBe(true);
  });

  it("stops waiting for a person who stops the turn, and not for the others", async () => {
    vi.useFakeTimers();
    mocks.answers.set("demorouter", () => new Promise(() => {}));
    const stop = new AbortController();

    const stopped = waitForProviderList("demorouter", { signal: stop.signal });
    const other = waitForProviderList("demorouter");
    stop.abort();
    await stopped;

    let otherOver = false;
    void other.then(() => {
      otherOver = true;
    });
    await vi.advanceTimersByTimeAsync(7_000);
    expect(otherOver).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(otherOver).toBe(true);
  });
});
