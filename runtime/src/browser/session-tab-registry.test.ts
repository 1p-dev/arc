import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../sessions/root-session-key.js", () => ({
  resolveRootSessionKey: (sessionKey?: string | null) => {
    const raw = sessionKey?.trim();
    if (!raw) {
      return undefined;
    }
    return raw.includes(":subagent:") ? raw.split(":subagent:")[0] : raw;
  },
}));
import {
  BrowserTabNotFoundError,
  describeTabIndexNotFound,
  describeTabNotFound,
  describeTabNotFoundUnlisted,
  describeUnreachableTab,
} from "./errors.js";
import {
  __countTrackedSessionBrowserTabsForTests,
  __resetTrackedSessionBrowserTabsForTests,
  claimTrackedTargetForSession,
  closeTrackedBrowserTabsForSessions,
  findOtherSessionOwningTarget,
  trackSessionBrowserTab,
  untrackSessionBrowserTab,
} from "./session-tab-registry.js";

describe("session tab registry", () => {
  beforeEach(() => {
    __resetTrackedSessionBrowserTabsForTests();
  });

  afterEach(() => {
    __resetTrackedSessionBrowserTabsForTests();
  });

  it("tracks and closes tabs for normalized session keys", async () => {
    trackSessionBrowserTab({
      sessionKey: "Agent:Main:Main",
      targetId: "tab-a",
      baseUrl: "http://127.0.0.1:9222",
      profile: "Player One",
    });
    trackSessionBrowserTab({
      sessionKey: "agent:main:main",
      targetId: "tab-b",
      baseUrl: "http://127.0.0.1:9222",
      profile: "Player One",
    });
    expect(__countTrackedSessionBrowserTabsForTests("agent:main:main")).toBe(2);

    const closeTab = vi.fn(async () => {});
    const closed = await closeTrackedBrowserTabsForSessions({
      sessionKeys: ["agent:main:main"],
      closeTab,
    });

    expect(closed).toBe(2);
    expect(closeTab).toHaveBeenCalledTimes(2);
    expect(closeTab).toHaveBeenNthCalledWith(1, {
      targetId: "tab-a",
      baseUrl: "http://127.0.0.1:9222",
      profile: "player-one",
    });
    expect(closeTab).toHaveBeenNthCalledWith(2, {
      targetId: "tab-b",
      baseUrl: "http://127.0.0.1:9222",
      profile: "player-one",
    });
    expect(__countTrackedSessionBrowserTabsForTests()).toBe(0);
  });

  it("untracks specific tabs", async () => {
    trackSessionBrowserTab({
      sessionKey: "agent:main:main",
      targetId: "tab-a",
    });
    trackSessionBrowserTab({
      sessionKey: "agent:main:main",
      targetId: "tab-b",
    });
    untrackSessionBrowserTab({
      sessionKey: "agent:main:main",
      targetId: "tab-a",
    });

    const closeTab = vi.fn(async () => {});
    const closed = await closeTrackedBrowserTabsForSessions({
      sessionKeys: ["agent:main:main"],
      closeTab,
    });

    expect(closed).toBe(1);
    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(closeTab).toHaveBeenCalledWith({
      targetId: "tab-b",
      baseUrl: undefined,
      profile: undefined,
    });
  });

  it("deduplicates tabs and ignores expected close errors", async () => {
    trackSessionBrowserTab({
      sessionKey: "agent:main:main",
      targetId: "tab-a",
    });
    trackSessionBrowserTab({
      sessionKey: "main",
      targetId: "tab-a",
    });
    trackSessionBrowserTab({
      sessionKey: "main",
      targetId: "tab-b",
    });
    const warnings: string[] = [];
    const closeTab = vi
      .fn()
      .mockRejectedValueOnce(new Error("target not found"))
      .mockRejectedValueOnce(new Error("network down"));

    const closed = await closeTrackedBrowserTabsForSessions({
      sessionKeys: ["agent:main:main", "main"],
      closeTab,
      onWarn: (message) => warnings.push(message),
    });

    expect(closed).toBe(0);
    expect(closeTab).toHaveBeenCalledTimes(2);
    expect(warnings).toEqual([expect.stringContaining("network down")]);
    expect(__countTrackedSessionBrowserTabsForTests()).toBe(0);
  });

  it("still ignores a close refused with a tab not found that names the open tabs", async () => {
    for (const targetId of ["tab-a", "tab-b", "tab-c", "tab-d"]) {
      trackSessionBrowserTab({ sessionKey: "main", targetId });
    }
    const tabs = [{ targetId: "tab-z", url: "https://example.test/" }];
    // Each refusal as the browser client relays it: status, then the message.
    const refusals = [
      describeTabNotFound({ targetId: "tab-a", tabs }),
      describeUnreachableTab({ targetId: "tab-b", url: "https://example.test/b", tabs }),
      describeTabNotFoundUnlisted({ targetId: "tab-c" }),
      describeTabIndexNotFound({ index: 3, tabs }),
    ].map((message) => new Error(`404: ${new BrowserTabNotFoundError(message).message}`));
    const closeTab = vi.fn();
    for (const refusal of refusals) {
      closeTab.mockRejectedValueOnce(refusal);
    }
    const warnings: string[] = [];

    const closed = await closeTrackedBrowserTabsForSessions({
      sessionKeys: ["main"],
      closeTab,
      onWarn: (message) => warnings.push(message),
    });

    expect(closed).toBe(0);
    expect(closeTab).toHaveBeenCalledTimes(4);
    expect(warnings).toEqual([]);
  });

  describe("claiming a target from another chat", () => {
    it("moves ownership, and the duty to close it, to the claiming chat", async () => {
      trackSessionBrowserTab({
        sessionKey: "agent:main:chat-a",
        targetId: "tab-1",
        profile: "player-one",
        origin: "opened",
      });

      const { previousOwner } = claimTrackedTargetForSession({
        sessionKey: "agent:main:chat-b",
        targetId: "tab-1",
        profile: "player-one",
      });
      expect(previousOwner).toBe("agent:main:chat-a");

      expect(
        findOtherSessionOwningTarget({
          targetId: "tab-1",
          sessionKey: "agent:main:chat-b",
          profile: "player-one",
        }),
      ).toBeUndefined();
      expect(
        findOtherSessionOwningTarget({
          targetId: "tab-1",
          sessionKey: "agent:main:chat-a",
          profile: "player-one",
        }),
      ).toBe("agent:main:chat-b");

      // The page was opened by an agent, so somebody still has to close it.
      const closedForA = await closeTrackedBrowserTabsForSessions({
        sessionKeys: ["agent:main:chat-a"],
        closeTab: async () => {},
      });
      expect(closedForA).toBe(0);
      const closedForB = await closeTrackedBrowserTabsForSessions({
        sessionKeys: ["agent:main:chat-b"],
        closeTab: async () => {},
      });
      expect(closedForB).toBe(1);
    });

    it("does not make a chat responsible for a page nobody opened", async () => {
      const { previousOwner } = claimTrackedTargetForSession({
        sessionKey: "agent:main:chat-b",
        targetId: "tab-human",
        profile: "player-one",
      });
      expect(previousOwner).toBeUndefined();

      const closed = await closeTrackedBrowserTabsForSessions({
        sessionKeys: ["agent:main:chat-b"],
        closeTab: async () => {},
      });
      expect(closed).toBe(0);
    });

    it("reports no previous owner when a chat claims a tab it already holds", () => {
      trackSessionBrowserTab({
        sessionKey: "agent:main:chat-a",
        targetId: "tab-1",
        profile: "player-one",
        origin: "opened",
      });
      const { previousOwner } = claimTrackedTargetForSession({
        sessionKey: "agent:main:chat-a",
        targetId: "tab-1",
        profile: "player-one",
      });
      expect(previousOwner).toBeUndefined();
      expect(__countTrackedSessionBrowserTabsForTests("agent:main:chat-a")).toBe(1);
    });
  });

  it("names the chat that lost the tab, not one of its sub-agents", async () => {
    // The chat opened the page and its helper worked in it, so both hold entries.
    trackSessionBrowserTab({
      sessionKey: "agent:main:chat-a",
      targetId: "tab-1",
      profile: "player-one",
      origin: "opened",
    });
    trackSessionBrowserTab({
      sessionKey: "agent:main:chat-a:subagent:99999999-9999-9999-9999-999999999999",
      targetId: "tab-1",
      profile: "player-one",
      origin: "adopted",
    });

    const { previousOwner } = claimTrackedTargetForSession({
      sessionKey: "agent:main:chat-b",
      targetId: "tab-1",
      profile: "player-one",
    });

    expect(previousOwner).toBe("agent:main:chat-a");
    expect(
      findOtherSessionOwningTarget({
        targetId: "tab-1",
        sessionKey: "agent:main:chat-a",
        profile: "player-one",
      }),
    ).toBe("agent:main:chat-b");
  });

  it("says nothing was taken when a chat claims a tab its own sub-agent holds", () => {
    trackSessionBrowserTab({
      sessionKey: "agent:main:chat-a:subagent:99999999-9999-9999-9999-999999999999",
      targetId: "tab-1",
      profile: "player-one",
      origin: "opened",
    });

    const { previousOwner } = claimTrackedTargetForSession({
      sessionKey: "agent:main:chat-a",
      targetId: "tab-1",
      profile: "player-one",
    });
    expect(previousOwner).toBeUndefined();
  });
});
