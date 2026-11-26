/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/**
 * Typing puts tooltips away (Frank, 26 Nov 2026: "whenever i press a key in the input area, any tooltips open for
 * agents/model picker/compaction/or anything else like voice buttons should GO AWAY immediately"). One rule in the
 * shared tooltip (`ui/tooltip.tsx`), so every tooltip in every chat follows it: a key pressed while a tooltip is open,
 * or while the pointer rests on its trigger, hides it at once, and it shows again only after the pointer has left its
 * trigger and come back.
 */
describe("a key pressed puts tooltips away", () => {
  const shown = (text: string) => screen.queryAllByText(text).length > 0;
  // Radix opens on a timer even at no delay, so every test runs on fake timers and lets them run after a hover.
  const hover = (trigger: HTMLElement) => {
    fireEvent.pointerEnter(trigger);
    fireEvent.pointerMove(trigger);
    act(() => vi.advanceTimersByTime(50));
  };

  function Plain() {
    return (
      <TooltipProvider delayDuration={0}>
        <textarea aria-label="Message" />
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button">Voice</button>
          </TooltipTrigger>
          <TooltipContent>Start a voice call</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button">Attach</button>
          </TooltipTrigger>
          <TooltipContent>Attach a file</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }

  it("hides an open tooltip at the first key typed in the composer, and keeps it hidden while the pointer stays", () => {
    render(<Plain />);
    const voice = screen.getByRole("button", { name: "Voice" });
    hover(voice);
    expect(shown("Start a voice call")).toBe(true);

    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), { key: "h" });
    expect(shown("Start a voice call")).toBe(false);

    // The pointer moving on the same trigger does not bring it back.
    fireEvent.pointerMove(voice);
    expect(shown("Start a voice call")).toBe(false);
  });

  it("shows it again once the pointer has left its trigger and come back", () => {
    render(<Plain />);
    const voice = screen.getByRole("button", { name: "Voice" });
    hover(voice);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), { key: "h" });
    expect(shown("Start a voice call")).toBe(false);

    fireEvent.pointerLeave(voice);
    hover(voice);
    expect(shown("Start a voice call")).toBe(true);
  });

  it("puts away a tooltip still waiting out its delay, so it does not arrive under the typing", () => {
    render(
      <ComposerActionTooltip icon={<span />} title="Model" description="Choose which model answers in this chat." delayMs={700}>
        <button type="button">GPT 5.6</button>
      </ComposerActionTooltip>,
    );
    const model = screen.getByRole("button", { name: "GPT 5.6" });
    hover(model);
    act(() => vi.advanceTimersByTime(250));
    fireEvent.keyDown(document.body, { key: "a" });
    act(() => vi.advanceTimersByTime(2000));
    expect(shown("Choose which model answers in this chat.")).toBe(false);

    fireEvent.pointerLeave(model);
    hover(model);
    act(() => vi.advanceTimersByTime(2000));
    expect(shown("Choose which model answers in this chat.")).toBe(true);
  });

  it("leaves Escape on an open tooltip to the tooltip's own layer, so a dialog under it stays", () => {
    // Held open from outside, so what is drawn after Escape is this rule's doing alone: Radix asks to close, the
    // owner keeps it, and the tooltip must not have been put away under it. Put away, its layer left the page before
    // Radix's Escape listener ran, and a full page under it closed on the same press (org-chart-full-page.spec.ts).
    render(
      <TooltipProvider delayDuration={0}>
        <Tooltip open>
          <TooltipTrigger asChild>
            <button type="button">Bramble</button>
          </TooltipTrigger>
          <TooltipContent>Bramble, Specialist</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    expect(shown("Bramble, Specialist")).toBe(true);
    fireEvent.keyDown(screen.getByRole("button", { name: "Bramble" }), { key: "Escape" });
    expect(shown("Bramble, Specialist")).toBe(true);
    // Any other key still puts it away.
    fireEvent.keyDown(screen.getByRole("button", { name: "Bramble" }), { key: "a" });
    expect(shown("Bramble, Specialist")).toBe(false);
  });

  it("leaves alone a tooltip that was not open or hovered at the key", () => {
    render(<Plain />);
    hover(screen.getByRole("button", { name: "Voice" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), { key: "Tab" });
    expect(shown("Start a voice call")).toBe(false);

    // Keyboard focus moving on to another control still shows that control's tooltip.
    fireEvent.pointerLeave(screen.getByRole("button", { name: "Voice" }));
    act(() => screen.getByRole("button", { name: "Attach" }).focus());
    expect(shown("Attach a file")).toBe(true);
  });
});
