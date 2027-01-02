/** @vitest-environment jsdom */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  running: false,
  text: "",
  idle: {
    cacheLifetime: { kind: "ms", ms: 3_600_000 } as { kind: "ms"; ms: number } | { kind: "unknown" } | { kind: "none" },
    lastRequestStartedAt: 0 as number | null,
    lastRequestPromptTokens: 250_000 as number | null,
    applies: false,
    nextCheckAt: null as number | null,
    lastCheck: null as { at: number; outcome: "compacted" | "skipped" } | null,
  },
  reports: [] as Array<{ startedBy?: string; createdAt?: string }>,
  surface: "webchat",
  /** How often each was read, by the chat asked for. */
  settingsReads: 0,
  listReads: [] as string[],
  listFails: false,
  events: new Set<(event: unknown) => void>(),
  statuses: new Set<(status: string) => void>(),
}));

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (pick: (s: { thread: { isRunning: boolean }; composer: { text: string } }) => unknown) =>
    pick({ thread: { isRunning: state.running }, composer: { text: state.text } }),
}));
// One client for the page's life, as the app's is: a new one each render would read again and again.
const gateway = vi.hoisted(() => ({
  onStatus: (handler: (status: string) => void) => {
    state.statuses.add(handler);
    return () => state.statuses.delete(handler);
  },
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway, useFeatures: () => null }));
vi.mock("@/gateway/useOrchestrationEvents", async () => {
  const { useEffect } = await import("react");
  return {
    useOrchestrationEvents: (handler: (event: unknown) => void) =>
      useEffect(() => {
        state.events.add(handler);
        return () => {
          state.events.delete(handler);
        };
      }, [handler]),
  };
});
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({ useChatPresenceSurface: () => state.surface }));
vi.mock("@/components/chat-settings/compaction/compaction-read", () => ({
  readCompaction: async () => {
    state.settingsReads += 1;
    return { idle: { ...state.idle } };
  },
}));
vi.mock("@/components/chat-settings/compaction/compaction-history", () => ({
  loadPastCompactions: async (_gateway: unknown, sessionKey: string) => {
    state.listReads.push(sessionKey);
    if (state.listFails) throw new Error("The compaction history could not be read.");
    return state.reports;
  },
}));
vi.mock("@/components/chat-settings/useChatSettingsRoute", () => ({
  useChatSettingsRoute: () => ({
    available: true,
    linkTo: (address: string) => ({ pathname: "/chat/agent/main/abc", search: `?settings=${address}` }),
    linkState: {},
  }),
}));

import { CompactLayoutContext } from "@/components/assistant-ui/thread/contexts";
import { CacheNoticeLine, QUIET_WORDS, QUIET_WORDS_IN_SIDEBAR, SUMMARISED_WORDS } from "./CacheNoticeLine";

const MIN = 60_000;
const START = 1_795_000_000_000;

/** The line as the thread holds it; the same tree on a rerender, so the line is not mounted again. */
const tree = (sessionKey = "agent:main:abc", squeezed = false) => (
  <MemoryRouter>
    <CompactLayoutContext.Provider value={squeezed}>
      <CacheNoticeLine sessionKey={sessionKey} />
    </CompactLayoutContext.Provider>
  </MemoryRouter>
);

/** Renders the line and waits for its reads: a line when one is expected, else every read settled. */
async function show(sessionKey = "agent:main:abc", expectLine = true, squeezed = false) {
  const view = render(tree(sessionKey, squeezed));
  if (expectLine) await waitFor(() => expect(line()).not.toBeNull());
  else
    await act(async () => {
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    });
  return view;
}
const line = () => document.querySelector("[data-cache-notice]");

beforeEach(() => {
  // Only the clock: the line's reads and React's own scheduling run on real timers.
  vi.useFakeTimers({ toFake: ["Date"] });
  state.running = false;
  state.text = "";
  state.idle = {
    cacheLifetime: { kind: "ms", ms: 60 * MIN },
    lastRequestStartedAt: START,
    lastRequestPromptTokens: 250_000,
    applies: false,
    nextCheckAt: null,
    lastCheck: null,
  };
  state.reports = [];
  state.surface = "webchat";
  state.settingsReads = 0;
  state.listReads = [];
  state.listFails = false;
  state.events.clear();
  state.statuses.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });

// The list of past compactions carries every summary in full: megabytes in a long chat, for one time.
describe("how often the cache line reads the past compactions", () => {
  const KEY = "agent:main:abc";
  const comeBack = async () => {
    window.dispatchEvent(new Event("focus"));
    await settle();
  };

  it("reads them once, however often a reply ends or the person comes back", async () => {
    const view = await show(KEY, false);
    expect(state.listReads).toEqual([KEY]);
    const before = state.settingsReads;
    for (let i = 0; i < 3; i += 1) {
      state.running = true;
      view.rerender(tree());
      state.running = false;
      view.rerender(tree());
      await settle();
      await comeBack();
    }
    // The settings are still read each time, so the countdown stays right.
    expect(state.settingsReads).toBe(before + 6);
    expect(state.listReads).toEqual([KEY]);
  });

  it("reads them once while it waits for the idle check to be armed", async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(START + MIN);
    state.idle.applies = true;
    await show(KEY, false);
    const before = state.settingsReads;
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
    }
    expect(state.settingsReads).toBe(before + 3);
    expect(state.listReads).toEqual([KEY]);
  });

  it("reads them again when a compaction of this chat ends, and not for another chat's", async () => {
    await show(KEY, false);
    const end = async (entityId: string) => {
      for (const handler of [...state.events]) handler({ type: "chat.compaction.end", entityId, payload: {} });
      await settle();
    };
    await end("agent:main:other");
    expect(state.listReads).toEqual([KEY]);
    await end(KEY);
    expect(state.listReads).toEqual([KEY, KEY]);
  });

  it("finds a compaction made while the page was away, once the connection is back", async () => {
    vi.setSystemTime(START + 70 * MIN);
    await show();
    expect(line()?.getAttribute("data-cache-notice")).toBe("quiet");
    // The gateway restarted, so its timer no longer remembers the check, and no event reached the page.
    state.reports = [{ startedBy: "idle", createdAt: new Date(START + 54 * MIN).toISOString() }];
    for (const status of ["reconnecting", "connecting", "connected"]) {
      for (const handler of [...state.statuses]) handler(status);
    }
    await waitFor(() => expect(line()?.getAttribute("data-cache-notice")).toBe("summarised"));
    expect(state.listReads).toEqual([KEY, KEY]);
  });

  it("asks again after a read that failed, and for another chat", async () => {
    state.listFails = true;
    const view = await show(KEY, false);
    expect(state.listReads).toEqual([KEY]);
    state.listFails = false;
    await comeBack();
    expect(state.listReads).toEqual([KEY, KEY]);
    view.rerender(tree("agent:main:other"));
    await settle();
    expect(state.listReads).toEqual([KEY, KEY, "agent:main:other"]);
  });
});

// A-1126-39 (Frank, 26 Nov 2026): a line at the end of the chat, never in the transcript, about the chat's cache.
describe("the end-of-chat cache line", () => {
  it("counts down from 15m on an hour's cache, with Change this opening the idle setting", async () => {
    vi.setSystemTime(START + 54 * MIN);
    await show();
    expect(line()?.getAttribute("data-cache-notice")).toBe("countdown");
    expect(line()?.textContent).toContain("This chat goes quiet in 5m");
    const change = screen.getByRole("link", { name: "Change this" });
    expect(change.getAttribute("href")).toBe("/chat/agent/main/abc?settings=compaction/settings/idle");
  });

  it("shows nothing before the countdown, and nothing at all on a 5-minute cache", async () => {
    vi.setSystemTime(START + 30 * MIN);
    await show("agent:main:abc", false);
    expect(line()).toBeNull();
    cleanup();
    state.idle.cacheLifetime = { kind: "ms", ms: 5 * MIN };
    vi.setSystemTime(START + 30 * MIN);
    await show("agent:main:abc", false);
    expect(line()).toBeNull();
  });

  // Frank, 26 Nov 2026 23:39: "only show the cache warnings when the chat is more than 200k tokens".
  it("says nothing about the cache for a chat under 200k tokens, but still says it was summarised", async () => {
    state.idle.lastRequestPromptTokens = 199_999;
    vi.setSystemTime(START + 54 * MIN);
    await show("agent:main:abc", false);
    expect(line()).toBeNull();
    cleanup();
    vi.setSystemTime(START + 70 * MIN);
    await show("agent:main:abc", false);
    expect(line()).toBeNull();
    cleanup();
    state.idle.lastCheck = { at: START + 54 * MIN, outcome: "compacted" };
    await show();
    expect(line()?.getAttribute("data-cache-notice")).toBe("summarised");
  });

  // A-1127-03 (Frank, 27 Nov 2026 00:38-00:40): where idle summarising is at work, the line says it will summarise.
  it("counts down to the idle check where summarising is at work, and says nothing where it will not run", async () => {
    state.idle.applies = true;
    state.idle.lastRequestPromptTokens = 90_000;
    state.idle.nextCheckAt = START + 54 * MIN;
    vi.setSystemTime(START + 39 * MIN);
    await show();
    expect(line()?.getAttribute("data-cache-notice")).toBe("summarising");
    expect(line()?.textContent).toContain("In 15m, earlier messages will be summarised to keep this chat quick and cheap.");
    expect(screen.getByRole("link", { name: "Change this" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "New chat" })).toBeNull();
    cleanup();
    // Under its threshold the timer arms nothing, and a cold line would be wrong too: nothing.
    state.idle.nextCheckAt = null;
    state.idle.lastRequestPromptTokens = 400_000;
    vi.setSystemTime(START + 70 * MIN);
    await show("agent:main:abc", false);
    expect(document.querySelector("[data-cache-notice-room] p")).toBeNull();
  });

  it("in the Help sidebar shows its lines with no links, and gone quiet without the new chat", async () => {
    state.surface = "site-assist";
    vi.setSystemTime(START + 59 * MIN);
    await show();
    expect(line()?.getAttribute("data-cache-notice")).toBe("quiet");
    expect(line()?.textContent).toBe(QUIET_WORDS_IN_SIDEBAR);
    expect(line()?.querySelectorAll("a")).toHaveLength(0);
    cleanup();
    state.idle.applies = true;
    state.idle.nextCheckAt = START + 54 * MIN;
    vi.setSystemTime(START + 45 * MIN);
    await show();
    expect(line()?.getAttribute("data-cache-notice")).toBe("summarising");
    expect(line()?.querySelectorAll("a")).toHaveLength(0);
  });

  it("at zero says the chat has gone quiet, in Frank's words, with a New chat link for the chat's agent", async () => {
    vi.setSystemTime(START + 59 * MIN);
    await show("agent:arc-coder:abc");
    expect(line()?.getAttribute("data-cache-notice")).toBe("quiet");
    expect(line()?.textContent).toContain(QUIET_WORDS);
    expect(screen.getByRole("link", { name: "New chat" }).getAttribute("href")).toBe("/chat/arc-coder");
  });

  it("says earlier messages were summarised after the idle timer compacted the chat, also from the past compactions after a restart", async () => {
    vi.setSystemTime(START + 70 * MIN);
    state.idle.lastCheck = { at: START + 54 * MIN, outcome: "compacted" };
    await show();
    expect(line()?.textContent).toContain(SUMMARISED_WORDS);
    cleanup();
    state.idle.lastCheck = null;
    state.reports = [{ startedBy: "idle", createdAt: new Date(START + 54 * MIN).toISOString() }];
    await show();
    expect(line()?.getAttribute("data-cache-notice")).toBe("summarised");
  });

  // Frank, 26 Nov 2026 23:47-23:48: a mark that says this is not the chat's text, "in the avatar column", and "on
  // mobile ... something else".
  it("marks the line in the avatar column where the thread has one, and with an accent edge where it has none", async () => {
    vi.setSystemTime(START + 54 * MIN);
    await show();
    const gutter = line()?.querySelector('[data-cache-notice-icon="gutter"]');
    expect(gutter?.className).toContain("-left-11");
    expect(gutter?.className).toContain("md:flex");
    expect(gutter?.querySelector("svg")).not.toBeNull();
    // Below the column's breakpoint the same line wears the edge, which the column's width takes off.
    expect(line()?.className).toContain("border-l-2");
    expect(line()?.className).toContain("md:border-l-0");
    cleanup();
    await show("agent:main:abc", true, true);
    expect(line()?.querySelector('[data-cache-notice-icon="gutter"]')).toBeNull();
    expect(line()?.className).toContain("border-l-2");
    expect(line()?.className).not.toContain("md:border-l-0");
  });

  it("arrives with a fade and a rise, and keeps its room while the person types, its links out of reach", async () => {
    vi.setSystemTime(START + 59 * MIN);
    const view = await show();
    expect(line()?.className).toContain("animate-in");
    expect(line()?.className).toContain("slide-in-from-bottom-2");
    state.text = "hello";
    view.rerender(tree());
    expect(line()).toBeNull();
    const faded = document.querySelector("[data-cache-notice-hidden]");
    expect(faded?.getAttribute("data-cache-notice-hidden")).toBe("quiet");
    expect(faded?.className).toContain("opacity-0");
    expect(faded?.getAttribute("aria-hidden")).toBe("true");
    expect([...(faded?.querySelectorAll("a") ?? [])].map((a) => a.getAttribute("tabindex"))).toEqual(["-1", "-1"]);
  });

  it("goes while the person types and while a reply runs, and comes back when the box is empty", async () => {
    vi.setSystemTime(START + 59 * MIN);
    state.text = "hello";
    const view = await show("agent:main:abc", false);
    expect(line()).toBeNull();
    state.text = "";
    view.rerender(tree());
    expect(line()?.getAttribute("data-cache-notice")).toBe("quiet");
    state.running = true;
    view.rerender(tree());
    expect(line()).toBeNull();
  });

  it("ticks down by the second in the last two minutes", async () => {
    vi.setSystemTime(START + 57 * MIN + 30_000);
    await show();
    expect(line()?.textContent).toContain("goes quiet in 1m30s");
    // A second on the clock, and the line's own wake-up a second later.
    vi.setSystemTime(START + 57 * MIN + 31_000);
    await waitFor(() => expect(line()?.textContent).toContain("goes quiet in 1m29s"), { timeout: 3000 });
  });
});
