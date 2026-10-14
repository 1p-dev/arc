import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prioritizeSessionLocator: vi.fn(),
  provisionHistoryReadServiceCredential: vi.fn(),
  startSessionLocatorCatchupWorker: vi.fn(),
  stopSessionLocatorCatchupWorker: vi.fn(),
}));

vi.mock("./chat-history-index.js", () => mocks);
vi.mock("./session-locator-history-credential.js", () => ({
  provisionHistoryReadServiceCredential: mocks.provisionHistoryReadServiceCredential, // secret-scan-ok: mocked function
}));

import { startSessionLocatorRuntime, stopSessionLocatorRuntime } from "./session-locator-runtime.js";

const bridgeKey = Symbol.for("player-one.session-locator.surface-priority");

function root(): Record<PropertyKey, unknown> {
  return globalThis as unknown as Record<PropertyKey, unknown>;
}

beforeEach(() => {
  mocks.prioritizeSessionLocator.mockReset();
  mocks.provisionHistoryReadServiceCredential.mockReset();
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

    expect(mocks.provisionHistoryReadServiceCredential).toHaveBeenCalledTimes(1);
    expect(mocks.startSessionLocatorCatchupWorker).toHaveBeenCalledTimes(1);
    const bridge = root()[bridgeKey];
    expect(bridge).toBeTypeOf("function");
    (bridge as (sessionKey: string) => void)("agent:main:main");
    expect(mocks.prioritizeSessionLocator).toHaveBeenCalledWith("agent:main:main", "surface");
  });

  it("keeps catch-up available when credential provisioning fails", () => {
    const error = new Error("credential unavailable");
    const onCredentialError = vi.fn();
    mocks.provisionHistoryReadServiceCredential.mockImplementationOnce(() => {
      throw error;
    });

    startSessionLocatorRuntime({ onCredentialError });

    expect(onCredentialError).toHaveBeenCalledWith(error);
    expect(mocks.startSessionLocatorCatchupWorker).toHaveBeenCalledTimes(1);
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
