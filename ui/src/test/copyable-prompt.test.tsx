/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COPIED_POPUP_MS } from "@/components/assistant-ui/thread/copied-popup";
import { CopyablePrompt } from "@/components/CopyablePrompt";

// A prompt meant to be pasted into an agent copies whole when it is clicked anywhere on it (Frank, 2026-11-15).
// The one component every such prompt uses, so these pin the behaviour once.

const PROMPT = "Add the Player One MCP server at https://one.example/mcp and tell me what it can do.";
const writeText = vi.fn(async (_text: string) => {});

beforeEach(() => {
  Object.assign(navigator, { clipboard: { writeText } });
  Object.assign(window, { innerWidth: 1000, innerHeight: 800 });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  writeText.mockReset();
  writeText.mockImplementation(async () => {});
  window.getSelection()?.removeAllRanges();
});

const block = () => screen.getByRole("button", { name: "Click to copy Agent prompt" });

/** Lets the clipboard's promise settle, as a click's copy is asynchronous. */
const settle = () => act(async () => {});

describe("click to copy", () => {
  it("copies the whole text when the block is clicked anywhere on it", async () => {
    render(<CopyablePrompt text={PROMPT} copyWhat="Agent prompt" />);
    // On the text itself, not only on the block around it.
    fireEvent.click(screen.getByText(PROMPT), { clientX: 120, clientY: 300 });
    await settle();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(PROMPT);
  });

  it("copies the real text when what is drawn is a masked form of it", async () => {
    render(<CopyablePrompt text="Bearer ek_secret_value" shown="Bearer ek_secr••••" copyWhat="Agent prompt" />);
    expect(screen.getByText("Bearer ek_secr••••")).toBeTruthy();
    fireEvent.click(block(), { clientX: 5, clientY: 5 });
    await settle();
    expect(writeText).toHaveBeenCalledWith("Bearer ek_secret_value");
  });

  it("tells the page it copied, only once the clipboard took the text", async () => {
    const onCopied = vi.fn();
    render(<CopyablePrompt text={PROMPT} copyWhat="Agent prompt" onCopied={onCopied} />);
    fireEvent.click(block(), { clientX: 5, clientY: 5 });
    expect(onCopied).not.toHaveBeenCalled();
    await settle();
    expect(onCopied).toHaveBeenCalledTimes(1);
  });

  it("says what a click does: a hover label, a pointer cursor and a highlight", () => {
    render(<CopyablePrompt text={PROMPT} copyWhat="Agent prompt" />);
    expect(block()).toHaveClass("cursor-pointer");
    expect(block().className).toContain("hover:shadow");
    const hint = block().querySelector("[data-copyable-prompt-hint]") as HTMLElement;
    expect(hint).toHaveTextContent("Click to copy");
    // Kept out of a drag-select, so it never rides along in the copied text.
    expect(hint).toHaveClass("select-none");
  });
});

describe("a selection is not a copy", () => {
  function selectIn(element: Node) {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  }

  it("copies nothing when text inside the block is selected", async () => {
    render(<CopyablePrompt text={PROMPT} copyWhat="Agent prompt" />);
    selectIn(screen.getByText(PROMPT));
    expect(window.getSelection()!.toString()).toBe(PROMPT);
    fireEvent.click(block(), { clientX: 5, clientY: 5 });
    await settle();
    expect(writeText).not.toHaveBeenCalled();
    expect(screen.queryByText("Copied!")).toBeNull();
  });

  it("copies again once the selection is gone, and when the selection is elsewhere on the page", async () => {
    render(
      <>
        <p>Some other words</p>
        <CopyablePrompt text={PROMPT} copyWhat="Agent prompt" />
      </>,
    );
    selectIn(screen.getByText("Some other words"));
    fireEvent.click(block(), { clientX: 5, clientY: 5 });
    await settle();
    expect(writeText).toHaveBeenCalledTimes(1);

    selectIn(screen.getByText(PROMPT));
    fireEvent.click(block(), { clientX: 5, clientY: 5 });
    await settle();
    expect(writeText).toHaveBeenCalledTimes(1);
    window.getSelection()!.removeAllRanges();
    fireEvent.click(block(), { clientX: 5, clientY: 5 });
    await settle();
    expect(writeText).toHaveBeenCalledTimes(2);
  });
});

describe("keyboard", () => {
  it("is in the tab order and named as a button", () => {
    render(<CopyablePrompt text={PROMPT} copyWhat="Agent prompt" />);
    expect(block()).toHaveAttribute("tabindex", "0");
    block().focus();
    expect(document.activeElement).toBe(block());
  });

  it.each([
    ["Enter", "Enter"],
    ["Space", " "],
  ])("%s copies the whole text", async (_name, key) => {
    render(<CopyablePrompt text={PROMPT} copyWhat="Agent prompt" />);
    const notPrevented = fireEvent.keyDown(block(), { key });
    await settle();
    expect(writeText).toHaveBeenCalledExactlyOnceWith(PROMPT);
    // Space must not also scroll the page.
    expect(notPrevented).toBe(false);
  });

  it("ignores other keys", async () => {
    render(<CopyablePrompt text={PROMPT} copyWhat="Agent prompt" />);
    fireEvent.keyDown(block(), { key: "a" });
    fireEvent.keyDown(block(), { key: "Tab" });
    await settle();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("copies even with text selected, since a key press is not the end of a drag", async () => {
    render(<CopyablePrompt text={PROMPT} copyWhat="Agent prompt" />);
    const range = document.createRange();
    range.selectNodeContents(screen.getByText(PROMPT));
    window.getSelection()!.addRange(range);
    fireEvent.keyDown(block(), { key: "Enter" });
    await settle();
    expect(writeText).toHaveBeenCalledTimes(1);
  });
});

describe("the confirmation", () => {
  it("shows Copied! at the pointer, changes the hint to Copied, and goes after its time", async () => {
    vi.useFakeTimers();
    render(<CopyablePrompt text={PROMPT} copyWhat="Agent prompt" />);
    fireEvent.click(block(), { clientX: 300, clientY: 500 });
    await settle();

    const popup = screen.getByText("Copied!");
    expect(popup).toHaveClass("fixed");
    expect(popup.style.left).toBe("300px");
    expect(block().querySelector("[data-copyable-prompt-hint]")).toHaveTextContent("Copied");

    act(() => void vi.advanceTimersByTime(COPIED_POPUP_MS));
    expect(screen.queryByText("Copied!")).toBeNull();
    expect(block().querySelector("[data-copyable-prompt-hint]")).toHaveTextContent("Click to copy");
  });

  it("shows for a key press too, where there is no pointer", async () => {
    render(<CopyablePrompt text={PROMPT} copyWhat="Agent prompt" />);
    fireEvent.keyDown(block(), { key: "Enter" });
    await settle();
    expect(screen.getByText("Copied!")).toBeTruthy();
  });

  it("is announced once to a screen reader, through a live region that was already there", async () => {
    vi.useFakeTimers();
    render(<CopyablePrompt text={PROMPT} copyWhat="Agent prompt" />);
    const region = screen.getByRole("status");
    expect(region).toHaveTextContent("");
    fireEvent.click(block(), { clientX: 5, clientY: 5 });
    await settle();
    // The same element, now holding the word; the visible pill stays out of the tree so it is not said twice.
    expect(screen.getByRole("status")).toBe(region);
    expect(region).toHaveTextContent("Copied");
    expect(screen.getAllByRole("status")).toHaveLength(1);
    act(() => void vi.advanceTimersByTime(COPIED_POPUP_MS));
    expect(region).toHaveTextContent("");
  });

  it("never says Copied when the clipboard refuses, and hands the person a box to copy from", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    const prompt = vi.spyOn(window, "prompt").mockReturnValue(null);
    const onCopied = vi.fn();
    render(<CopyablePrompt text={PROMPT} copyWhat="Agent prompt" onCopied={onCopied} />);
    fireEvent.click(block(), { clientX: 5, clientY: 5 });
    await settle();
    expect(prompt).toHaveBeenCalledWith("Copy the agent prompt:", PROMPT);
    expect(screen.queryByText("Copied!")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("");
    expect(onCopied).not.toHaveBeenCalled();
  });
});
