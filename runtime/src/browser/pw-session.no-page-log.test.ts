import { afterEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  connectOverCDP: vi.fn(),
  logLines: [] as Array<{ level: string; message: string }>,
}));

vi.mock("playwright-core", () => ({
  chromium: { connectOverCDP: hoisted.connectOverCDP },
}));

vi.mock("./chrome.js", () => ({
  getChromeWebSocketUrl: vi.fn(async () => null),
}));

vi.mock("../logging/subsystem.js", () => {
  const makeLogger = (): Record<string, unknown> => ({
    subsystem: "test",
    isEnabled: () => true,
    trace: () => {},
    debug: () => {},
    info: (message: string) => hoisted.logLines.push({ level: "info", message }),
    warn: (message: string) => hoisted.logLines.push({ level: "warn", message }),
    error: (message: string) => hoisted.logLines.push({ level: "error", message }),
    fatal: () => {},
    raw: () => {},
    child: () => makeLogger(),
  });
  return { createSubsystemLogger: () => makeLogger() };
});

import { closePlaywrightBrowserConnection, getPageForTargetId } from "./pw-session.js";

/** The tab the agent asked for: listed by the browser, with an address and title that must never reach the log. */
const WANTED = {
  id: "TARGET_WANTED",
  url: "https://private.example/inbox?folder=private-marker",
  title: "Private inbox title",
  type: "page",
};

type PageLookup = "other-id" | "fails" | "hangs";

/** A browser whose Playwright pages each answer the target-id probe in one way. */
function connectBrowser(lookups: PageLookup[]) {
  const pages = lookups.map((lookup, index) => ({
    lookup,
    on: vi.fn(),
    url: () => `https://page-${index}.example/`,
  }));
  const context = {
    pages: () => pages,
    on: vi.fn(),
    newCDPSession: vi.fn(async (page: (typeof pages)[number]) => {
      if (page.lookup === "fails") {
        throw new Error("Target closed");
      }
      if (page.lookup === "hangs") {
        return await new Promise<never>(() => {});
      }
      return {
        send: async () => ({ targetInfo: { targetId: `OTHER_${pages.indexOf(page)}` } }),
        detach: async () => {},
      };
    }),
  };
  for (const page of pages) {
    (page as unknown as { context: () => typeof context }).context = () => context;
  }
  hoisted.connectOverCDP.mockResolvedValue({ contexts: () => [context], on: vi.fn(), close: vi.fn(async () => {}) });
}

function listBrowserTabs(): void {
  vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok: true,
    json: async () => [
      WANTED,
      { id: "OTHER_0", url: "https://page-0.example/", type: "page" },
      { id: "OTHER_1", url: "https://page-1.example/", type: "page" },
    ],
  } as Response);
}

afterEach(async () => {
  vi.restoreAllMocks();
  hoisted.logLines.length = 0;
  await closePlaywrightBrowserConnection().catch(() => {});
});

describe("a listed tab Playwright holds no page for", () => {
  it("logs the counts and how each page's lookup ended, never the tab's address or title", async () => {
    connectBrowser(["other-id", "fails", "hangs"]);
    listBrowserTabs();

    const lookup = getPageForTargetId({ cdpUrl: "http://127.0.0.1:19201", targetId: WANTED.id });

    // The error the agent reads still names the address.
    await expect(lookup).rejects.toThrow(/TARGET_WANTED" \(https:\/\/private\.example\/inbox\?folder=private-marker\)/);
    const lines = hoisted.logLines.filter((line) => line.message.includes("holds no page"));
    expect(lines).toEqual([
      {
        level: "warn",
        message:
          "target TARGET_WANTED is listed by the browser but Playwright holds no page for it: listedTabs=3 " +
          "playwrightPages=3 otherId=1 timedOut=1 failed=1 byUrl=no-single-match",
      },
    ]);
    const logged = hoisted.logLines.map((line) => line.message).join("\n");
    expect(logged).not.toContain("private.example");
    expect(logged).not.toContain("private-marker");
    expect(logged).not.toContain("Private inbox title");
  }, 15_000);

  it("tells a fast failure from a timeout", async () => {
    connectBrowser(["fails", "fails"]);
    listBrowserTabs();

    const startedAt = Date.now();
    await expect(getPageForTargetId({ cdpUrl: "http://127.0.0.1:19202", targetId: WANTED.id })).rejects.toThrow(
      /holds no page/,
    );
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(hoisted.logLines.find((line) => line.message.includes("holds no page"))?.message).toContain(
      "playwrightPages=2 otherId=0 timedOut=0 failed=2",
    );
  });
});
