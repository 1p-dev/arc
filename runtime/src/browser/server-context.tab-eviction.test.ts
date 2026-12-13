import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveBrowserConfig, resolveProfile } from "./config.js";
import { MANAGED_BROWSER_PAGE_TAB_LIMIT } from "./server-context.constants.js";
import { createProfileTabOps } from "./server-context.tab-ops.js";
import type { BrowserServerState, ProfileRuntimeState } from "./server-context.types.js";
import { __resetTrackedSessionBrowserTabsForTests, trackSessionBrowserTab } from "./session-tab-registry.js";

type FakeCdpTab = {
  id: string;
  title: string;
  url: string;
  webSocketDebuggerUrl: string;
  type: "page";
};

function makeTab(id: string, url: string): FakeCdpTab {
  return {
    id,
    title: id,
    url,
    webSocketDebuggerUrl: `ws://127.0.0.1:18800/devtools/page/${id}`,
    type: "page",
  };
}

describe("managed browser tab eviction order", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    __resetTrackedSessionBrowserTabsForTests();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    __resetTrackedSessionBrowserTabsForTests();
  });

  function setupOpenTabHarness(initialTabsNewestFirst: FakeCdpTab[], openedTab: FakeCdpTab) {
    const tabs = [...initialTabsNewestFirst];
    const closedIds: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/json/version")) {
        // Force /json/new fallback so no WebSocket is opened in this unit test.
        return new Response("not found", { status: 404 });
      }
      if (url.includes("/json/new")) {
        // Chromium prepends newly opened targets to the head of /json/list (newest-first).
        tabs.unshift(openedTab);
        return new Response(JSON.stringify(openedTab), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/json/list")) {
        return new Response(JSON.stringify(tabs), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const closeMatch = url.match(/\/json\/close\/([^/?#]+)$/);
      if (closeMatch) {
        const targetId = decodeURIComponent(closeMatch[1] ?? "");
        closedIds.push(targetId);
        const idx = tabs.findIndex((t) => t.id === targetId);
        if (idx >= 0) {
          tabs.splice(idx, 1);
        }
        return new Response("Target is closing", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const resolved = resolveBrowserConfig({
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
    });
    const profile = resolveProfile(resolved, "player-one");
    if (!profile) {
      throw new Error("expected default player-one profile");
    }
    const profileState: ProfileRuntimeState = {
      profile,
      running: {
        pid: 1234,
        exe: { kind: "chromium", path: "/usr/bin/chromium" },
        userDataDir: "/tmp/player-one",
        cdpPort: profile.cdpPort,
        startedAt: Date.now(),
        proc: {} as never,
      },
      lastTargetId: null,
    };
    const serverState: BrowserServerState = {
      server: null,
      port: resolved.controlPort,
      resolved,
      profiles: new Map([[profile.name, profileState]]),
    };

    const ops = createProfileTabOps({
      profile,
      state: () => serverState,
      getProfileState: () => profileState,
    });

    return { ops, closedIds, tabs };
  }

  async function flushEviction() {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  it("evicts the oldest idle about:blank tab first instead of a newly opened tab at index 0", async () => {
    // 8 existing tabs in Chromium newest-first order: index 0 is freshly opened, tail has idle about:blank.
    const existing: FakeCdpTab[] = [
      makeTab("TAB_NEWEST", "https://instance.example.com/admin/accounts"),
      makeTab("TAB_2", "https://instance.example.com/chat/1"),
      makeTab("TAB_3", "https://instance.example.com/"),
      makeTab("TAB_4", "https://instance.example.com/"),
      makeTab("TAB_5", "https://instance.example.com/"),
      makeTab("TAB_6", "https://example.com/old"),
      makeTab("TAB_OLD_IDLE", "https://example.com/oldest"),
      makeTab("TAB_OLD_BLANK", "about:blank"),
    ];
    expect(existing.length).toBe(MANAGED_BROWSER_PAGE_TAB_LIMIT);
    const opened = makeTab("TAB_JUST_OPENED", "https://instance.example.com/admin/accounts");
    const { ops, closedIds } = setupOpenTabHarness(existing, opened);

    await ops.openTab("https://instance.example.com/admin/accounts");
    await flushEviction();

    expect(closedIds).toEqual(["TAB_OLD_BLANK"]);
    expect(closedIds).not.toContain("TAB_NEWEST");
    expect(closedIds).not.toContain("TAB_JUST_OPENED");
  });

  it("evicts the oldest unowned non-blank tab when no unowned blank tab exists", async () => {
    const existing: FakeCdpTab[] = [
      makeTab("TAB_NEWEST", "https://instance.example.com/admin/accounts"),
      makeTab("TAB_2", "https://instance.example.com/chat/1"),
      makeTab("TAB_3", "https://instance.example.com/chat/2"),
      makeTab("TAB_4", "https://instance.example.com/chat/3"),
      makeTab("TAB_5", "https://instance.example.com/chat/4"),
      makeTab("TAB_6", "https://instance.example.com/chat/5"),
      makeTab("TAB_7", "https://instance.example.com/chat/6"),
      makeTab("TAB_OLDEST", "https://example.com/oldest"),
    ];
    const opened = makeTab("TAB_JUST_OPENED", "https://instance.example.com/admin/accounts");
    const { ops, closedIds } = setupOpenTabHarness(existing, opened);

    await ops.openTab("https://instance.example.com/admin/accounts");
    await flushEviction();

    expect(closedIds).toEqual(["TAB_OLDEST"]);
  });

  it("never evicts a tab held by a live session, even if it is the oldest or about:blank", async () => {
    const existing: FakeCdpTab[] = [
      makeTab("TAB_OWNED_NEWEST", "https://instance.example.com/admin/accounts"),
      makeTab("TAB_2", "https://instance.example.com/chat/1"),
      makeTab("TAB_3", "https://instance.example.com/chat/2"),
      makeTab("TAB_4", "https://instance.example.com/chat/3"),
      makeTab("TAB_5", "https://instance.example.com/chat/4"),
      makeTab("TAB_6", "https://instance.example.com/chat/5"),
      makeTab("TAB_UNOWNED_OLDER", "https://example.com/stale"),
      makeTab("TAB_OWNED_BLANK", "about:blank"),
    ];
    trackSessionBrowserTab({
      sessionKey: "agent:daedalus:roll-36",
      targetId: "TAB_OWNED_NEWEST",
      profile: "player-one",
    });
    trackSessionBrowserTab({
      sessionKey: "agent:other:session",
      targetId: "TAB_OWNED_BLANK",
      profile: "player-one",
    });

    const opened = makeTab("TAB_JUST_OPENED", "https://instance.example.com/admin/accounts");
    const { ops, closedIds } = setupOpenTabHarness(existing, opened);

    await ops.openTab("https://instance.example.com/admin/accounts");
    await flushEviction();

    expect(closedIds).toEqual(["TAB_UNOWNED_OLDER"]);
    expect(closedIds).not.toContain("TAB_OWNED_NEWEST");
    expect(closedIds).not.toContain("TAB_OWNED_BLANK");
  });

  it("evicts nothing when every existing tab is held by a live session", async () => {
    const existing: FakeCdpTab[] = Array.from({ length: MANAGED_BROWSER_PAGE_TAB_LIMIT }, (_, i) => {
      const id = `TAB_OWNED_${i}`;
      trackSessionBrowserTab({ sessionKey: `agent:chat:${i}`, targetId: id, profile: "player-one" });
      return makeTab(id, i === MANAGED_BROWSER_PAGE_TAB_LIMIT - 1 ? "about:blank" : `https://example.com/${i}`);
    });
    const opened = makeTab("TAB_JUST_OPENED", "https://instance.example.com/admin/accounts");
    const { ops, closedIds } = setupOpenTabHarness(existing, opened);

    await ops.openTab("https://instance.example.com/admin/accounts");
    await flushEviction();

    expect(closedIds).toEqual([]);
  });
});
