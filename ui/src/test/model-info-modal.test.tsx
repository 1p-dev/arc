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

/** The scrolling body, between the fixed header and the fixed ignore footer. */
function scrollAreaOf(dialog: HTMLElement): HTMLElement {
  const el = dialog.querySelector<HTMLElement>(".overflow-y-auto");
  if (!el) throw new Error("the modal has no scroll area");
  return el;
}

describe("ModelInfoModal ignore footer (operator: fixed, with a shadow when content is below)", () => {
  beforeEach(() => {
    routing.getRouting.mockResolvedValue({ table: {}, unavailable: [] });
  });

  it("keeps the ignore control at the bottom edge, outside the scrolling area", async () => {
    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    const footer = (await screen.findByText(/Ignore this model in automatic routing/)).closest("div");
    const dialog = screen.getByRole("dialog");

    // A row of the dialog's flex column rather than a sticky child of the
    // scroller: when the dialog itself scrolled, the scrollbar ran its whole
    // height and down the side of this bar, which never moves.
    expect(footer?.className).toContain("shrink-0");
    expect(footer?.className).not.toContain("sticky");
    // Opaque while inactive, or the content would show through it.
    expect(footer?.className).toContain("bg-card");

    // The dialog holds its size; the body between the bars is what scrolls.
    expect(dialog.className).toContain("overflow-hidden");
    expect(dialog.className).not.toContain("overflow-y-auto");
    expect(scrollAreaOf(dialog)).toBeTruthy();
  });

  it("shows the top shadow only while content is still below it", async () => {
    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    const footer = (await screen.findByText(/Ignore this model in automatic routing/)).closest("div");
    const scroller = scrollAreaOf(screen.getByRole("dialog"));

    // jsdom has no layout, so every metric is 0 -- nothing to scroll past,
    // and the shadow must stay off rather than decorate the edge by default.
    expect(footer?.className).not.toContain("shadow-[");

    // Content taller than the viewport, scrolled to the top: more to come.
    Object.defineProperty(scroller, "scrollHeight", { value: 800, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(scroller, "scrollTop", { value: 0, configurable: true, writable: true });
    fireEvent.scroll(scroller);
    expect(footer?.className).toContain("shadow-[");

    // Scrolled to the bottom: the footer sits at its natural place and covers
    // nothing, so the shadow would be claiming something untrue.
    Object.defineProperty(scroller, "scrollTop", { value: 400, configurable: true, writable: true });
    fireEvent.scroll(scroller);
    expect(footer?.className).not.toContain("shadow-[");
  });
});

/**
 * Reported from the phone's model sheet: the info modal opened and could not
 * be closed. The sheet is a modal drawer that switches off clicks, scrolling
 * and focus outside itself, and the modal was portalled to the page body --
 * outside the sheet. It now portals into whatever container it is given.
 */
describe("ModelInfoModal portal container", () => {
  it("renders inside the container it is given, not the page body", async () => {
    const { render, screen, cleanup } = await import("@testing-library/react");
    const { ModelInfoModal } = await import("@/components/ModelInfoModal");
    const sheet = document.createElement("div");
    document.body.appendChild(sheet);
    const onClose = vi.fn();

    render(
      <ModelInfoModal
        model={{ id: "gpt-test", provider: "openai", name: "GPT Test" } as never}
        onClose={onClose}
        container={sheet}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(sheet.contains(dialog)).toBe(true);
    // And the close button inside it works.
    screen.getByRole("button", { name: "Close model information" }).click();
    expect(onClose).toHaveBeenCalled();

    cleanup();
    sheet.remove();
  });
});
