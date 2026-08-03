import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type Context, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { CompactionBoundaries } from "../compaction-boundaries.js";
import {
  EasyCompactionSafeSeamPause,
  createEasyCompactionScheduler,
} from "../compaction-scheduler.js";
import { wrapStreamFnOutputAllowanceGuard } from "./output-allowance-guard.js";

const model: Model<"openai-completions"> = {
  id: "allowance-test",
  name: "Allowance test",
  api: "openai-completions",
  provider: "test",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8_000,
  maxTokens: 2_048,
};

const boundaries: CompactionBoundaries = {
  contextWindowTokens: model.contextWindow, // secret-scan-ok -- token count
  warningBoundaryTokens: 7_000,
  compactionTriggerTokens: model.contextWindow, // secret-scan-ok -- token count
  reasons: [],
};

const exhaustedContext: Context = {
  systemPrompt: "x".repeat(32_000),
  messages: [],
};

const contextInsidePhysicalWindow: Context = {
  systemPrompt: "x".repeat(16_000),
  messages: [],
};

function createHarness() {
  const scheduler = createEasyCompactionScheduler({ boundaries });
  const providerCall = vi.fn<StreamFn>(() => createAssistantMessageEventStream());
  const onPause = vi.fn();
  const wrapped = wrapStreamFnOutputAllowanceGuard(providerCall, {
    getScheduler: () => scheduler,
    getBoundaries: () => boundaries,
    onPause,
  });
  return { onPause, providerCall, scheduler, wrapped };
}

describe("output allowance guard", () => {
  it("pauses before the provider call at the physical context boundary", () => {
    const harness = createHarness();

    expect(() => harness.wrapped(model, exhaustedContext, { maxTokens: 2_048 })).toThrowError(
      EasyCompactionSafeSeamPause,
    );
    expect(harness.providerCall).not.toHaveBeenCalled();
    expect(harness.onPause).toHaveBeenCalledOnce();
    expect(harness.scheduler.getPendingRequest()).toMatchObject({
      mechanism: "local_easy",
      cause: "output_allowance_exhausted",
      boundaries,
    });
  });

  it("does not compact at Pi's former 4,096-token reserve boundary", () => {
    const harness = createHarness();

    expect(() =>
      harness.wrapped(model, contextInsidePhysicalWindow, { maxTokens: 2_048 }),
    ).not.toThrow();
    expect(harness.providerCall).toHaveBeenCalledOnce();
    expect(harness.scheduler.getPendingRequest()).toBeUndefined();
  });

  it("calls the provider when Pi still has usable output allowance", () => {
    const harness = createHarness();
    const context: Context = { systemPrompt: "short", messages: [] };

    expect(() => harness.wrapped(model, context, { maxTokens: 2_048 })).not.toThrow();
    expect(harness.providerCall).toHaveBeenCalledOnce();
    expect(harness.scheduler.getPendingRequest()).toBeUndefined();
  });

  it("honors a caller that deliberately requests one output token", () => {
    const harness = createHarness();

    expect(() => harness.wrapped(model, exhaustedContext, { maxTokens: 1 })).not.toThrow();
    expect(harness.providerCall).toHaveBeenCalledOnce();
    expect(harness.scheduler.getPendingRequest()).toBeUndefined();
  });
});
