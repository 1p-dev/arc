/** @vitest-environment jsdom */

// The progress line must leave nothing running once it has gone, and start
// nothing in a hidden page. A Web Animation on a removed element keeps that
// element, and the whole removed card above it, alive; in a hidden page the
// timeline does not tick, so such an animation never ends at all.

import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProgressLine } from "@/components/assistant-ui/thread/ProgressLine";
import type { ProgressEntry } from "@/lib/progress-entries";
import {
  PROGRESS_MOTION,
  ProgressLineController,
  resetSequencesForTest,
  type ProgressStage,
} from "@/lib/progress-line-motion";

const tool = (id: string, label: string): ProgressEntry => ({
  id,
  kind: "tool",
  label,
  status: "running",
  tool: { toolName: "read" },
});
const thinking: ProgressEntry = {
  id: "tail:thinking",
  kind: "thinking",
  label: "Thinking",
  status: "running",
  transient: true,
};

const flush = () =>
  act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });

type FakeAnimation = {
  target: HTMLElement;
  state: "running" | "finished" | "cancelled";
  finished: Promise<void>;
  finish(): void;
  cancel(): void;
};

/**
 * Web Animations as a browser has them: `cancel()` rejects `finished`, and
 * `getAnimations()` lists the ones still running. With `autoFinish` each
 * animation finishes a moment after it starts; without it, only a test (or
 * a cancel) ends it, as in a hidden page.
 */
function installAnimations({ autoFinish }: { autoFinish: boolean }) {
  const all: FakeAnimation[] = [];
  const proto = HTMLElement.prototype as unknown as { animate?: unknown; getAnimations?: unknown };
  const hadAnimate = Object.getOwnPropertyDescriptor(proto, "animate");
  const hadGet = Object.getOwnPropertyDescriptor(proto, "getAnimations");
  proto.animate = function (this: HTMLElement) {
    let resolve: () => void = () => {};
    let reject: (reason: unknown) => void = () => {};
    const finished = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    finished.catch(() => {});
    const animation: FakeAnimation = {
      target: this,
      state: "running",
      finished,
      finish() {
        if (animation.state !== "running") return;
        animation.state = "finished";
        resolve();
      },
      cancel() {
        if (animation.state !== "running") return;
        animation.state = "cancelled";
        reject(new DOMException("The animation was cancelled", "AbortError"));
      },
    };
    all.push(animation);
    if (autoFinish) void Promise.resolve().then(() => animation.finish());
    return animation;
  };
  proto.getAnimations = function (this: HTMLElement) {
    return all.filter((animation) => animation.target === this && animation.state === "running");
  };
  return {
    all,
    running: () => all.filter((animation) => animation.state === "running"),
    restore() {
      if (hadAnimate) Object.defineProperty(proto, "animate", hadAnimate);
      else delete proto.animate;
      if (hadGet) Object.defineProperty(proto, "getAnimations", hadGet);
      else delete proto.getAnimations;
    },
  };
}

function setHidden(hidden: boolean | null) {
  if (hidden === null) {
    delete (document as unknown as { hidden?: boolean }).hidden;
    return;
  }
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
}

describe("the progress line once it has gone", () => {
  let key = 0;
  let sequenceKey = "teardown-0";
  let animations: ReturnType<typeof installAnimations> | null = null;
  beforeEach(() => {
    vi.useFakeTimers();
    key += 1;
    sequenceKey = `teardown-${key}`;
  });
  afterEach(() => {
    animations?.restore();
    animations = null;
    setHidden(null);
    resetSequencesForTest();
    vi.useRealTimers();
  });

  it("leaves no timer or animation after an unmount mid-entrance, and starts none later", async () => {
    // Animations that end only when cancelled: the entrance is in flight.
    animations = installAnimations({ autoFinish: false });
    const view = render(<ProgressLine entries={[thinking]} active sequenceKey={sequenceKey} />);
    await flush();
    expect(animations.running().length).toBeGreaterThan(0);
    const started = animations.all.length;
    // The card goes while the run is still going (the chat closed, the row replaced).
    view.unmount();
    await flush();
    expect(animations.running()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    // Long past the ripple's start and the thinking line's sweep.
    await act(async () => {
      vi.advanceTimersByTime(PROGRESS_MOTION.thinkingRefreshMs * 6);
    });
    await flush();
    expect(animations.all.length).toBe(started);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never starts the ripple when a cut-short entrance resolves after the unmount", async () => {
    // A tool line, so nothing but the stage's own ripple could move.
    animations = installAnimations({ autoFinish: false });
    const view = render(<ProgressLine entries={[tool("a", "Reading file")]} active sequenceKey={sequenceKey} />);
    await flush();
    expect(animations.running().length).toBeGreaterThan(0);
    view.unmount();
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(PROGRESS_MOTION.rippleAfterMs + PROGRESS_MOTION.rippleStaggerMs * 20);
    });
    await flush();
    const letters = animations.all.filter((a) => a.target.classList.contains("progress-line__letter"));
    expect(letters).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops a running ripple on unmount", async () => {
    animations = installAnimations({ autoFinish: true });
    const view = render(<ProgressLine entries={[tool("a", "Reading file")]} active sequenceKey={sequenceKey} />);
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(PROGRESS_MOTION.rippleAfterMs + PROGRESS_MOTION.rippleStaggerMs * 3);
    });
    const letters = () => animations!.all.filter((a) => a.target.classList.contains("progress-line__letter")).length;
    expect(letters()).toBeGreaterThan(0);
    view.unmount();
    await flush();
    const atUnmount = animations.all.length;
    expect(animations.running()).toEqual([]);
    await act(async () => {
      vi.advanceTimersByTime(PROGRESS_MOTION.ripplePauseMs * 10);
    });
    await flush();
    expect(animations.all.length).toBe(atUnmount);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts no motion in a hidden page, and the words still land", async () => {
    animations = installAnimations({ autoFinish: false });
    setHidden(true);
    render(<ProgressLine entries={[tool("a", "Reading file")]} active sequenceKey={sequenceKey} />);
    await flush();
    const words = document.querySelector<HTMLElement>(".progress-line__words");
    expect(words?.textContent).toBe("Reading file");
    expect(words?.style.opacity).toBe("1");
    expect(words?.style.transform).toBe("translateY(0)");
    // The ripple's turn comes and goes: still nothing animates.
    await act(async () => {
      vi.advanceTimersByTime(PROGRESS_MOTION.rippleAfterMs + PROGRESS_MOTION.rippleStaggerMs * 20);
    });
    await flush();
    expect(animations.all).toEqual([]);
  });

  it("starts no letter still waiting in a wave once the page is hidden", async () => {
    animations = installAnimations({ autoFinish: true });
    render(<ProgressLine entries={[tool("a", "Reading file")]} active sequenceKey={sequenceKey} />);
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(PROGRESS_MOTION.rippleAfterMs + 1);
    });
    const letters = () => animations!.all.filter((a) => a.target.classList.contains("progress-line__letter")).length;
    expect(letters()).toBe(1);
    setHidden(true);
    await act(async () => {
      vi.advanceTimersByTime(PROGRESS_MOTION.rippleStaggerMs * 20);
    });
    expect(letters()).toBe(1);
  });
});

describe("a sequence whose line has gone", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function stageLog() {
    const log: string[] = [];
    const stage: ProgressStage = {
      setEntry: (entry) => log.push(`set:${entry?.label ?? ""}`),
      settle: () => log.push("settle"),
      hide: () => log.push("hide"),
      enter: () => {
        log.push("enter");
        return Promise.resolve();
      },
      exit: () => {
        log.push("exit");
        return Promise.resolve();
      },
      sweep: (entry) => {
        log.push(`sweep:${entry.label}`);
        return Promise.resolve();
      },
    };
    return { stage, log };
  }

  it("lets go of the stage, schedules nothing, and continues on the next line", async () => {
    const first = stageLog();
    const controller = new ProgressLineController(first.stage);
    controller.offer([thinking]);
    await flush();
    expect(vi.getTimerCount()).toBe(1); // the thinking line's sweep
    controller.detach(first.stage);
    expect(vi.getTimerCount()).toBe(0);
    controller.offer([thinking, tool("a", "A")]);
    await act(async () => {
      vi.advanceTimersByTime(PROGRESS_MOTION.thinkingRefreshMs * 4);
    });
    await flush();
    expect(first.log).toEqual(["set:Thinking", "enter"]);
    expect(vi.getTimerCount()).toBe(0);
    // The next line takes the sequence back where it was.
    const second = stageLog();
    controller.attach(second.stage);
    expect(second.log).toEqual(["set:Thinking", "settle"]);
  });

  it("leaves a stage a successor already holds alone", async () => {
    const first = stageLog();
    const controller = new ProgressLineController(first.stage);
    controller.offer([tool("a", "A")]);
    await flush();
    const second = stageLog();
    controller.attach(second.stage);
    controller.detach(first.stage);
    expect(controller.isOn(second.stage)).toBe(true);
  });
});
