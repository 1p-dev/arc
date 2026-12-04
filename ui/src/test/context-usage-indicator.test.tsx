import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";

import {
  CompactConversationDialog,
  ContextUsageIndicator,
} from "@/components/chat/ContextUsageIndicator";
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
    usageModel?: string | null;
    usageModelProvider?: string | null;
    measuredOnEffective?: boolean | null;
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
  useSessionContextUsageCalls: [] as Array<{ sessionKey: string | null | undefined; options?: { enabled?: boolean } }>,
}));

vi.mock("@/monitors/hooks", () => ({
  splitModelRef: (modelRef: string | null) => modelRef?.split("/", 2) ?? [null, null],
  useSessionContextUsage: (sessionKey: string | null | undefined, options?: { enabled?: boolean }) => {
    state.useSessionContextUsageCalls.push({ sessionKey, options });
    return options?.enabled === false ? null : state.contextUsage;
  },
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
  state.useSessionContextUsageCalls = [];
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

  // WAS: "uses the newly selected model window before that model completes a
  // turn", asserting `504k / 372k (100%)`. That is the operator's bug written
  // as a specification -- a count measured on Opus (1M window) divided by the
  // window of the model the composer had just switched to. The test passed for
  // years because it described what the code did; nobody asked whether a
  // fraction across two models could mean anything.
  //
  // It cannot: anthropic and o200k tokenise the same text to different counts,
  // so there is no scaling that rescues it. The window now comes from the
  // runtime's recorded value for the measured model, so the same fixture reads
  // 504k / 1M -- true about the turn that was measured.
  it("divides by the measured model's window, not the newly selected one", async () => {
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
      name: /context usage 50% of 1,000,000-token window/i,
    });
    fireEvent.focus(trigger);

    const tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByText("504k / 1M (50%)")).toBeInTheDocument();
    // The composer's 372k window must not appear as a denominator anywhere.
    expect(within(tooltip).queryByText(/372k/)).not.toBeInTheDocument();
  });

  it("does not carry one chat's gauge into the next when the session changes", () => {
    // The operator's report: "I see the old compaction gauge when I go to new
    // chat". The handoff used to be captured once at mount, and the indicator is
    // not remounted on a session change, so the previous chat's percentage kept
    // painting while the new session's usage loaded — and it outlived
    // finishSidebarNavigation() clearing the dataset it came from.
    document.documentElement.dataset.sidebarChatControlsPreserved = "true";
    document.documentElement.dataset.sidebarChatContextPercentage = "62.5";
    state.contextUsage = null;

    const { rerender } = render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:first-thread"
        onCompactRequest={vi.fn()}
      />,
    );
    expect(document.querySelector("[data-composer-context-handoff]")).toBeInTheDocument();

    // The navigation completes and the handoff is cleared, exactly as it is in
    // the app; then the session changes with its own usage not yet loaded.
    finishSidebarNavigation();
    rerender(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:second-thread"
        onCompactRequest={vi.fn()}
      />,
    );

    expect(document.querySelector("[data-composer-context-handoff]")).not.toBeInTheDocument();
  });

  it("ignores a handoff the navigation did not ask to preserve", () => {
    // `preserve` is the flag the handoff already carried and this component
    // ignored: a percentage left in the dataset without it must not paint.
    document.documentElement.dataset.sidebarChatContextPercentage = "62.5";
    state.contextUsage = null;

    render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:unpreserved"
        onCompactRequest={vi.fn()}
      />,
    );

    expect(document.querySelector("[data-composer-context-handoff]")).not.toBeInTheDocument();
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

/**
 * The operator's live store, verbatim: a count of 637,601 measured on
 * anthropic/claude-opus-5 (1,000,000-token window) while the session override
 * points at openai-codex/gpt-5.6-luna (372,000). The dialog read
 * "621k / 372k = 100%" and no compaction had ever run in 8 h of logs -- the bar
 * was stale, not the thread.
 *
 * The numbers are individually plausible. Only their PAIRING is wrong, which is
 * why the fixture uses the real ones: a synthetic 1/2 would have passed a fix
 * that still divided across models.
 */
const OPERATOR_CASE = {
  contextWindow: 1_000_000,
  effective: 637_601,
  model: "gpt-5.6-luna",
  modelProvider: "openai-codex",
  modelOverride: "gpt-5.6-luna",
  providerOverride: "openai-codex",
  usageModel: "claude-opus-5",
  usageModelProvider: "anthropic",
  measuredOnEffective: false,
};

describe("the context gauge never divides across two models", () => {
  // {971}'s ruling: assert the ABSENCE of the ratio, not the presence of a
  // note. They are different claims and only absence closes the bug -- a card
  // could show "measured on X" beside a wrong 100% and pass a presence test.
  it("renders no ratio at all when the count was measured on another model", async () => {
    state.contextUsage = { ...OPERATOR_CASE };
    state.chatModel = {
      activeModel: "openai-codex/gpt-5.6-luna",
      effectiveModel: "openai-codex/gpt-5.6-luna",
      modelReady: true,
    };
    state.activeModelLookup = { model: { contextWindow: 372_000, name: "GPT 5.6 Luna" }, settled: true };

    render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:aa:eecaa2c6"
        onCompactRequest={vi.fn()}
      />,
    );

    const body = document.body.textContent ?? "";
    expect(body).not.toContain("100%");
    expect(body).not.toMatch(/\d+%/);
    expect(body).not.toContain("372k");
    // The gauge trigger itself is gone, not merely showing a different number.
    expect(
      screen.queryByRole("button", { name: /compaction confirmation/i }),
    ).not.toBeInTheDocument();
  });

  it("still says what it knows: the count, and which model measured it", () => {
    state.contextUsage = { ...OPERATOR_CASE };
    state.chatModel = {
      activeModel: "openai-codex/gpt-5.6-luna",
      effectiveModel: "openai-codex/gpt-5.6-luna",
      modelReady: true,
    };
    state.activeModelLookup = { model: { contextWindow: 372_000, name: "GPT 5.6 Luna" }, settled: true };

    render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:aa:eecaa2c6"
        onCompactRequest={vi.fn()}
        confirmOpen
        onConfirmOpenChange={vi.fn()}
      />,
    );

    expect(screen.getByText(/measured on anthropic\/claude-opus-5/)).toBeInTheDocument();
    expect(screen.getByText(/638k used/)).toBeInTheDocument();
  });

  // The regression that made the operator's screen wrong: the composer's model
  // supplying the denominator for someone else's count. Same fixture, but the
  // measured and dispatch models AGREE, so a ratio is due -- and it must be
  // over the measured model's 1M window, never the composer lookup's 372k.
  it("never lets the composer's window displace the measured model's", async () => {
    state.contextUsage = {
      ...OPERATOR_CASE,
      modelOverride: "claude-opus-5",
      providerOverride: "anthropic",
      measuredOnEffective: true,
    };
    state.chatModel = {
      activeModel: "anthropic/claude-opus-5",
      effectiveModel: "anthropic/claude-opus-5",
      modelReady: true,
    };
    // The composer lookup still offers a small window. It must lose.
    state.activeModelLookup = { model: { contextWindow: 372_000, name: "Wrong Window" }, settled: true };

    render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:aa:eecaa2c6"
        onCompactRequest={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", { name: /compaction confirmation/i });
    fireEvent.focus(trigger);
    const tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByText("638k / 1M (64%)")).toBeInTheDocument();
  });

  // No provenance at all (older entries): make no claim, render as before.
  it("renders normally for an entry that carries no provenance", async () => {
    state.contextUsage = {
      contextWindow: 128_000,
      effective: 64_000,
      model: "Claude Opus 4.1",
    };

    render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:legacy"
        onCompactRequest={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", { name: /compaction confirmation/i });
    fireEvent.focus(trigger);
    const tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByText("64k / 128k (50%)")).toBeInTheDocument();
  });

  it("disables context-usage fetching while the chat has no saved session_index row", () => {
    render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:aa:unsaved-side-chat"
        sessionExists={false}
        onCompactRequest={vi.fn()}
      />,
    );

    expect(state.useSessionContextUsageCalls).toContainEqual({
      sessionKey: "agent:main:aa:unsaved-side-chat",
      options: { enabled: false },
    });
    expect(screen.queryByRole("button", { name: /compaction confirmation/i })).not.toBeInTheDocument();
  });

  it("stays hidden when the server answers an empty zeroed usage snapshot", () => {
    state.contextUsage = {
      contextWindow: null as unknown as number,
      effective: 0,
      model: null as unknown as string,
    };

    render(
      <ContextUsageIndicator
        sessionRow={undefined}
        sessionKey="agent:main:aa:empty-usage"
        onCompactRequest={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: /compaction confirmation/i })).not.toBeInTheDocument();
  });
});

describe("compaction dialog new-chat option", () => {
  it("offers starting fresh beside compacting, and closes without compacting", () => {
    const onCompactRequest = vi.fn();
    const onNewChat = vi.fn();
    const onOpenChange = vi.fn();

    render(
      <CompactConversationDialog
        open
        onOpenChange={onOpenChange}
        onCompactRequest={onCompactRequest}
        onNewChat={onNewChat}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /New chat/ }));

    // Starting fresh must not also rewrite this conversation's memory: the
    // whole point is that it leaves the current chat exactly as it is.
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(onCompactRequest).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows only the compaction choices when no new-chat action is supplied", () => {
    render(
      <CompactConversationDialog
        open
        onOpenChange={vi.fn()}
        onCompactRequest={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Compact now" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /New chat/ })).not.toBeInTheDocument();
  });
});
