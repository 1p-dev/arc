/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const routing = vi.hoisted(() => ({
  getRouting: vi.fn(),
  setModelIgnored: vi.fn(),
}));

vi.mock("@/gateway/routing", () => ({
  useRoutingApi: () => routing,
}));

const usage = vi.hoisted(() => ({ data: null as unknown }));

vi.mock("@/gateway/jobsApi", () => ({
  useProviderUsage: () => ({ data: usage.data, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

import { ModelInfoModal } from "@/components/ModelInfoModal";
import type { ModelChoice } from "@/monitors/hooks";

const MODEL: ModelChoice = {
  id: "gpt-5.6-terra",
  name: "GPT-5.6 Terra",
  provider: "openai-codex",
};

beforeEach(() => {
  vi.clearAllMocks();
  usage.data = null;
  routing.setModelIgnored.mockResolvedValue(undefined);
});

describe("ModelInfoModal routing control", () => {
  it("unignores an automatically quarantined model", async () => {
    routing.getRouting.mockResolvedValue({
      table: {},
      unavailable: [
        {
          modelKey: "openai-codex/gpt-5.6-terra",
          reason: "model_not_found",
        },
      ],
    });

    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);

    const button = await screen.findByRole("button", { name: "Unignore model" });
    expect(screen.getByText(/automatic routing currently skips this model/i)).toBeInTheDocument();
    fireEvent.click(button);

    await waitFor(() =>
      expect(routing.setModelIgnored).toHaveBeenCalledWith(
        "openai-codex/gpt-5.6-terra",
        false,
      ),
    );
    expect(await screen.findByRole("button", { name: "Ignore model" })).toBeInTheDocument();
  });

  it("manually ignores a model without removing it from manual selection", async () => {
    routing.getRouting.mockResolvedValue({ table: {}, unavailable: [] });

    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);

    expect(
      await screen.findByText(/it will remain available for manual selection/i),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ignore model" }));

    await waitFor(() =>
      expect(routing.setModelIgnored).toHaveBeenCalledWith(
        "openai-codex/gpt-5.6-terra",
        true,
      ),
    );
    expect(await screen.findByRole("button", { name: "Unignore model" })).toBeInTheDocument();
  });
});

describe("ModelInfoModal current usage (operator: meters where available)", () => {
  it("renders nothing at all when the provider reports no usage", async () => {
    routing.getRouting.mockResolvedValue({ table: {}, unavailable: [] });
    usage.data = { updatedAt: Date.now(), providers: [] };

    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    await screen.findByText("Context window");

    // "If available" is load-bearing: no scaffolding, no zeroed meter. An
    // empty bar would claim no usage, which is a different fact from
    // "this provider does not report usage".
    expect(screen.queryByText("Current usage")).toBeNull();
    expect(screen.queryByRole("meter")).toBeNull();
  });

  it("renders nothing when the only snapshot belongs to a different provider", async () => {
    routing.getRouting.mockResolvedValue({ table: {}, unavailable: [] });
    usage.data = {
      updatedAt: Date.now(),
      providers: [{ provider: "anthropic", displayName: "Anthropic", windows: [{ label: "Week", usedPercent: 40 }] }],
    };

    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    await screen.findByText("Context window");
    expect(screen.queryByText("Current usage")).toBeNull();
  });

  it("shows the real window for this model's provider, with its reset time", async () => {
    routing.getRouting.mockResolvedValue({ table: {}, unavailable: [] });
    const resetAt = Date.now() + 3_600_000;
    usage.data = {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          profileId: "openai-codex:work",
          accountLabel: "work",
          plan: "Plus",
          windows: [{ label: "5-hour limit", usedPercent: 42.4, resetAt }],
        },
      ],
    };

    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);

    expect(await screen.findByText("Current usage")).toBeInTheDocument();
    expect(screen.getByText("5-hour limit")).toBeInTheDocument();
    expect(screen.getByText("42%")).toBeInTheDocument();
    expect(screen.getByText("work")).toBeInTheDocument();
    // The meter carries its value for screen readers, not just a coloured div.
    expect(screen.getByRole("meter")).toHaveAttribute("aria-valuenow", "42");
  });

  it("says a retained snapshot is not fresh rather than passing it off as current", async () => {
    routing.getRouting.mockResolvedValue({ table: {}, unavailable: [] });
    usage.data = {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          accountLabel: "work",
          stale: true,
          windows: [{ label: "Week", usedPercent: 80 }],
        },
      ],
    };

    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    expect(await screen.findByText(/not refreshed just now/)).toBeInTheDocument();
  });
});

describe("ModelInfoModal ignore section tone (operator: red when active)", () => {
  it("goes red while the ignore is active and stays neutral when it is not", async () => {
    routing.getRouting.mockResolvedValue({
      table: {},
      unavailable: [{ modelKey: "openai-codex/gpt-5.6-terra", reason: "operator_ignored" }],
    });

    const { unmount } = render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    const activeText = await screen.findByText(/Automatic routing currently skips/);
    expect(activeText.closest("div")?.className).toContain("bg-destructive");
    unmount();

    routing.getRouting.mockResolvedValue({ table: {}, unavailable: [] });
    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    const idleText = await screen.findByText(/Ignore this model in automatic routing/);
    expect(idleText.closest("div")?.className).not.toContain("bg-destructive");
  });
});
