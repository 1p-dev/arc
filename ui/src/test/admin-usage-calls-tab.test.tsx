/** @vitest-environment jsdom */

import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Admin > Usage > API calls. Rendered rather than asserted against source: the
 * failures worth guarding are silent ones, where a row still appears but its
 * cost, its excerpt or the reason it failed reads as nothing.
 */

const state = vi.hoisted(() => ({
  events: [] as Array<Record<string, unknown>>,
  total: 0,
  loading: false,
}));

// ONE object for the life of the module, because the real `useGateway` returns the
// context value and never a fresh one. A double that rebuilds itself per render changes
// what the page does: `UsageCallsTab` lists `gw` in the deps of the effect that fetches
// the key names, and that effect ends in `setKeys(<a new array>)`, which always renders.
// A new `gw` every render therefore re-ran the effect after every commit and each run
// scheduled the next, so the page refetched for as long as it stayed mounted. Nothing
// here ever failed on it; it burned the box instead, which is how a file joins the
// load-sensitive set. The call-count pin in the first test is what holds this shut.
const gatewayDouble = {
  request: vi.fn(async (method: string) => {
    if (method === "apikeys.list") {
      return { ok: true, payload: { keys: [{ id: "ak_1", name: "Partner app" }] } };
    }
    return { ok: true, payload: {} };
  }),
  on: () => () => undefined,
};

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gatewayDouble,
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/gateway/jobsApi", () => ({
  useUsageLog: () => ({
    events: state.events,
    total: state.total,
    loading: state.loading,
    loadingMore: false,
    error: null,
    hasMore: state.events.length < state.total,
    loadMore: vi.fn(),
    refetch: vi.fn(),
  }),
}));

import UsageCallsTab from "@/pages/usage/UsageCallsTab";

function event(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    ts: Date.now() - 120_000,
    source: "proxy-call",
    subjectId: "ak_1",
    sessionKey: null,
    model: "openai/gpt-5",
    inputTokens: 1200,
    outputTokens: 300,
    totalTokens: 1500,
    costUsd: 0.004,
    durationMs: 1400,
    outcome: "ok",
    streaming: false,
    promptChars: 512,
    promptMsgs: 2,
    promptSha: "abcdef0123456789",
    preview: "summarise this invoice",
    ...overrides,
  };
}

function renderTab() {
  return render(
    <MemoryRouter initialEntries={["/admin/usage/calls"]}>
      <UsageCallsTab />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  gatewayDouble.request.mockClear();
  state.events = [];
  state.total = 0;
  state.loading = false;
});

describe("Admin > Usage > API calls", () => {
  it("shows what a call sent, what it cost and how long it took", async () => {
    state.events = [event()];
    state.total = 1;

    renderTab();

    const row = (await screen.findByText("summarise this invoice")).parentElement
      ?.parentElement as HTMLElement;
    const text = row.textContent ?? "";
    expect(text).toContain("openai/gpt-5");
    expect(text).toContain("1.4s");
    // The key is named, not left as a raw id the reader has to decode.
    expect(text).toContain("Partner app");
    // Two lines and no more: the excerpt, then who and how much.
    expect(within(row).queryByText("Completed")).toBeNull();

    // The key names are fetched once for the page, not once per render. Against the
    // per-render double this read in the hundreds and climbed for as long as the test
    // ran.
    expect(gatewayDouble.request.mock.calls.map(([method]) => method)).toEqual([
      "apikeys.list",
    ]);
  });

  it("marks a failed call instead of showing it as a free completed one", async () => {
    state.events = [
      event({
        id: 2,
        outcome: "error",
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      }),
    ];
    state.total = 1;

    renderTab();

    const failed = await screen.findByText("Failed");
    expect(failed).toBeTruthy();
    // A failure billed nothing: its cost reads as absent, never as a real 0.00.
    expect(screen.getByText("—")).toBeTruthy();
    expect(screen.queryByText(/tokens/)).toBeNull();
  });

  it("marks an aborted call as aborted", async () => {
    state.events = [event({ id: 3, outcome: "aborted", costUsd: 0, totalTokens: 0 })];
    state.total = 1;

    renderTab();

    expect(await screen.findByText("Aborted")).toBeTruthy();
  });

  it("still records the prompt size when a key stores no excerpt", async () => {
    state.events = [event({ id: 4, preview: null })];
    state.total = 1;

    renderTab();

    expect(await screen.findByText(/512 chars/)).toBeTruthy();
    // The excerpt is absent but the row still says so rather than looking broken.
    expect(screen.getByText("No excerpt stored")).toBeTruthy();
  });

  it("separates the streamed marker from the model id in text, not just visually", async () => {
    state.events = [event({ id: 5, streaming: true })];
    state.total = 1;

    renderTab();

    const row = (await screen.findByText("summarise this invoice")).parentElement
      ?.parentElement as HTMLElement;
    // Margin separates these on screen but not in the accessibility tree or a
    // copied selection, where they would read as "openai/gpt-5streamed".
    expect(row.textContent).toContain("openai/gpt-5 streamed");
  });

  it("says how many more calls there are rather than implying the page is all of them", async () => {
    state.events = [event()];
    state.total = 240;

    renderTab();

    expect(await screen.findByText(/Showing 1 of 240 calls/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Show more \(239 left\)/ })).toBeTruthy();
  });

  it("explains an empty list differently when nothing has called yet", async () => {
    renderTab();

    expect(await screen.findByText("No calls recorded")).toBeTruthy();
    expect(
      screen.getByText(/Calls appear here as soon as an external app uses one of the LLM endpoints/),
    ).toBeTruthy();
  });
});
