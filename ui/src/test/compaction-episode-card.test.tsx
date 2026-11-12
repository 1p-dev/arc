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
import type { CompactionEpisode } from "@/lib/compaction-episode";

/**
 * The compaction card: the chat's common notice card for every stage before
 * the result, the result pill between its squiggly lines left as it was, and
 * a ribbon that is CSS alone and survives every state change.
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
const ribbon = () => document.querySelector<HTMLElement>("[data-compaction-episode] .compaction-ribbon");
// The one live region around the card and the pill; the card or pill is its child.
const bar = () => screen.getByRole("status");
const face = () => bar().firstElementChild as HTMLElement;
const squiggles = () => document.querySelectorAll<SVGElement>("[data-compaction-episode] svg.text-border");

describe("the compaction episode card", () => {
  beforeEach(() => {
    gateway.request.mockReset();
  });

  it.each([
    ["requested", "Compaction requested"],
    ["running", "Compacting. Please wait."],
    ["cancelled", "Compaction stopped"],
    ["failed", "Compaction failed"],
    ["skipped", "Compaction was not needed"],
  ] as const)("draws a %s episode in the common notice card, with no grey fill", (state, title) => {
    render(<CompactionEpisodeCard episode={episodeIn(state)} />);
    const card = face();
    expect(bar()).toHaveTextContent(title);
    // The notice surface is the shadowed card every chat notice wears; the
    // grey `bg-muted` shell and its border are what it replaces.
    expect(card).toHaveClass("notice");
    expect(card.className).not.toMatch(/\bbg-muted\b|\bborder\b/);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("keeps the colour for the outcomes that need a second look, and for those alone", () => {
    const toneOf = (state: CompactionEpisode["state"]) => {
      const { unmount } = render(<CompactionEpisodeCard episode={episodeIn(state)} />);
      const classes = Array.from(face().classList).filter((name) => /^notice-(danger|warning|accent)$/.test(name));
      unmount();
      return classes.sort();
    };
    expect(toneOf("failed")).toEqual(["notice-accent", "notice-danger"]);
    expect(toneOf("cancelled")).toEqual(["notice-accent", "notice-warning"]);
    expect(toneOf("requested")).toEqual([]);
    expect(toneOf("running")).toEqual([]);
    expect(toneOf("skipped")).toEqual([]);
  });

  it("shows the ribbon only while the compaction is open, dimmed for the request", () => {
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("requested")} />);
    expect(ribbon()).toHaveClass("opacity-70");
    expect(ribbon()).toHaveAttribute("aria-hidden", "true");

    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    expect(ribbon()).not.toHaveClass("opacity-70");

    for (const state of ["cancelled", "failed", "skipped"] as const) {
      rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn(state)} />);
      expect(ribbon(), state).toBeNull();
    }
  });

  it("keeps one card and one ribbon from the request to the running compaction", () => {
    // The ribbon's animation runs for as long as its element is mounted; a new
    // element would start the sweep again from its first frame.
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("requested")} />);
    const shell = root();
    const region = bar();
    const card = face();
    const sweep = ribbon();
    expect(region).toHaveAttribute("data-state", "requested");
    expect(shell).toHaveAttribute("data-phase", "compacting");

    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    expect(root()).toBe(shell);
    expect(bar()).toBe(region);
    expect(face()).toBe(card);
    expect(ribbon()).toBe(sweep);
    expect(region).toHaveAttribute("data-state", "working");
    expect(region).toHaveTextContent("Compacting. Please wait.");

    // A new episode object in the same state, which is what every converter
    // pass hands down, leaves the same elements in place.
    rerender(<CompactionEpisodeCard key="entry-1" episode={{ ...episodeIn("running") }} />);
    expect(face()).toBe(card);
    expect(ribbon()).toBe(sweep);
  });

  it("announces every stage through one live region that is never replaced", () => {
    // A live region that has only just appeared is often not announced, and
    // the completion swaps the card for the pill: the region has to outlast it.
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("requested")} />);
    const region = bar();
    expect(region).toHaveAttribute("aria-live", "polite");
    for (const [state, words] of [
      ["running", "Compacting. Please wait."],
      ["completed", "Context compacted"],
    ] as const) {
      rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn(state, { completion })} />);
      expect(bar(), state).toBe(region);
      expect(region, state).toHaveTextContent(words);
    }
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
    const pill = document.querySelector<HTMLElement>(".compaction-bar") as HTMLElement;
    expect(bar()).toHaveAttribute("data-state", "result");
    expect(pill.className).toContain("bg-muted");
    expect(bar().querySelector(".notice")).toBeNull();
    expect(ribbon()).toBeNull();
    expect(squiggles()).toHaveLength(2);
  });

  it("sizes the result pill to its label, with 344 px as the floor", () => {
    // 344 px was a fixed width, and the label gains "· Turns n-m" once the
    // report loads, so the content was clipped at each end. jsdom has no
    // layout, so the pin is the sizing rule itself.
    render(<CompactionEpisodeCard episode={episodeIn("completed", { completion })} />);
    const pill = (document.querySelector(".compaction-bar") as HTMLElement).className;
    expect(pill).toContain("w-fit");
    expect(pill).toContain("min-w-[min(344px,calc(100%-16px))]");
    expect(pill).toContain("max-w-[calc(100%-16px)]");
    expect(pill, "a fixed width is what clipped the label").not.toMatch(/(^|\s)w-\[min\(344px/);
  });

  it("brings the squiggles in when a live compaction completes, and not for a reload", () => {
    const { rerender } = render(<CompactionEpisodeCard key="entry-1" episode={episodeIn("running")} />);
    expect(squiggles()).toHaveLength(0);
    rerender(<CompactionEpisodeCard key="entry-1" episode={episodeIn("completed", { completion })} />);
    expect(squiggles()).toHaveLength(2);
    for (const squiggle of squiggles()) expect(squiggle).toHaveClass("fade-in-0");

    render(<CompactionEpisodeCard key="entry-2" episode={episodeIn("completed", { id: "entry-2", completion })} />);
    const settled = Array.from(document.querySelectorAll("[data-compaction-episode]")).at(-1) as HTMLElement;
    for (const squiggle of settled.querySelectorAll("svg.text-border")) {
      expect(squiggle).not.toHaveClass("fade-in-0");
    }
  });

  it("keeps the card the live region and the seam attributes", () => {
    render(<CompactionEpisodeCard episode={episodeIn("running", { requestSource: "auto" })} />);
    expect(bar()).toHaveAttribute("aria-live", "polite");
    expect(root()).toHaveAttribute("data-compaction-episode", "entry-1");
    expect(root()).toHaveAttribute("data-request-source", "auto");
    expect(root()?.className).toContain("w-full");
    expect(face().className).toContain("w-full");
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

  const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "");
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
  });

  it("drops the ribbon and keeps an edge on the card and the panel under forced colours", () => {
    const css = stripComments(source("index.css"));
    const at = css.lastIndexOf("@media (forced-colors: active)", css.indexOf(".compaction-ribbon { display: none; }"));
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf("\n}\n", at));
    expect(depthAt(css, at)).toBe(0);
    expect(block).toMatch(/\.compaction-ribbon\s*{\s*display:\s*none;?\s*}/);
    expect(block).toMatch(/\.compaction-card,\s*\.compaction-bar\s*{\s*border:\s*1px solid CanvasText;?\s*}/);
  });
});
