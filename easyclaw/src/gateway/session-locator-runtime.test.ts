import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prioritizeSessionLocator: vi.fn(),
  startSessionLocatorCatchupWorker: vi.fn(),
  stopSessionLocatorCatchupWorker: vi.fn(),
}));

vi.mock("./chat-history-index.js", () => mocks);

import { startSessionLocatorRuntime, stopSessionLocatorRuntime } from "./session-locator-runtime.js";

const bridgeKey = Symbol.for("easy.session-locator.surface-priority");

function root(): Record<PropertyKey, unknown> {
  return globalThis as unknown as Record<PropertyKey, unknown>;
}

beforeEach(() => {
  mocks.prioritizeSessionLocator.mockReset();
  mocks.startSessionLocatorCatchupWorker.mockReset();
  mocks.stopSessionLocatorCatchupWorker.mockReset();
  delete root()[bridgeKey];
});

afterEach(() => {
  stopSessionLocatorRuntime();
  delete root()[bridgeKey];
});

describe("session locator runtime", () => {
  it("starts catch-up and routes surface priority through the process bridge", () => {
    startSessionLocatorRuntime();

    expect(mocks.startSessionLocatorCatchupWorker).toHaveBeenCalledTimes(1);
    const bridge = root()[bridgeKey];
    expect(bridge).toBeTypeOf("function");
    (bridge as (sessionKey: string) => void)("agent:main:main");
    expect(mocks.prioritizeSessionLocator).toHaveBeenCalledWith("agent:main:main", "surface");
  });

  it("stops catch-up without deleting a replacement bridge", () => {
    startSessionLocatorRuntime();
    const replacement = vi.fn();
    root()[bridgeKey] = replacement;

    stopSessionLocatorRuntime();

    expect(mocks.stopSessionLocatorCatchupWorker).toHaveBeenCalledTimes(1);
    expect(root()[bridgeKey]).toBe(replacement);
  });
});
