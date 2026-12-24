import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  connectOverCDP: vi.fn(),
  findUnresponsivePageTargets: vi.fn(),
  closeUnresponsivePageTargets: vi.fn(),
  logLines: [] as Array<{ level: string; message: string }>,
}));

vi.mock("playwright-core", () => ({
  chromium: { connectOverCDP: hoisted.connectOverCDP },
}));

vi.mock("./chrome.js", () => ({
  getChromeWebSocketUrl: vi.fn(async (cdpUrl: string) =>
    cdpUrl.replace("http://", "ws://").concat("/devtools/browser/fake"),
  ),
}));

vi.mock("./cdp-target-health.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cdp-target-health.js")>();
  return {
    ...actual,
    findUnresponsivePageTargets: hoisted.findUnresponsivePageTargets,
    closeUnresponsivePageTargets: hoisted.closeUnresponsivePageTargets,
  };
});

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

import { withAgentBrowserExecution, withBrowserAgentCall } from "./agent-activity.js";
import {
  closePlaywrightBrowserConnection,
  forceDisconnectPlaywrightForTarget,
  getPageForTargetId,
  listPagesViaPlaywright,
} from "./pw-session.js";

const attachTimeoutError = () =>
  new Error("browserType.connectOverCDP: Timeout 9000ms exceeded.\nCall log:\n  - <ws connecting>\n  - <ws connected>");

function fakeBrowser() {
  const page = {
    url: () => "https://example.test/live",
    title: async () => "live",
    context: () => ({
      newCDPSession: async () => ({
        send: async () => ({ targetInfo: { targetId: "target-live" } }),
        detach: async () => {},
      }),
    }),
    on: () => {},
  };
  const context = { pages: () => [page], on: () => {} };
  return {
    contexts: () => [context],
    on: () => {},
    off: () => {},
    close: async () => {},
  };
}

// Each test uses its own CDP url: connections are cached per url by design.
let urlSeq = 0;
const freshCdpUrl = () => `http://127.0.0.1:${18800 + urlSeq++}`;

beforeEach(() => {
  hoisted.connectOverCDP.mockReset();
  hoisted.findUnresponsivePageTargets.mockReset();
  hoisted.closeUnresponsivePageTargets.mockReset();
  hoisted.logLines.length = 0;
});

describe("attach recovery when a page blocks the connection", () => {
  it("closes the wedged page and completes on the retry", async () => {
    const wedged = [{ targetId: "t-wedged", url: "https://app.gohighlevel.test/wedged" }];
    hoisted.connectOverCDP.mockRejectedValueOnce(attachTimeoutError()).mockResolvedValueOnce(fakeBrowser());
    hoisted.findUnresponsivePageTargets.mockResolvedValue({ checked: 2, unresponsive: wedged });
    hoisted.closeUnresponsivePageTargets.mockResolvedValue(wedged);

    const cdpUrl = freshCdpUrl();
    const pages = await listPagesViaPlaywright({ cdpUrl });

    expect(hoisted.findUnresponsivePageTargets).toHaveBeenCalledTimes(1);
    expect(hoisted.closeUnresponsivePageTargets).toHaveBeenCalledTimes(1);
    expect(hoisted.closeUnresponsivePageTargets.mock.calls[0]?.[0]?.targets).toEqual(wedged);
    expect(pages).toHaveLength(1);

    const blocked = hoisted.logLines.find((l) => l.message.includes("evt=browser.attach.blocked"));
    expect(blocked?.level).toBe("warn");
    expect(blocked?.message).toContain("app.gohighlevel.test/wedged");
    const recovered = hoisted.logLines.find((l) => l.message.includes("evt=browser.attach.recovery"));
    expect(recovered?.message).toContain("closed=1");
    expect(recovered?.message).toContain("app.gohighlevel.test/wedged");

    await closePlaywrightBrowserConnection({ cdpUrl });
  });

  it("names a page the recovery closed instead of swapping it for the survivor (#625)", async () => {
    const wedged = [{ targetId: "t-wedged", url: "https://app.gohighlevel.test/wedged" }];
    hoisted.connectOverCDP.mockRejectedValueOnce(attachTimeoutError()).mockResolvedValueOnce(fakeBrowser());
    hoisted.findUnresponsivePageTargets.mockResolvedValue({ checked: 2, unresponsive: wedged });
    hoisted.closeUnresponsivePageTargets.mockResolvedValue(wedged);

    const cdpUrl = freshCdpUrl();
    const lookup = getPageForTargetId({ cdpUrl, targetId: "t-wedged" });

    await expect(lookup).rejects.toThrow(
      /^tab not found: page https:\/\/app\.gohighlevel\.test\/wedged \(t-wedged\) stopped answering and was closed by the browser's recovery/,
    );
    await expect(lookup).rejects.toThrow(/Open it again and retry/);
    // The surviving page is still reachable by its own id.
    await expect(getPageForTargetId({ cdpUrl, targetId: "target-live" })).resolves.toBeDefined();
    await closePlaywrightBrowserConnection({ cdpUrl });
  });

  it("never probes a connection that attaches cleanly", async () => {
    hoisted.connectOverCDP.mockResolvedValue(fakeBrowser());

    const cdpUrl = freshCdpUrl();
    await listPagesViaPlaywright({ cdpUrl });

    expect(hoisted.findUnresponsivePageTargets).not.toHaveBeenCalled();
    await closePlaywrightBrowserConnection({ cdpUrl });
  });

  it("probes once, not on every attempt of the retry ladder", async () => {
    hoisted.connectOverCDP.mockRejectedValue(attachTimeoutError());
    hoisted.findUnresponsivePageTargets.mockResolvedValue({
      checked: 1,
      unresponsive: [{ targetId: "t1", url: "https://example.test/wedged" }],
    });
    hoisted.closeUnresponsivePageTargets.mockResolvedValue([{ targetId: "t1", url: "https://example.test/wedged" }]);

    await expect(listPagesViaPlaywright({ cdpUrl: freshCdpUrl() })).rejects.toThrow();

    expect(hoisted.connectOverCDP).toHaveBeenCalledTimes(3);
    expect(hoisted.findUnresponsivePageTargets).toHaveBeenCalledTimes(1);
  });

  it("tells the caller which pages blocked it when recovery does not clear it", async () => {
    hoisted.connectOverCDP.mockRejectedValue(attachTimeoutError());
    hoisted.findUnresponsivePageTargets.mockResolvedValue({
      checked: 3,
      unresponsive: [{ targetId: "t1", url: "https://kartra.test/signin" }],
    });
    hoisted.closeUnresponsivePageTargets.mockResolvedValue([{ targetId: "t1", url: "https://kartra.test/signin" }]);

    await expect(listPagesViaPlaywright({ cdpUrl: freshCdpUrl() })).rejects.toThrow(/kartra\.test\/signin/);
    await expect(listPagesViaPlaywright({ cdpUrl: freshCdpUrl() })).rejects.toThrow(/Retry the browser action/);
  });

  it("says so when the attach timed out although every page answered", async () => {
    hoisted.connectOverCDP.mockRejectedValue(attachTimeoutError());
    hoisted.findUnresponsivePageTargets.mockResolvedValue({ checked: 4, unresponsive: [] });

    await expect(listPagesViaPlaywright({ cdpUrl: freshCdpUrl() })).rejects.toThrow(/connectOverCDP/);

    expect(hoisted.closeUnresponsivePageTargets).not.toHaveBeenCalled();
    const line = hoisted.logLines.find((l) => l.message.includes("evt=browser.attach.timeout"));
    expect(line?.message).toContain("unresponsive=0");
    expect(line?.message).toContain("pageTargets=4");
  });

  it("keeps the original error when the attach fails for another reason", async () => {
    hoisted.connectOverCDP.mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:18800"));

    await expect(listPagesViaPlaywright({ cdpUrl: freshCdpUrl() })).rejects.toThrow(/ECONNREFUSED/);
    expect(hoisted.findUnresponsivePageTargets).not.toHaveBeenCalled();
  });

  it("survives a probe that itself fails, and still reports the attach error", async () => {
    hoisted.connectOverCDP.mockRejectedValue(attachTimeoutError());
    hoisted.findUnresponsivePageTargets.mockRejectedValue(new Error("socket hang up"));

    await expect(listPagesViaPlaywright({ cdpUrl: freshCdpUrl() })).rejects.toThrow(/connectOverCDP/);
    expect(hoisted.logLines.some((l) => l.message.includes("evt=browser.attach.probe_failed"))).toBe(true);
  });

  it("logs a connection dropped on purpose with its profile, reason and running calls, and no page address", async () => {
    const cdpUrl = freshCdpUrl();
    hoisted.connectOverCDP.mockResolvedValue(fakeBrowser());
    await withAgentBrowserExecution("agent:main:chat-a", () =>
      withBrowserAgentCall("Player-One", cdpUrl, async () => {
        await getPageForTargetId({ cdpUrl });
        hoisted.logLines.length = 0;
        await forceDisconnectPlaywrightForTarget({ cdpUrl, reason: "evaluate aborted" });
      }),
    );

    expect(hoisted.logLines).toEqual([
      {
        level: "warn",
        message:
          'evt=browser.connection.dropped profile="player-one" reason="evaluate aborted" session=agent:main:chat-a runningCalls=1',
      },
    ]);
    expect(hoisted.logLines[0]?.message).not.toContain("example.test");
  });

  it("logs nothing when there is no connection to drop", async () => {
    await forceDisconnectPlaywrightForTarget({ cdpUrl: freshCdpUrl(), reason: "evaluate aborted" });
    expect(hoisted.logLines).toEqual([]);
  });
});
