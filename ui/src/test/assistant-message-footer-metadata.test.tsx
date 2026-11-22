/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AssistantMessageFooterMetadata } from "@/components/assistant-ui/thread/AssistantMessageFooterMetadata";

beforeEach(() => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

describe("AssistantMessageFooterMetadata", () => {
  const usage = {
    input: 1_000,
    output: 600,
    cacheRead: 9_000,
    cacheWrite: 400,
  };
  const usageAccounting = {
    version: 1 as const,
    epoch: 0,
    sinceCompaction: {
      input: 2_000,
      output: 1_200,
      cacheRead: 18_000,
      cacheWrite: 800,
    },
  };

  it("shows compact model and this reply's separate input and output usage", () => {
    render(
      <AssistantMessageFooterMetadata
        provider="anthropic"
        model="claude-opus-4-8"
        usage={usage}
        usageAccounting={usageAccounting}
      />,
    );

    expect(screen.getByText("opus 4.8")).toBeInTheDocument();
    expect(screen.getByText("1.4k in")).toBeInTheDocument();
    expect(screen.getByText("600 out")).toBeInTheDocument();
    expect(screen.getByText("87% cached")).toBeInTheDocument();
    expect(screen.queryByText("11.0k tokens")).not.toBeInTheDocument();
    expect(screen.queryByText("22.0k tokens")).not.toBeInTheDocument();
  });

  it("opens full provider and model identity from the model text", async () => {
    render(
      <AssistantMessageFooterMetadata
        provider="anthropic"
        model="claude-opus-4-8"
        usage={usage}
        usageAccounting={usageAccounting}
      />,
    );

    fireEvent.focus(screen.getByLabelText(/model details: claude opus 4\.8/i));

    const tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByRole("heading", { name: "Model details" })).toBeInTheDocument();
    expect(within(tooltip).getByText("Claude (anthropic)")).toBeInTheDocument();
    expect(within(tooltip).getAllByText("Claude Opus 4.8")).toHaveLength(2);
    expect(within(tooltip).getByText("anthropic/claude-opus-4-8")).toBeInTheDocument();
  });

  it("opens the provider-reported usage breakdown from the token text", async () => {
    render(
      <AssistantMessageFooterMetadata
        provider="anthropic"
        model="claude-opus-4-8"
        usage={usage}
        usageAccounting={usageAccounting}
      />,
    );

    fireEvent.focus(
      screen.getByLabelText(
        /token usage: 1,400 tokens input and 600 tokens output this reply, 87% cached/i,
      ),
    );

    const tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByText("Token usage")).toBeInTheDocument();
    const turnSection = within(tooltip).getByRole("region", { name: "This reply" });
    const cumulativeSection = within(tooltip).getByRole("region", {
      name: "Since last compaction",
    });
    expect(within(turnSection).getByRole("heading", { name: "This reply" })).toBeInTheDocument();
    expect(
      within(cumulativeSection).getByRole("heading", { name: "Since last compaction" }),
    ).toBeInTheDocument();
    expect(
      within(turnSection).getAllByText(/tokens$/).slice(0, 2).map((node) => node.textContent),
    ).toEqual(["1,400 tokens", "600 tokens"]);
    expect(
      within(cumulativeSection).getAllByText(/tokens$/).slice(0, 2).map((node) => node.textContent),
    ).toEqual(["2,800 tokens", "1,200 tokens"]);
    for (const value of [
      "1,400 tokens",
      "600 tokens",
      "1,000 tokens",
      "400 tokens",
      "9,000 tokens",
      "2,800 tokens",
      "1,200 tokens",
      "2,000 tokens",
      "800 tokens",
      "18,000 tokens",
    ]) {
      expect(within(tooltip).getByText(value)).toBeInTheDocument();
    }
    expect(
      within(tooltip).getByText(/input is direct input plus cache writes/i),
    ).toBeInTheDocument();
  });

  it("keeps both routing provider and upstream model in the full ID", async () => {
    render(
      <AssistantMessageFooterMetadata
        provider="openrouter"
        model="anthropic/claude-opus-4.8"
      />,
    );

    fireEvent.focus(screen.getByLabelText(/model details: claude opus 4\.8/i));

    const tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByText("OpenRouter (openrouter)")).toBeInTheDocument();
    expect(within(tooltip).getByText("openrouter/anthropic/claude-opus-4.8")).toBeInTheDocument();
  });

  it("distinguishes a cache write from a cache hit", () => {
    render(
      <AssistantMessageFooterMetadata
        model="gpt-5.4"
        provider="openai"
        usage={{ input: 500, output: 100, cacheWrite: 2_000 }}
        usageAccounting={{
          version: 1,
          epoch: 0,
          sinceCompaction: { input: 1_000, output: 200, cacheRead: 0, cacheWrite: 4_000 },
        }}
      />,
    );

    expect(screen.getByText("2.5k in")).toBeInTheDocument();
    expect(screen.getByText("100 out")).toBeInTheDocument();
    expect(screen.queryByText(/cache write$/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/cached$/i)).not.toBeInTheDocument();
  });

  it("names the call count and the last prompt when a reply folded several model calls", async () => {
    render(
      <AssistantMessageFooterMetadata
        provider="xai"
        model="grok-4.6"
        usage={{
          input: 112_775,
          output: 301,
          cacheRead: 100_000,
          cacheWrite: 0,
          calls: 5,
          last: { input: 14_749, cacheRead: 33_920, cacheWrite: 0 },
        }}
        usageAccounting={{
          version: 1,
          epoch: 0,
          sinceCompaction: { input: 112_775, output: 301, cacheRead: 100_000, cacheWrite: 0 },
        }}
      />,
    );

    expect(screen.getByText("112.8k in")).toBeInTheDocument();
    expect(screen.getByText("5 calls")).toBeInTheDocument();

    fireEvent.focus(screen.getByLabelText(/across 5 model calls/i));
    const tooltip = await screen.findByRole("tooltip");
    const turnSection = within(tooltip).getByRole("region", { name: "This reply" });
    expect(within(turnSection).getByText("Model calls")).toBeInTheDocument();
    expect(within(turnSection).getByText("5")).toBeInTheDocument();
    expect(within(turnSection).getByText("Last prompt")).toBeInTheDocument();
    expect(within(turnSection).getByText("48,669 tokens (33,920 tokens cached)")).toBeInTheDocument();
    expect(within(tooltip).getByText(/summed over the reply's 5 model calls/i)).toBeInTheDocument();
  });

  // A coding harness's reply (Claude Code, Codex) shows what its turn's model calls spent, summed from the endpoint's
  // call log, as an Arc reply does; its calls are counted, and no last prompt is made up from a sum.
  it("names a harness reply's calls and offers no last prompt when the row has none", async () => {
    render(
      <AssistantMessageFooterMetadata
        provider="anthropic"
        model="claude-opus-5-5"
        usage={{ input: 6_000, output: 900, cacheRead: 40_000, cacheWrite: 0, calls: 4 }}
        usageAccounting={{
          version: 1,
          epoch: 0,
          sinceCompaction: { input: 6_000, output: 900, cacheRead: 40_000, cacheWrite: 0 },
        }}
      />,
    );

    expect(screen.getByText("4 calls")).toBeInTheDocument();
    expect(screen.getByText("87% cached")).toBeInTheDocument();

    fireEvent.focus(screen.getByLabelText(/across 4 model calls/i));
    const tooltip = await screen.findByRole("tooltip");
    const turnSection = within(tooltip).getByRole("region", { name: "This reply" });
    expect(within(turnSection).getByText("Model calls")).toBeInTheDocument();
    expect(within(turnSection).queryByText("Last prompt")).not.toBeInTheDocument();
  });

  it("names the model alone for a reply that spent nothing, though the chat's running total is above zero", () => {
    render(
      <AssistantMessageFooterMetadata
        provider="anthropic"
        model="claude-opus-5-5"
        usage={{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 }}
        usageAccounting={{
          version: 1,
          epoch: 0,
          sinceCompaction: { input: 6_000, output: 900, cacheRead: 40_000, cacheWrite: 0 },
        }}
      />,
    );

    expect(screen.getByText("opus 5.5")).toBeInTheDocument();
    expect(screen.queryByText(/ in$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/ out$/)).not.toBeInTheDocument();
  });

  // Since 6478fd8d8a a tools_load appends to the messages and leaves the cached
  // prompt where it was, so a reply that loaded tools across several calls is
  // mostly cached and its popup must not say the load re-reads the prompt.
  it("does not say a tool load re-reads the prompt uncached", async () => {
    render(
      <AssistantMessageFooterMetadata
        provider="anthropic"
        model="claude-opus-5-5"
        usage={{
          input: 400,
          output: 900,
          cacheRead: 480_000,
          cacheWrite: 2_000,
          calls: 6,
          last: { input: 80, cacheRead: 80_000, cacheWrite: 300 },
        }}
        usageAccounting={{
          version: 1,
          epoch: 0,
          sinceCompaction: { input: 400, output: 900, cacheRead: 480_000, cacheWrite: 2_000 },
        }}
      />,
    );

    fireEvent.focus(screen.getByLabelText(/across 6 model calls/i));
    const tooltip = await screen.findByRole("tooltip");

    expect(within(tooltip).getByText(/summed over the reply's 6 model calls/i)).toBeInTheDocument();
    expect(within(tooltip).queryByText(/tools_load|uncached/i)).not.toBeInTheDocument();
  });

  it("says in the tooltip what the cached share is a share of, only when something was read from the cache", async () => {
    // 9,000 read of 10,400 prompt tokens (1,000 direct + 400 written + 9,000 read) is the footer's 87%.
    render(
      <AssistantMessageFooterMetadata
        provider="anthropic"
        model="claude-opus-4-8"
        usage={usage}
        usageAccounting={usageAccounting}
      />,
    );

    fireEvent.focus(screen.getByLabelText(/token usage/i));
    let tooltip = await screen.findByRole("tooltip");
    const turnSection = within(tooltip).getByRole("region", { name: "This reply" });
    expect(within(turnSection).getByText("Cached")).toBeInTheDocument();
    expect(within(turnSection).getByText("87% of 10,400 prompt tokens")).toBeInTheDocument();
    // The running total has no such figure on the line, so it gets no such line.
    const cumulativeSection = within(tooltip).getByRole("region", { name: "Since last compaction" });
    expect(within(cumulativeSection).queryByText("Cached")).not.toBeInTheDocument();

    cleanup();
    render(
      <AssistantMessageFooterMetadata
        model="gpt-5.4"
        provider="openai"
        usage={{ input: 500, output: 100, cacheWrite: 2_000 }}
        usageAccounting={{
          version: 1,
          epoch: 0,
          sinceCompaction: { input: 1_000, output: 200, cacheRead: 0, cacheWrite: 4_000 },
        }}
      />,
    );

    fireEvent.focus(screen.getByLabelText(/token usage/i));
    tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByRole("region", { name: "This reply" })).toBeInTheDocument();
    expect(within(tooltip).queryByText("Cached")).not.toBeInTheDocument();
    expect(within(tooltip).queryByText(/prompt tokens$/)).not.toBeInTheDocument();
  });

  it("does not show token usage for legacy messages with only raw usage", () => {
    render(
      <AssistantMessageFooterMetadata
        provider="anthropic"
        model="claude-opus-4-8"
        usage={usage}
      />,
    );

    expect(screen.getByText("opus 4.8")).toBeInTheDocument();
    expect(screen.queryByLabelText(/token usage/i)).not.toBeInTheDocument();
  });
});
