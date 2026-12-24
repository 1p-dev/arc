import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.resetModules();
});

vi.mock("../sessions/root-session-key.js", () => ({
  resolveRootSessionKey: (sessionKey?: string | null) => {
    const raw = sessionKey?.trim();
    if (!raw) {
      return undefined;
    }
    return raw.includes(":subagent:") ? raw.split(":subagent:")[0] : raw;
  },
}));

import "./server-context.chrome-test-harness.js";
import { withAgentBrowserExecution } from "./agent-activity.js";
import * as pwAiModule from "./pw-ai-module.js";
import { rememberRecoveryClosedTargets } from "./recovery-closed-tabs.js";
import { createRemoteRouteHarness, originalFetch } from "./server-context.remote-tab-ops.harness.js";
import {
  __resetTrackedSessionBrowserTabsForTests,
  claimTrackedTargetForSession,
  closeTrackedBrowserTabsForSessions,
} from "./session-tab-registry.js";

/**
 * Issue #365: one browser profile is shared by every chat on the instance, so a
 * chat that omitted targetId used to be handed whichever tab another chat had
 * touched last, and could address another chat's tab outright.
 */

type FakePage = { targetId: string; title: string; url: string; type: "page" };

const CHAT_A = "agent:main:chat-a";
const CHAT_B = "agent:main:chat-b";
const CHAT_A_HELPER = "agent:main:chat-a:subagent:11111111-1111-1111-1111-111111111111";

function page(targetId: string, url: string): FakePage {
  return { targetId, title: targetId, url, type: "page" };
}

function mockPlaywrightPages(pages: FakePage[]) {
  let nextCreated = 0;
  const listPagesViaPlaywright = vi.fn(async () => [...pages]);
  const createPageViaPlaywright = vi.fn(async () => {
    nextCreated += 1;
    const created = page(`NEW${nextCreated}`, "about:blank");
    pages.push(created);
    return created;
  });
  vi.spyOn(pwAiModule, "getPwAiModule").mockResolvedValue({
    listPagesViaPlaywright,
    createPageViaPlaywright,
  } as unknown as Awaited<ReturnType<typeof pwAiModule.getPwAiModule>>);
  return { listPagesViaPlaywright, createPageViaPlaywright };
}

beforeEach(() => {
  __resetTrackedSessionBrowserTabsForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  __resetTrackedSessionBrowserTabsForTests();
});

describe("browser tab ownership across chats", () => {
  it("gives a chat its own tab when targetId is omitted, not the tab another chat just used", async () => {
    mockPlaywrightPages([page("TAB_A", "https://a.example"), page("TAB_B", "https://b.example")]);
    const { remote } = createRemoteRouteHarness();

    const a = await withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable("TAB_A"));
    expect(a.targetId).toBe("TAB_A");

    // Chat B works in its own tab, which used to become the profile-wide default.
    const b = await withAgentBrowserExecution(CHAT_B, () => remote.ensureTabAvailable("TAB_B"));
    expect(b.targetId).toBe("TAB_B");

    const aAgain = await withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable());
    expect(aAgain.targetId).toBe("TAB_A");
  });

  it("refuses a targetId that belongs to another chat", async () => {
    mockPlaywrightPages([page("TAB_A", "https://a.example"), page("TAB_B", "https://b.example")]);
    const { remote } = createRemoteRouteHarness();

    await withAgentBrowserExecution(CHAT_B, () => remote.ensureTabAvailable("TAB_B"));

    await expect(withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable("TAB_B"))).rejects.toThrow(
      /belongs to another chat/i,
    );
  });

  it("opens a fresh tab when every existing tab belongs to another chat", async () => {
    const { createPageViaPlaywright } = mockPlaywrightPages([page("TAB_B", "https://b.example")]);
    const { remote } = createRemoteRouteHarness();

    await withAgentBrowserExecution(CHAT_B, () => remote.ensureTabAvailable("TAB_B"));

    const a = await withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable());
    expect(a.targetId).not.toBe("TAB_B");
    expect(createPageViaPlaywright).toHaveBeenCalled();
  });

  it("leaves tabs nobody owns usable by any chat", async () => {
    mockPlaywrightPages([page("TAB_HUMAN", "https://human.example")]);
    const { remote } = createRemoteRouteHarness();

    // A tab opened by a person (or before a runtime restart) has no owner, so a
    // chat may still address it; the first chat to use it claims it.
    const a = await withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable("TAB_HUMAN"));
    expect(a.targetId).toBe("TAB_HUMAN");
  });

  it("closes only the tabs a chat opened when its session ends", async () => {
    mockPlaywrightPages([page("TAB_HUMAN", "https://human.example")]);
    const { remote } = createRemoteRouteHarness();

    // Chat A reads a tab a person left open, then gets one of its own.
    await withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable("TAB_HUMAN"));
    const own = await withAgentBrowserExecution(CHAT_B, () => remote.ensureTabAvailable());
    expect(own.targetId).not.toBe("TAB_HUMAN");

    const closed: string[] = [];
    await closeTrackedBrowserTabsForSessions({
      sessionKeys: [CHAT_A, CHAT_B],
      closeTab: async (tab) => {
        closed.push(tab.targetId);
      },
    });

    expect(closed).not.toContain("TAB_HUMAN");
    expect(closed).toContain(own.targetId);
  });

  it("lets a sub-agent work in the tab its own chat opened", async () => {
    mockPlaywrightPages([page("TAB_A", "https://a.example"), page("TAB_B", "https://b.example")]);
    const { remote } = createRemoteRouteHarness();

    await withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable("TAB_A"));

    const helper = await withAgentBrowserExecution(CHAT_A_HELPER, () => remote.ensureTabAvailable("TAB_A"));
    expect(helper.targetId).toBe("TAB_A");
  });

  it("still refuses a sub-agent reaching into a different chat's tab", async () => {
    mockPlaywrightPages([page("TAB_A", "https://a.example"), page("TAB_B", "https://b.example")]);
    const { remote } = createRemoteRouteHarness();

    await withAgentBrowserExecution(CHAT_B, () => remote.ensureTabAvailable("TAB_B"));

    await expect(withAgentBrowserExecution(CHAT_A_HELPER, () => remote.ensureTabAvailable("TAB_B"))).rejects.toThrow(
      /belongs to another chat/i,
    );
  });

  it("falls back to its own chat's tab before opening a new one", async () => {
    const { createPageViaPlaywright } = mockPlaywrightPages([
      page("TAB_A", "https://a.example"),
      page("TAB_B", "https://b.example"),
    ]);
    const { remote } = createRemoteRouteHarness();

    await withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable("TAB_A"));
    await withAgentBrowserExecution(CHAT_B, () => remote.ensureTabAvailable("TAB_B"));

    const helper = await withAgentBrowserExecution(CHAT_A_HELPER, () => remote.ensureTabAvailable());
    expect(helper.targetId).toBe("TAB_A");
    expect(createPageViaPlaywright).not.toHaveBeenCalled();
  });

  it("leaves its chat's page open when a sub-agent finishes", async () => {
    mockPlaywrightPages([page("TAB_A", "https://a.example")]);
    const { remote } = createRemoteRouteHarness();

    await withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable("TAB_A"));
    const helperTab = await withAgentBrowserExecution(CHAT_A_HELPER, () => remote.ensureTabAvailable());
    expect(helperTab.targetId).toBe("TAB_A");

    const closed: string[] = [];
    await closeTrackedBrowserTabsForSessions({
      sessionKeys: [CHAT_A_HELPER],
      closeTab: async (tab) => {
        closed.push(tab.targetId);
      },
    });
    // The helper borrowed its chat's tab, so ending the helper closes nothing.
    expect(closed).toEqual([]);
  });

  it("keeps the profile-wide sticky tab for callers with no chat behind them", async () => {
    mockPlaywrightPages([page("TAB_A", "https://a.example"), page("TAB_B", "https://b.example")]);
    const { remote } = createRemoteRouteHarness();

    const first = await remote.ensureTabAvailable("TAB_B");
    expect(first.targetId).toBe("TAB_B");
    const second = await remote.ensureTabAvailable();
    expect(second.targetId).toBe("TAB_B");
  });

  // Everything above is the state BEFORE a claim. A claim announces a takeover,
  // so the announcement has to be worth something afterwards.
  describe("after a claim", () => {
    it("refuses the chat that lost the tab", async () => {
      mockPlaywrightPages([page("TAB_A", "https://a.example"), page("TAB_B", "https://b.example")]);
      const { remote } = createRemoteRouteHarness();

      await withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable("TAB_A"));
      claimTrackedTargetForSession({ sessionKey: CHAT_B, targetId: "TAB_A", profile: "remote" });

      await expect(withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable("TAB_A"))).rejects.toThrow(
        /belongs to another chat/i,
      );
      const b = await withAgentBrowserExecution(CHAT_B, () => remote.ensureTabAvailable("TAB_A"));
      expect(b.targetId).toBe("TAB_A");
    });

    it("refuses the losing chat's sub-agents too", async () => {
      mockPlaywrightPages([page("TAB_A", "https://a.example"), page("TAB_B", "https://b.example")]);
      const { remote } = createRemoteRouteHarness();

      await withAgentBrowserExecution(CHAT_A_HELPER, () => remote.ensureTabAvailable("TAB_A"));
      claimTrackedTargetForSession({ sessionKey: CHAT_B, targetId: "TAB_A", profile: "remote" });

      await expect(withAgentBrowserExecution(CHAT_A_HELPER, () => remote.ensureTabAvailable("TAB_A"))).rejects.toThrow(
        /belongs to another chat/i,
      );
    });

    it("changes nothing when the claim came from the tab's own chat", async () => {
      mockPlaywrightPages([page("TAB_A", "https://a.example")]);
      const { remote } = createRemoteRouteHarness();

      // A helper is working in a page, and its own chat claims that page. Nothing
      // was taken from anyone, so the helper carries on.
      await withAgentBrowserExecution(CHAT_A_HELPER, () => remote.ensureTabAvailable("TAB_A"));
      claimTrackedTargetForSession({ sessionKey: CHAT_A, targetId: "TAB_A", profile: "remote" });

      const helper = await withAgentBrowserExecution(CHAT_A_HELPER, () => remote.ensureTabAvailable("TAB_A"));
      expect(helper.targetId).toBe("TAB_A");
    });
  });

  describe("after a recovery closed a chat's tab", () => {
    async function chatBLosesItsTab(id: string, toldSessionKey?: string) {
      const pages = [page("TAB_A", "https://a.example"), page(id, "https://b.example")];
      mockPlaywrightPages(pages);
      const { remote } = createRemoteRouteHarness();
      await withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable("TAB_A"));
      await withAgentBrowserExecution(CHAT_B, () => remote.ensureTabAvailable(id));
      pages.splice(1, 1);
      rememberRecoveryClosedTargets(remote.profile.cdpUrl, [
        { targetId: id, url: "", ...(toldSessionKey ? { toldSessionKey } : {}) },
      ]);
      return remote;
    }

    it("says so when the chat names that tab", async () => {
      const remote = await chatBLosesItsTab("CLOSED_1");
      await expect(withAgentBrowserExecution(CHAT_B, () => remote.ensureTabAvailable("CLOSED_1"))).rejects.toThrow(
        /page CLOSED_1 stopped answering and was closed by the browser's recovery/,
      );
    });

    it("says so once when the chat names no tab, then lets it carry on in a tab of its own", async () => {
      const remote = await chatBLosesItsTab("CLOSED_2");
      const next = () => withAgentBrowserExecution(CHAT_B, () => remote.ensureTabAvailable());
      await expect(next()).rejects.toThrow(/page CLOSED_2 stopped answering/);
      expect((await next()).targetId).toBe("NEW1");
    });

    it("does not tell the chat whose own call hung a second time", async () => {
      const remote = await chatBLosesItsTab("CLOSED_3", CHAT_B);
      const tab = await withAgentBrowserExecution(CHAT_B, () => remote.ensureTabAvailable());
      expect(tab.targetId).toBe("NEW1");
    });

    it("leaves other chats' tabs as they were", async () => {
      const remote = await chatBLosesItsTab("CLOSED_4");
      const a = await withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable());
      expect(a.targetId).toBe("TAB_A");
    });
  });
});
