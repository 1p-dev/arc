/** @vitest-environment jsdom */

/**
 * The operator's UI principles of 25 Nov 2026 (dev-skills/router-design): nothing shifts, and quiet scroll bars. The
 * shared pieces that broke them, pinned: a selected tab keeps one weight, an expander measures its children's margins,
 * and a card tab's body and a file tab's viewer take no room for their scroll bars. jsdom has no layout, so these pin
 * the classes that do it; the shift itself is seen in a real browser (`dev-cards/gallery-no-shift.shoot.mjs`).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ActivityDetail } from "@/components/assistant-ui/thread/ActivityDetail";
import { AnimatedCollapse } from "@/components/assistant-ui/thread/disclosure";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Wrench } from "lucide-react";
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

  it("opens a collapsible's body as a whole: its height animates, and the caller's classes sit inside it", () => {
    render(
      <Collapsible>
        <CollapsibleTrigger>Details</CollapsibleTrigger>
        <CollapsibleContent className="space-y-2 pt-2" data-testid="body">
          <p>Body</p>
        </CollapsibleContent>
      </Collapsible>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const body = screen.getByTestId("body");
    // The animated box clips, and has no padding of its own to show at zero height.
    expect(body.className).toMatch(/\boverflow-hidden\b/);
    // Only where motion is wanted: `motion-reduce:animate-none` beside the moves would lose to their `data-[state]`.
    expect(body.className).toMatch(/motion-safe:data-\[state=open\]:animate-collapsible-down/);
    expect(body.className).toMatch(/motion-safe:data-\[state=closed\]:animate-collapsible-up/);
    expect(body.className).not.toMatch(/(?<!motion-safe:)data-\[state=(open|closed)\]:animate-/);
    expect(body.className).not.toMatch(/\bpt-2\b/);
    const inner = body.firstElementChild as HTMLElement;
    expect(inner.className).toMatch(/\bflow-root\b/);
    expect(inner.className).toMatch(/\bpt-2\b/);
    expect(inner).toHaveTextContent("Body");
  });

  it("opens the body under a row with its own button, clipped only while it moves, and takes it away when closed", () => {
    const { rerender } = render(
      <ExpandingBody open={false} className="pt-3">
        <p>Body</p>
      </ExpandingBody>,
    );
    expect(screen.queryByText("Body")).toBeNull();
    rerender(
      <ExpandingBody open className="pt-3">
        <p>Body</p>
      </ExpandingBody>,
    );
    const inner = screen.getByText("Body").parentElement as HTMLElement;
    const moving = inner.parentElement as HTMLElement;
    expect(inner.className).toMatch(/\bpt-3\b/);
    expect(moving.className).toMatch(/animate-collapsible-down/);
    expect(moving.className).toMatch(/\bflow-root\b/);
    expect(moving.className).not.toMatch(/overflow-/);
    // The clip it needs while it moves comes with the move.
    const config = readFileSync(resolve(process.cwd(), "tailwind.config.ts"), "utf8");
    for (const move of ["collapsible-down", "collapsible-up"]) {
      const steps = config.match(new RegExp(`"${move}": \\{\\s*from: (\\{[^}]*\\}),\\s*to: (\\{[^}]*\\})`))?.slice(1);
      expect(steps).toHaveLength(2);
      for (const step of steps ?? []) expect(step).toContain('overflow: "hidden"');
    }
    rerender(
      <ExpandingBody open={false} className="pt-3">
        <p>Body</p>
      </ExpandingBody>,
    );
    expect(screen.queryByText("Body")).toBeNull();
  });

  it("leaves a collapsible's body that manages its own showing as it is", () => {
    render(
      <Collapsible open>
        <CollapsibleContent forceMount asChild className="own">
          <section data-testid="own">Body</section>
        </CollapsibleContent>
      </Collapsible>,
    );
    const own = screen.getByTestId("own");
    expect(own.className).toBe("own");
    expect(own.className).not.toMatch(/animate-collapsible/);
  });

  it("opens a row of the progress log through the animated collapsible, not a <details>", () => {
    const { container } = render(
      <ActivityDetail icon={Wrench} label="A tool">
        <p>Its detail</p>
      </ActivityDetail>,
    );
    expect(container.querySelector("details")).toBeNull();
    const toggle = screen.getByRole("button", { name: "A tool" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Its detail").closest("[data-state]")?.className).toMatch(/animate-collapsible-down/);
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
