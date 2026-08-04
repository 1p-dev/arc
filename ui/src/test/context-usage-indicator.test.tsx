import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";

import { ContextUsageIndicator } from "@/components/chat/ContextUsageIndicator";
import { finishSidebarNavigation } from "@/lib/sidebar-navigation";

const state = vi.hoisted(() => ({
  contextUsage: {
    contextWindow: 128_000,
    effective: 64_000,
    model: "Claude Opus 4.1",
  } as {
    contextWindow: number;
    effective: number;
    model: string;
    modelProvider?: string;
    modelOverride?: string | null;
    providerOverride?: string | null;
    warningBoundaryTokens?: number;
    compactionTriggerTokens?: number;
    suppression?: "openai_server";
  } | null,
  chatModel: null as {
    activeModel: string | null;
    effectiveModel: string | null;
    modelReady: boolean;
  } | null,
  activeModelLookup: {
    model: null as { contextWindow: number; name: string } | null,
    settled: true,
  },
}));

vi.mock("@/monitors/hooks", () => ({
  splitModelRef: (modelRef: string | null) => modelRef?.split("/", 2) ?? [null, null],
  useSessionContextUsage: () => state.contextUsage,
  useSingleModelLookup: () => state.activeModelLookup,
}));

vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => state.chatModel,
}));

beforeEach(() => {
  state.contextUsage = {
    contextWindow: 128_000,
    effective: 64_000,
    model: "Claude Opus 4.1",
  };
  state.chatModel = null;
  state.activeModelLookup = { model: null, settled: true };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  finishSidebarNavigation();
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

  it("uses the newly selected model window before that model completes a turn", async () => {
    state.contextUsage = {
      contextWindow: 1_000_000,
      effective: 504_067,
      model: "Claude Opus 4.8",
    };
    state.chatModel = {
      activeModel: "openai-codex/gpt-5.6-terra",
      effectiveModel: "openai-codex/gpt-5.6-terra",
      modelReady: true,
    };
    state.activeModelLookup = {
      model: { contextWindow: 372_000, name: "GPT-5.6 Terra" },
      settled: true,
    };

    render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:old-thread"
        onCompactRequest={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: /context usage 100% of 372,000-token window/i,
    });
    fireEvent.focus(trigger);

    const tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByText("504k / 372k (100%)")).toBeInTheDocument();
    expect(within(tooltip).getByText("GPT-5.6 Terra")).toBeInTheDocument();
    expect(within(tooltip).queryByText("Claude Opus 4.8")).not.toBeInTheDocument();
  });

  it("holds the previous gauge steady until the next chat usage replaces it", () => {
    document.documentElement.dataset.sidebarChatControlsPreserved = "true";
    document.documentElement.dataset.sidebarChatContextPercentage = "62.5";
    state.contextUsage = null;

    const { rerender } = render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:next-thread"
        onCompactRequest={vi.fn()}
      />,
    );

    const handoff = document.querySelector("[data-composer-context-handoff]");
    expect(handoff).toBeInTheDocument();
    expect(handoff).toHaveClass("pointer-events-none");

    state.contextUsage = {
      contextWindow: 128_000,
      effective: 32_000,
      model: "Claude Opus 4.8",
    };
    rerender(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:next-thread"
        onCompactRequest={vi.fn()}
      />,
    );

    expect(document.querySelector("[data-composer-context-handoff]")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: /context usage 25% of 128,000-token window/i,
      }),
    ).toHaveAttribute("data-context-percentage", "25");
  });

  it("keeps the real 32,000-token window while using explicit compaction boundaries", async () => {
    state.contextUsage = {
      contextWindow: 32_000,
      effective: 25_000,
      model: "fake-32k",
      modelProvider: "dev",
      warningBoundaryTokens: 23_000,
      compactionTriggerTokens: 28_000,
    };
    state.chatModel = {
      activeModel: "dev/fake-32k",
      effectiveModel: "dev/fake-32k",
      modelReady: true,
    };
    state.activeModelLookup = {
      model: { contextWindow: 32_000, name: "Fake 32k" },
      settled: true,
    };

    render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:fake-32k"
        onCompactRequest={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: /context usage 78% of 32,000-token window\. about 3k tokens remain before compaction/i,
    });
    const progressCircle = trigger.querySelectorAll("circle")[1];
    expect(progressCircle).toHaveClass("stroke-[hsl(var(--status-warn))]");

    fireEvent.focus(trigger);
    const tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByText("25k / 32k (78%)")).toBeInTheDocument();
    expect(within(tooltip).getByText("Warning point")).toBeInTheDocument();
    expect(within(tooltip).getByText("23k")).toBeInTheDocument();
    expect(within(tooltip).getByText("Compaction trigger")).toBeInTheDocument();
    expect(within(tooltip).getByText("28k")).toBeInTheDocument();
    expect(
      within(tooltip).getByText("About 3k tokens remain before compaction."),
    ).toBeInTheDocument();
  });

  it("keeps policy visible after a lower 128k effective cap is resolved to a real 200k window", async () => {
    state.contextUsage = {
      // The server replaces the persisted effective cap with the runner's real window.
      contextWindow: 200_000,
      effective: 104_000,
      model: "wide-model",
      modelProvider: "dev",
      warningBoundaryTokens: 103_000,
      compactionTriggerTokens: 108_000,
    };
    state.chatModel = {
      activeModel: "dev/wide-model",
      effectiveModel: "dev/wide-model",
      modelReady: true,
    };
    state.activeModelLookup = {
      model: { contextWindow: 200_000, name: "Wide model" },
      settled: true,
    };

    render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:capped-policy"
        onCompactRequest={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: /context usage 52% of 200,000-token window\. about 4k tokens remain before compaction/i,
    });
    fireEvent.focus(trigger);

    const tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByText("104k / 200k (52%)")).toBeInTheDocument();
    expect(within(tooltip).getByText("103k")).toBeInTheDocument();
    expect(within(tooltip).getByText("108k")).toBeInTheDocument();
  });

  it("keeps the generic fullness colour and description when policy fields are absent", async () => {
    state.contextUsage = {
      contextWindow: 32_000,
      effective: 25_000,
      model: "fake-32k",
      modelProvider: "dev",
    };

    render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:legacy-policy"
        onCompactRequest={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: /context usage 78% of 32,000-token window\. context is filling up/i,
    });
    const progressCircle = trigger.querySelectorAll("circle")[1];
    expect(progressCircle).toHaveClass("stroke-[hsl(var(--status-warn))]");

    fireEvent.focus(trigger);
    const tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByText("Context is filling up.")).toBeInTheDocument();
    expect(within(tooltip).queryByText("Warning point")).not.toBeInTheDocument();
    expect(within(tooltip).queryByText("Compaction trigger")).not.toBeInTheDocument();
  });
});
