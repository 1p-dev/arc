import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SIDEBAR_RESIZE_STEP, SidebarResizeSeam } from "@/components/sidebar/SidebarResizeSeam";

/**
 * The sidebar's resize seam was a mouse-only div (WCAG 2.1.1). It is a
 * focusable window splitter now: a separator with its width as the value,
 * moved by the arrow keys and sent to either end by Home and End, kept as a
 * drag keeps it, and drawn in the keyboard ring's colour while focused.
 */

const KEY = "test:sidebarWidth";

function Harness({ initial = 260 }: { initial?: number }) {
  const [width, setWidth] = useState(initial);
  return <SidebarResizeSeam label="Resize the sidebar" width={width} setWidth={setWidth} storageKey={KEY} min={220} max={340} />;
}

beforeEach(() => window.localStorage.removeItem(KEY));
afterEach(cleanup);

describe("the sidebar's resize seam", () => {
  it("is a focusable vertical separator carrying the width as its value", () => {
    render(<Harness />);
    const seam = screen.getByRole("separator", { name: "Resize the sidebar" });
    expect(seam).toHaveAttribute("tabindex", "0");
    expect(seam).toHaveAttribute("aria-orientation", "vertical");
    expect(seam).toHaveAttribute("aria-valuenow", "260");
    expect(seam).toHaveAttribute("aria-valuemin", "220");
    expect(seam).toHaveAttribute("aria-valuemax", "340");
    expect(seam).toHaveAttribute("aria-valuetext", "260 pixels wide");
  });

  it("moves a step with the arrow keys and keeps the width", () => {
    render(<Harness />);
    const seam = screen.getByRole("separator", { name: "Resize the sidebar" });
    fireEvent.keyDown(seam, { key: "ArrowRight" });
    expect(seam).toHaveAttribute("aria-valuenow", String(260 + SIDEBAR_RESIZE_STEP));
    expect(window.localStorage.getItem(KEY)).toBe(String(260 + SIDEBAR_RESIZE_STEP));
    fireEvent.keyDown(seam, { key: "ArrowLeft" });
    fireEvent.keyDown(seam, { key: "ArrowLeft" });
    expect(seam).toHaveAttribute("aria-valuenow", String(260 - SIDEBAR_RESIZE_STEP));
  });

  it("goes to either end with Home and End, and stops there", () => {
    render(<Harness />);
    const seam = screen.getByRole("separator", { name: "Resize the sidebar" });
    fireEvent.keyDown(seam, { key: "End" });
    expect(seam).toHaveAttribute("aria-valuenow", "340");
    fireEvent.keyDown(seam, { key: "ArrowRight" });
    expect(seam).toHaveAttribute("aria-valuenow", "340");
    fireEvent.keyDown(seam, { key: "Home" });
    expect(seam).toHaveAttribute("aria-valuenow", "220");
    fireEvent.keyDown(seam, { key: "ArrowLeft" });
    expect(seam).toHaveAttribute("aria-valuenow", "220");
  });

  it("leaves other keys alone, so Tab still moves on", () => {
    render(<Harness />);
    const seam = screen.getByRole("separator", { name: "Resize the sidebar" });
    const tab = fireEvent.keyDown(seam, { key: "Tab" });
    expect(tab).toBe(true);
    expect(seam).toHaveAttribute("aria-valuenow", "260");
  });

  it("shows focus as a solid bar in the keyboard ring's colour, not a clipped outline", () => {
    render(<Harness />);
    const seam = screen.getByRole("separator", { name: "Resize the sidebar" });
    expect(seam.className).toContain("focus-visible:bg-[hsl(var(--focus-ring))]");
    expect(seam.className).toContain("focus-visible:outline-none");
  });

  it("is the seam the desktop sidebar draws", () => {
    const sidebar = readFileSync(path.join(process.cwd(), "src/components/sidebar/SidebarFrame.tsx"), "utf8");
    expect(sidebar).toMatch(/<SidebarResizeSeam\s+label="Resize the sidebar"/);
    expect(sidebar).not.toMatch(/onMouseDown=\{onDragStart\}/);
  });
});
