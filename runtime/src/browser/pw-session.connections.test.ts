import { chromium } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __testing as agentActivityTesting,
  getBrowserAgentActivity,
  withAgentBrowserExecution,
  withBrowserAgentCall,
} from "./agent-activity.js";
import * as chromeModule from "./chrome.js";
import {
  closePlaywrightBrowserConnection,
  forceDisconnectPlaywrightForTarget,
  listPagesViaPlaywright,
} from "./pw-session.js";
import {
  registerVisualBrowserBackend,
  resetVisualBrowserBackendsForTest,
} from "./visual-browser-registry.js";

const connectOverCdpSpy = vi.spyOn(chromium, "connectOverCDP");
const getChromeWebSocketUrlSpy = vi.spyOn(chromeModule, "getChromeWebSocketUrl");

type BrowserMockBundle = {
  browser: import("playwright-core").Browser;
  browserClose: ReturnType<typeof vi.fn>;
  browserOn: ReturnType<typeof vi.fn>;
  browserSessionDetach: ReturnType<typeof vi.fn>;
  browserSessionSend: ReturnType<typeof vi.fn>;
};

function makeBrowser(targetId: string, url: string): BrowserMockBundle {
  let context: import("playwright-core").BrowserContext;
  const browserClose = vi.fn(async () => {});
  const browserOn = vi.fn();
  const browserSessionDetach = vi.fn(async () => {});
  const browserSessionSend = vi.fn(async () => ({}));
  const page = {
    on: vi.fn(),
    context: () => context,
    title: vi.fn(async () => `title:${targetId}`),
    url: vi.fn(() => url),
  } as unknown as import("playwright-core").Page;

  context = {
    pages: () => [page],
    on: vi.fn(),
    newCDPSession: vi.fn(async () => ({
      send: vi.fn(async (method: string) =>
        method === "Target.getTargetInfo" ? { targetInfo: { targetId } } : {},
      ),
      detach: vi.fn(async () => {}),
    })),
  } as unknown as import("playwright-core").BrowserContext;

  const browser = {
    contexts: () => [context],
    on: browserOn,
    off: vi.fn(),
    close: browserClose,
    newBrowserCDPSession: vi.fn(async () => ({
      detach: browserSessionDetach,
      send: browserSessionSend,
    })),
  } as unknown as import("playwright-core").Browser;

  return { browser, browserClose, browserOn, browserSessionDetach, browserSessionSend };
}

afterEach(async () => {
  connectOverCdpSpy.mockReset();
  getChromeWebSocketUrlSpy.mockReset();
  await closePlaywrightBrowserConnection().catch(() => {});
  resetVisualBrowserBackendsForTest();
  agentActivityTesting.reset();
});

describe("pw-session connection scoping", () => {
  it("attributes a cached probe transport only when an agent route later reuses it", async () => {
    const browser = makeBrowser("A", "https://a.example");
    connectOverCdpSpy.mockResolvedValue(browser.browser);
    getChromeWebSocketUrlSpy.mockResolvedValue(null);

    await listPagesViaPlaywright({ cdpUrl: "http://127.0.0.1:9222" });
    expect(getBrowserAgentActivity("easy").connectionCount).toBe(0);

    await withAgentBrowserExecution("agent:main:session", async () => {
      await listPagesViaPlaywright({ cdpUrl: "http://127.0.0.1:9222" });
      expect(getBrowserAgentActivity("easy").connectionCount).toBe(0);

      await withBrowserAgentCall("easy", "http://127.0.0.1:9222", async () => {
        await listPagesViaPlaywright({ cdpUrl: "http://127.0.0.1:9222" });
        expect(getBrowserAgentActivity("easy")).toEqual({
          connectionCount: 1,
          activeCalls: 1,
        });
      });
    });
    expect(connectOverCdpSpy.mock.calls).toHaveLength(1);
    expect(getBrowserAgentActivity("easy")).toEqual({ connectionCount: 1, activeCalls: 0 });

    const disconnected = browser.browserOn.mock.calls.find(
      ([event]) => event === "disconnected",
    )?.[1] as (() => void) | undefined;
    disconnected?.();
    expect(getBrowserAgentActivity("easy").connectionCount).toBe(0);
  });

  it("does not share in-flight connectOverCDP promises across different cdpUrls", async () => {
    const browserA = makeBrowser("A", "https://a.example");
    const browserB = makeBrowser("B", "https://b.example");
    let resolveA: ((value: import("playwright-core").Browser) => void) | undefined;

    connectOverCdpSpy.mockImplementation((async (...args: unknown[]) => {
      const endpointText = String(args[0]);
      if (endpointText === "http://127.0.0.1:9222") {
        return await new Promise<import("playwright-core").Browser>((resolve) => {
          resolveA = resolve;
        });
      }
      if (endpointText === "http://127.0.0.1:9333") {
        return browserB.browser;
      }
      throw new Error(`unexpected endpoint: ${endpointText}`);
    }) as never);
    getChromeWebSocketUrlSpy.mockResolvedValue(null);

    const pendingA = listPagesViaPlaywright({ cdpUrl: "http://127.0.0.1:9222" });
    await Promise.resolve();
    const pendingB = listPagesViaPlaywright({ cdpUrl: "http://127.0.0.1:9333" });

    await vi.waitFor(() => {
      expect(connectOverCdpSpy).toHaveBeenCalledTimes(2);
    });
    expect(connectOverCdpSpy).toHaveBeenNthCalledWith(
      1,
      "http://127.0.0.1:9222",
      expect.any(Object),
    );
    expect(connectOverCdpSpy).toHaveBeenNthCalledWith(
      2,
      "http://127.0.0.1:9333",
      expect.any(Object),
    );

    resolveA?.(browserA.browser);
    const [pagesA, pagesB] = await Promise.all([pendingA, pendingB]);
    expect(pagesA.map((page) => page.targetId)).toEqual(["A"]);
    expect(pagesB.map((page) => page.targetId)).toEqual(["B"]);
  });

  it("closes only the requested scoped connection", async () => {
    const browserA = makeBrowser("A", "https://a.example");
    const browserB = makeBrowser("B", "https://b.example");

    connectOverCdpSpy.mockImplementation((async (...args: unknown[]) => {
      const endpointText = String(args[0]);
      if (endpointText === "http://127.0.0.1:9222") {
        return browserA.browser;
      }
      if (endpointText === "http://127.0.0.1:9333") {
        return browserB.browser;
      }
      throw new Error(`unexpected endpoint: ${endpointText}`);
    }) as never);
    getChromeWebSocketUrlSpy.mockResolvedValue(null);

    await listPagesViaPlaywright({ cdpUrl: "http://127.0.0.1:9222" });
    await listPagesViaPlaywright({ cdpUrl: "http://127.0.0.1:9333" });

    await closePlaywrightBrowserConnection({ cdpUrl: "http://127.0.0.1:9222" });

    expect(browserA.browserClose).toHaveBeenCalledTimes(1);
    expect(browserB.browserClose).not.toHaveBeenCalled();
  });

  it("restores visual browser download behaviour after Playwright attaches", async () => {
    const browser = makeBrowser("A", "https://a.example");
    const onAutomationAttached = vi.fn(async (send) => {
      await send("Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath: "/home/sandbox/.chrome/Easy Downloads/session",
      });
    });
    registerVisualBrowserBackend("client-one", {
      mode: "docker",
      noVncPort: 6080,
      cdpUrl: "http://127.0.0.1:9222/",
      downloadDir: "/host/profile/Easy Downloads/session",
      onAutomationAttached,
      stop: vi.fn(async () => {}),
    });
    connectOverCdpSpy.mockResolvedValue(browser.browser);
    getChromeWebSocketUrlSpy.mockResolvedValue(null);

    await listPagesViaPlaywright({ cdpUrl: "http://127.0.0.1:9222" });
    await listPagesViaPlaywright({ cdpUrl: "http://127.0.0.1:9222" });
    await forceDisconnectPlaywrightForTarget({ cdpUrl: "http://127.0.0.1:9222" });
    await listPagesViaPlaywright({ cdpUrl: "http://127.0.0.1:9222" });

    expect(connectOverCdpSpy).toHaveBeenCalledTimes(2);
    expect(connectOverCdpSpy).toHaveBeenNthCalledWith(
      1,
      "http://127.0.0.1:9222",
      expect.objectContaining({ noDefaults: true }),
    );
    expect(onAutomationAttached).toHaveBeenCalledTimes(2);
    expect(browser.browserSessionSend).toHaveBeenNthCalledWith(2, "Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: "/home/sandbox/.chrome/Easy Downloads/session",
    });
    expect(browser.browserSessionDetach).not.toHaveBeenCalled();
  });

  it("reconnects without Playwright defaults when a visual backend is registered late", async () => {
    const initialBrowser = makeBrowser("A", "https://a.example");
    const visualBrowser = makeBrowser("A", "https://a.example");
    connectOverCdpSpy.mockResolvedValueOnce(initialBrowser.browser);
    getChromeWebSocketUrlSpy.mockResolvedValue(null);
    await listPagesViaPlaywright({ cdpUrl: "http://127.0.0.1:9222" });

    const onAutomationAttached = vi.fn(async () => {});
    registerVisualBrowserBackend("client-one", {
      mode: "local",
      noVncPort: 6080,
      cdpUrl: "http://127.0.0.1:9222",
      downloadDir: "/profile/Easy Downloads/session",
      onAutomationAttached,
      stop: vi.fn(async () => {}),
    });

    connectOverCdpSpy.mockResolvedValueOnce(visualBrowser.browser);
    await listPagesViaPlaywright({ cdpUrl: "http://127.0.0.1:9222" });

    expect(connectOverCdpSpy).toHaveBeenCalledTimes(2);
    expect(initialBrowser.browserClose).toHaveBeenCalledTimes(1);
    expect(connectOverCdpSpy).toHaveBeenLastCalledWith(
      "http://127.0.0.1:9222",
      expect.objectContaining({ noDefaults: true }),
    );
    expect(onAutomationAttached).toHaveBeenCalledTimes(1);
    expect(visualBrowser.browserSessionDetach).not.toHaveBeenCalled();
  });
});
