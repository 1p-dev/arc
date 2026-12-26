import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { describe, expect, it, vi } from "vitest";
import { createTestModelRuntime } from "../test-helpers/pi-test-model-runtime.js";
import {
  attachLimitRetryStop,
  canLeaveLimitedAccount,
  stopsRetryOnLimitedAccount,
  totalRetryWaitMs,
} from "./limit-retry-policy.js";
import {
  attachRetryBudgetRestore,
  createAttemptRetryBudgetCoordinator,
  wrapStreamFnPreContentTimeoutRetry,
} from "./pre-content-timeout-retry.js";

const model: Model<"openai-completions"> = {
  id: "limit-model",
  name: "Limit model",
  api: "openai-completions",
  provider: "limit-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

const anthropicLimit = (message: string) =>
  `429 ${JSON.stringify({ type: "error", error: { type: "rate_limit_error", message } })}`;
const LONG_LIMIT = anthropicLimit(
  "This request would exceed your account's rate limit. Please try again later. (reset after 138h53m20s)",
);
const LIMIT_WITHOUT_RESET = anthropicLimit("This request would exceed your account's rate limit.");
const PASSING_THROTTLE = anthropicLimit("Rate limited");
const TOO_MANY_AT_ONCE = "429 Too many concurrent requests";
const OVERLOADED = `529 ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}`;

/** Pi's own waits: 2, 4 and 8 seconds. */
const PI_DEFAULT_WAIT_MS = 14_000;

function assistant(overrides: Partial<AssistantMessage>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1,
    ...overrides,
  };
}

/** Prompts a real Pi session whose provider gives `failures` in turn, then answers. */
async function promptThrough(params: { failures: string[]; canMove: boolean; retryAfterSec?: number }) {
  const failures = [...params.failures];
  const provider = vi.fn<StreamFn>(() => {
    const stream = createAssistantMessageEventStream();
    const errorMessage = failures.shift();
    if (errorMessage === undefined) {
      stream.push({
        type: "done",
        reason: "stop",
        message: assistant({ content: [{ type: "text", text: "answered" }] }),
      });
    } else {
      stream.push({ type: "error", reason: "error", error: assistant({ stopReason: "error", errorMessage }) });
    }
    stream.end();
    return stream;
  });
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    modelRuntime: (await createTestModelRuntime(model)).runtime,
    model,
    noTools: "builtin",
    resourceLoader: new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: process.cwd(),
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
    }),
    sessionManager: SessionManager.inMemory("limit-retry-policy"),
    settingsManager,
  });
  const retryBudget = createAttemptRetryBudgetCoordinator(settingsManager);
  const detachRestore = attachRetryBudgetRestore(session, retryBudget);
  const onStop = vi.fn();
  const detachStop = attachLimitRetryStop(session, {
    retryBudget,
    canMove: params.canMove,
    retrySettings: settingsManager.getRetrySettings(),
    readRetryAfterSec: () => params.retryAfterSec,
    onStop,
  });
  session.agent.streamFunction = wrapStreamFnPreContentTimeoutRetry(provider, {
    onCallStart: () => retryBudget.restore(),
  });
  try {
    await session.prompt("hello");
    const last = session.agent.state.messages.at(-1) as AssistantMessage;
    return {
      calls: provider.mock.calls.length,
      stops: onStop.mock.calls.length,
      stopReason: last.stopReason,
      retriesLeftForNextCall: settingsManager.getRetrySettings().maxRetries,
    };
  } finally {
    detachStop();
    detachRestore();
    session.dispose();
  }
}

describe("a limited account in a real Pi session", () => {
  it("is asked once when its first answer states a reset days away", async () => {
    const result = await promptThrough({
      failures: [LONG_LIMIT, LONG_LIMIT, LONG_LIMIT, LONG_LIMIT],
      canMove: true,
      retryAfterSec: 500_000,
    });
    expect(result).toEqual({ calls: 1, stops: 1, stopReason: "error", retriesLeftForNextCall: 3 });
  });

  it.each(["429 Overloaded: you exceeded your current quota", "429 Weekly usage limit reached during high demand"])(
    "is asked once for a limit that also speaks of load: %s",
    async (failure) => {
      const result = await promptThrough({ failures: [failure, failure], canMove: true });
      expect(result).toMatchObject({ calls: 1, stopReason: "error" });
    },
  );

  it("is asked once for a limit that states no reset, when the turn can move", async () => {
    const result = await promptThrough({ failures: [LIMIT_WITHOUT_RESET, LIMIT_WITHOUT_RESET], canMove: true });
    expect(result).toMatchObject({ calls: 1, stopReason: "error" });
  });

  it("is asked once when only the Retry-After says the reset is days away and the turn has nowhere to go", async () => {
    const result = await promptThrough({
      failures: [LIMIT_WITHOUT_RESET, LIMIT_WITHOUT_RESET],
      canMove: false,
      retryAfterSec: 500_000,
    });
    expect(result).toMatchObject({ calls: 1, stopReason: "error" });
  });

  it("is asked again for a limit that states no reset, when the turn has nowhere to go", async () => {
    const result = await promptThrough({ failures: [LIMIT_WITHOUT_RESET, LIMIT_WITHOUT_RESET], canMove: false });
    expect(result).toMatchObject({ calls: 3, stops: 0, stopReason: "stop" });
  });

  it.each([
    ["a passing throttle", PASSING_THROTTLE],
    ["too many requests at once", TOO_MANY_AT_ONCE],
    ["an overload", OVERLOADED],
    ["a server error", "500 Internal Server Error"],
    ["an overload sent as a 429", "429 The engine is currently overloaded, please try again later"],
    [
      "an overload in a 429 body",
      `429 ${JSON.stringify({ error: { message: "The model is temporarily overloaded" } })}`,
    ],
    ["high demand sent as a 429", "429 We are experiencing high demand. Please retry after 5 seconds."],
  ])("keeps the short retry for %s, though the turn can move", async (_label, failure) => {
    const result = await promptThrough({ failures: [failure, failure], canMove: true });
    expect(result).toMatchObject({ calls: 3, stops: 0, stopReason: "stop" });
  });

  it("stops at the limit when a passing throttle came first", async () => {
    const result = await promptThrough({ failures: [PASSING_THROTTLE, LONG_LIMIT, LONG_LIMIT], canMove: true });
    expect(result).toEqual({ calls: 2, stops: 1, stopReason: "error", retriesLeftForNextCall: 3 });
  });
});

describe("stopsRetryOnLimitedAccount with nowhere to go", () => {
  const stops = (message: string, retryAfterSec?: number) =>
    stopsRetryOnLimitedAccount({ message, retryAfterSec, canMove: false, retryWaitMs: PI_DEFAULT_WAIT_MS });

  it("compares the stated reset with the time the retries last", () => {
    expect(stops(LONG_LIMIT)).toBe(true);
    expect(stops(LIMIT_WITHOUT_RESET, 15)).toBe(true);
    expect(stops(LIMIT_WITHOUT_RESET, 14)).toBe(false);
    expect(stops("429 Rate limit reached for requests per minute. Please try again in 6s.")).toBe(false);
  });

  it("reads a delay in milliseconds as short", () => {
    expect(stops("429 Rate limit reached for requests per minute. Please try again in 344ms.")).toBe(false);
  });
});

describe("totalRetryWaitMs", () => {
  it("adds up the doubling waits", () => {
    expect(totalRetryWaitMs({ enabled: true, maxRetries: 3, baseDelayMs: 2_000 })).toBe(PI_DEFAULT_WAIT_MS);
    expect(totalRetryWaitMs({ enabled: true, maxRetries: 0, baseDelayMs: 2_000 })).toBe(0);
    expect(totalRetryWaitMs({ enabled: false, maxRetries: 3, baseDelayMs: 2_000 })).toBe(0);
    expect(totalRetryWaitMs(undefined)).toBe(0);
  });
});

describe("canLeaveLimitedAccount", () => {
  const base = {
    provider: "anthropic",
    profileId: "a",
    pinned: false,
    hasNextModel: false,
    candidates: ["a", "b"],
    tried: new Set<string>(),
    isUnavailable: () => false,
  };

  it("is true with another usable account or a model queued behind this one", () => {
    expect(canLeaveLimitedAccount(base)).toBe(true);
    expect(canLeaveLimitedAccount({ ...base, pinned: true })).toBe(true);
    expect(canLeaveLimitedAccount({ ...base, candidates: ["a"], hasNextModel: true })).toBe(true);
  });

  it("is false when every other account was tried or is resting", () => {
    expect(canLeaveLimitedAccount({ ...base, candidates: ["a"] })).toBe(false);
    expect(canLeaveLimitedAccount({ ...base, tried: new Set(["b"]) })).toBe(false);
    expect(canLeaveLimitedAccount({ ...base, isUnavailable: (id) => id === "b" })).toBe(false);
  });

  it("is false for a picked account whose provider's limits rest no account", () => {
    expect(canLeaveLimitedAccount({ ...base, provider: "openrouter", pinned: true })).toBe(false);
    expect(canLeaveLimitedAccount({ ...base, provider: "openrouter" })).toBe(true);
  });
});
