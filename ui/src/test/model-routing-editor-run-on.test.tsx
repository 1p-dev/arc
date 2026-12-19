/** @vitest-environment jsdom */

import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mobileState = { mobile: false };
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mobileState.mobile,
}));

import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { CHAIN_ENTRY_HARNESSES, formatChainEntry, splitTrailingThinkingLevel } from "@/lib/chainEntry";
import { RUN_ON_OPTIONS } from "@/lib/chainEntryHarness";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";

const MODELS: ModelChoice[] = [
  {
    id: "claude-fable-5",
    name: "Claude Fable",
    provider: "anthropic",
    effort: { levels: ["off", "low", "medium", "high"], native: "off", default: "high" },
  },
  {
    id: "gpt-5.6-terra",
    name: "GPT Terra",
    provider: "openai-codex",
    effort: { levels: ["medium", "high", "xhigh"], native: "medium", default: "high" },
  },
  {
    id: "gemini-4-neon[1m]",
    name: "Gemini 4 Neon 1M",
    provider: "google",
    effort: { levels: ["low", "medium", "high"], native: "low", default: "high" },
  },
];

const PROVIDERS: ProviderMeta[] = [
  {
    id: "anthropic:work",
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
    customName: "Work",
  },
  {
    id: "openai-codex:default",
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
  },
  {
    id: "google:default",
    provider: "google",
    source: "profile",
    type: "api_key",
    accountKind: "api",
  },
];

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  constructor(type: string, props: PointerEventInit = {}) {
    super(type, props);
    this.pointerId = props.pointerId ?? 1;
    this.pointerType = props.pointerType ?? "touch";
  }
}

describe("ModelRoutingEditor harness preservation and Run on control", () => {
  beforeEach(() => {
    mobileState.mobile = false;
    window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => true);
  });

  it("hides Run on by default (agent settings and default order) while still preserving harness on effort change, reorder, and remove", () => {
    const onChange = vi.fn();
    render(
      <ModelRoutingEditor
        modelList={[
          "anthropic/claude-fable-5@anthropic:work[low,harness=claude]",
          "google/gemini-4-neon[1m][medium,harness=antigravity]",
          "openai-codex/gpt-5.6-terra[harness=codex]",
        ]}
        onChange={onChange}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    // No Run on buttons rendered when showRunOn is omitted.
    expect(screen.queryByRole("button", { name: /^Run on / })).toBeNull();

    // Changing effort preserves both @profile and harness=claude.
    fireEvent.click(screen.getByRole("button", { name: "Effort for Claude Fable: Low" }));
    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Effort for Claude Fable" })).getByRole("radio", {
        name: /^High/,
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5@anthropic:work[high,harness=claude]",
      "google/gemini-4-neon[1m][medium,harness=antigravity]",
      "openai-codex/gpt-5.6-terra[harness=codex]",
    ]);

    // Clearing effort ("Use the default") strips level while preserving harness=claude.
    fireEvent.click(screen.getByRole("button", { name: "Use the default" }));
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5@anthropic:work[harness=claude]",
      "google/gemini-4-neon[1m][medium,harness=antigravity]",
      "openai-codex/gpt-5.6-terra[harness=codex]",
    ]);

    // Variant bracket [1m] + harness survives effort change too.
    fireEvent.click(screen.getByRole("button", { name: "Effort for Gemini 4 Neon 1M: Medium" }));
    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Effort for Gemini 4 Neon 1M" })).getByRole("radio", {
        name: /^High/,
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5@anthropic:work[low,harness=claude]",
      "google/gemini-4-neon[1m][high,harness=antigravity]",
      "openai-codex/gpt-5.6-terra[harness=codex]",
    ]);

    // Keyboard reorder preserves every entry's harness and level.
    fireEvent.keyDown(screen.getByLabelText("Reorder GPT Terra, or press for options"), {
      key: "ArrowUp",
      altKey: true,
    });
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5@anthropic:work[low,harness=claude]",
      "openai-codex/gpt-5.6-terra[harness=codex]",
      "google/gemini-4-neon[1m][medium,harness=antigravity]",
    ]);

    // Remove drops only the chosen row and keeps the other harnesses untouched.
    fireEvent.click(screen.getByRole("button", { name: "Remove from order: Gemini 4 Neon 1M" }));
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5@anthropic:work[low,harness=claude]",
      "openai-codex/gpt-5.6-terra[harness=codex]",
    ]);
  });

  it("renders Run on beside effort when showRunOn is enabled, offers Auto plus all 7 canonical harnesses, and writes/clears harness cleanly", () => {
    const onChange = vi.fn();
    render(
      <ModelRoutingEditor
        showRunOn
        modelList={["anthropic/claude-fable-5[low]", "openai-codex/gpt-5.6-terra[high,harness=codex]"]}
        onChange={onChange}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    const row0RunOn = screen.getByRole("button", { name: "Run on Auto for Claude Fable" });
    const row1RunOn = screen.getByRole("button", { name: "Run on Codex for GPT Terra" });
    expect(row0RunOn).toBeInTheDocument();
    expect(row1RunOn).toBeInTheDocument();

    // Open popover for row 0: heading keeps harness Auto distinct ("Choose where to run")
    // and Auto has no description line.
    fireEvent.click(row0RunOn);
    expect(screen.getByText("Choose where to run")).toBeInTheDocument();
    expect(screen.queryByText(/Choose where to run automatically within the pool/i)).toBeNull();
    expect(screen.queryByText(/Not used yet/i)).toBeNull();

    const group = screen.getByRole("radiogroup", { name: "Choose where to run Claude Fable" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((el) => el.getAttribute("data-run-on-option"))).toEqual(["auto", ...CHAIN_ENTRY_HARNESSES]);
    expect(radios).toHaveLength(RUN_ON_OPTIONS.length);
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    expect(radios[0].textContent).toBe("Auto");

    // Keyboard arrow navigation (vertical + horizontal + Home/End) moves focus inside the radiogroup.
    radios[0].focus();
    fireEvent.keyDown(radios[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(radios[1]);
    fireEvent.keyDown(radios[1], { key: "ArrowRight" });
    expect(document.activeElement).toBe(radios[2]);
    fireEvent.keyDown(radios[2], { key: "ArrowLeft" });
    expect(document.activeElement).toBe(radios[1]);
    fireEvent.keyDown(radios[1], { key: "End" });
    expect(document.activeElement).toBe(radios[radios.length - 1]);
    fireEvent.keyDown(radios[radios.length - 1], { key: "Home" });
    expect(document.activeElement).toBe(radios[0]);

    // Selecting Claude Code writes [low,harness=claude] (canonical order: level then harness).
    fireEvent.click(within(group).getByRole("radio", { name: /Claude Code/ }));
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5[low,harness=claude]",
      "openai-codex/gpt-5.6-terra[high,harness=codex]",
    ]);

    // Selecting Auto on row 1 clears harness=codex (never writes harness=auto) and keeps [high].
    fireEvent.click(row1RunOn);
    const group1 = screen.getByRole("radiogroup", { name: "Choose where to run GPT Terra" });
    fireEvent.click(within(group1).getByRole("radio", { name: /^Auto/ }));
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5[low]", "openai-codex/gpt-5.6-terra[high]"]);
  });

  it("supports the same model twice with different harnesses, keeps order on reorder and remove, and lets the picker add a second row when showRunOn is on", () => {
    const onChange = vi.fn();
    const { container } = render(
      <ModelRoutingEditor
        showRunOn
        modelList={["anthropic/claude-fable-5[high,harness=claude]", "anthropic/claude-fable-5[low,harness=arc]"]}
        onChange={onChange}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    const rows = [...container.querySelectorAll<HTMLElement>("[data-routing-row]")];
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByRole("button", { name: "Run on Claude Code for Claude Fable" })).toBeInTheDocument();
    expect(within(rows[1]).getByRole("button", { name: "Run on Arc for Claude Fable" })).toBeInTheDocument();

    // Reorder second row above first: order and distinct harnesses + efforts stay intact.
    const grips = screen.getAllByLabelText("Reorder Claude Fable, or press for options");
    fireEvent.keyDown(grips[1], { key: "ArrowUp", altKey: true });
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5[low,harness=arc]",
      "anthropic/claude-fable-5[high,harness=claude]",
    ]);

    // Drag reorder of the first row past the second preserves both entries accurately.
    const origRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const raw = this.getAttribute("data-reorder-item");
      if (raw !== null) {
        const top = Number(raw) * 40;
        return {
          top,
          bottom: top + 40,
          left: 0,
          right: 100,
          width: 100,
          height: 40,
          x: 0,
          y: top,
          toJSON() {},
        } as DOMRect;
      }
      const slots = [...this.querySelectorAll("[data-reorder-item]")].map((el) =>
        Number(el.getAttribute("data-reorder-item")),
      );
      if (slots.length > 0) {
        const top = Math.min(...slots) * 40;
        const bottom = Math.max(...slots) * 40 + 40;
        return {
          top,
          bottom,
          left: 0,
          right: 100,
          width: 100,
          height: bottom - top,
          x: 0,
          y: top,
          toJSON() {},
        } as DOMRect;
      }
      return origRect.call(this);
    };
    try {
      fireEvent.pointerDown(grips[0], { pointerId: 1, clientY: 5, pointerType: "touch" });
      fireEvent.pointerMove(grips[0], { pointerId: 1, clientY: 60, pointerType: "touch" });
      fireEvent.pointerUp(grips[0], { pointerId: 1, clientY: 60, pointerType: "touch" });
    } finally {
      Element.prototype.getBoundingClientRect = origRect;
    }
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5[low,harness=arc]",
      "anthropic/claude-fable-5[high,harness=claude]",
    ]);

    // Remove the first row only: second row keeps its exact harness and effort.
    const removeButtons = screen.getAllByRole("button", { name: "Remove from order: Claude Fable" });
    fireEvent.click(removeButtons[0]);
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5[low,harness=arc]"]);

    // Adding the same model again via the picker appends a new row (starting at Auto) instead of deduping it away.
    fireEvent.click(screen.getByRole("button", { name: "Add model" }));
    fireEvent.click(screen.getByRole("button", { name: "Use Claude Fable" }));
    expect(onChange).toHaveBeenLastCalledWith([
      "anthropic/claude-fable-5[high,harness=claude]",
      "anthropic/claude-fable-5[low,harness=arc]",
      "anthropic/claude-fable-5",
    ]);
  });

  it("never silently clears any saved harness choice (including cross-provider pairs) and round-trips through parser/formatter", () => {
    const onChange = vi.fn();
    const raw = "openai-codex/gpt-5.6-terra[high,harness=antigravity]";
    render(
      <ModelRoutingEditor
        showRunOn
        modelList={[raw]}
        onChange={onChange}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    expect(screen.getByRole("button", { name: "Run on Antigravity CLI for GPT Terra" })).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();

    // Round-trip sanity through parser & formatter.
    const parsed = splitTrailingThinkingLevel(raw);
    expect(parsed).toEqual({
      ref: "openai-codex/gpt-5.6-terra",
      thinking: "high",
      harness: "antigravity",
    });
    expect(formatChainEntry(parsed.ref, parsed.thinking, parsed.harness)).toBe(raw);
  });

  it("opens as a bottom sheet on phones with a single heading and picks a harness cleanly", () => {
    mobileState.mobile = true;
    const onChange = vi.fn();
    render(
      <ModelRoutingEditor
        showRunOn
        modelList={["anthropic/claude-fable-5[high]"]}
        onChange={onChange}
        connectedModels={MODELS}
        connectedProviders={PROVIDERS}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Run on Auto for Claude Fable" }));
    const sheet = document.querySelector("[data-responsive-sheet]") as HTMLElement;
    expect(sheet).not.toBeNull();
    // Only the DrawerTitle heading ("Choose where to run Claude Fable"), never a duplicate "Choose where to run" title.
    expect(within(sheet).getByText("Choose where to run Claude Fable")).toBeInTheDocument();
    expect(within(sheet).queryByText("Choose where to run")).toBeNull();

    const group = within(sheet).getByRole("radiogroup", { name: "Choose where to run Claude Fable" });
    fireEvent.click(within(group).getByRole("radio", { name: /Claude Code/ }));
    expect(onChange).toHaveBeenLastCalledWith(["anthropic/claude-fable-5[high,harness=claude]"]);
  });
});
