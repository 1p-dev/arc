/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import PageShell from "@/components/PageShell";

const src = path.resolve(__dirname, "..");
const read = (rel: string) => readFileSync(path.join(src, rel), "utf8");

describe("PageShell page header order", () => {
  it("renders sticky submenu controls before the title block and page content", () => {
    render(
      <PageShell
        pageHeader={<h1>Page title</h1>}
        stickyHeader={<div>Tabs and filters</div>}
      >
        <div>Page content</div>
      </PageShell>,
    );

    const heading = screen.getByRole("heading", { name: "Page title" });
    const controls = screen.getByText("Tabs and filters");
    const content = screen.getByText("Page content");
    const stickyLayer = controls.closest("[data-page-shell-sticky-header]");

    expect(controls.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(heading.compareDocumentPosition(content) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stickyLayer).toHaveClass("z-20");
  });
});

describe("PageShell sticky header and the floating corner", () => {
  it("keeps the first header row clear of the corner's bell from md up", () => {
    // The corner floats at the page column's top right (Layout: right-3,
    // top-2.5) and away from chat is only the bell (B33): a 32px round
    // control 12px in. The sticky row's content starts at the page gutter on
    // the right, in the full-bleed strip and in PageShell's own wrapper, so
    // the gutter from 640px up (which covers md) is what keeps tabs, counts
    // and kebabs out from under it: at least inset + bell + a 12px gap. A
    // padding on the sticky wrapper instead would cut the strip's card and
    // border short of the edge.
    const inset = Number(read("components/shell/ShellCorner.tsx").match(/SHELL_CORNER_INSET_PX = (\d+)/)?.[1]);
    expect(inset).toBe(12);
    const gutter = read("index.css").match(/@media \(min-width: (\d+)px\) \{\s*:root \{\s*--page-gutter: ([\d.]+)rem;/);
    expect(Number(gutter?.[1])).toBeLessThanOrEqual(768);
    expect(Number(gutter?.[2]) * 16).toBeGreaterThanOrEqual(inset + 32 + 12);
    expect(read("components/ui/responsive-tab-header.tsx")).toContain('bg-card px-[var(--page-gutter)]"');
    expect(read("components/PageShell.tsx")).toContain("px-[var(--page-gutter)]");
  });
});

// The ruling against frost (private-repo/1p/plans/ui-shell/), finished by the mobile shell (section 03, "the blur
// at the top"): a page's sticky header was a translucent fill with a backdrop blur on 26 pages, which iOS smeared
// under its own status-bar material on a phone. Text sits on opaque paint instead.
describe("PageShell's sticky header", () => {
  it("is never frosted: the page's own colour, opaque, with its shadow once the page scrolls under it", () => {
    const { container } = render(
      <PageShell stickyHeader={<div>Tabs</div>}>
        <div style={{ height: 2000 }}>Page content</div>
      </PageShell>,
    );
    const header = container.querySelector<HTMLElement>("[data-page-shell-sticky-header]")!;
    expect(header.className).not.toMatch(/backdrop-blur|bg-background\//);
    // At rest nothing is under it, so it paints nothing and the page's wash runs on behind it.
    expect(header).not.toHaveClass("bg-background");
    expect(header).not.toHaveAttribute("data-stuck");

    const scroller = header.parentElement!;
    scroller.scrollTop = 120;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(header).toHaveClass("bg-background", "shadow-sm");
    expect(header).toHaveAttribute("data-stuck", "");
  });
});
