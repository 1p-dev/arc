/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const routing = vi.hoisted(() => ({
  getRouting: vi.fn(),
  setModelIgnored: vi.fn(),
}));

vi.mock("@/gateway/routing", () => ({
  useRoutingApi: () => routing,
}));

const purposes = vi.hoisted(() => ({ lists: undefined as unknown }));
vi.mock("@/gateway/modelPurposesApi", () => ({
  useModelPurposes: () => ({ purposes: { purposes: { embedding: { lists: purposes.lists } } } }),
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

import { toast } from "sonner";
import { ModelInfoModal } from "@/components/ModelInfoModal";
import { kindLists, listRow } from "@/test/helpers/model-purposes";
import type { ModelChoice } from "@/monitors/hooks";

const MODEL: ModelChoice = {
  id: "gpt-5.6-terra",
  name: "GPT-5.6 Terra",
  provider: "openai-codex",
};

beforeEach(() => {
  vi.clearAllMocks();
  usage.data = null;
  purposes.lists = undefined;
  routing.setModelIgnored.mockResolvedValue(undefined);
});

const KEY = "openai-codex/gpt-5.6-terra";
const skippedFor = (reason: string) => ({ table: {}, unavailable: [{ modelKey: KEY, reason }] });

describe("ModelInfoModal routing control", () => {
  it("says what ignoring stops and what can go on, then ignores and says so", async () => {
    routing.getRouting.mockResolvedValue({ table: {}, unavailable: [] });
    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    expect(
      await screen.findByText(
        "If you ignore this model, Arc's own chats stop choosing it by themselves, and it can't be picked for them any more. It may still be used elsewhere, for example by coding apps, in scheduled jobs that name it, and in channel chats where it's already picked.",
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ignore model" }));
    await waitFor(() => expect(routing.setModelIgnored).toHaveBeenCalledWith(KEY, true));
    expect(await screen.findByRole("button", { name: "Unignore model" })).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith(
      "Arc's own chats won't choose GPT-5.6 Terra by themselves any more, and it can't be picked for them.",
    );
  });

  it("says a person ignored it, and stops ignoring it", async () => {
    routing.getRouting.mockResolvedValue(skippedFor("operator_ignored"));
    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    expect(await screen.findByText(/^You're ignoring this model\. Arc's own chats don't choose it by themselves/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Unignore model" }));
    await waitFor(() => expect(routing.setModelIgnored).toHaveBeenCalledWith(KEY, false));
    expect(await screen.findByRole("button", { name: "Ignore model" })).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith("You're no longer ignoring GPT-5.6 Terra.");
  });

  it("shows a model its provider couldn't find as skipped by Arc, not as ignored, and clears that", async () => {
    routing.getRouting.mockResolvedValue(skippedFor("model_not_found"));
    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    const text = await screen.findByText(
      "Arc is skipping this model for now because its provider said it couldn't find it. Arc may try it again by itself.",
    );
    expect(text.closest("[data-ignore-footer]")?.className).not.toContain("bg-destructive");
    fireEvent.click(screen.getByRole("button", { name: "Clear model" }));
    await waitFor(() => expect(routing.setModelIgnored).toHaveBeenCalledWith(KEY, false));
    expect(await screen.findByRole("button", { name: "Ignore model" })).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith("Arc no longer skips GPT-5.6 Terra.");
  });

  it("offers nothing to press for a model that isn't in the catalogue", async () => {
    routing.getRouting.mockResolvedValue(skippedFor("not_in_catalog"));
    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    const text = await screen.findByText("Arc is skipping this model because it isn't in the model catalogue.");
    expect(text.closest("[data-ignore-footer]")?.className).not.toContain("bg-destructive");
    expect(screen.queryByRole("button", { name: /(ignore|clear) model$/i })).toBeNull();
  });
});

describe("ModelInfoModal for the model Search chats by meaning is built on", () => {
  const INDEX = listRow({ key: KEY, provider: MODEL.provider, id: MODEL.id, name: "GPT-5.6 Terra", meaningIndex: true });
  const OTHER = listRow({ key: "openai/other-embed", provider: "openai", id: "other-embed", name: "Other Embed" });
  const note = () => document.querySelector("[data-ignore-index-note]")?.textContent ?? null;
  const show = async (reason?: string) => {
    routing.getRouting.mockResolvedValue(reason ? skippedFor(reason) : { table: {}, unavailable: [] });
    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    await screen.findByText(reason ? /^You're ignoring this model/ : /^If you ignore this model/);
  };

  it.each([
    ["you stop ignoring it or rebuild on another model", [INDEX, OTHER]],
    ["you stop ignoring it", [INDEX]],
  ])("says before the press that searching by meaning pauses until %s", async (until, rows) => {
    purposes.lists = kindLists(rows);
    await show();
    expect(note()).toBe(
      `Search chats by meaning is built on this model. If you ignore it, searching by meaning pauses until ${until}. Until then, chat searches use words only.`,
    );
  });

  it("says nothing of it for another model, once it is ignored, or while it is turned off for Memory search", async () => {
    purposes.lists = kindLists([{ ...OTHER, meaningIndex: true }]);
    await show();
    expect(note()).toBeNull();
    cleanup();
    purposes.lists = kindLists([OTHER], [], false, [INDEX]);
    await show();
    expect(note()).toBeNull();
    cleanup();
    purposes.lists = kindLists([INDEX]);
    await show("operator_ignored");
    expect(note()).toBeNull();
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

  it.each([
    ["pro ($4.20)", "· ChatGPT Pro"],
    ["plus", "· ChatGPT Plus"],
    ["$4.20", ""],
  ])("names the plan a reading sends as %s, without a credit balance", async (plan, shown) => {
    routing.getRouting.mockResolvedValue({ table: {}, unavailable: [] });
    usage.data = {
      updatedAt: Date.now(),
      providers: [
        {
          provider: "openai-codex",
          displayName: "ChatGPT",
          accountLabel: "work",
          plan,
          windows: [{ label: "Week", usedPercent: 40 }],
        },
      ],
    };

    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    expect((await screen.findByText("work")).parentElement?.textContent).toBe(`work${shown}`);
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
    const activeText = await screen.findByText(/^You're ignoring this model/);
    expect(activeText.closest("[data-ignore-footer]")?.className).toContain("bg-destructive");
    unmount();

    routing.getRouting.mockResolvedValue({ table: {}, unavailable: [] });
    render(<ModelInfoModal model={MODEL} onClose={vi.fn()} />);
    const idleText = await screen.findByText(/^If you ignore this model/);
    expect(idleText.closest("[data-ignore-footer]")?.className).not.toContain("bg-destructive");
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
    const footer = (await screen.findByText(/^If you ignore this model/)).closest("[data-ignore-footer]");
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
    const footer = (await screen.findByText(/^If you ignore this model/)).closest("[data-ignore-footer]");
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
