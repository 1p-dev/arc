/** @vitest-environment jsdom */

/**
 * The operator's UI principles of 25 Nov 2026 (dev-skills/router-design): nothing shifts, and quiet scroll bars. The
 * shared pieces that broke them, pinned: a selected tab keeps one weight, an expander measures its children's margins,
 * and a card tab's body and a file tab's viewer take no room for their scroll bars. jsdom has no layout, so these pin
 * the classes that do it; the shift itself is seen in a real browser (`dev-cards/gallery-no-shift.shoot.mjs`).
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AnimatedCollapse } from "@/components/assistant-ui/thread/disclosure";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import CodeViewer from "@/components/workspace/CodeViewer";
import FileViewer from "@/components/workspace/FileViewer";

const WEIGHT = /\bfont-(thin|extralight|light|normal|medium|semibold|bold|extrabold|black)\b/;

describe("nothing shifts", () => {
  it("keeps one weight on a selected underline tab, so its neighbours never move", () => {
    render(
      <Tabs value="a">
        <TabsList variant="underline">
          <TabsTrigger variant="underline" value="a">
            Alpha
          </TabsTrigger>
          <TabsTrigger variant="underline" value="b">
            Beta
          </TabsTrigger>
        </TabsList>
      </Tabs>,
    );
    const selected = screen.getByRole("tab", { name: "Alpha" });
    const other = screen.getByRole("tab", { name: "Beta" });
    // No weight is set only for the selected state: the same weight class on both, and none behind `data-[state=active]:`.
    expect(selected.className).not.toMatch(/data-\[state=active\]:font-/);
    expect(selected.className.match(WEIGHT)?.[0]).toBe(other.className.match(WEIGHT)?.[0]);
  });

  it("measures an expander's content with its children's margins inside it", () => {
    const { container } = render(
      <AnimatedCollapse open>
        <p className="mt-2">Body</p>
      </AnimatedCollapse>,
    );
    const content = container.firstElementChild?.firstElementChild as HTMLElement;
    expect(content.className).toMatch(/\bflow-root\b/);
  });

  it("hides the native bar of a file tab's viewer, for markdown, plain text, CSV and code", () => {
    for (const [content, mimeType] of [
      ["# Title\n\nBody", "text/markdown"],
      ["plain text", "text/plain"],
      ["a,b\n1,2", "text/csv"],
    ] as const) {
      const { container, unmount } = render(<FileViewer content={content} mimeType={mimeType} className="h-full" />);
      const scroller = container.querySelector(".overflow-auto") as HTMLElement;
      expect(scroller, mimeType).not.toBeNull();
      expect(scroller.className, mimeType).toMatch(/\bscrollbar-none\b/);
      expect((scroller.parentElement as HTMLElement).className, mimeType).toMatch(/\brelative\b/);
      unmount();
    }
    const { container } = render(<CodeViewer content={"const a = 1;"} mimeType="text/javascript" fileName="a.js" />);
    expect((container.querySelector("[data-anchor-scroller]") as HTMLElement).className).toMatch(/\bscrollbar-none\b/);
  });
});
