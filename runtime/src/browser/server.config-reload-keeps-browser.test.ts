import { describe, expect, it, vi } from "vitest";
import { postJson, startServerAndBase } from "./server.agent-contract.test-harness.js";
import {
  getLaunchCalls,
  installBrowserControlServerHooks,
  reloadBrowserControlServerWithConfig,
} from "./server.control-server.test-harness.js";

// old tracker #853: a browser.* hot reload restarted browser control, and the
// restart closed every managed browser, including one a tool call was using.
describe("a browser config hot reload", () => {
  installBrowserControlServerHooks();

  async function stopPlayerOneChromeMock() {
    // The chrome module the server loaded, which the harness mocks.
    return vi.mocked((await import("./chrome.js")).stopPlayerOneChrome);
  }

  it("keeps a running browser whose own launch settings did not change", async () => {
    const base = await startServerAndBase();
    const launchesBefore = getLaunchCalls().length;
    const stopPlayerOneChrome = await stopPlayerOneChromeMock();
    stopPlayerOneChrome.mockClear();

    await expect(reloadBrowserControlServerWithConfig({ color: "#123456", evaluateEnabled: false })).resolves.toBe(
      true,
    );
    const started = await postJson<Record<string, unknown>>(`${base}/start`);

    expect(stopPlayerOneChrome).not.toHaveBeenCalled();
    expect(getLaunchCalls().length).toBe(launchesBefore);
    expect(started.ok).toBe(true);
    expect(started).not.toHaveProperty("browserRelaunched");
  });

  it("leaves a changed launch setting to the next call, which relaunches and says so", async () => {
    const base = await startServerAndBase();
    const launchesBefore = getLaunchCalls().length;
    const stopPlayerOneChrome = await stopPlayerOneChromeMock();
    stopPlayerOneChrome.mockClear();

    await expect(reloadBrowserControlServerWithConfig({ headless: false })).resolves.toBe(true);
    // The reload itself touches no browser.
    expect(stopPlayerOneChrome).not.toHaveBeenCalled();

    const started = await postJson<Record<string, unknown>>(`${base}/start`);

    expect(stopPlayerOneChrome).toHaveBeenCalledTimes(1);
    expect(getLaunchCalls().length).toBe(launchesBefore + 1);
    expect(started.ok).toBe(true);
    expect(started.browserRelaunched).toEqual(expect.stringContaining("because its settings changed"));
    expect(started.browserRelaunched).toEqual(expect.stringContaining("headless"));
  });

  it("hands back to a restart when browser control is switched off", async () => {
    await startServerAndBase();

    await expect(reloadBrowserControlServerWithConfig({ enabled: false })).resolves.toBe(false);
  });
});
