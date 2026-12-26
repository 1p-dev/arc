/** @vitest-environment jsdom */

import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProgressLine } from "@/components/assistant-ui/thread/ProgressLine";
import { ProgressLog } from "@/components/assistant-ui/thread/ProgressLog";
import { buildProgressEntries, type ProgressEntry } from "@/lib/progress-entries";
import {
  PROGRESS_DISSOLVE_MS,
  PROGRESS_MOTION,
  ProgressLineController,
  acquireSequence,
  releaseSequence,
  resetSequencesForTest,
  type ProgressStage,
} from "@/lib/progress-line-motion";
import {
  PROGRESS_FAST_HOLD_MS,
  PROGRESS_HOLD_LONG_MS,
  PROGRESS_HOLD_SHORT_MS,
  PROGRESS_LONG_QUEUE_STEPS,
  PROGRESS_STALE_STEP_MS,
  backlogToSkip,
  countQueued,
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

/** Resolve the promise jobs queued so far (no timers). */
const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

describe("pickNextEntry", () => {
  const seen = (...ids: string[]) => new Set(ids);

  it("starts at the newest step, then shows the unshown steps in order", () => {
    const entries = [tool("a", "A", "done"), tool("b", "B", "done"), tool("c", "C")];
    expect(pickNextEntry(entries, seen(), null)?.id).toBe("c");
    expect(pickNextEntry(entries, seen("a"), "a")?.id).toBe("b");
    expect(pickNextEntry(entries, seen("a", "b", "c"), "c")?.id).toBe("c");
  });

  it("gives a late arrival that lands before the step on show its turn", () => {
    const thought: ProgressEntry = { id: "thinking:0", kind: "thinking", label: "Planning the search", status: "done" };
    const entries = [note("n0", "Note"), thought, tool("a", "A")];
    expect(pickNextEntry(entries, seen("n0", "a"), "a")?.id).toBe("thinking:0");
  });

  it("only shows a transient tail when it is the newest thing, and lets it come round again", () => {
    expect(pickNextEntry([tool("a", "A", "done"), thinking], seen("a"), "a")?.id).toBe("tail:thinking");
    expect(pickNextEntry([thinking, tool("a", "A")], seen("tail:thinking"), "tail:thinking")?.id).toBe("a");
    // Shown before, but newest again after another tool: due again.
    expect(pickNextEntry([tool("a", "A", "done"), tool("b", "B", "done"), thinking], seen("a", "b", "tail:thinking"), "b")?.id).toBe("tail:thinking");
    // Already on show: nothing to do.
    expect(pickNextEntry([tool("a", "A", "done"), thinking], seen("a", "tail:thinking"), "tail:thinking")?.id).toBe("tail:thinking");
  });

  it("drops the queue and says Writing once the answer is streaming", () => {
    const writing: ProgressEntry = { id: "tail:writing", kind: "thinking", label: "Writing", status: "running", transient: true };
    const entries = [tool("a", "A", "done"), tool("b", "B", "done"), tool("c", "C", "done"), writing];
    expect(pickNextEntry(entries, seen("a"), "a")?.id).toBe("tail:writing");
  });

  it("shows every step in order even when far behind", () => {
    const entries = [
      note("n0", "First note"),
      ...Array.from({ length: 9 }, (_, i) => tool(`t${i}`, `Tool ${i}`, "done")),
      tool("t9", "Tool 9"),
    ];
    expect(pickNextEntry(entries, seen("n0"), "n0")?.id).toBe("t0");
    expect(pickNextEntry(entries, seen("n0", "t0", "t1", "t2", "t3"), "t3")?.id).toBe("t4");
  });
});

describe("progressHoldFor", () => {
  it("holds a short label 2.5 s, a long one 3 s, and scales between; the Thinking tail only half a second", () => {
    expect(PROGRESS_HOLD_SHORT_MS).toBe(2500);
    expect(PROGRESS_HOLD_LONG_MS).toBe(3000);
    expect(progressHoldFor(tool("a", "Reading file · a.md"))).toBe(PROGRESS_HOLD_SHORT_MS);
    expect(progressHoldFor(thinking)).toBe(PROGRESS_FAST_HOLD_MS);
    expect(progressHoldFor(note("n", "Comparing every flight and hotel for the whole of October, then pricing them"))).toBe(
      PROGRESS_HOLD_LONG_MS,
    );
    const middle = progressHoldFor(note("n", "Checking your calendar for October"));
    expect(middle).toBeGreaterThan(PROGRESS_HOLD_SHORT_MS);
    expect(middle).toBeLessThan(PROGRESS_HOLD_LONG_MS);
    expect(progressHoldFor(null)).toBe(0);
  });
});

/** A stage that records the sequence and lets the test land each motion. */
function recordingStage() {
  const log: string[] = [];
  const pending: (() => void)[] = [];
  const stage: ProgressStage = {
    setEntry(entry) {
      log.push(`set:${entry?.label ?? ""}`);
    },
    settle() {
      log.push("settle");
    },
    hide() {
      log.push("hide");
    },
    enter() {
      log.push("enter");
      return new Promise<void>((resolve) => {
        pending.push(() => {
          log.push("entered");
          resolve();
        });
      });
    },
    exit() {
      log.push("exit");
      return new Promise<void>((resolve) => {
        pending.push(() => {
          log.push("exited");
          resolve();
        });
      });
    },
    sweep(entry) {
      log.push(`sweep:${entry.label}`);
      return new Promise<void>((resolve) => {
        pending.push(() => {
          log.push("swept");
          resolve();
        });
      });
    },
  };
  const land = async () => {
    const next = pending.shift();
    next?.();
    await flush();
  };
  return { stage, log, land, inFlight: () => pending.length };
}

describe("ProgressLineController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows the first step: words, then the entrance", async () => {
    const { stage, log, land } = recordingStage();
    const controller = new ProgressLineController(stage);
    controller.offer([tool("a", "Reading file · a.md")]);
    expect(log).toEqual(["set:Reading file · a.md", "enter"]);
    await land();
    expect(log).toEqual(["set:Reading file · a.md", "enter", "entered"]);
    expect(controller.shown?.id).toBe("a");
  });

  it("finishes the exit before the words change, and changes the words before the entrance", async () => {
    const { stage, log, land, inFlight } = recordingStage();
    const controller = new ProgressLineController(stage);
    controller.offer([tool("a", "Reading file · a.md")]);
    await land();
    controller.offer([tool("a", "Reading file · a.md", "done"), tool("b", "Searching the web")]);
    // Still inside the hold: nothing moves yet.
    expect(log.slice(3)).toEqual([]);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
    });
    expect(log.slice(3)).toEqual(["exit"]);
    // The words do not change and nothing enters while the exit is in flight.
    expect(inFlight()).toBe(1);
    await land();
    expect(log.slice(3)).toEqual(["exit", "exited", "set:Searching the web", "enter"]);
    await land();
    expect(log.slice(3)).toEqual(["exit", "exited", "set:Searching the web", "enter", "entered"]);
  });

  it("holds a long sentence for its full time before leaving", async () => {
    const { stage, log, land } = recordingStage();
    const controller = new ProgressLineController(stage);
    const long = note("n0", "Comparing every flight and hotel for the whole of October, then pricing them");
    controller.offer([long]);
    await land();
    controller.offer([long, tool("a", "Reading file · a.md")]);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_LONG_MS - 1);
    });
    expect(log.filter((line) => line === "exit")).toHaveLength(0);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(log.filter((line) => line === "exit")).toHaveLength(1);
  });

  it("refreshes a step's words in place while it is still arriving", async () => {
    const { stage, log, land } = recordingStage();
    const controller = new ProgressLineController(stage);
    const partial = (label: string): ProgressEntry => ({ id: "note:0", kind: "note", label, status: "running", partial: true });
    controller.offer([partial("Comparing fli")]);
    await land();
    controller.offer([partial("Comparing flights")]);
    expect(log.slice(3)).toEqual(["set:Comparing flights"]);
  });

  it("shows a thought that arrives late, before the step on show", async () => {
    const { stage, log, land } = recordingStage();
    const controller = new ProgressLineController(stage);
    controller.offer([tool("a", "A")]);
    await land();
    const thought: ProgressEntry = { id: "thinking:0", kind: "thinking", label: "Planning the search", status: "done" };
    controller.offer([thought, tool("a", "A")]);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
    });
    await land();
    expect(log.slice(-2)).toEqual(["set:Planning the search", "enter"]);
  });

  it("says Thinking first, then another phrase each time round, never the same twice running", async () => {
    const { stage, log, land } = recordingStage();
    // random() = 0 picks the first phrase other than the one in use.
    const controller = new ProgressLineController(stage, { random: () => 0 });
    const round = async (id: string) => {
      controller.offer([tool(id, id)]);
      act(() => {
        vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
      });
      await land(); // the thinking tail leaves
      await land(); // the tool arrives
      controller.offer([tool(id, id, "done"), thinking]);
      act(() => {
        vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
      });
      await land(); // the tool leaves
      await land(); // the tail arrives
    };
    controller.offer([thinking]);
    await land();
    expect(controller.shown?.label).toBe("Thinking");
    await round("a");
    expect(controller.shown?.label).toBe("Still thinking");
    await round("b");
    // "Still thinking" is in use, so the first other phrase is "Thinking".
    expect(controller.shown?.label).toBe("Thinking");
    // A fresh copy of the tail from the next render keeps the phrase in use.
    controller.offer([tool("b", "b", "done"), { ...thinking }]);
    expect(controller.shown?.label).toBe("Thinking");
    expect(log.filter((line) => line === "set:Thinking")).toHaveLength(2);
  });

  it("re-reads the entries after an exit and shows what is next then", async () => {
    const { stage, log, land } = recordingStage();
    const controller = new ProgressLineController(stage);
    controller.offer([tool("a", "A")]);
    await land();
    controller.offer([tool("a", "A", "done"), tool("b", "B")]);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
    });
    expect(log.at(-1)).toBe("exit");
    // While A leaves, B completes and C starts. B is still next in order.
    controller.offer([tool("a", "A", "done"), tool("b", "B", "done"), tool("c", "C")]);
    await land();
    expect(log.slice(-2)).toEqual(["set:B", "enter"]);
    await land();
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
    });
    await land();
    expect(log.slice(-2)).toEqual(["set:C", "enter"]);
  });

  it("does nothing more once stopped", async () => {
    const { stage, log, land } = recordingStage();
    const controller = new ProgressLineController(stage);
    controller.offer([tool("a", "A")]);
    await land();
    controller.stop();
    controller.offer([tool("a", "A", "done"), tool("b", "B")]);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_LONG_MS);
    });
    expect(log.filter((line) => line === "exit")).toHaveLength(0);
  });
});

describe("the ripple", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts on words that have sat for a while and stops the moment they change", async () => {
    const { createDomStage, PROGRESS_MOTION, RIPPLE_CLASS, writeLetters } = await import("@/lib/progress-line-motion");
    const el = document.createElement("span");
    const stage = createDomStage(el, (entry) => writeLetters(el, entry?.label ?? ""));
    stage.setEntry(tool("a", "Reading file"));
    await stage.enter();
    expect(el.textContent).toBe("Reading file");
    expect(el.querySelectorAll(".progress-line__letter")).toHaveLength(11);
    expect(el.querySelectorAll(".progress-line__letter")[3].getAttribute("style")).toContain("--i: 3");
    expect(el).not.toHaveClass(RIPPLE_CLASS);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_MOTION.rippleAfterMs);
    });
    expect(el).toHaveClass(RIPPLE_CLASS);
    // A fresh copy of the same words changes nothing: the ripple goes on.
    stage.setEntry(tool("a", "Reading file", "done"));
    expect(el).toHaveClass(RIPPLE_CLASS);
    // New words while at rest: the ripple stops and re-arms for them.
    stage.setEntry(tool("b", "Searching"));
    expect(el).not.toHaveClass(RIPPLE_CLASS);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_MOTION.rippleAfterMs);
    });
    expect(el).toHaveClass(RIPPLE_CLASS);
    // Words that leave take the ripple with them.
    await stage.exit();
    expect(el).not.toHaveClass(RIPPLE_CLASS);
  });

  it("starts each letter's dip on its turn, never queued with a delay", async () => {
    // A queued animation puts its letter on a layer before it runs, which
    // turned the whole line ahead of the wave greyscale on Windows (ClearType,
    // 2026-10-08). Only the letters dipping now may be animating.
    const { createDomStage, PROGRESS_MOTION, writeLetters } = await import("@/lib/progress-line-motion");
    const started: Array<{ letter: string; options: KeyframeAnimationOptions }> = [];
    const animate = vi.fn(function (this: HTMLElement, _keyframes: Keyframe[], options: KeyframeAnimationOptions) {
      if (this.classList.contains("progress-line__letter")) started.push({ letter: this.textContent ?? "", options });
      return { finished: new Promise(() => {}), cancel() {} } as unknown as Animation;
    });
    Object.defineProperty(HTMLElement.prototype, "animate", { value: animate, configurable: true, writable: true });
    try {
      const el = document.createElement("span");
      const stage = createDomStage(el, (entry) => writeLetters(el, entry?.label ?? ""));
      stage.setEntry(tool("a", "Reading"));
      stage.settle();
      act(() => {
        // +1: fake timers run a zero delay set during a tick 1 ms later.
        vi.advanceTimersByTime(PROGRESS_MOTION.rippleAfterMs + 1);
      });
      expect(started.map((s) => s.letter)).toEqual(["R"]);
      act(() => {
        vi.advanceTimersByTime(PROGRESS_MOTION.rippleStaggerMs * 2);
      });
      expect(started.map((s) => s.letter)).toEqual(["R", "e", "a"]);
      expect(started.every((s) => !s.options.delay)).toBe(true);
      // New words stop the wave: the old letters still waiting never start.
      stage.setEntry(tool("b", "Searching"));
      act(() => {
        vi.advanceTimersByTime(PROGRESS_MOTION.rippleStaggerMs * 10);
      });
      expect(started.map((s) => s.letter)).toEqual(["R", "e", "a"]);
    } finally {
      delete (HTMLElement.prototype as { animate?: unknown }).animate;
    }
  });
});

describe("ProgressLineController hand-off", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps leaving words hidden on the new stage and lets the next arrive", async () => {
    const first = recordingStage();
    const controller = new ProgressLineController(first.stage);
    controller.offer([note("n0", "Checking your calendar")]);
    await first.land();
    controller.offer([note("n0", "Checking your calendar"), tool("a", "Searching memory")]);
    act(() => {
      vi.advanceTimersByTime(progressHoldFor(note("n0", "Checking your calendar")));
    });
    expect(first.log.at(-1)).toBe("exit");
    // The card is replaced while the note is leaving.
    const second = recordingStage();
    controller.attach(second.stage);
    expect(second.log).toEqual(["set:Checking your calendar", "hide"]);
    // The cut-short exit resolves; the next words arrive on the new stage.
    await first.land();
    expect(second.log.slice(2)).toEqual(["set:Searching memory", "enter"]);
  });
});

describe("sequence registry", () => {
  it("continues a running sequence on a new stage, with the words settled at once", async () => {
    const first = recordingStage();
    const { controller, continued } = acquireSequence("chat-1", first.stage);
    expect(continued).toBe(false);
    controller.offer([tool("a", "A")]);
    await first.land();
    const second = recordingStage();
    const again = acquireSequence("chat-1", second.stage);
    expect(again.continued).toBe(true);
    expect(again.controller).toBe(controller);
    expect(second.log).toEqual(["set:A", "settle"]);
    releaseSequence("chat-1", controller);
    const fresh = acquireSequence("chat-1", recordingStage().stage);
    expect(fresh.continued).toBe(false);
    expect(fresh.controller).not.toBe(controller);
    releaseSequence("chat-1", fresh.controller);
  });
});

describe("ProgressLine", () => {
  let key = 0;
  let sequenceKey = "chat-0";
  beforeEach(() => {
    vi.useFakeTimers();
    key += 1;
    sequenceKey = `chat-${key}`;
  });
  afterEach(() => {
    vi.useRealTimers();
    resetSequencesForTest();
  });

  function words(): HTMLElement | null {
    return screen.queryByTestId("progress-line")?.querySelector(".progress-line__words") ?? null;
  }

  it("shows the first step at once, with a live region, a spinner and one set of words", async () => {
    render(<ProgressLine entries={[thinking]} active sequenceKey={sequenceKey} />);
    await flush();
    const line = screen.getByRole("status");
    expect(line).toHaveAttribute("aria-live", "polite");
    expect(line.querySelector(".progress-line__spinner")).not.toBeNull();
    expect(words()?.textContent).toBe("Thinking");
    expect(words()?.dataset.entryId).toBe("tail:thinking");
    expect(line.querySelectorAll(".progress-line__words")).toHaveLength(1);
    // The line is a flex child of the footer layer. Without w-full it shrinks
    // to its spinner and the stage is 0px wide, which clips every label
    // (measured in headless Chromium on 2026-09-04: stage 0px, then 578px).
    expect(line).toHaveClass("w-full");
  });

  it("masks a key in the step it shows, as the log's row does", async () => {
    const sample = ["ghp", "a1B2c3D4e5F6".repeat(3)].join("_");
    const args = { command: `deploy ${"x ".repeat(30)}${sample}` };
    const entries = buildProgressEntries([{ type: "tool-call", toolCallId: "t1", toolName: "exec", args }], { isRunning: true });
    const { container } = render(
      <>
        <ProgressLine entries={entries} active sequenceKey={sequenceKey} />
        <ProgressLog entries={entries} open id="log-masked" />
      </>,
    );
    await flush();
    expect(words()?.textContent).toMatch(/^Running command · deploy .*\*{6}$/);
    expect(screen.getByRole("button", { name: /Running command/ })).toHaveTextContent("******");
    expect(container).not.toHaveTextContent("ghp_");
  });

  it("swaps the words only after the hold, in the one element", async () => {
    const { rerender } = render(<ProgressLine entries={[tool("a", "Reading file · a.md")]} active sequenceKey={sequenceKey} />);
    await flush();
    expect(words()?.textContent).toBe("Reading file · a.md");
    rerender(<ProgressLine entries={[tool("a", "Reading file · a.md", "done"), tool("b", "Searching the web")]} active sequenceKey={sequenceKey} />);
    await flush();
    expect(words()?.textContent).toBe("Reading file · a.md");
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
    });
    await flush();
    expect(words()?.textContent).toBe("Searching the web");
  });

  it("starts again from the newest step when it comes back mid-blur, dropping the old queue", async () => {
    const { rerender } = render(<ProgressLine entries={[tool("a", "A")]} active sequenceKey={sequenceKey} />);
    await flush();
    expect(words()?.textContent).toBe("A");
    rerender(<ProgressLine entries={[tool("a", "A", "done"), tool("b", "B", "done")]} active={false} sequenceKey={sequenceKey} />);
    expect(screen.getByTestId("progress-line")).toHaveClass("progress-line--dissolve");
    // The agent resumes with more calls before the blur has finished.
    rerender(
      <ProgressLine
        entries={[tool("a", "A", "done"), tool("b", "B", "done"), tool("c", "C", "done"), tool("d", "D")]}
        active
        sequenceKey={sequenceKey}
      />,
    );
    await flush();
    expect(screen.getByTestId("progress-line")).not.toHaveClass("progress-line--dissolve");
    // Back live as a new phase of work: it blurs in again and starts from
    // the newest step, the old queue dropped.
    expect(screen.getByTestId("progress-line")).toHaveClass("progress-line--appear");
    expect(words()?.textContent).toBe("D");
  });

  it("carries on the running sequence when its card is replaced under it", async () => {
    const first = render(<ProgressLine entries={[tool("a", "A")]} active sequenceKey={sequenceKey} />);
    await flush();
    expect(screen.getByTestId("progress-line")).toHaveClass("progress-line--appear");
    // Sit for a while with nothing new: no re-render, like waiting on a tool.
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    first.unmount();
    // The replacement card brings two new steps. A restarted sequence would
    // jump to the newest (C); the continued one takes B next, after A.
    render(
      <ProgressLine
        entries={[tool("a", "A", "done"), tool("b", "B", "done"), tool("c", "C")]}
        active
        sequenceKey={sequenceKey}
      />,
    );
    await flush();
    const line = screen.getByTestId("progress-line");
    expect(line).not.toHaveClass("progress-line--appear");
    expect(words()?.textContent).toBe("B");
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
    });
    await flush();
    expect(words()?.textContent).toBe("C");
  });

  it("a line that mounts a frame early just continues the running sequence, no restart, no blur", async () => {
    const first = render(<ProgressLine entries={[tool("a", "A")]} active sequenceKey={sequenceKey} />);
    await flush();
    first.unmount();
    // The replacement card's line mounts before its message is marked running.
    const { rerender } = render(
      <ProgressLine entries={[tool("a", "A", "done"), tool("b", "B", "done"), tool("c", "C")]} active={false} sequenceKey={sequenceKey} />,
    );
    rerender(
      <ProgressLine entries={[tool("a", "A", "done"), tool("b", "B", "done"), tool("c", "C")]} active sequenceKey={sequenceKey} />,
    );
    await flush();
    const line = screen.getByTestId("progress-line");
    expect(line).not.toHaveClass("progress-line--appear");
    // Continued, not restarted: A stays for its hold, then B, not C.
    expect(words()?.textContent).toBe("A");
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
    });
    await flush();
    expect(words()?.textContent).toBe("B");
  });

  it("a hand-off blip (inactive then active again on the same line) restarts nothing", async () => {
    const { rerender } = render(<ProgressLine entries={[note("n0", "Repeating the sequence")]} active sequenceKey={sequenceKey} />);
    await flush();
    expect(words()?.textContent).toBe("Repeating the sequence");
    // For one frame the card is not the last message while the thread runs.
    rerender(
      <ProgressLine
        entries={[note("n0", "Repeating the sequence"), tool("a", "Searching memory")]}
        active={false}
        handoff
        sequenceKey={sequenceKey}
      />,
    );
    rerender(
      <ProgressLine
        entries={[note("n0", "Repeating the sequence"), tool("a", "Searching memory")]}
        active
        sequenceKey={sequenceKey}
      />,
    );
    await flush();
    const line = screen.getByTestId("progress-line");
    expect(line).not.toHaveClass("progress-line--dissolve");
    // Still the note, for its hold; the tool queues behind it as before.
    expect(words()?.textContent).toBe("Repeating the sequence");
    act(() => {
      vi.advanceTimersByTime(progressHoldFor(note("n0", "Repeating the sequence")));
    });
    await flush();
    expect(words()?.textContent).toBe("Searching memory");
  });

  it("blurs away when the run ends, even mid-hold, and then unmounts", async () => {
    const { rerender } = render(<ProgressLine entries={[note("n0", "Comparing flights")]} active sequenceKey={sequenceKey} />);
    await flush();
    rerender(<ProgressLine entries={[note("n0", "Comparing flights")]} active={false} sequenceKey={sequenceKey} />);
    expect(screen.getByTestId("progress-line")).toHaveClass("progress-line--dissolve");
    act(() => {
      vi.advanceTimersByTime(PROGRESS_DISSOLVE_MS);
    });
    expect(screen.queryByTestId("progress-line")).toBeNull();
  });
});

describe("a gateway interruption on the line", () => {
  const seen = (...ids: string[]) => new Set(ids);
  const interrupted: ProgressEntry = {
    id: "tail:interrupted",
    kind: "thinking",
    label: "Gateway interrupted",
    status: "failed",
    transient: true,
  };

  it("pre-empts every queued step, and gives way to the run's own tail when the connection is back", () => {
    const entries = [tool("a", "A", "done"), tool("b", "B", "done"), tool("c", "C", "done"), interrupted];
    expect(pickNextEntry(entries, seen("a"), "a")?.id).toBe("tail:interrupted");
    const restored = [tool("a", "A", "done"), tool("b", "B", "done"), tool("c", "C", "done"), thinking];
    expect(pickNextEntry(restored, seen("a", "tail:interrupted"), "tail:interrupted")?.id).toBe("b");
    expect(pickNextEntry([tool("a", "A", "done"), thinking], seen("a", "tail:interrupted"), "tail:interrupted")?.id).toBe(
      "tail:thinking",
    );
  });
});

const reasoning = (id: string, label = "Planning the search"): ProgressEntry => ({
  id,
  kind: "thinking",
  label,
  status: "done",
});

describe("a long queue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds a step whole until three real steps wait, then every step holds 500 ms", () => {
    const entry = note("n", "Comparing every flight and hotel for the whole of October, then pricing them");
    expect(progressHoldFor(entry, 0)).toBe(PROGRESS_HOLD_LONG_MS);
    expect(progressHoldFor(entry, PROGRESS_LONG_QUEUE_STEPS - 1)).toBe(PROGRESS_HOLD_LONG_MS);
    expect(progressHoldFor(entry, PROGRESS_LONG_QUEUE_STEPS)).toBe(PROGRESS_FAST_HOLD_MS);
    expect(progressHoldFor(tool("a", "A"), 50)).toBe(PROGRESS_FAST_HOLD_MS);
    expect(PROGRESS_FAST_HOLD_MS).toBe(500);
  });

  it("counts only real steps: waiting Thinking steps never make a queue long", () => {
    const seen = new Set(["a"]);
    const entries = [tool("a", "A", "done"), reasoning("t1"), reasoning("t2"), tool("b", "B"), thinking];
    expect(countQueued(entries, seen, "a")).toBe(1);
    expect(backlogToSkip(entries, seen, "a")).toEqual([]);
  });

  it("goes by at 500 ms a step", async () => {
    const { stage, log, land } = recordingStage();
    const controller = new ProgressLineController(stage);
    controller.offer([tool("a", "Reading file · a.md")]);
    await land();
    controller.offer([tool("a", "Reading file · a.md", "done"), tool("b", "B"), tool("c", "C"), tool("d", "D")]);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_FAST_HOLD_MS - 1);
    });
    expect(log.slice(3)).toEqual([]);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(log.slice(3)).toEqual(["exit"]);
    await land();
    await land();
    // B is on show with two behind it: short of a long queue, so a whole hold.
    expect(controller.shown?.id).toBe("b");
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS - 1);
    });
    expect(log.at(-1)).toBe("entered");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(log.at(-1)).toBe("exit");
  });
});

describe("skipping a deep backlog", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("skips the waiting Thinking steps first, then the oldest real steps beyond the limit", () => {
    const seen = new Set(["a"]);
    const real = ["b", "c", "d", "e", "f", "g", "h"].map((id) => tool(id, id.toUpperCase()));
    const burst = [tool("a", "A", "done"), reasoning("t1"), ...real.slice(0, 3), reasoning("t2"), ...real.slice(3)];
    // Seven real steps wait: both thoughts go, and the three oldest real steps with them.
    expect(backlogToSkip(burst, seen, "a").map((entry) => entry.id)).toEqual(["t1", "t2", "b", "c", "d"]);
    // Three real steps wait (a long queue, within the limit): only the thoughts go.
    const three = [tool("a", "A", "done"), reasoning("t1"), ...real.slice(0, 3), reasoning("t2")];
    expect(backlogToSkip(three, seen, "a").map((entry) => entry.id)).toEqual(["t1", "t2"]);
    // Two real steps wait: not long, nothing is skipped.
    expect(backlogToSkip([tool("a", "A", "done"), reasoning("t1"), ...real.slice(0, 2)], seen, "a")).toEqual([]);
    // A transient tail is never queued, so it never counts.
    expect(backlogToSkip([...three, thinking], seen, "a").map((entry) => entry.id)).toEqual(["t1", "t2"]);
  });

  it("shows the newest steps of a burst and lets the skipped ones go for good", async () => {
    const { stage, land } = recordingStage();
    const controller = new ProgressLineController(stage);
    controller.offer([tool("a", "A")]);
    await land();
    const ids = ["b", "c", "d", "e", "f", "g", "h"];
    controller.offer([tool("a", "A", "done"), reasoning("t1"), ...ids.map((id) => tool(id, id.toUpperCase()))]);
    // The thought and B, C, D are skipped at once; four real steps remain.
    const shownOrder: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      act(() => {
        vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
      });
      await land();
      await land();
      const id = controller.shown?.id;
      if (id && shownOrder.at(-1) !== id) shownOrder.push(id);
    }
    expect(shownOrder).toEqual(["e", "f", "g", "h"]);
  });
});

describe("a step that has waited too long", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is shown next, ahead of the others, once it is over 5 s old", () => {
    const seen = new Set(["a"]);
    const entries = [tool("a", "A", "done"), reasoning("t1"), tool("b", "B"), tool("c", "C")];
    const at = (b: number, c: number) =>
      new Map([
        ["t1", 0],
        ["b", b],
        ["c", c],
      ]);
    // Nothing is stale yet: the first waiting entry goes first.
    expect(pickNextEntry(entries, seen, "a", { at: at(0, 0), now: PROGRESS_STALE_STEP_MS })?.id).toBe("t1");
    // C is over 5 s old and B is not: C jumps B, and the thought too.
    expect(pickNextEntry(entries, seen, "a", { at: at(5000, 0), now: 5001 })?.id).toBe("c");
    // Exactly 5 s is not yet over 5 s.
    expect(pickNextEntry(entries, seen, "a", { at: at(5000, 0), now: 5000 })?.id).toBe("t1");
  });

  it("never lifts a Thinking step, however old", () => {
    const seen = new Set(["a"]);
    const entries = [tool("a", "A", "done"), tool("b", "B"), reasoning("t1")];
    const at = new Map([
      ["b", 4000],
      ["t1", 0],
    ]);
    expect(pickNextEntry(entries, seen, "a", { at, now: 9000 })?.id).toBe("b");
    // The only waiting step is a thought: it waits its turn like any other.
    const lone = [tool("a", "A", "done"), reasoning("t1"), tool("b", "B")];
    expect(pickNextEntry(lone, seen, "a", { at: new Map([["t1", 0], ["b", 8000]]), now: 9000 })?.id).toBe("t1");
  });

  it("jumps the queue on the line: an old step goes first once the hold ends", async () => {
    const { stage, land } = recordingStage();
    const controller = new ProgressLineController(stage);
    controller.offer([note("n0", "Comparing every flight and hotel for the whole of October, then pricing them")]);
    await land();
    controller.offer([
      note("n0", "Comparing every flight and hotel for the whole of October, then pricing them"),
      reasoning("t1"),
      tool("b", "B"),
    ]);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_STALE_STEP_MS + 1);
    });
    await land();
    await land();
    // The thought came first in order, but B had waited over 5 s: B is shown.
    expect(controller.shown?.id).toBe("b");
  });
});

describe("a step stays on the line before Thinking", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds one step about 2.5 s, then falls back to Thinking", async () => {
    const { stage, log, land } = recordingStage();
    const controller = new ProgressLineController(stage);
    controller.offer([tool("a", "Reading file · a.md")]);
    await land();
    // The tool finishes at once; the tail is all that is queued behind it.
    controller.offer([tool("a", "Reading file · a.md", "done"), thinking]);
    act(() => {
      vi.advanceTimersByTime(2499);
    });
    expect(controller.shown?.id).toBe("a");
    expect(log.filter((line) => line === "exit")).toHaveLength(0);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    await land();
    await land();
    expect(controller.shown?.label).toBe("Thinking");
  });

  it("moves through back-to-back steps without a Thinking flash between them", async () => {
    const { stage, log, land } = recordingStage();
    const controller = new ProgressLineController(stage);
    controller.offer([tool("a", "Reading file · a.md")]);
    await land();
    controller.offer([tool("a", "Reading file · a.md", "done"), tool("b", "Searching the web"), thinking]);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
    });
    await land();
    await land();
    expect(controller.shown?.id).toBe("b");
    controller.offer([tool("a", "Reading file · a.md", "done"), tool("b", "Searching the web", "done"), tool("c", "Writing notes"), thinking]);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
    });
    await land();
    await land();
    expect(controller.shown?.id).toBe("c");
    expect(log.filter((line) => line === "set:Thinking")).toHaveLength(0);
  });

  it("keeps up with a burst: faster than 2.5 s a step, ending on the newest", async () => {
    const { stage, land } = recordingStage();
    const controller = new ProgressLineController(stage);
    controller.offer([tool("a", "A")]);
    await land();
    controller.offer([tool("a", "A", "done"), tool("b", "B"), tool("c", "C"), thinking]);
    let elapsed = 0;
    while (controller.shown?.id !== "c" && elapsed < 10000) {
      act(() => {
        vi.advanceTimersByTime(100);
      });
      elapsed += 100;
      await land();
      await land();
    }
    expect(controller.shown?.id).toBe("c");
    // Two waiting behind A (half the hold), one behind B (whole, but the last): under 2.5 s each.
    expect(elapsed).toBeLessThanOrEqual(PROGRESS_HOLD_SHORT_MS * 2);
  });

  it("says Thinking after a quiet gap, and a new step leaves it after its short hold", async () => {
    const { stage, land } = recordingStage();
    const controller = new ProgressLineController(stage);
    controller.offer([tool("a", "A")]);
    await land();
    controller.offer([tool("a", "A", "done"), thinking]);
    expect(controller.shown?.id).toBe("a");
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
    });
    await land();
    await land();
    expect(controller.shown?.label).toBe("Thinking");
    controller.offer([tool("a", "A", "done"), tool("b", "B"), thinking]);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_FAST_HOLD_MS);
    });
    await land();
    await land();
    expect(controller.shown?.id).toBe("b");
  });
});

describe("the thinking line's sweep", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sweeps to another phrasing after 7 s at rest, again after the next 7 s, and never on another line", async () => {
    const { stage, log, land } = recordingStage();
    const controller = new ProgressLineController(stage, { random: () => 0 });
    controller.offer([thinking]);
    await land();
    expect(controller.shown?.label).toBe("Thinking");
    act(() => {
      vi.advanceTimersByTime(PROGRESS_MOTION.thinkingRefreshMs - 1);
    });
    expect(log.filter((line) => line.startsWith("sweep:"))).toEqual([]);
    await act(async () => {
      vi.advanceTimersByTime(1);
      await flush();
    });
    const first = log.filter((line) => line.startsWith("sweep:"));
    expect(first).toHaveLength(1);
    expect(first[0]).not.toBe("sweep:Thinking");
    expect(controller.shown?.label).toBe(first[0]?.slice("sweep:".length));
    await land();
    // The same words offered again change nothing.
    controller.offer([thinking]);
    expect(log.filter((line) => line.startsWith("set:"))).toHaveLength(1);
    await act(async () => {
      vi.advanceTimersByTime(PROGRESS_MOTION.thinkingRefreshMs);
      await flush();
    });
    expect(log.filter((line) => line.startsWith("sweep:"))).toHaveLength(2);
    await land();
    // A tool takes over: no sweep on its words.
    controller.offer([tool("a", "Reading file · a.md")]);
    act(() => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS);
    });
    await land();
    await land();
    expect(controller.shown?.id).toBe("a");
    await act(async () => {
      vi.advanceTimersByTime(PROGRESS_MOTION.thinkingRefreshMs * 2);
      await flush();
    });
    expect(log.filter((line) => line.startsWith("sweep:"))).toHaveLength(2);
  });

  it("writes the new letters in place on the DOM stage and takes the old copy away", async () => {
    const { createDomStage, writeLetters } = await import("@/lib/progress-line-motion");
    const stage_el = document.createElement("span");
    stage_el.className = "relative";
    const el = document.createElement("span");
    stage_el.append(el);
    document.body.append(stage_el);
    const stage = createDomStage(el, (entry) => writeLetters(el, entry?.label ?? ""));
    stage.setEntry(thinking);
    await stage.enter();
    // A mark after the letters vanishes for the sweep and is back after it.
    const mark = document.createElement("span");
    mark.className = "progress-line__mark";
    mark.textContent = "v";
    el.append(mark);
    await stage.sweep?.({ ...thinking, label: "Weighing it up" });
    expect(el.textContent).toBe("Weighing it up");
    expect(stage_el.querySelectorAll(".progress-line__mark")).toHaveLength(0);
    expect(stage_el.querySelectorAll("span[aria-hidden]")).toHaveLength(0);
    expect(stage_el.children).toHaveLength(1);
    stage_el.remove();
  });
});

describe("a sweep cut off by the next step", () => {
  it("drops the old letters' copy and their animations the moment the words leave", async () => {
    const { createDomStage, writeLetters } = await import("@/lib/progress-line-motion");
    // Web Animations that never finish, so the sweep stays in flight.
    const cancelled: string[] = [];
    const neverFinishing = (el: HTMLElement): Animation =>
      ({
        finished: new Promise<never>(() => {}),
        cancel: () => {
          cancelled.push(el.textContent ?? "");
        },
      }) as unknown as Animation;
    const proto = HTMLElement.prototype as unknown as { animate?: unknown; getAnimations?: unknown };
    const hadAnimate = proto.animate;
    const hadGet = proto.getAnimations;
    const live = new Map<HTMLElement, Animation>();
    proto.animate = function (this: HTMLElement) {
      const animation = neverFinishing(this);
      live.set(this, animation);
      return animation;
    };
    proto.getAnimations = function (this: HTMLElement) {
      const animation = live.get(this);
      return animation ? [animation] : [];
    };
    try {
      const stage_el = document.createElement("span");
      stage_el.className = "relative";
      const el = document.createElement("span");
      stage_el.append(el);
      document.body.append(stage_el);
      const stage = createDomStage(el, (entry) => writeLetters(el, entry?.label ?? ""));
      stage.setEntry(thinking);
      const entered = stage.enter();
      // The entrance never lands under these fake animations; the sweep is what we test.
      void entered;
      void stage.sweep?.({ ...thinking, label: "Weighing it up" });
      expect(stage_el.querySelectorAll("span[aria-hidden]")).toHaveLength(1);
      // The next step arrives: the copy goes and every sweeping letter is cancelled at once.
      void stage.exit();
      expect(stage_el.querySelectorAll("span[aria-hidden]")).toHaveLength(0);
      expect(cancelled.length).toBeGreaterThanOrEqual("Thinking".length + "Weighing it up".replace(/ /g, "").length);
      stage_el.remove();
    } finally {
      proto.animate = hadAnimate;
      proto.getAnimations = hadGet;
    }
  });
});

describe("a sweep in flight when the next step arrives", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("finishes before the words leave, and the next step goes the moment it has", async () => {
    const { stage, log, land } = recordingStage();
    const controller = new ProgressLineController(stage, { random: () => 0 });
    controller.offer([thinking]);
    await land();
    await act(async () => {
      vi.advanceTimersByTime(PROGRESS_MOTION.thinkingRefreshMs);
      await flush();
    });
    expect(log.at(-1)?.startsWith("sweep:")).toBe(true);
    // A tool arrives, and its hold on the thinking words is long over.
    controller.offer([tool("a", "Reading file · a.md")]);
    await act(async () => {
      vi.advanceTimersByTime(PROGRESS_HOLD_SHORT_MS * 2);
      await flush();
    });
    expect(log.filter((line) => line === "exit")).toHaveLength(0);
    // The sweep lands: the words leave at once.
    await land();
    expect(log.slice(-2)).toEqual(["swept", "exit"]);
  });
});
