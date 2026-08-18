import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.resetModules();
});

import "./server-context.chrome-test-harness.js";
import { withAgentBrowserExecution } from "./agent-activity.js";
import * as pwAiModule from "./pw-ai-module.js";
import { createRemoteRouteHarness, originalFetch } from "./server-context.remote-tab-ops.harness.js";
import {
  __resetTrackedSessionBrowserTabsForTests,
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

    await expect(
      withAgentBrowserExecution(CHAT_A, () => remote.ensureTabAvailable("TAB_B")),
    ).rejects.toThrow(/belongs to another chat/i);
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

    // A tab opened by a person (or before a gateway restart) has no owner, so a
    // chat may still address it; the first chat to use it claims it.
    const a = await withAgentBrowserExecution(CHAT_A, () =>
      remote.ensureTabAvailable("TAB_HUMAN"),
    );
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

  it("keeps the profile-wide sticky tab for callers with no chat behind them", async () => {
    mockPlaywrightPages([page("TAB_A", "https://a.example"), page("TAB_B", "https://b.example")]);
    const { remote } = createRemoteRouteHarness();

    const first = await remote.ensureTabAvailable("TAB_B");
    expect(first.targetId).toBe("TAB_B");
    const second = await remote.ensureTabAvailable();
    expect(second.targetId).toBe("TAB_B");
  });
});
