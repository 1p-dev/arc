/** @vitest-environment jsdom */

import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The API call log (#430). Rendered rather than asserted against source: the
 * failures worth guarding are silent ones, where a row still appears but its
 * cost, its excerpt or the reason it failed reads as nothing.
 */

const state = vi.hoisted(() => ({
  events: [] as Array<Record<string, unknown>>,
  total: 0,
  loading: false,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({
    request: vi.fn(async (method: string) => {
      if (method === "apikeys.list") {
        return { ok: true, payload: { keys: [{ id: "ak_1", name: "Partner app" }] } };
      }
      return { ok: true, payload: {} };
    }),
    on: () => () => undefined,
  }),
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

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: () => undefined,
}));

vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: () => null,
}));

import ApiKeyCalls from "@/pages/ApiKeyCalls";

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

function renderPage() {
  return render(
    <MemoryRouter>
      <ApiKeyCalls />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.events = [];
  state.total = 0;
  state.loading = false;
});

describe("Admin > API call log", () => {
  it("shows what a call sent, what it cost and how long it took", async () => {
    state.events = [event()];
    state.total = 1;

    renderPage();

    const row = (await screen.findByText("summarise this invoice")).closest("tr");
    expect(row).not.toBeNull();
    const cells = within(row as HTMLElement);
    expect(cells.getByText("openai/gpt-5")).toBeTruthy();
    expect(cells.getByText("Completed")).toBeTruthy();
    expect(cells.getByText("1.4s")).toBeTruthy();
    // The key is named, not shown as a raw id an operator has to decode.
    expect(cells.getByText("Partner app")).toBeTruthy();
  });

  it("marks a failed call instead of showing it as a free completed one", async () => {
    state.events = [
      event({ id: 2, outcome: "error", costUsd: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
    ];
    state.total = 1;

    renderPage();

    const row = (await screen.findByText("Failed")).closest("tr");
    expect(row).not.toBeNull();
    // A failure billed nothing: the cost and token cells read as absent, not zero.
    expect(within(row as HTMLElement).getAllByText("—").length).toBeGreaterThanOrEqual(2);
  });

  it("separates the streamed marker from the model id in text, not just visually", async () => {
    state.events = [event({ id: 7, streaming: true })];
    state.total = 1;

    renderPage();

    const row = (await screen.findByText("summarise this invoice")).closest("tr") as HTMLElement;
    // Margin separates these on screen but not in the accessibility tree or a
    // copied selection, where they would read as "openai/gpt-5streamed".
    expect(row.textContent).toContain("openai/gpt-5 streamed");
  });

  it("marks an aborted call as aborted", async () => {
    state.events = [event({ id: 3, outcome: "aborted", costUsd: 0, totalTokens: 0 })];
    state.total = 1;

    renderPage();

    expect(await screen.findByText("Aborted")).toBeTruthy();
  });

  it("still records the prompt size when a key stores no excerpt", async () => {
    state.events = [event({ id: 4, preview: null })];
    state.total = 1;

    renderPage();

    // The size survives the excerpt being off, so the row is still informative.
    expect(await screen.findByText(/512 chars/)).toBeTruthy();
    expect(screen.getByText(/2 messages/)).toBeTruthy();
  });

  it("says how many more calls there are rather than pretending the page is all of them", async () => {
    state.events = [event()];
    state.total = 240;

    renderPage();

    expect(await screen.findByText(/Showing 1 of 240 calls/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Show more \(239 left\)/ })).toBeTruthy();
  });

  it("explains an empty log differently when filters are the reason", async () => {
    renderPage();

    expect(await screen.findByText("No calls recorded")).toBeTruthy();
    expect(
      screen.getByText(/Calls appear here as soon as an external app uses one of the LLM endpoints/),
    ).toBeTruthy();
  });
});
