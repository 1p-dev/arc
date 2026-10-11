import { readFileSync } from "node:fs";
import path from "node:path";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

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
  it("draws the demo's status checklist: a tick for each step done, the current one ringed round the demo's spinner, the rest to do", () => {
    const { container } = render(<Stepper {...host("s")} steps={PHASES} current={2} direction="vertical" />);
    const list = screen.getByRole("list", { name: "Step 3 of 4" });
    expect(list).toHaveClass("uc-steplist");
    const items = [...list.querySelectorAll<HTMLElement>('[role="listitem"]')];
    expect(items.map((item) => item.getAttribute("data-state"))).toEqual(["done", "done", "current", "todo"]);
    expect(items[2]).toHaveAttribute("aria-current", "step");
    // The words a screen reader hears, in order: each label and what state it is in.
    expect(items.map((item) => item.textContent)).toEqual(["Read the old site, done", "Copy 1,240 product photos, done", "Rebuild the menu pages", "Check every link, to do"]);
    // A tick for done, the demo's spinner for the current step (DECISIONS 69: not a still dot), nothing in a step to come.
    const marks = items.map((item) => item.querySelector(".uc-steplist-mark") as HTMLElement);
    expect(marks.every((mark) => mark.getAttribute("aria-hidden") === "true" && mark.classList.contains("uc-round"))).toBe(true);
    expect(marks.map((mark) => (mark.querySelector(".uc-spin") ? "spinner" : mark.querySelector("svg") ? "tick" : mark.querySelector("i") ? "dot" : "empty"))).toEqual(["tick", "tick", "spinner", "empty"]);
    expect(container.querySelectorAll(".uc-spin")).toHaveLength(1);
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

  it("draws the progress recipe's phases from the data through the real surface, and moves the bar and the ticks when the data does", async () => {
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

/**
 * The status card's current phase spins as the demo's does (DECISIONS 69). The demo draws its `.status-list` current
 * mark as its spinner (`Spinner className="xs"`: the SVG arc in a 10 px static wrapper inside the 20 px info ring); the
 * cards already carry that spinner for a busy button (`.uc-spin`, Button.tsx), so the step's mark is that spinner at
 * the demo's small size, not a second copy. It turns only while the card's state is busy (the progress recipe binds
 * `/state/busy` to its pill, the one thing a card carries that says the work is running) and the steps are live on
 * screen in a visible tab; otherwise the same arc stands still, so a settled card never animates. The gate is the
 * stylesheet's own stop rule, read from motion.css and matched here against the real DOM.
 */
const MOTION_CSS = readFileSync(path.resolve(__dirname, "../styles/motion.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const COMPONENTS_CSS = readFileSync(path.resolve(__dirname, "../styles/components.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const STATUS = JSON.parse(readFileSync(path.resolve(__dirname, "../../../../../runtime/assets/ui-cards/recipes/progress.json"), "utf8")) as {
  components: CardSpec["components"];
  data: Record<string, unknown>;
};

/** The selector of motion.css's rule that stops the step mark's spinner (`animation: none`), outside any at-rule. */
function stopSelector(): string {
  const top = MOTION_CSS.replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*\s*\}/g, "");
  const rule = [...top.matchAll(/([^{}]+)\{([^}]*)\}/g)].find(([, selector, body]) => selector.includes("uc-steplist-mark") && /animation:\s*none/.test(body));
  expect(rule, "motion.css stops the step mark's spinner").toBeDefined();
  return rule![1].trim();
}

function statusCard(data: Record<string, unknown>, revision = 1): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_settle69status0000001",
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "Site move",
    spec: { components: STATUS.components },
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
    createdAt: "2026-10-10T00:00:00.000Z",
    updatedAt: "2026-10-10T00:00:00.000Z",
    answeredEntryId: null,
  };
}

const RUNNING = { ...STATUS.data, description: "About 4 min left", state: { label: "Running", tone: "info", busy: true }, current: 2, progress: 0.5 };
const SETTLED = { ...RUNNING, description: "Paused at 14:32", state: { label: "Paused", tone: "warning", busy: false } };
const DONE = { ...STATUS.data, description: "Finished at 14:32", state: { label: "Done", tone: "success", busy: false }, current: 4, progress: 1 };

/** The selector of components.css's rule that hides the step mark's spinner (`display: none`) in a card that is not busy. */
function stillSelector(): string {
  const rule = [...COMPONENTS_CSS.matchAll(/([^{}]+)\{([^}]*)\}/g)].find(([, selector, body]) => selector && /\.uc-steplist-mark \.uc-spin\s*$/.test(selector.trim()) && /display:\s*none/.test(body ?? ""));
  expect(rule, "components.css hides the spinner of a card that is not busy").toBeDefined();
  return rule![1].trim();
}

describe("the status card's current phase spins as the demo's does (DECISIONS 69)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("draws the demo's spinner in the current mark: the shared arc (r 6, stroke 2, dash 28 offset 10 in 16) at the demo's 10 px", () => {
    const { container } = render(<Stepper {...host("s")} steps={PHASES} current={1} direction="vertical" />);
    const mark = container.querySelector('[data-state="current"] .uc-steplist-mark') as HTMLElement;
    const spin = mark.querySelector(".uc-spin") as HTMLElement;
    expect(spin).not.toBeNull();
    expect(spin).toHaveAttribute("data-size", "xs");
    expect(spin).toHaveAttribute("aria-hidden", "true");
    const svg = spin.querySelector("svg") as SVGElement;
    expect(svg.getAttribute("viewBox")).toBe("0 0 16 16");
    const circle = svg.querySelector("circle") as SVGCircleElement;
    expect(["cx", "cy", "r", "stroke", "stroke-width", "stroke-linecap", "stroke-dasharray", "stroke-dashoffset"].map((name) => circle.getAttribute(name))).toEqual(["8", "8", "6", "currentColor", "2", "round", "28", "10"]);
    // The same element the busy button draws: one spinner in the cards, not a second copy.
    expect(mark.querySelector("i")).toBeNull();
    // The across-the-card stepper keeps its numbered node: the ruling is the status checklist's.
    const { container: across } = render(<Stepper {...host("t")} steps={PHASES} current={1} />);
    expect(across.querySelector(".uc-spin")).toBeNull();
  });

  it("sizes the small spinner as the demo's `.spin-wrap.xs` and keeps the one shared loop", () => {
    expect(COMPONENTS_CSS).toMatch(/\.uc-spin\[data-size="xs"\]\s*\{[^}]*width:\s*10px;[^}]*height:\s*10px;/);
    // No new loop: the step mark turns on the button's `.uc-spin svg` rule, 0.8 s linear, 1.6 s under reduced motion.
    expect(MOTION_CSS.match(/animation:[^;]*infinite/g) ?? []).toHaveLength(2);
    expect(MOTION_CSS).toMatch(/\.ui-card \.uc-spin svg \{\s*animation: uc-spin 0\.8s linear infinite;/);
  });

  it("turns only in a card whose state is busy: the running status card's arc is not stopped, the settled one's is", async () => {
    const stop = stopSelector();
    const { container, rerender } = render(<UiSurface card={statusCard(RUNNING)} onAction={() => {}} live />);
    await screen.findByText("Check every link");
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
    const arc = () => container.querySelector('[data-state="current"] .uc-steplist-mark .uc-spin svg') as SVGElement;
    expect(container.querySelector('.uc-badge[data-busy="true"]')).not.toBeNull();
    expect(arc().matches(stop)).toBe(false);

    // ui_update settles the card: the pill is no longer busy, and the same arc stands still.
    rerender(<UiSurface card={statusCard(SETTLED, 2)} onAction={() => {}} live />);
    await waitFor(() => expect(container.querySelector('.uc-badge[data-busy="true"]')).toBeNull());
    expect(arc().matches(stop)).toBe(true);

    // Done: no current phase, so no spinner at all.
    rerender(<UiSurface card={statusCard(DONE, 3)} onAction={() => {}} live />);
    await waitFor(() => expect(container.querySelector(".uc-spin")).toBeNull());
  });

  it("is a still dot, not the spinner, in a card that is not busy: a snapshot someone pasted, a paused job (steering round 24)", async () => {
    // Opus drew a pasted snapshot of an import as a live job: the pill pulsed and the phase spun. The progress recipe
    // says a snapshot is not busy and when it was taken (asOf); the phase then shows a still dot in its ring.
    const still = stillSelector();
    expect(COMPONENTS_CSS).toMatch(/\.uc-steplist-mark::after\s*\{[^}]*content:\s*"";[^}]*width:\s*8px;[^}]*height:\s*8px;[^}]*border-radius:\s*50%;[^}]*background:\s*currentColor;/);
    const { container, rerender } = render(<UiSurface card={statusCard(STATUS.data)} onAction={() => {}} live />);
    await screen.findByText("Check every link");
    const spin = () => container.querySelector('[data-state="current"] .uc-steplist-mark .uc-spin') as HTMLElement;
    // The recipe's own sample is a snapshot: not busy, its time beside the pill.
    expect(container.querySelector('.uc-badge[data-busy="true"]')).toBeNull();
    expect(screen.getByText(STATUS.data.asOf as string)).toBeInTheDocument();
    expect(spin().matches(still)).toBe(true);
    // A live job keeps the spinner; settled, the dot again.
    rerender(<UiSurface card={statusCard(RUNNING, 2)} onAction={() => {}} live />);
    await waitFor(() => expect(container.querySelector('.uc-badge[data-busy="true"]')).not.toBeNull());
    expect(spin().matches(still)).toBe(false);
    rerender(<UiSurface card={statusCard(SETTLED, 3)} onAction={() => {}} live />);
    await waitFor(() => expect(container.querySelector('.uc-badge[data-busy="true"]')).toBeNull());
    expect(spin().matches(still)).toBe(true);
  });

  it("stands still in a replay or an export, and while the tab is hidden, even when the card is busy", async () => {
    const stop = stopSelector();
    const { container, unmount } = render(<UiSurface card={statusCard(RUNNING)} onAction={() => {}} live={false} />);
    await screen.findByText("Check every link");
    const arc = () => container.querySelector('[data-state="current"] .uc-steplist-mark .uc-spin svg') as SVGElement;
    expect(arc().matches(stop)).toBe(true);
    // Busy but not live: the arc stops where it is, it does not turn into the dot.
    expect((arc().closest(".uc-spin") as HTMLElement).matches(stillSelector())).toBe(false);
    unmount();

    const live = render(<UiSurface card={statusCard(RUNNING)} onAction={() => {}} live />);
    await screen.findByText("Check every link");
    const liveArc = () => live.container.querySelector('[data-state="current"] .uc-steplist-mark .uc-spin svg') as SVGElement;
    expect(liveArc().matches(stop)).toBe(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(liveArc().matches(stop)).toBe(true);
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
