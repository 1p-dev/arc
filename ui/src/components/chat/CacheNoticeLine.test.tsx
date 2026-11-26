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
    lastCheck: null as { at: number; outcome: "compacted" | "skipped" } | null,
  },
  reports: [] as Array<{ startedBy?: string; createdAt?: string }>,
}));

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (pick: (s: { thread: { isRunning: boolean }; composer: { text: string } }) => unknown) =>
    pick({ thread: { isRunning: state.running }, composer: { text: state.text } }),
}));
// One client for the page's life, as the app's is: a new one each render would read again and again.
const gateway = vi.hoisted(() => ({}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => {} }));
vi.mock("@/components/chat-settings/compaction/compaction-read", () => ({
  readCompaction: async () => ({ idle: { ...state.idle } }),
}));
vi.mock("@/components/chat-settings/compaction/compaction-history", () => ({
  loadPastCompactions: async () => state.reports,
}));
vi.mock("@/components/chat-settings/useChatSettingsRoute", () => ({
  useChatSettingsRoute: () => ({
    available: true,
    linkTo: (address: string) => ({ pathname: "/chat/agent/main/abc", search: `?settings=${address}` }),
    linkState: {},
  }),
}));

import { CacheNoticeLine, QUIET_WORDS, TIDIED_WORDS } from "./CacheNoticeLine";

const MIN = 60_000;
const START = 1_795_000_000_000;

/** Renders the line and waits for its reads: a line when one is expected, else every read settled. */
async function show(sessionKey = "agent:main:abc", expectLine = true) {
  const view = render(
    <MemoryRouter>
      <CacheNoticeLine sessionKey={sessionKey} />
    </MemoryRouter>,
  );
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
  state.idle = { cacheLifetime: { kind: "ms", ms: 60 * MIN }, lastRequestStartedAt: START, lastRequestPromptTokens: 250_000, lastCheck: null };
  state.reports = [];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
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
  it("says nothing about the cache for a chat under 200k tokens, but still says it was tidied", async () => {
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
    expect(line()?.getAttribute("data-cache-notice")).toBe("tidied");
  });

  it("at zero says the chat has gone quiet, in Frank's words, with a New chat link for the chat's agent", async () => {
    vi.setSystemTime(START + 59 * MIN);
    await show("agent:arc-coder:abc");
    expect(line()?.getAttribute("data-cache-notice")).toBe("quiet");
    expect(line()?.textContent).toContain(QUIET_WORDS);
    expect(screen.getByRole("link", { name: "New chat" }).getAttribute("href")).toBe("/chat/arc-coder");
  });

  it("says the chat was tidied up after the idle timer compacted it, also from the past compactions after a restart", async () => {
    vi.setSystemTime(START + 70 * MIN);
    state.idle.lastCheck = { at: START + 54 * MIN, outcome: "compacted" };
    await show();
    expect(line()?.textContent).toContain(TIDIED_WORDS);
    cleanup();
    state.idle.lastCheck = null;
    state.reports = [{ startedBy: "idle", createdAt: new Date(START + 54 * MIN).toISOString() }];
    await show();
    expect(line()?.getAttribute("data-cache-notice")).toBe("tidied");
  });

  it("goes while the person types and while a reply runs, and comes back when the box is empty", async () => {
    vi.setSystemTime(START + 59 * MIN);
    state.text = "hello";
    const view = await show("agent:main:abc", false);
    expect(line()).toBeNull();
    state.text = "";
    view.rerender(
      <MemoryRouter>
        <CacheNoticeLine sessionKey="agent:main:abc" />
      </MemoryRouter>,
    );
    expect(line()?.getAttribute("data-cache-notice")).toBe("quiet");
    state.running = true;
    view.rerender(
      <MemoryRouter>
        <CacheNoticeLine sessionKey="agent:main:abc" />
      </MemoryRouter>,
    );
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
