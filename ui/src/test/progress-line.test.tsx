/** @vitest-environment jsdom */

import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProgressLine } from "@/components/assistant-ui/thread/ProgressLine";
import type { ProgressEntry } from "@/lib/progress-entries";
import {
  PROGRESS_DISSOLVE_MS,
  PROGRESS_HOLD_LONG_MS,
  PROGRESS_HOLD_SHORT_MS,
  pickNextEntry,
  progressHoldFor,
} from "@/lib/progress-queue";

const note = (id: string, label: string): ProgressEntry => ({ id, kind: "note", label, status: "done" });
const tool = (id: string, label: string, status: ProgressEntry["status"] = "running"): ProgressEntry => ({
  id,
  kind: "tool",
  label,
  status,
  tool: { toolName: "read" },
});
const thinking: ProgressEntry = {
  id: "tail:thinking",
  kind: "thinking",
  label: "Thinking",
  status: "running",
  transient: true,
};

function shownLabel(): string | null {
  const line = screen.queryByTestId("progress-line");
  if (!line) return null;
  const current = line.querySelector<HTMLElement>("[data-entry-id]");
  return current?.textContent ?? null;
}

describe("pickNextEntry", () => {
  it("starts at the newest step, then shows the steps in order, one at a time", () => {
    const entries = [tool("a", "A", "done"), tool("b", "B", "done"), tool("c", "C")];
    expect(pickNextEntry(entries, null)?.id).toBe("c");
    expect(pickNextEntry(entries, "a")?.id).toBe("b");
    expect(pickNextEntry(entries, "c")?.id).toBe("c");
    expect(pickNextEntry(entries, "gone")?.id).toBe("c");
  });

  it("only shows a transient tail when it is the newest thing", () => {
    expect(pickNextEntry([tool("a", "A", "done"), thinking], "a")?.id).toBe("tail:thinking");
    expect(pickNextEntry([thinking, tool("a", "A")], "tail:thinking")?.id).toBe("a");
  });

  it("skips the oldest tool steps when far behind, but never a note", () => {
    const entries = [
      note("n0", "First note"),
      ...Array.from({ length: 9 }, (_, i) => tool(`t${i}`, `Tool ${i}`, "done")),
      tool("t9", "Tool 9"),
    ];
    expect(pickNextEntry(entries, "n0")?.id).toBe("t4");
    const withLateNote = [...entries.slice(0, 5), note("n1", "Late note"), ...entries.slice(5)];
    expect(pickNextEntry(withLateNote, "n0")?.id).toBe("n1");
  });
});

describe("progressHoldFor", () => {
  it("holds a short label 700 ms, a long one 1.5 s, and scales between", () => {
    expect(progressHoldFor(tool("a", "Reading file · a.md"))).toBe(PROGRESS_HOLD_SHORT_MS);
    expect(progressHoldFor(thinking)).toBe(PROGRESS_HOLD_SHORT_MS);
    expect(progressHoldFor(note("n", "Comparing every flight and hotel for the whole of October, then pricing them"))).toBe(
      PROGRESS_HOLD_LONG_MS,
    );
    const middle = progressHoldFor(note("n", "Checking your calendar for October"));
    expect(middle).toBeGreaterThan(PROGRESS_HOLD_SHORT_MS);
    expect(middle).toBeLessThan(PROGRESS_HOLD_LONG_MS);
    expect(progressHoldFor(null)).toBe(0);
  });
});

describe("ProgressLine", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the first step at once, with a live region and a spinner", () => {
    render(<ProgressLine entries={[thinking]} active />);
    const line = screen.getByRole("status");
    expect(line).toHaveAttribute("aria-live", "polite");
    expect(line.querySelector(".progress-line__spinner")).not.toBeNull();
    expect(shownLabel()).toBe("Thinking");
    // The line as a whole blurs in once; the steps only slide and fade.
    expect(line).toHaveClass("progress-line--appear");
    // The line is a flex child of the footer layer. Without w-full it shrinks
    // to its spinner and the stage is 0px wide, which clips every label
    // (measured in headless Chromium on 2026-09-04: stage 0px, then 578px).
    expect(line).toHaveClass("w-full");
  });

  it("swaps a short step for the next one after the short hold", () => {
    const { rerender } = render(<ProgressLine entries={[tool("a", "Reading file · a.md")]} active />);
    expect(shownLabel()).toBe("Reading file · a.md");

    rerender(<ProgressLine entries={[tool("a", "Reading file · a.md", "done"), tool("b", "Searching the web")]} active />);
    expect(shownLabel()).toBe("Reading file · a.md");
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS - 1);
    });
    expect(shownLabel()).toBe("Reading file · a.md");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(shownLabel()).toBe("Searching the web");
    // The outgoing step is still mounted, sliding out, and the incoming one
    // waits for it (the after-exit class delays its entrance).
    expect(screen.getByText("Reading file · a.md").closest(".progress-line__item--exit")).not.toBeNull();
    expect(screen.getByText("Searching the web").closest("[data-entry-id]")).toHaveClass(
      "progress-line__item--enter-after-exit",
    );
  });

  it("brings the first step in with no wait", () => {
    render(<ProgressLine entries={[tool("a", "Reading file · a.md")]} active />);
    expect(screen.getByText("Reading file · a.md").closest("[data-entry-id]")).not.toHaveClass(
      "progress-line__item--enter-after-exit",
    );
  });

  it("holds a long sentence for its full time before the next step", () => {
    const long = note("n0", "Comparing every flight and hotel for the whole of October, then pricing them");
    const { rerender } = render(<ProgressLine entries={[long]} active />);
    expect(shownLabel()).toBe(long.label);

    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
    });
    rerender(<ProgressLine entries={[long, tool("a", "Reading file · a.md")]} active />);
    expect(shownLabel()).toBe(long.label);

    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_LONG_MS - PROGRESS_HOLD_SHORT_MS - 1);
    });
    expect(shownLabel()).toBe(long.label);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(shownLabel()).toBe("Reading file · a.md");
  });

  it("refreshes a step's words in place while it is still arriving", () => {
    const partial = (label: string): ProgressEntry => ({ id: "note:0", kind: "note", label, status: "running", partial: true });
    const { rerender } = render(<ProgressLine entries={[partial("Comparing fli")]} active />);
    const before = screen.getByTestId("progress-line").querySelector("[data-entry-id]");
    rerender(<ProgressLine entries={[partial("Comparing flights")]} active />);
    expect(shownLabel()).toBe("Comparing flights");
    expect(screen.getByTestId("progress-line").querySelector("[data-entry-id]")).toBe(before);
  });

  it("blurs away when the run ends, even mid-hold, and then unmounts", () => {
    const { rerender } = render(<ProgressLine entries={[note("n0", "Comparing flights")]} active />);
    rerender(<ProgressLine entries={[note("n0", "Comparing flights")]} active={false} />);
    expect(screen.getByTestId("progress-line")).toHaveClass("progress-line--dissolve");
    act(() => {
      vi.advanceTimersByTime(PROGRESS_DISSOLVE_MS);
    });
    expect(screen.queryByTestId("progress-line")).toBeNull();
  });
});
