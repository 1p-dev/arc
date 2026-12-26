import { chromium } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as chromeModule from "./chrome.js";
import {
  closePlaywrightBrowserConnection,
  focusPageByTargetIdViaPlaywright,
  getPageForTargetId,
} from "./pw-session.js";

const connectOverCdpSpy = vi.spyOn(chromium, "connectOverCDP");
const getChromeWebSocketUrlSpy = vi.spyOn(chromeModule, "getChromeWebSocketUrl");

afterEach(async () => {
  connectOverCdpSpy.mockClear();
  getChromeWebSocketUrlSpy.mockClear();
  await closePlaywrightBrowserConnection().catch(() => {});
});

function createExtensionFallbackBrowserHarness(options?: { urls?: string[]; newCDPSessionError?: string }) {
  const pageOn = vi.fn();
  const contextOn = vi.fn();
  const browserOn = vi.fn();
  const browserClose = vi.fn(async () => {});
  const newCDPSession = vi.fn(async () => {
    throw new Error(options?.newCDPSessionError ?? "Not allowed");
  });

  const context = {
    pages: () => [],
    on: contextOn,
    newCDPSession,
  } as unknown as import("playwright-core").BrowserContext;

  const pages = (options?.urls ?? [undefined]).map(
    (url) =>
      ({
        on: pageOn,
        context: () => context,
        ...(url ? { url: () => url } : {}),
      }) as unknown as import("playwright-core").Page,
  );
  (context as unknown as { pages: () => unknown[] }).pages = () => pages;

  const browser = {
    contexts: () => [context],
    on: browserOn,
    close: browserClose,
  } as unknown as import("playwright-core").Browser;

  connectOverCdpSpy.mockResolvedValue(browser);
  getChromeWebSocketUrlSpy.mockResolvedValue(null);
  return { browserClose, newCDPSession, pages };
}

describe("pw-session getPageForTargetId", () => {
  it("uses the only page when Playwright cannot resolve target ids and the browser lists only the tab asked for", async () => {
    const { browserClose, pages } = createExtensionFallbackBrowserHarness();
    const [page] = pages;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => [{ id: "ONLY_TAB", url: "https://alpha.example" }],
    } as Response);

    try {
      const resolved = await getPageForTargetId({
        cdpUrl: "http://127.0.0.1:18792",
        targetId: "ONLY_TAB",
      });
      expect(resolved).toBe(page);
    } finally {
      fetchSpy.mockRestore();
    }

    await closePlaywrightBrowserConnection();
    expect(browserClose).toHaveBeenCalled();
  });

  it("uses the shared HTTP-base normalization when falling back to /json/list for direct WebSocket CDP URLs", async () => {
    const [, pageB] = createExtensionFallbackBrowserHarness({
      urls: ["https://alpha.example", "https://beta.example"],
    }).pages;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => [
        { id: "TARGET_A", url: "https://alpha.example" },
        { id: "TARGET_B", url: "https://beta.example" },
      ],
    } as Response);

    try {
      const resolved = await getPageForTargetId({
        cdpUrl: "ws://127.0.0.1:18792/devtools/browser/SESSION?token=abc",
        targetId: "TARGET_B",
      });
      expect(resolved).toBe(pageB);
      expect(fetchSpy).toHaveBeenCalledWith("http://127.0.0.1:18792/json/list?token=abc", expect.any(Object));
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("resolves pages from /json/list when page CDP probing fails", async () => {
    const { newCDPSession, pages } = createExtensionFallbackBrowserHarness({
      urls: ["https://alpha.example", "https://beta.example"],
      newCDPSessionError: "Target.attachToBrowserTarget: Not allowed",
    });
    const [, pageB] = pages;

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => [
        { id: "TARGET_A", url: "https://alpha.example" },
        { id: "TARGET_B", url: "https://beta.example" },
      ],
    } as Response);

    try {
      const resolved = await getPageForTargetId({
        cdpUrl: "http://127.0.0.1:19993",
        targetId: "TARGET_B",
      });
      expect(resolved).toBe(pageB);
      expect(newCDPSession).toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

// The bare "tab not found" an agent got twice on mai (2026-10-08 22:51): a
// snapshot of a tab the browser listed, which Playwright held no page for.
describe("pw-session tab not found names the open tabs", () => {
  const LISTED = [
    { id: "TARGET_A", url: "https://alpha.example", type: "page" },
    { id: "TARGET_B", url: "https://beta.example", type: "page" },
    { id: "SW1", url: "chrome-extension://abc/sw.js", type: "service_worker" },
  ];

  function listing(targets: unknown[]) {
    return vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, json: async () => targets } as Response);
  }

  it("lists the open tabs for an id nothing lists", async () => {
    createExtensionFallbackBrowserHarness({ urls: ["https://alpha.example", "https://beta.example"] });
    const fetchSpy = listing(LISTED);
    try {
      const lookup = getPageForTargetId({ cdpUrl: "http://127.0.0.1:19101", targetId: "GHOST" });

      await expect(lookup).rejects.toThrow(
        /^tab not found: "GHOST" is not an open tab in this profile\. Open tabs: TARGET_A https:\/\/alpha\.example; TARGET_B https:\/\/beta\.example\.$/,
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("says a listed tab is open but unreachable, rather than not open", async () => {
    createExtensionFallbackBrowserHarness({ urls: ["https://alpha.example", "https://beta.example"] });
    const fetchSpy = listing([...LISTED, { id: "TARGET_C", url: "https://gamma.example/booking", type: "page" }]);
    try {
      const lookup = getPageForTargetId({ cdpUrl: "http://127.0.0.1:19102", targetId: "TARGET_C" });

      await expect(lookup).rejects.toThrow(
        /^tab not found: "TARGET_C" \(https:\/\/gamma\.example\/booking\) is open in the browser, but the automation connection holds no page for it/,
      );
      await expect(lookup).rejects.toThrow(/Close it and open the page again, or use another tab\./);
      await expect(lookup).rejects.toThrow(
        /Open tabs: TARGET_A https:\/\/alpha\.example; TARGET_B https:\/\/beta\.example; TARGET_C https:\/\/gamma\.example\/booking\.$/,
      );
      await expect(lookup).rejects.not.toThrow(/is not an open tab/);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("still explains itself when the browser will not list its tabs", async () => {
    createExtensionFallbackBrowserHarness({ urls: ["https://alpha.example", "https://beta.example"] });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("connect ECONNREFUSED"));
    try {
      const lookup = getPageForTargetId({ cdpUrl: "http://127.0.0.1:19103", targetId: "TARGET_B" });

      await expect(lookup).rejects.toThrow(
        /^tab not found: "TARGET_B" is not a page this browser connection holds, and the browser did not list its tabs\. List them \(action tabs\)/,
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("lists the open tabs when focusing or closing an id through Playwright", async () => {
    createExtensionFallbackBrowserHarness({ urls: ["https://alpha.example", "https://beta.example"] });
    const fetchSpy = listing(LISTED);
    try {
      const focus = focusPageByTargetIdViaPlaywright({ cdpUrl: "http://127.0.0.1:19104", targetId: "GHOST" });

      await expect(focus).rejects.toThrow(
        /^tab not found: "GHOST" is not an open tab in this profile\. Open tabs: TARGET_A/,
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
