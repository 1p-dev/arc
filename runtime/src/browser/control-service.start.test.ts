import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createBrowserRuntimeState: vi.fn(),
  stopBrowserRuntime: vi.fn(async (params: { clearState: () => void }) => params.clearState()),
}));

vi.mock("../config/config.js", () => ({ loadConfig: () => ({ browser: {} }) }));
vi.mock("./config.js", () => ({
  resolveBrowserConfig: () => ({ enabled: true, controlPort: 18791, profiles: {} }),
}));
vi.mock("./control-auth.js", () => ({
  ensureBrowserControlAuth: vi.fn(async () => ({ generatedToken: false })),
}));
vi.mock("./runtime-lifecycle.js", () => mocks);
vi.mock("./server-context.js", () => ({ createBrowserRouteContext: vi.fn() }));

import { startBrowserControlServiceFromConfig, stopBrowserControlService } from "./control-service.js";
import type { BrowserServerState } from "./server-context.js";

afterEach(async () => {
  await stopBrowserControlService();
  mocks.createBrowserRuntimeState.mockReset();
});

describe("startBrowserControlServiceFromConfig (#847)", () => {
  it("gives concurrent first callers one runtime state, built once", async () => {
    let finishStart: (state: BrowserServerState) => void = () => {};
    mocks.createBrowserRuntimeState.mockImplementation(
      () =>
        new Promise<BrowserServerState>((resolve) => {
          finishStart = resolve;
        }),
    );

    const first = startBrowserControlServiceFromConfig();
    const second = startBrowserControlServiceFromConfig();
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
    }
    const built = { profiles: new Map() } as unknown as BrowserServerState;
    finishStart(built);

    await expect(first).resolves.toBe(built);
    await expect(second).resolves.toBe(built);
    expect(mocks.createBrowserRuntimeState).toHaveBeenCalledTimes(1);
  });

  it("lets a later caller retry after a start that failed", async () => {
    mocks.createBrowserRuntimeState.mockRejectedValueOnce(new Error("reaper failed"));
    const built = { profiles: new Map() } as unknown as BrowserServerState;
    mocks.createBrowserRuntimeState.mockResolvedValueOnce(built);

    await expect(startBrowserControlServiceFromConfig()).rejects.toThrow("reaper failed");
    await expect(startBrowserControlServiceFromConfig()).resolves.toBe(built);
    expect(mocks.createBrowserRuntimeState).toHaveBeenCalledTimes(2);
  });

  it("shares a single in-flight stop across concurrent callers", async () => {
    const built = { profiles: new Map() } as unknown as BrowserServerState;
    mocks.createBrowserRuntimeState.mockResolvedValueOnce(built);
    await startBrowserControlServiceFromConfig();

    let finishStop: () => void = () => {};
    mocks.stopBrowserRuntime.mockClear();
    mocks.stopBrowserRuntime.mockImplementationOnce(
      (params: { clearState: () => void }) =>
        new Promise<void>((resolve) => {
          finishStop = () => {
            params.clearState();
            resolve();
          };
        }),
    );

    const first = stopBrowserControlService();
    const second = stopBrowserControlService();
    expect(mocks.stopBrowserRuntime).toHaveBeenCalledTimes(1);

    finishStop();
    await Promise.all([first, second]);
  });
});
