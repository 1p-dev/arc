import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installAnimateDouble,
  installCanvasDouble,
  installFrameDouble,
  installMatchMediaDouble,
  mockBarWidth,
} from "./compaction-bar-doubles";

const gateway = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:test:aa:episode" }),
}));

import { CompactionEpisodeCard } from "@/components/chat/CompactionEpisodeCard";
import type { CompactionEpisode } from "@/lib/compaction-episode";

/**
 * The Classic bar on the episode component: ONE mounted shell and canvas from
 * the request to the outcome, the real figure in the result, the squiggly
 * divider only where a boundary exists, and the OS motion preference honoured.
 */

const completion = {
  operationId: "op-1",
  reduction: { sourcePrefixTokens: 394_423, replacementTokens: 6_573, savingsTokens: 387_850 },
  reportStatus: "persisted" as const,
  reportIndexed: true,
};

function episodeIn(state: CompactionEpisode["state"], extra: Partial<CompactionEpisode> = {}): CompactionEpisode {
  const phase = state === "requested" || state === "running" ? "compacting" : state;
  return { id: "entry-1", operationId: "op-1", state, phase, requestSource: "user", ...extra };
}

const root = () => document.querySelector<HTMLElement>("[data-compaction-episode]");
const canvas = () => document.querySelector<HTMLCanvasElement>("[data-compaction-episode] canvas");
const bar = () => screen.getByRole("status");
const squiggles = () => document.querySelectorAll<SVGElement>(".compaction-bar-squiggle");

describe("the compaction episode card", () => {
  let canvasDouble: ReturnType<typeof installCanvasDouble>;
  let frames: ReturnType<typeof installFrameDouble>;
  let animations: ReturnType<typeof installAnimateDouble>;
  let media: ReturnType<typeof installMatchMediaDouble>;

  beforeEach(() => {
    canvasDouble = installCanvasDouble();
    frames = installFrameDouble();
    animations = installAnimateDouble();
    media = installMatchMediaDouble();
    gateway.request.mockReset();
  });

  afterEach(() => {
    media.restore();
    animations.restore();
    frames.restore();
    canvasDouble.restore();
  });

  it("keeps one shell and one canvas across requested -> working -> result", () => {
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("requested")} />);
    const shell = root();
    const surface = canvas();
    const status = bar();
    expect(shell).toHaveAttribute("data-phase", "compacting");
    expect(status).toHaveAttribute("data-state", "requested");
    expect(status).toHaveTextContent("Compaction requested");
    // The sweep runs under the requested badge too: it must visibly move.
    expect(frames.pending()).toBe(1);

    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    expect(root()).toBe(shell);
    expect(canvas()).toBe(surface);
    expect(bar()).toBe(status);
    expect(status).toHaveAttribute("data-state", "working");
    expect(status).toHaveTextContent("Compacting. Please wait.");
    expect(shell).toHaveAttribute("data-phase", "compacting");

    rerender(
      <CompactionEpisodeCard key="entry-1" episode={episodeIn("completed", { completion, compactionEntryId: "cmp-9" })} />,
    );
    expect(root()).toBe(shell);
    expect(canvas()).toBe(surface);
    expect(bar()).toBe(status);
    expect(status).toHaveAttribute("data-state", "result");
    expect(shell).toHaveAttribute("data-phase", "completed");
    // The loop stops at the result; the canvas stays mounted.
    expect(frames.pending()).toBe(0);
  });

  it("animates the width between states on that shell", () => {
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("requested")} />);
    // jsdom lays nothing out; give the badge its width and let the engine's
    // resize listener measure it, as a real layout would.
    mockBarWidth(bar(), 264);
    act(() => { window.dispatchEvent(new Event("resize")); });
    act(() => { rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("requested", { requestedBy: "op" })} />); });
    expect(animations.animations).toHaveLength(0);

    mockBarWidth(bar(), 720);
    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    expect(animations.animations).toHaveLength(1);
    expect(animations.animations[0].keyframes).toEqual([{ width: "264px" }, { width: "720px" }]);
  });

  it("shows the real saved-token figure between the squiggles and opens the real result", async () => {
    gateway.request.mockResolvedValue({
      ok: true,
      payload: {
        reports: [{
          operationId: "op-1",
          compactionEntryId: "cmp-9",
          report: "Retained summary",
          coveredRange: { firstTurnNo: 2, lastTurnNo: 5 },
        }],
      },
    });
    render(
      <CompactionEpisodeCard episode={episodeIn("completed", { completion, compactionEntryId: "cmp-9" })} />,
    );
    const toggle = screen.getByRole("button", { name: /Context compacted/ });
    expect(toggle).toHaveTextContent(/Context compacted.*~387\.9k tokens saved/);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("title", expect.stringContaining("387,850"));
    // The boundary's entry id is on the card, so a link to the compaction lands here.
    expect(root()).toHaveAttribute("data-entry-id", "cmp-9");
    for (const squiggle of squiggles()) expect(squiggle.classList.contains("opacity-100")).toBe(true);
    expect(gateway.request).not.toHaveBeenCalled();

    fireEvent.click(toggle);

    expect(await screen.findByText("Retained summary")).toBeInTheDocument();
    expect(screen.getByText("Compaction result")).toBeInTheDocument();
    expect(screen.getByText("~394,423 → ~6,573 tokens")).toBeInTheDocument();
    expect(screen.getByText("~387,850 tokens")).toBeInTheDocument();
    expect(screen.getByText("Saved and searchable")).toBeInTheDocument();
    expect(screen.getByText("Compaction history")).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveTextContent(/Turns 2–5/);
    expect(gateway.request).toHaveBeenCalledTimes(1);
    expect(gateway.request).toHaveBeenCalledWith("chat.reports.list", { sessionKey: "agent:test:aa:episode" });
  });

  it("is a plain badge without a figure when the entry carries none", () => {
    render(<CompactionEpisodeCard episode={episodeIn("completed")} />);
    const toggle = screen.getByRole("button", { name: /^Context compacted$/ });
    expect(toggle).not.toHaveTextContent(/tokens saved/);
    expect(root()).not.toHaveAttribute("data-entry-id");
  });

  it.each([
    ["cancelled", "Compaction stopped"],
    ["failed", "Compaction failed"],
    ["skipped", "Compaction was not needed"],
  ] as const)("ends a %s episode in the plain badge, with no squiggle and nothing to open", (state, title) => {
    render(<CompactionEpisodeCard episode={episodeIn(state, { reason: "stopped" })} />);
    expect(root()).toHaveAttribute("data-phase", state);
    expect(bar()).toHaveAttribute("data-state", "result");
    expect(bar()).toHaveTextContent(title);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    for (const squiggle of squiggles()) expect(squiggle.classList.contains("opacity-0")).toBe(true);
    expect(frames.requested()).toBe(0);
  });

  it("mounts a historical result as the plain badge without replaying the sweep", () => {
    render(<CompactionEpisodeCard episode={episodeIn("completed", { completion })} />);
    expect(frames.requested()).toBe(0);
    expect(animations.animations).toHaveLength(0);
    expect(canvasDouble.context.roundRect).not.toHaveBeenCalled();
  });

  it("offers the light to play with only while working", () => {
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("requested")} />);
    const scrub = screen.getByLabelText("Play with the light");
    expect(scrub).toHaveAttribute("hidden");
    expect(scrub).toBeDisabled();

    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    expect(scrub).not.toHaveAttribute("hidden");
    expect(scrub).toBeEnabled();

    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("completed", { completion })} />);
    expect(scrub).toHaveAttribute("hidden");
    expect(scrub).toBeDisabled();
  });

  it("honours reduced motion: no width transition, no scrubbing, the pulse instead of the sweep", () => {
    media.setReducedMotion(true);
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("requested")} />);
    mockBarWidth(bar(), 264);
    expect(screen.getByLabelText("Play with the light")).toBeDisabled();

    mockBarWidth(bar(), 720);
    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    expect(animations.animations).toHaveLength(0);
    expect(screen.getByLabelText("Play with the light")).toBeDisabled();

    // The stationary pattern is painted: every bar at the same strength, so
    // every fill carries the same alpha, where the sweep would light a head.
    frames.step(0);
    const alphas = new Set(canvasDouble.context.fills.map((fill) => fill.split(",").pop()));
    expect(canvasDouble.context.fills.length).toBeGreaterThan(0);
    expect(alphas.size).toBe(1);
  });

  it("follows the preference when it changes while mounted", () => {
    render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    mockBarWidth(bar(), 720);
    expect(screen.getByLabelText("Play with the light")).toBeEnabled();
    act(() => media.setReducedMotion(true));
    expect(screen.getByLabelText("Play with the light")).toBeDisabled();
    act(() => media.setReducedMotion(false));
    expect(screen.getByLabelText("Play with the light")).toBeEnabled();
  });

  it("sizes the result badge to its label, with 344 px as the floor", () => {
    // 344 px was a fixed width, and the label gains "· Turns n-m" once the
    // report loads. Measured in a browser against the fixture: the content is
    // centred in a shell that hides its overflow, so the ends were clipped by
    // 4.5 px each at 12 px type and 32 px each at 14 px. jsdom has no layout,
    // so the pin is the sizing rule itself.
    const { rerender } = render(<CompactionEpisodeCard episode={episodeIn("completed", { completion })} />);
    const shell = bar().className;
    expect(shell).toContain("w-fit");
    expect(shell).toContain("min-w-[min(344px,calc(100%-16px))]");
    expect(shell).toContain("max-w-[calc(100%-16px)]");
    expect(shell, "a fixed width is what clipped the label").not.toMatch(/(^|\s)w-\[min\(344px/);

    // The active states keep their exact widths.
    rerender(<CompactionEpisodeCard episode={episodeIn("requested")} />);
    expect(bar().className).toContain("w-[min(264px,100%)]");
    rerender(<CompactionEpisodeCard episode={episodeIn("running")} />);
    expect(bar().className).toContain("w-full");
  });

  it("keeps the sweep's phase across a prop change and across a resize", () => {
    // The clock lives in the engine, not in the render. A new episode object
    // with the same state -- which is what every converter pass hands down --
    // must not restart the sweep, and neither must a resize: a bar that jumps
    // back to the left edge on an unrelated re-render is the redraw the
    // operator reported.
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    const scrub = screen.getByLabelText("Play with the light") as HTMLInputElement;
    // jsdom measures every box as zero, and the engine paints nothing without a
    // width; give the shell one and let the engine re-measure.
    mockBarWidth(bar(), 720);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });

    // The head's position is written to the range control on every frame, so
    // it reads the sweep's phase from outside the engine.
    frames.step(0);
    frames.step(400);
    frames.step(800);
    const phase = Number(scrub.value);
    expect(phase).toBeGreaterThan(0);

    // A fresh prop object, same state.
    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    frames.step(1200);
    const afterProp = Number(scrub.value);
    expect(afterProp, "the phase carried on from where it was").toBeGreaterThan(phase);

    // ... and a resize, which reallocates the backing store.
    mockBarWidth(bar(), 480);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    frames.step(1600);
    expect(Number(scrub.value), "a resize does not rewind the sweep").toBeGreaterThan(afterProp);
  });

  it("keeps the bar the live region and the seam attributes", () => {
    render(<CompactionEpisodeCard episode={episodeIn("running", { requestSource: "auto" })} />);
    expect(bar()).toHaveAttribute("aria-live", "polite");
    expect(root()).toHaveAttribute("data-compaction-episode", "entry-1");
    expect(root()).toHaveAttribute("data-request-source", "auto");
    expect(root()?.className).toContain("w-full");
    expect(canvas()).toHaveAttribute("aria-hidden", "true");
  });
});
