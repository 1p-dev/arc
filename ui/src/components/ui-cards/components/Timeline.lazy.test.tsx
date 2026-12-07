/** @vitest-environment jsdom */
/**
 * Timeline lazy boundary (T-1204 / D-1204): `timeline-lazy.tsx` keeps `Timeline.tsx` and `readTimeline`
 * out of Gate 1's `cards-chunk`, collapses empty rows to null without loading the chunk, holds a busy
 * placeholder while loading, and renders the full Timeline once resolved.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const loads = vi.hoisted(() => ({ count: 0 }));
vi.mock("./Timeline", async (importOriginal) => {
  loads.count += 1;
  return importOriginal();
});

import Timeline from "./timeline-lazy";
import { host } from "./test-host";

describe("the Timeline lazy boundary", () => {
  it("does not import canon or readTimeline eagerly in timeline-lazy.tsx", () => {
    const source = readFileSync(path.resolve(__dirname, "timeline-lazy.tsx"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(source).not.toMatch(/host\/canon|@canon|readTimeline/);
    expect(source).toContain("lazyWithRetry");
  });

  it("returns null for empty rows without loading the lazy chunk", () => {
    expect(loads.count).toBe(0);
    const { container } = render(<Timeline {...host({ id: "t-empty" })} rows={[]} />);
    expect(container.innerHTML).toBe("");
    expect(loads.count).toBe(0);
  });

  it("holds a busy placeholder while loading, then renders the Timeline in its place", async () => {
    expect(loads.count).toBe(0);
    const { container } = render(
      <Timeline
        {...host({ id: "t1" })}
        rows={[{ label: "Kickoff", start: "2026-05-04", end: "2026-05-08", progress: 0.5 }]}
        accessibility={{ label: "Launch timeline" }}
      />,
    );
    const holder = container.querySelector("[data-loading]");
    expect(holder).toHaveClass("uc-timeline");
    expect(holder).toHaveAttribute("aria-busy", "true");
    expect(holder).toBeEmptyDOMElement();

    const figure = await screen.findByRole("figure", { name: "Launch timeline" });
    expect(figure).toHaveAttribute("data-view", "Timeline");
    expect(container.querySelector("[data-loading]")).toBeNull();
    expect(loads.count).toBe(1);
  });
});
