import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({ connectOverCDP: vi.fn() }));

vi.mock("playwright-core", () => ({
  chromium: { connectOverCDP: hoisted.connectOverCDP },
}));

vi.mock("./chrome.js", () => ({
  getChromeWebSocketUrl: vi.fn(async () => null),
}));

import { closePlaywrightBrowserConnection, getPageForTargetId } from "./pw-session.js";

const SHARED_URL = "https://app.example/accounts";
const OTHER_URL = "https://app.example/home";

/** `answers` is the id the page gives when asked; null is a page that can't be asked. */
type FakePage = { url: string; answers: string | null };

// Connections are cached per address, so each test uses its own.
let port = 19300;

function connect(fakes: FakePage[]) {
  const context = { pages: () => pages, on: vi.fn(), newCDPSession: vi.fn() };
  const pages = fakes.map((fake) => ({ fake, url: () => fake.url, on: vi.fn(), context: () => context }));
  context.newCDPSession.mockImplementation(async (page: (typeof pages)[number]) => {
    if (page.fake.answers === null) {
      throw new Error("Target closed");
    }
    return {
      send: async () => ({ targetInfo: { targetId: page.fake.answers } }),
      detach: async () => {},
    };
  });
  hoisted.connectOverCDP.mockResolvedValue({ contexts: () => [context], on: vi.fn(), close: vi.fn(async () => {}) });
  return { pages, cdpUrl: `http://127.0.0.1:${port++}` };
}

function browserLists(targets: Array<{ id: string; url: string; type?: string }>) {
  vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok: true,
    json: async () => targets.map((target) => ({ type: "page", ...target })),
  } as Response);
}

beforeEach(() => {
  hoisted.connectOverCDP.mockReset();
});

afterEach(async () => {
  await closePlaywrightBrowserConnection().catch(() => {});
  vi.restoreAllMocks();
});

describe("finding a tab's page when several tabs share its address", () => {
  it("refuses rather than pair two lists that are in different orders", async () => {
    const { cdpUrl } = connect([
      { url: SHARED_URL, answers: null },
      { url: SHARED_URL, answers: null },
    ]);
    // The browser lists the newest tab first; Playwright holds the oldest first.
    browserLists([
      { id: "NEWER", url: SHARED_URL },
      { id: "OLDER", url: SHARED_URL },
    ]);

    await expect(getPageForTargetId({ cdpUrl, targetId: "NEWER" })).rejects.toThrow(
      /"NEWER" .* is open in the browser, but the automation connection holds no page for it/,
    );
  });

  it("never answers with a page that said it is another tab", async () => {
    const { cdpUrl } = connect([
      { url: SHARED_URL, answers: "OLDER" },
      { url: OTHER_URL, answers: "HOME" },
    ]);
    browserLists([
      { id: "NEWER", url: SHARED_URL },
      { id: "HOME", url: OTHER_URL },
      { id: "OLDER", url: SHARED_URL },
    ]);

    await expect(getPageForTargetId({ cdpUrl, targetId: "NEWER" })).rejects.toThrow(/holds no page for it/);
  });

  it("does not fall back to the only page when it said it is another tab", async () => {
    const { cdpUrl } = connect([{ url: OTHER_URL, answers: "HOME" }]);
    browserLists([
      { id: "NEWER", url: SHARED_URL },
      { id: "HOME", url: OTHER_URL },
    ]);

    await expect(getPageForTargetId({ cdpUrl, targetId: "NEWER" })).rejects.toThrow(/holds no page for it/);
  });

  it("does not fall back to the only page when it can't be asked and the browser lists other tabs", async () => {
    const { cdpUrl } = connect([{ url: OTHER_URL, answers: null }]);
    browserLists([
      { id: "NEWER", url: SHARED_URL },
      { id: "HOME", url: OTHER_URL },
    ]);

    await expect(getPageForTargetId({ cdpUrl, targetId: "NEWER" })).rejects.toThrow(/holds no page for it/);
  });

  it("does not take the only page when two tabs are at its address and it can't be asked", async () => {
    const { cdpUrl } = connect([{ url: SHARED_URL, answers: null }]);
    browserLists([
      { id: "NEWER", url: SHARED_URL },
      { id: "OLDER", url: SHARED_URL },
    ]);

    await expect(getPageForTargetId({ cdpUrl, targetId: "NEWER" })).rejects.toThrow(/holds no page for it/);
  });

  it("does not fall back to the only page when neither it nor the browser says which tab it is", async () => {
    const { cdpUrl } = connect([{ url: OTHER_URL, answers: null }]);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("connect ECONNREFUSED"));

    await expect(getPageForTargetId({ cdpUrl, targetId: "NEWER" })).rejects.toThrow(
      /the browser did not list its tabs/,
    );
  });

  it("uses the only page for the only tab, also while their addresses differ", async () => {
    const { cdpUrl, pages } = connect([{ url: OTHER_URL, answers: null }]);
    browserLists([{ id: "TAB", url: SHARED_URL }]);

    await expect(getPageForTargetId({ cdpUrl, targetId: "TAB" })).resolves.toBe(pages[0]);
  });

  it("still finds the page that can't be asked once the others have named themselves", async () => {
    const { cdpUrl, pages } = connect([
      { url: SHARED_URL, answers: "OLDER" },
      { url: SHARED_URL, answers: null },
    ]);
    browserLists([
      { id: "NEWER", url: SHARED_URL },
      { id: "OLDER", url: SHARED_URL },
    ]);

    await expect(getPageForTargetId({ cdpUrl, targetId: "NEWER" })).resolves.toBe(pages[1]);
  });

  it("does not take a frame at the same address for a second tab", async () => {
    const { cdpUrl, pages } = connect([
      { url: SHARED_URL, answers: null },
      { url: OTHER_URL, answers: null },
    ]);
    browserLists([
      { id: "FRAME", url: SHARED_URL, type: "iframe" },
      { id: "TAB", url: SHARED_URL },
      { id: "HOME", url: OTHER_URL },
    ]);

    await expect(getPageForTargetId({ cdpUrl, targetId: "TAB" })).resolves.toBe(pages[0]);
  });
});
