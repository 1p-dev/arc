import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import AudioPlayer from "./AudioPlayer";
import Stepper from "./Stepper";
import { host } from "./test-host-b";

const PHASES = [{ label: "Read the old site" }, { label: "Copy 1,240 product photos" }, { label: "Rebuild the menu pages" }, { label: "Check every link" }];

describe("Stepper", () => {
  it("derives done, current and to-do from current and names the step", () => {
    render(<Stepper {...host("s")} steps={[{ label: "Theme" }, { label: "Ideas" }, { label: "Review" }]} current={1} />);
    const list = screen.getByRole("list", { name: "Step 2 of 3" });
    const items = list.querySelectorAll('[role="listitem"]');
    expect(Array.from(items).map((el) => el.getAttribute("data-state"))).toEqual(["done", "current", "todo"]);
    expect(items[1]).toHaveAttribute("aria-current", "step");
    expect(items[0]).not.toHaveAttribute("aria-current");
  });

  it("a step's own state wins and an error is marked", () => {
    render(<Stepper {...host("s")} steps={[{ label: "Theme", state: "done" }, { label: "Ideas", state: "error", description: "Needs a theme" }, { label: "Review" }]} current={2} />);
    const items = screen.getByRole("list").querySelectorAll('[role="listitem"]');
    expect(Array.from(items).map((el) => el.getAttribute("data-state"))).toEqual(["done", "error", "current"]);
    expect(screen.getByText("Needs a theme")).toBeInTheDocument();
  });
});

describe("Stepper down the card, with its bar (DECISIONS 67)", () => {
  it("draws the demo's status checklist: a tick for each step done, the current one ringed round a still dot, the rest to do", () => {
    const { container } = render(<Stepper {...host("s")} steps={PHASES} current={2} direction="vertical" />);
    const list = screen.getByRole("list", { name: "Step 3 of 4" });
    expect(list).toHaveClass("uc-steplist");
    const items = [...list.querySelectorAll<HTMLElement>('[role="listitem"]')];
    expect(items.map((item) => item.getAttribute("data-state"))).toEqual(["done", "done", "current", "todo"]);
    expect(items[2]).toHaveAttribute("aria-current", "step");
    // The words a screen reader hears, in order: each label and what state it is in.
    expect(items.map((item) => item.textContent)).toEqual(["Read the old site, done", "Copy 1,240 product photos, done", "Rebuild the menu pages", "Check every link, to do"]);
    // A tick for done, a still dot for the current step (nothing loops on a settled card), nothing in a step to come.
    const marks = items.map((item) => item.querySelector(".uc-steplist-mark") as HTMLElement);
    expect(marks.every((mark) => mark.getAttribute("aria-hidden") === "true" && mark.classList.contains("uc-round"))).toBe(true);
    expect(marks.map((mark) => (mark.querySelector("svg") ? "svg" : mark.querySelector("i") ? "dot" : "empty"))).toEqual(["svg", "svg", "dot", "empty"]);
    expect(container.querySelector(".uc-spin")).toBeNull();
    // No bar without progress, and none of the across-the-card parts.
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(container.querySelector(".uc-step-line, .uc-step-node")).toBeNull();
  });

  it("keeps a step's own state, its description, and an error marked as needing attention", () => {
    render(<Stepper {...host("s")} steps={[{ label: "Theme", state: "done" }, { label: "Ideas", state: "error", description: "Needs a theme" }, { label: "Review" }]} current={2} direction="vertical" />);
    const items = [...screen.getByRole("list").querySelectorAll<HTMLElement>('[role="listitem"]')];
    expect(items.map((item) => item.getAttribute("data-state"))).toEqual(["done", "error", "current"]);
    expect(items[1].querySelector(".uc-steplist-desc")).toHaveTextContent("Needs a theme");
    expect(items[1]).toHaveTextContent(", needs attention");
  });

  it("draws the bar above the steps in either direction, its fill the share as one transform, its value said in whole percent", () => {
    const { container, rerender } = render(<Stepper {...host("s")} steps={PHASES} current={1} direction="vertical" progress={0.375} />);
    const box = container.firstElementChild as HTMLElement;
    expect(box).toHaveClass("uc-stepper-box");
    expect(box).toHaveAttribute("data-direction", "vertical");
    const bar = screen.getByRole("progressbar", { name: "Step 2 of 4" });
    expect(box.firstElementChild).toBe(bar);
    expect(bar.nextElementSibling).toHaveClass("uc-steplist");
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", "100");
    expect(bar).toHaveAttribute("aria-valuenow", "38");
    expect((bar.querySelector("i") as HTMLElement).style.transform).toBe("scaleX(0.375)");

    rerender(<Stepper {...host("s")} steps={PHASES} current={1} progress={1} />);
    expect(container.firstElementChild).toHaveAttribute("data-direction", "horizontal");
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
    expect(screen.getByRole("progressbar").nextElementSibling).toHaveClass("uc-stepper");
  });

  it("holds a bound share to 0 to 1 and draws no bar for anything that is not a number", () => {
    const { container, rerender } = render(<Stepper {...host("s")} steps={PHASES} direction="vertical" progress={3} />);
    expect((container.querySelector(".uc-stepbar i") as HTMLElement).style.transform).toBe("scaleX(1)");
    rerender(<Stepper {...host("s")} steps={PHASES} direction="vertical" progress={-0.5} />);
    expect((container.querySelector(".uc-stepbar i") as HTMLElement).style.transform).toBe("scaleX(0)");
    for (const odd of ["75%", null, Number.NaN, { path: "/progress" }]) {
      rerender(<Stepper {...host("s")} steps={PHASES} direction="vertical" progress={odd as never} />);
      expect(container.querySelector('[role="progressbar"]')).toBeNull();
      expect(container.firstElementChild).toHaveClass("uc-steplist");
    }
  });

  it("draws the status recipe's phases from the data through the real surface, and moves the bar and the ticks when the data does", async () => {
    const spec = {
      version: A2UI_VERSION,
      root: "root",
      components: [{ id: "root", component: "Stepper", steps: { path: "/steps" }, current: { path: "/current" }, progress: { path: "/progress" }, direction: "vertical" }],
    } as CardSpec;
    const record = (data: Record<string, unknown>, revision: number): CardRecord => ({
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: "ui_stepper00000000000001",
      sessionKey: "agent:main:aa:test",
      projectId: null,
      title: "Site move",
      spec,
      data,
      finalActions: [],
      wait: false,
      round: 1,
      revision,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-09T00:00:00.000Z",
      updatedAt: "2026-10-09T00:00:00.000Z",
      answeredEntryId: null,
    });
    const { container, rerender } = render(<UiSurface card={record({ steps: PHASES, current: 1, progress: 0.25 }, 1)} onAction={() => {}} live />);
    await screen.findByText("Check every link");
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
    const states = () => [...container.querySelectorAll(".uc-steplist-item")].map((item) => item.getAttribute("data-state"));
    expect(states()).toEqual(["done", "current", "todo", "todo"]);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");

    rerender(<UiSurface card={record({ steps: PHASES, current: 4, progress: 1 }, 2)} onAction={() => {}} live />);
    await waitFor(() => expect(states()).toEqual(["done", "done", "done", "done"]));
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
  });
});

describe("AudioPlayer", () => {
  it("plays an https clip through a named play button and seek slider, never autoplay", () => {
    const { container } = render(<AudioPlayer {...host("a")} url="https://example.com/reply.mp3" description="Voice reply" />);
    const audio = container.querySelector("audio") as HTMLAudioElement;
    expect(audio).toHaveAttribute("preload", "metadata");
    expect(audio).not.toHaveAttribute("autoplay");
    expect(screen.getByRole("button", { name: "Play Voice reply" })).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: "Seek Voice reply" })).toBeInTheDocument();
  });

  it("refuses http: with a labelled unavailable state", () => {
    const { container } = render(<AudioPlayer {...host("a")} url="http://example.com/reply.mp3" description="Voice reply" />);
    expect(container.querySelector("audio")).toBeNull();
    expect(screen.getByRole("group", { name: "Voice reply (unavailable)" })).toBeInTheDocument();
  });
});
