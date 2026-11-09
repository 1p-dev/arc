/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import { COPIED_POPUP_MS } from "@/components/assistant-ui/thread/copied-popup";

// A long code block's "Copied!" sat above the block, often scrolled out of view, so a copy looked like nothing
// happened (operator, 2026-11-08). It now appears at the pointer, fixed to the viewport.

const writeText = vi.fn(async () => {});

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(navigator, { clipboard: { writeText } });
  Object.assign(window, { innerWidth: 1000, innerHeight: 800 });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  writeText.mockClear();
});

const codeBlock = () => screen.getByRole("button", { name: "Copy code to clipboard" });

describe("a code block's Copied popup", () => {
  it("shows at the pointer, outside the block, and goes after its time", () => {
    render(<MarkdownText text={"```text\nblock code\n```"} />);
    fireEvent.click(codeBlock(), { clientX: 300, clientY: 500 });

    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("block code"));
    const popup = screen.getByRole("status");
    expect(popup).toHaveTextContent("Copied!");
    expect(popup).toHaveClass("fixed");
    expect(popup.parentElement).toBe(document.body);
    expect(popup.style.left).toBe("300px");
    expect(popup.style.top).toBe("486px");
    // The label above the block no longer says Copied, since it may be off screen.
    expect(screen.queryByRole("tooltip", { name: /copied/i })).toBeNull();

    act(() => vi.advanceTimersByTime(COPIED_POPUP_MS));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("stays inside the viewport when the click is at its edge", () => {
    render(<MarkdownText text={"```text\nblock code\n```"} />);
    fireEvent.click(codeBlock(), { clientX: 995, clientY: 5 });
    const popup = screen.getByRole("status");
    expect(popup.style.left).toBe("960px");
    expect(popup.style.top).toBe("40px");
  });

  it("shows for a keyboard copy too, where there is no pointer", () => {
    render(<MarkdownText text={"```text\nblock code\n```"} />);
    fireEvent.keyDown(codeBlock(), { key: "Enter" });
    expect(writeText).toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("Copied!");
  });

  it("does not copy or show when the person has selected part of the block", () => {
    render(<MarkdownText text={"```text\nblock code\n```"} />);
    const spy = vi.spyOn(window, "getSelection").mockReturnValue({ toString: () => "block" } as Selection);
    fireEvent.click(codeBlock(), { clientX: 300, clientY: 500 });
    expect(writeText).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
    spy.mockRestore();
  });
});
