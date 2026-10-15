import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { type BrowserControlServer, reloadBrowserControl } from "./server-browser.js";

const nextConfig = { browser: { enabled: true, headless: false } } as PlayerOneConfig;

function server(reload?: BrowserControlServer["reload"]): BrowserControlServer & { stop: ReturnType<typeof vi.fn> } {
  return { stop: vi.fn(async () => {}), ...(reload ? { reload } : {}) };
}

// old tracker #853: a browser.* hot reload stopped browser control, and the stop
// closed every managed browser, including one a tool call was still using.
describe("reloadBrowserControl", () => {
  it("applies the change in place and keeps browser control running when it can", async () => {
    const reload = vi.fn(async () => true);
    const current = server(reload);
    const start = vi.fn(async () => server());

    await expect(reloadBrowserControl({ current, nextConfig, start })).resolves.toBe(current);

    expect(reload).toHaveBeenCalledWith(nextConfig);
    expect(current.stop).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("restarts only when the running server cannot take the change", async () => {
    const current = server(vi.fn(async () => false));
    const replacement = server();
    const start = vi.fn(async () => replacement);

    await expect(reloadBrowserControl({ current, nextConfig, start })).resolves.toBe(replacement);

    expect(current.stop).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("restarts a server that cannot reload in place, and starts one that was not running", async () => {
    const legacy = server();
    const start = vi.fn(async () => server());

    await reloadBrowserControl({ current: legacy, nextConfig, start });
    await reloadBrowserControl({ current: null, nextConfig, start });

    expect(legacy.stop).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("falls back to a restart when the in-place reload throws", async () => {
    const current = server(vi.fn(async () => Promise.reject(new Error("config unreadable"))));
    const start = vi.fn(async () => server());

    await reloadBrowserControl({ current, nextConfig, start });

    expect(current.stop).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
  });
});
