import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const gateway = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:test:aa:episode" }),
}));

import { CompactionEpisodeCard } from "@/components/chat/CompactionEpisodeCard";
import { COMPACTION_CARD_STAGES, compactionBarTitle } from "@/lib/compaction-bar";
import { COMPACTION_STATUS_STATES, type CompactionEpisode } from "@/lib/compaction-episode";

/**
 * The compaction card: one 40 px row on the chat's common notice surface for
 * every stage before the result, with the stage's icon and label in a small
 * chip over the bar (no heading above it), the result pill between its
 * squiggly lines left as it was and sharing the row's cell and height, and a
 * light that is CSS alone and survives every state change.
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
const ribbon = () => document.querySelector<HTMLElement>("[data-compaction-episode] .compaction-ribbon-glow");
// The one live region around the row and the pill.
const bar = () => screen.getByRole("status");
// The row every stage before the result is drawn in.
const row = () => document.querySelector<HTMLElement>("[data-compaction-row]") as HTMLElement;
const pill = () => document.querySelector<HTMLElement>(".compaction-bar") as HTMLElement;
// What assistive technology is told: the stage as text, since the chips are decoration for the eye.
const announced = () => bar().querySelector(".sr-only")?.textContent;
const chips = () => Array.from(document.querySelectorAll<HTMLElement>("[data-compaction-row] .compaction-chip"));
const shownChip = () => chips().filter((chip) => chip.dataset.active === "true");
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "");
const squiggles = () => document.querySelectorAll<SVGElement>("[data-compaction-episode] svg.text-border");

describe("the compaction episode card", () => {
  beforeEach(() => {
    gateway.request.mockReset();
  });

  it.each([
    ["requested", "Compaction requested"],
    ["running", "Compacting"],
    ["cancelled", "Compaction stopped"],
    ["failed", "Compaction failed"],
    ["skipped", "Compaction not needed"],
  ] as const)("draws a %s episode as one row on the notice surface, labelled %s, with no grey fill", (state, title) => {
    render(<CompactionEpisodeCard episode={episodeIn(state)} />);
    const card = row();
    // The notice surface is the shadowed card every chat notice wears; the
    // grey `bg-muted` shell and its border are what it replaces.
    expect(card).toHaveClass("notice-surface");
    expect(card.className).not.toMatch(/\bbg-muted\b|\bborder\b/);
    expect(announced()).toBe(title);
    expect(shownChip().map((chip) => chip.textContent)).toEqual([title]);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("is a single row: the bar and its chips, with no heading above them", () => {
    render(<CompactionEpisodeCard episode={episodeIn("running")} />);
    expect(document.querySelectorAll("[data-compaction-row]")).toHaveLength(1);
    // The bar and the chips' layer: nothing that is a title or a line of text of its own.
    expect(Array.from(row().children).map((child) => (child as HTMLElement).classList.contains("compaction-ribbon") ? "bar" : (child as HTMLElement).classList.contains("compaction-chips") ? "chips" : "other")).toEqual([
      "bar",
      "chips",
    ]);
    expect(row().querySelector(".notice-title, .notice-text, h1, h2, h3, h4")).toBeNull();
    // The words are the chip's, over the bar, and are not in the flow above it.
    expect(row().querySelector(".compaction-ribbon")).not.toBeNull();
    expect(chips()[0].closest(".absolute")).not.toBeNull();
  });

  it("gives every stage before the result the same height, and the pill the same", () => {
    // jsdom has no layout, so the pin is the sizing rule: one fixed 40 px on
    // the row, whatever the stage, and the pill's own 40 px in the same cell.
    const heightOf = (state: CompactionEpisode["state"]) => {
      const { unmount } = render(<CompactionEpisodeCard episode={episodeIn(state, { completion })} />);
      const element = state === "completed" ? pill() : row();
      const height = Array.from(element.classList).filter((name) => /^h-/.test(name));
      const cell = (element.closest(".grid") ?? element.parentElement) as HTMLElement;
      unmount();
      return { height, cell: cell.className };
    };
    for (const state of COMPACTION_CARD_STAGES) expect(heightOf(state).height, state).toEqual(["h-10"]);
    expect(heightOf("completed").height).toEqual(["h-10"]);
    // And one cell holds the row and the pill, so neither pushes the other.
    expect(heightOf("running").cell).toContain("grid");
  });

  it("makes the row's 40 px out of the padding and the bar: 4 + 32 + 4", () => {
    render(<CompactionEpisodeCard episode={episodeIn("running")} />);
    // Tailwind's scale is 4 px a step: h-10 is 40 px and p-1 is 4 px.
    expect(row()).toHaveClass("h-10", "p-1");
    const css = stripComments(readFileSync(resolve(process.cwd(), "src/index.css"), "utf8"));
    const bar = Number(css.match(/\.compaction-ribbon\s*{[^}]*?height: (\d+)px;/)?.[1]);
    expect(4 + bar + 4).toBe(40);
    // The chip, padded 8 px each side of a 16 px line, is as tall as the bar and no taller.
    const chip = css.match(/\.compaction-chip\s*{([^}]*)}/)?.[1] ?? "";
    expect(Number(chip.match(/padding: (\d+)px;/)?.[1]) * 2 + 16).toBe(bar);
    expect(chips()[0]).toHaveClass("leading-4");
  });

  it("names one chip per stage and shows only the current one", () => {
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("requested")} />);
    // Every stage's label is in the DOM, so a stage change is a cross-fade of opacity in CSS.
    expect(chips().map((chip) => chip.textContent)).toEqual(
      COMPACTION_CARD_STAGES.map((stage) => compactionBarTitle({ state: stage })),
    );
    for (const stage of COMPACTION_CARD_STAGES) {
      rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn(stage)} />);
      expect(shownChip().map((chip) => chip.textContent), stage).toEqual([compactionBarTitle({ state: stage })]);
    }
    // The chips are for the eye: assistive technology has the live region's text, once.
    expect(chips().every((chip) => chip.closest("[aria-hidden=true]"))).toBe(true);
    expect(document.querySelectorAll("[role=status]")).toHaveLength(1);
  });

  it("puts an icon and a label in every chip, coloured by the stage's tone", () => {
    render(<CompactionEpisodeCard episode={episodeIn("running")} />);
    // The padding is one value in the stylesheet (see the CSS pins below), never a pair.
    const iconClass = (stage: string) => chips().find((chip) => chip.textContent === compactionBarTitle({ state: stage as "failed" }))?.querySelector("svg")?.getAttribute("class") ?? "";
    for (const chip of chips()) expect(chip.querySelector("svg"), chip.textContent ?? "").not.toBeNull();
    expect(iconClass("failed")).toContain("tone-danger-fg");
    expect(iconClass("cancelled")).toContain("tone-warning-fg");
    for (const stage of ["requested", "running", "skipped"]) {
      expect(iconClass(stage), stage).toContain("text-muted-foreground");
      expect(iconClass(stage), stage).not.toContain("tone-");
    }
  });

  it("keeps the colour for the endings that need a second look, and for those alone", () => {
    const toneOf = (state: CompactionEpisode["state"]) => {
      const { unmount } = render(<CompactionEpisodeCard episode={episodeIn(state)} />);
      const classes = Array.from(row().classList).filter((name) => /^notice-(danger|warning|accent)$/.test(name));
      unmount();
      return classes;
    };
    expect(toneOf("failed")).toEqual(["notice-danger"]);
    expect(toneOf("cancelled")).toEqual(["notice-warning"]);
    for (const state of ["requested", "running", "skipped"] as const) expect(toneOf(state), state).toEqual([]);
  });

  it("marks the stage on the row, so the light and the edge follow it in CSS", () => {
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("requested")} />);
    for (const state of COMPACTION_STATUS_STATES) {
      rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn(state, { completion })} />);
      expect(row(), state).toHaveAttribute("data-stage", state);
    }
  });

  it("keeps one row and one light from the request to the running compaction", () => {
    // The light's animation runs for as long as its element is mounted; a new
    // element would start the sweep again from its first frame.
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("requested")} />);
    const shell = root();
    const region = bar();
    const card = row();
    const sweep = ribbon();
    expect(region).toHaveAttribute("data-state", "requested");
    expect(shell).toHaveAttribute("data-phase", "compacting");

    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    expect(root()).toBe(shell);
    expect(bar()).toBe(region);
    expect(row()).toBe(card);
    expect(ribbon()).toBe(sweep);
    expect(region).toHaveAttribute("data-state", "working");
    expect(announced()).toBe("Compacting");

    // A new episode object in the same state, which is what every converter
    // pass hands down, leaves the same elements in place.
    rerender(<CompactionEpisodeCard key="entry-1" episode={{ ...episodeIn("running") }} />);
    expect(row()).toBe(card);
    expect(ribbon()).toBe(sweep);

    // Any ending keeps them too: the row is not replaced, only its stage changes.
    for (const state of ["failed", "cancelled", "skipped"] as const) {
      rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn(state)} />);
      expect(row(), state).toBe(card);
      expect(ribbon(), state).toBe(sweep);
    }
  });

  it("hands over to the result pill in the same cell, with the row staying under it", () => {
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    const card = row();
    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("completed", { completion })} />);
    // The row stays, faded and hidden from assistive technology and the pointer, so the two cross-fade...
    expect(row()).toBe(card);
    expect(card).toHaveAttribute("aria-hidden", "true");
    expect(card).toHaveClass("opacity-0", "pointer-events-none");
    // ... and the pill takes the same grid cell, fading in, so neither adds height.
    const cell = (pill().closest(".grid") as HTMLElement);
    expect(card.parentElement).toBe(cell);
    expect(card).toHaveClass("col-start-1", "row-start-1");
    expect(pill().parentElement).toHaveClass("col-start-1", "row-start-1", "fade-in-0");
    expect(cell).toHaveClass("grid-cols-1");
    expect(announced()).toBeUndefined();
  });

  it("draws a finished episode that was never seen running as the pill alone", () => {
    render(<CompactionEpisodeCard episode={episodeIn("completed", { completion })} />);
    expect(document.querySelector("[data-compaction-row]")).toBeNull();
    expect(pill().parentElement).not.toHaveClass("fade-in-0");
  });

  it("announces every stage through one live region that is never replaced", () => {
    // A live region that has only just appeared is often not announced, and
    // the completion swaps the row for the pill: the region has to outlast it.
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("requested")} />);
    const region = bar();
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(announced()).toBe("Compaction requested");
    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    expect(bar()).toBe(region);
    expect(announced()).toBe("Compacting");
    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("completed", { completion })} />);
    expect(bar()).toBe(region);
    expect(region).toHaveTextContent("Context compacted");
    // And only one of them: a nested region would announce everything twice.
    expect(document.querySelectorAll("[role=status], [aria-live]")).toHaveLength(1);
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
    expect(squiggles()).toHaveLength(2);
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

  it("opens the result as one notice card, with no grey fill, border or box inside it", async () => {
    gateway.request.mockResolvedValue({
      ok: true,
      payload: {
        reports: [{ operationId: "op-1", compactionEntryId: "cmp-9", report: "Retained summary", coveredRange: {} }],
      },
    });
    render(
      <CompactionEpisodeCard episode={episodeIn("completed", { completion, compactionEntryId: "cmp-9" })} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Context compacted/ }));
    await screen.findByText("Retained summary");

    const panel = screen.getByRole("region", { name: "Compaction result" }).parentElement as HTMLElement;
    expect(panel).toHaveClass("notice-surface");
    expect(panel.className).not.toMatch(/\bbg-muted|\bborder(?!-t)\b|\brounded-lg\b/);
    // The two sections are set apart by spacing and one hairline, never a box each.
    expect(screen.getByRole("region", { name: "Compaction history" }).className).toContain("border-t");
    expect(screen.getByRole("region", { name: "Compaction result" }).className).not.toMatch(/\bborder|\bbg-/);
    expect(screen.getByRole("heading", { name: "Compaction result" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Compaction history" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Copy/ })).toBeInTheDocument();
  });

  it("is a plain pill without a figure when the entry carries none", () => {
    render(<CompactionEpisodeCard episode={episodeIn("completed")} />);
    const toggle = screen.getByRole("button", { name: /^Context compacted$/ });
    expect(toggle).not.toHaveTextContent(/tokens saved/);
    expect(root()).not.toHaveAttribute("data-entry-id");
  });

  it("leaves the finished result as the pill between the squiggles", () => {
    render(<CompactionEpisodeCard episode={episodeIn("completed", { completion })} />);
    expect(bar()).toHaveAttribute("data-state", "result");
    expect(pill().className).toContain("bg-muted");
    expect(bar().querySelector(".notice-surface")).toBeNull();
    expect(ribbon()).toBeNull();
    expect(squiggles()).toHaveLength(2);
  });

  it("sizes the result pill to its label, with 344 px as the floor", () => {
    // 344 px was a fixed width, and the label gains "· Turns n-m" once the
    // report loads, so the content was clipped at each end. jsdom has no
    // layout, so the pin is the sizing rule itself.
    render(<CompactionEpisodeCard episode={episodeIn("completed", { completion })} />);
    const classes = pill().className;
    expect(classes).toContain("w-fit");
    expect(classes).toContain("min-w-[min(344px,calc(100%-16px))]");
    expect(classes).toContain("max-w-[calc(100%-16px)]");
    expect(classes, "a fixed width is what clipped the label").not.toMatch(/(^|\s)w-\[min\(344px/);
  });

  it("fades the result in when a live compaction completes, and not for a reload", () => {
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    expect(squiggles()).toHaveLength(0);
    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("completed", { completion })} />);
    expect(squiggles()).toHaveLength(2);
    expect(pill().parentElement).toHaveClass("fade-in-0");
    // The squiggles ride in with the row, not with an animation of their own.
    for (const squiggle of squiggles()) expect(squiggle).not.toHaveClass("fade-in-0");
  });

  it("keeps the card the live region and the seam attributes", () => {
    render(<CompactionEpisodeCard episode={episodeIn("running", { requestSource: "auto" })} />);
    expect(bar()).toHaveAttribute("aria-live", "polite");
    expect(root()).toHaveAttribute("data-compaction-episode", "entry-1");
    expect(root()).toHaveAttribute("data-request-source", "auto");
    expect(root()?.className).toContain("w-full");
    expect(row().className).toContain("h-10");
  });
});

describe("the ribbon is CSS alone", () => {
  // The sweep used to be a canvas painted from requestAnimationFrame with a
  // shadow blur per bar and a range control's value written every frame, all
  // on the main thread: it stalled and jumped whenever the page was busy and
  // cost a layout and two paints a frame. A transform on the compositor needs
  // none of that, so what this pins is that none of it comes back.
  const source = (relativePath: string) => readFileSync(resolve(process.cwd(), "src", relativePath), "utf8");

  it("has no script timer, canvas or range control behind it", () => {
    for (const file of ["components/chat/CompactionEpisodeCard.tsx", "lib/compaction-bar.ts"]) {
      // The comments say what the code used to do, so read the code alone.
      const text = source(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(text, file).not.toMatch(/requestAnimationFrame|setInterval|setTimeout|<canvas|getContext|type="range"/);
    }
  });

  /** How many blocks are open at `index`: 0 is the top level, outside every `@layer`. */
  const depthAt = (text: string, index: number) =>
    (text.slice(0, index).match(/{/g) ?? []).length - (text.slice(0, index).match(/}/g) ?? []).length;

  it("moves by transform alone and turns back without a seam", () => {
    const css = stripComments(source("index.css"));
    const [, from, to] = css.match(/@keyframes compaction-ribbon-sweep\s*{\s*from\s*{([^}]*)}\s*to\s*{([^}]*)}\s*}/) ?? [];
    expect(from?.trim(), "the sweep has a first frame").toMatch(/^transform: translateX\(-?\d+%\);$/);
    expect(to?.trim(), "and a last frame").toMatch(/^transform: translateX\(-?\d+%\);$/);
    // The two ends are mirror images, so the light never leaves the track on one side.
    const travel = (frame: string) => Number(frame.match(/\((-?\d+)%\)/)?.[1]);
    expect(travel(from) + travel(to)).toBe(0);

    const glow = css.match(/\.compaction-ribbon-glow\s*{([^}]*)}/)?.[1] ?? "";
    const animation = glow.match(/animation: compaction-ribbon-sweep [^;]*?cubic-bezier\(([^)]*)\)[^;]*infinite alternate;/);
    // Alternating with a point-symmetric ease slows to a stop at each end and
    // turns back on the same curve, so there is no wrap and so no jump at one.
    expect(animation, "an infinite alternating sweep on a cubic-bezier ease").not.toBeNull();
    const [x1, y1, x2, y2] = (animation?.[1] ?? "").split(",").map(Number);
    expect(x1 + x2).toBeCloseTo(1);
    expect(y1 + y2).toBeCloseTo(1);
    expect(y1, "it starts from rest").toBe(0);
    expect(y2, "and ends at rest").toBe(1);
  });

  it("stands still and pulses under reduced motion, and its rule outranks the layered one", () => {
    const css = stripComments(source("index.css"));
    const header = "@media (prefers-reduced-motion: reduce) {\n  .compaction-ribbon-glow";
    const at = css.indexOf(header);
    expect(at).toBeGreaterThan(-1);
    // Rules inside `@layer components` lose to this one only when it is outside every layer.
    expect(depthAt(css, at), "outside every @layer").toBe(0);
    const block = css.slice(at, css.indexOf("\n}\n", at));
    expect(block).toMatch(/animation: compaction-ribbon-pulse/);
    expect(block).not.toMatch(/translateX/);
    // The pulse would otherwise light an ending that has no light, so the endings say none.
    expect(block).toMatch(/\[data-stage="failed"\][^{]*\.compaction-ribbon-glow\s*{\s*animation: none;\s*opacity: 0;/);
    expect(block).toMatch(/\.compaction-card,\s*\.compaction-chip\s*{\s*transition: none;/);
  });

  it("draws the edge as the notice accent: an inset shadow that follows the corners, clear until an ending needs it", () => {
    const css = stripComments(source("index.css"));
    const base = css.match(/\.compaction-card\s*{([^}]*)}/)?.[1] ?? "";
    // Present in both states with the same shape, so the change can be a transition, and clear at rest.
    expect(base).toMatch(/box-shadow: inset 3px 0 0 hsl\(var\(--notice-tone\) \/ 0\), var\(--notice-shadow\);/);
    expect(base).toMatch(/transition: box-shadow 200ms/);
    expect(css).toMatch(/\.compaction-card:is\(\.notice-danger, \.notice-warning\)\s*{\s*box-shadow: inset 3px 0 0 hsl\(var\(--notice-tone\)\), var\(--notice-shadow\);/);
    // No clip on the row: a composited child under a squircle clip loses the squircle on the GPU path
    // (see the avatar ring in index.css), and the ribbon clips itself.
    render(<CompactionEpisodeCard episode={episodeIn("failed")} />);
    expect(row().className).not.toMatch(/overflow-hidden/);
    expect(css).toMatch(/\.compaction-ribbon\s*{[^}]*overflow: hidden;/);
  });

  it("takes the light off an ending, and dims the bar for a request", () => {
    const css = stripComments(source("index.css"));
    // The dim is on the bar, not the light, so the reduced-motion pulse (which sets the light's own opacity) cannot undo it.
    expect(css).toMatch(/\.compaction-card\[data-stage="requested"\] \.compaction-ribbon\s*{\s*opacity: 0\.7;/);
    // An ending stops the light, hides it and lets go of its compositor layer, which would
    // otherwise stay promoted for as long as the row stays mounted under the pill.
    const ended = css.match(/\.compaction-card:is\(([^)]*)\) \.compaction-ribbon-glow\s*{\s*opacity: 0;\s*animation-play-state: paused;\s*will-change: auto;/);
    expect(ended?.[1]).toBe(
      ["cancelled", "failed", "skipped", "completed"].map((stage) => `[data-stage="${stage}"]`).join(", "),
    );
  });

  it("gives the chip one padding on every side and a blurred ground with a firmer fallback", () => {
    const css = stripComments(source("index.css"));
    const chip = css.match(/\.compaction-chip\s*{([^}]*)}/)?.[1] ?? "";
    // One value: the same pixels above, below and beside the icon and the words.
    expect(chip).toMatch(/padding: \d+px;/);
    expect(chip).toMatch(/border-radius: \d+px;/);
    // The fallback is outside @supports and is the firmer of the two.
    const fallback = Number(chip.match(/background: hsl\(var\(--card\) \/ ([\d.]+)\)/)?.[1]);
    expect(fallback).toBeGreaterThan(0.8);
    expect(chip).not.toMatch(/backdrop-filter/);
    const supported = css.match(/@supports \(backdrop-filter: blur\(1px\)\)[^{]*{\s*\.compaction-chip\s*{([^}]*)}/)?.[1] ?? "";
    expect(supported).toMatch(/backdrop-filter: blur\(\d+px\);/);
    expect(Number(supported.match(/hsl\(var\(--card\) \/ ([\d.]+)\)/)?.[1])).toBeLessThan(fallback);
    // Only the current chip shows, and the change is a short fade: the old label out in
    // 90 ms, then the new one in over 110 ms after a 70 ms delay, about 200 ms in all.
    expect(chip).toMatch(/opacity: 0;/);
    const out = Number(chip.match(/transition: opacity (\d+)ms/)?.[1]);
    const shown = css.match(/\.compaction-chip\[data-active="true"\]\s*{\s*opacity: 1;\s*transition: opacity (\d+)ms ease-out (\d+)ms;/);
    expect(shown, "the current chip fades in after a delay").not.toBeNull();
    const [fadeIn, delay] = [Number(shown?.[1]), Number(shown?.[2])];
    expect(out).toBeLessThanOrEqual(100);
    expect(delay + fadeIn).toBeGreaterThanOrEqual(150);
    expect(delay + fadeIn).toBeLessThanOrEqual(200);
    expect(delay, "the new label waits for the old one to go").toBeGreaterThan(out / 2);
  });

  it("drops the ribbon and keeps an edge on the row and the panel under forced colours", () => {
    const css = stripComments(source("index.css"));
    const at = css.lastIndexOf("@media (forced-colors: active)", css.indexOf(".compaction-ribbon { display: none; }"));
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf("\n}\n", at));
    expect(depthAt(css, at)).toBe(0);
    expect(block).toMatch(/\.compaction-ribbon\s*{\s*display:\s*none;?\s*}/);
    expect(block).toMatch(/\.compaction-card,\s*\.compaction-bar\s*{\s*border:\s*1px solid CanvasText;?\s*}/);
  });
});
