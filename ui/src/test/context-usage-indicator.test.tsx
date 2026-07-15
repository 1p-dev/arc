import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, vi } from "vitest";

import { ContextUsageIndicator } from "@/components/chat/ContextUsageIndicator";

const state = vi.hoisted(() => ({
  contextUsage: {
    contextWindow: 128_000,
    effective: 64_000,
    model: "Claude Opus 4.1",
  } as { contextWindow: number; effective: number; model: string } | null,
}));

vi.mock("@/monitors/hooks", () => ({
  splitModelRef: () => [undefined, undefined],
  useSessionContextUsage: () => state.contextUsage,
  useSingleModel: () => undefined,
}));

vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => null,
}));

beforeEach(() => {
  state.contextUsage = {
    contextWindow: 128_000,
    effective: 64_000,
    model: "Claude Opus 4.1",
  };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

describe("ContextUsageIndicator", () => {
  it("structures context details and explains that compaction requires confirmation", async () => {
    const onCompactRequest = vi.fn();

    render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:test-thread"
        onCompactRequest={onCompactRequest}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: /click to open compaction confirmation; nothing changes until you confirm/i,
    });
    fireEvent.focus(trigger);

    const tooltip = await screen.findByRole("tooltip");
    const title = within(tooltip).getByText("Context usage");
    const titleRow = title.parentElement?.parentElement;
    expect(titleRow?.querySelector("svg")).not.toBeNull();
    const usageHeading = within(tooltip).getByRole("heading", { name: "Usage" });
    expect(titleRow?.nextElementSibling).toContainElement(usageHeading);
    expect(within(tooltip).getByText("64k / 128k (50%)")).toBeInTheDocument();
    expect(within(tooltip).getByText("Claude Opus 4.1")).toBeInTheDocument();
    expect(within(tooltip).getByRole("heading", { name: "Status" })).toBeInTheDocument();
    expect(
      within(tooltip).queryByRole("heading", { name: "Compact conversation" }),
    ).not.toBeInTheDocument();
    expect(
      within(tooltip).getByText(
        "Click to open a confirmation. Nothing is compacted until you choose Compact now.",
      ),
    ).toBeInTheDocument();

    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "Compact this thread now?" })).toBeInTheDocument();
    });
    expect(onCompactRequest).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Compact now" }));
    expect(onCompactRequest).toHaveBeenCalledOnce();
  });

  it("keeps an externally opened confirmation available while usage is loading", () => {
    state.contextUsage = null;
    const onCompactRequest = vi.fn();

    render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:test-thread"
        confirmOpen
        onConfirmOpenChange={vi.fn()}
        onCompactRequest={onCompactRequest}
      />,
    );

    expect(screen.getByRole("dialog", { name: "Compact this thread now?" })).toBeInTheDocument();
    expect(screen.queryByText("64k / 128k")).not.toBeInTheDocument();
    expect(onCompactRequest).not.toHaveBeenCalled();
  });
});
