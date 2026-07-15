/** @vitest-environment jsdom */

import { fireEvent, render, screen, within } from "@testing-library/react";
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

  it("shows compact model, cumulative tokens, and cumulative cache information", () => {
    render(
      <AssistantMessageFooterMetadata
        provider="anthropic"
        model="claude-opus-4-8"
        usage={usage}
        usageAccounting={usageAccounting}
      />,
    );

    expect(screen.getByText("opus 4.8")).toBeInTheDocument();
    expect(screen.getByText("22.0k tokens")).toBeInTheDocument();
    expect(screen.getByText("87% cached")).toBeInTheDocument();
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
        /token usage: 22,000 tokens since last compaction, 11,000 tokens this prompt, 87% cached/i,
      ),
    );

    const tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByText("Token usage")).toBeInTheDocument();
    expect(within(tooltip).getByRole("heading", { name: "This prompt" })).toBeInTheDocument();
    expect(
      within(tooltip).getByRole("heading", { name: "Since last compaction" }),
    ).toBeInTheDocument();
    for (const value of [
      "10,400 tokens",
      "1,000 tokens",
      "9,000 tokens",
      "400 tokens",
      "600 tokens",
      "11,000 tokens",
      "20,800 tokens",
      "2,000 tokens",
      "18,000 tokens",
      "800 tokens",
      "1,200 tokens",
      "22,000 tokens",
    ]) {
      expect(within(tooltip).getByText(value)).toBeInTheDocument();
    }
    expect(within(tooltip).getByText(/cached tokens are included in input/i)).toBeInTheDocument();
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

    expect(screen.getByText("4.0k cache write")).toBeInTheDocument();
    expect(screen.queryByText(/cached$/i)).not.toBeInTheDocument();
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
