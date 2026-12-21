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
  it("keeps the first header row clear of the whole corner, the search button and the bell, from md up", () => {
    // The corner floats at the page column's top right (Layout: right-3) and away from chat is the search button
    // and the bell (B75), two 32px circles 8px apart, 12px in: 84px, which the corner writes to --shell-corner-w
    // on the page column, inset included. The gutter alone is 56px from 640px, enough for the bell alone, which
    // is how a page's refresh, add or kebab at the row's end came to sit under the search button (Frank,
    // 2026-11-17: Trash's Delete everything). Inside the sticky band the row's end gutter is the corner's width
    // plus the 12px the bell always had, whichever is more than the gutter. It is padding on the strip itself,
    // never on the sticky wrapper, which would cut the strip's card and border short of the edge.
    const inset = Number(read("components/shell/ShellCorner.tsx").match(/SHELL_CORNER_INSET_PX = (\d+)/)?.[1]);
    expect(inset).toBe(12);
    expect(read("components/shell/ShellCorner.tsx")).toContain('style.setProperty("--shell-corner-w"');
    const css = read("index.css");
    expect(css).toMatch(/\[data-page-shell-sticky-header\],\s*\[data-first-header-row\] \{\s*--page-gutter-end: max\(var\(--page-gutter\), calc\(var\(--shell-corner-w, 0px\) \+ 0\.75rem\)\);/);
    // Outside the band it is the gutter, so a strip in a dialog or a panel is unchanged.
    expect(css).toMatch(/--page-gutter-end: var\(--page-gutter\);/);
    expect(read("components/ui/responsive-tab-header.tsx")).toContain("pl-[var(--page-gutter)] pr-[var(--page-gutter-end)]");
    expect(read("components/PageShell.tsx")).toContain("pl-[var(--page-gutter)] pr-[var(--page-gutter-end)]");
    // A first row drawn outside PageShell asks for the same by marking itself (the job's Team tab).
    expect(read("pages/Jobs.tsx")).toContain("<div data-first-header-row ");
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

  it("keeps the same header wrapper padding and sticky corner clearance in fillBody mode", () => {
    const scrollView = render(
      <PageShell stickyHeader={<div>Tabs</div>} fullBleedHeader pageHeader={<h1>Scroll</h1>}>
        <div>Body</div>
      </PageShell>,
    );
    const scrollHeaderWrapper = scrollView.getByRole("heading", { name: "Scroll" }).parentElement!;
    const scrollClasses = scrollHeaderWrapper.className;
    scrollView.unmount();

    const fillView = render(
      <PageShell stickyHeader={<div>Tabs</div>} fullBleedHeader fillBody pageHeader={<h1>Split</h1>}>
        <div data-testid="split-body">Body</div>
      </PageShell>,
    );
    const sticky = fillView.container.querySelector<HTMLElement>("[data-page-shell-sticky-header]")!;
    const fillHeaderWrapper = fillView.getByRole("heading", { name: "Split" }).parentElement!;
    const splitBodyWrapper = fillView.getByTestId("split-body").parentElement!;

    expect(sticky).toHaveClass("shrink-0");
    expect(fillHeaderWrapper).toHaveClass("shrink-0", "px-[var(--page-gutter)]", "py-10", "pb-0");
    expect(fillHeaderWrapper.className.replace("shrink-0 ", "")).toBe(scrollClasses);
    expect(splitBodyWrapper).toHaveClass("flex", "min-h-0", "flex-1", "flex-col");
    expect(sticky.parentElement).toHaveClass("page-backdrop", "flex", "flex-col", "overflow-hidden");
  });
});
