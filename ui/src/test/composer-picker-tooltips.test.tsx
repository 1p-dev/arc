/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComposerActionTooltip,
  EXPANDING_CONTROL_TOOLTIP_DELAY_MS,
} from "@/components/chat/ComposerActionTooltip";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/**
 * The model, effort and agent pickers take the composer's hover card like
 * every other control, but at the ordinary tooltip delay: they already show
 * their value and open on a click, so a card arriving at the icon actions'
 * quick 300ms would flash up on the way to that click.
 */
describe("hover card on a composer picker", () => {
  it("waits the ordinary tooltip delay, not the icon actions' quick one", () => {
    expect(EXPANDING_CONTROL_TOOLTIP_DELAY_MS).toBe(700);

    vi.useFakeTimers();
    render(
      <ComposerActionTooltip
        icon={<span />}
        title="Model"
        description="Choose which model answers in this chat."
        delayMs={EXPANDING_CONTROL_TOOLTIP_DELAY_MS}
      >
        <button type="button">GPT 5.6</button>
      </ComposerActionTooltip>,
    );
    fireEvent.pointerMove(screen.getByRole("button", { name: "GPT 5.6" }));

    act(() => vi.advanceTimersByTime(400));
    expect(screen.queryAllByText("Choose which model answers in this chat.")).toHaveLength(0);

    act(() => vi.advanceTimersByTime(400));
    expect(screen.queryAllByText("Choose which model answers in this chat.").length).toBeGreaterThan(0);
  });

  it("stays closed while the picker's own menu is open", () => {
    // The explanation must not sit on top of the menu it explains.
    vi.useFakeTimers();
    render(
      <ComposerActionTooltip
        icon={<span />}
        title="Effort"
        description="How much the model thinks before it answers."
        delayMs={EXPANDING_CONTROL_TOOLTIP_DELAY_MS}
        suppressed
      >
        <button type="button">High</button>
      </ComposerActionTooltip>,
    );
    fireEvent.pointerMove(screen.getByRole("button", { name: "High" }));
    act(() => vi.advanceTimersByTime(2000));

    expect(screen.queryAllByText("How much the model thinks before it answers.")).toHaveLength(0);
  });
});

describe("hover card after its picker's menu closes", () => {
  const card = (suppressed: boolean) => (
    <ComposerActionTooltip
      icon={<span />}
      title="Model"
      description="Choose which model answers in this chat."
      delayMs={EXPANDING_CONTROL_TOOLTIP_DELAY_MS}
      suppressed={suppressed}
    >
      <button type="button">GPT 5.6</button>
    </ComposerActionTooltip>
  );
  const shown = () => screen.queryAllByText("Choose which model answers in this chat.").length > 0;

  it("does not pop up when the closing menu hands focus back to the chip", () => {
    // Reported: pick a model, the menu closes, and the card appears at once.
    vi.useFakeTimers();
    const { rerender } = render(card(true));
    rerender(card(false));
    fireEvent.focus(screen.getByRole("button", { name: "GPT 5.6" }));
    act(() => vi.advanceTimersByTime(50));

    expect(shown()).toBe(false);
  });

  it("still shows for a real hover once the menu has gone", () => {
    vi.useFakeTimers();
    const { rerender } = render(card(true));
    rerender(card(false));
    act(() => vi.advanceTimersByTime(1000));
    fireEvent.pointerMove(screen.getByRole("button", { name: "GPT 5.6" }));
    act(() => vi.advanceTimersByTime(EXPANDING_CONTROL_TOOLTIP_DELAY_MS + 50));

    expect(shown()).toBe(true);
  });
});

describe("hover delay after a picker's menu has been used", () => {
  const card = (suppressed: boolean) => (
    <ComposerActionTooltip
      icon={<span />}
      title="Model"
      description="Choose which model answers in this chat."
      delayMs={EXPANDING_CONTROL_TOOLTIP_DELAY_MS}
      suppressed={suppressed}
    >
      <button type="button">GPT 5.6</button>
    </ComposerActionTooltip>
  );
  const shown = () => screen.queryAllByText("Choose which model answers in this chat.").length > 0;

  it("waits the full delay on the first hover after picking, rather than popping instantly", () => {
    // Reported: after selecting a model and clicking away, hovering the chip
    // showed the card with no delay at all.
    vi.useFakeTimers();
    const { rerender } = render(card(true));
    const chip = screen.getByRole("button", { name: "GPT 5.6" });
    rerender(card(false));
    fireEvent.focus(chip);
    act(() => vi.advanceTimersByTime(400));

    fireEvent.pointerEnter(chip);
    fireEvent.pointerMove(chip);
    act(() => vi.advanceTimersByTime(200));
    expect(shown()).toBe(false);

    act(() => vi.advanceTimersByTime(EXPANDING_CONTROL_TOOLTIP_DELAY_MS));
    expect(shown()).toBe(true);
  });

  it("does not skip the delay because the chip was hovered while its menu was open", () => {
    vi.useFakeTimers();
    const { rerender } = render(card(true));
    const chip = screen.getByRole("button", { name: "GPT 5.6" });
    fireEvent.pointerMove(chip);
    act(() => vi.advanceTimersByTime(1000));
    fireEvent.pointerLeave(chip);
    rerender(card(false));
    act(() => vi.advanceTimersByTime(1000));

    fireEvent.pointerEnter(chip);
    fireEvent.pointerMove(chip);
    act(() => vi.advanceTimersByTime(200));
    expect(shown()).toBe(false);
  });
});
