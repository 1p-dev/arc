import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withFetchPreconnect } from "../test-utils/fetch-mock.js";

const logLines = vi.hoisted(() => [] as string[]);

vi.mock("../logging/subsystem.js", () => {
  const makeLogger = (): Record<string, unknown> => ({
    subsystem: "test",
    isEnabled: () => true,
    trace: () => {},
    debug: () => {},
    info: (message: string) => logLines.push(message),
    warn: (message: string) => logLines.push(message),
    error: (message: string) => logLines.push(message),
    fatal: () => {},
    raw: () => {},
    child: () => makeLogger(),
  });
  return { createSubsystemLogger: () => makeLogger() };
});

import "./server-context.chrome-test-harness.js";
import * as cdpModule from "./cdp.js";
import { createBrowserRouteContext } from "./server-context.js";
import { makeManagedTabsWithNew, makeState, originalFetch } from "./server-context.remote-tab-ops.harness.js";
import {
  __resetTrackedSessionBrowserTabsForTests,
  closeTrackedBrowserTabsForSessions,
  trackSessionBrowserTab,
} from "./session-tab-registry.js";

/** Tabs the runtime closes by itself leave a line: ids and counts, never an address, a title or page text. */

const closedLines = () => logLines.filter((line) => line.includes("evt=browser.tab"));

beforeEach(() => {
  logLines.length = 0;
  __resetTrackedSessionBrowserTabsForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  __resetTrackedSessionBrowserTabsForTests();
});

describe("the log line of a tab the runtime closes by itself", () => {
  async function openPastTheLimit(closeWorks: boolean) {
    vi.spyOn(cdpModule, "createTargetViaCdp").mockResolvedValue({ targetId: "NEW" });
    const tabs = makeManagedTabsWithNew({ newFirst: true }).map((tab) => ({ ...tab, title: "Private title" }));
    const closeAsked = vi.fn();
    globalThis.fetch = withFetchPreconnect(
      vi.fn(async (url: unknown) => {
        const value = String(url);
        if (value.includes("/json/close/")) {
          closeAsked(value);
          return { ok: closeWorks, status: closeWorks ? 200 : 500, json: async () => ({}) } as unknown as Response;
        }
        return { ok: true, json: async () => tabs } as unknown as Response;
      }),
    );
    const state = makeState("player-one");
    (state.profiles as Map<string, unknown>).set("player-one", {
      profile: { name: "player-one" },
      running: { pid: 1234, proc: { on: vi.fn() } },
      lastTargetId: null,
    });
    await createBrowserRouteContext({ getState: () => state })
      .forProfile("player-one")
      .openTab("http://127.0.0.1:3009");
    await vi.waitFor(() => expect(closeAsked).toHaveBeenCalledTimes(1));
    // Let the close's own answer settle before the log is read.
    await new Promise((resolve) => setImmediate(resolve));
  }

  it("names the tab the limit closed", async () => {
    await openPastTheLimit(true);
    expect(closedLines()).toEqual([
      'evt=browser.tab.closed profile="player-one" reason=tab-limit targetId=OLD8 openTabs=9 limit=8',
    ]);
    expect(logLines.join("\n")).not.toMatch(/Private title|127\.0\.0\.1:300/);
  });

  it("does not claim a tab was closed when the browser refused", async () => {
    await openPastTheLimit(false);
    expect(closedLines()).toEqual([]);
  });

  it("names the tabs closed when a chat ends, and leaves out one that would not close", async () => {
    for (const targetId of ["tab-a", "tab-b", "tab-c"]) {
      trackSessionBrowserTab({ sessionKey: "agent:main:chat-a", targetId, profile: "player-one", origin: "opened" });
    }
    await closeTrackedBrowserTabsForSessions({
      sessionKeys: ["agent:main:chat-a"],
      closeTab: async (tab) => {
        if (tab.targetId === "tab-b") {
          throw new Error("https://private.example/page would not close");
        }
      },
    });
    expect(closedLines()).toEqual([
      "evt=browser.tabs.closed reason=chat-ended session=agent:main:chat-a closed=2 of=3 tabs=player-one/tab-a,player-one/tab-c",
    ]);
  });

  it("logs nothing when the chat had no tab of its own to close", async () => {
    trackSessionBrowserTab({ sessionKey: "agent:main:chat-a", targetId: "borrowed", origin: "adopted" });
    await closeTrackedBrowserTabsForSessions({ sessionKeys: ["agent:main:chat-a"], closeTab: async () => {} });
    expect(closedLines()).toEqual([]);
  });
});
