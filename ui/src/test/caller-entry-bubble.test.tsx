/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { CompactLayoutContext } from "@/components/assistant-ui/thread/contexts";

function renderCaller(data: Record<string, unknown>, text: string, squeezed = false) {
  return render(
    <CompactLayoutContext.Provider value={squeezed}>
      <SystemNoticeCard system={{ type: "caller", severity: "info", data }} text={text} />
    </CompactLayoutContext.Provider>,
  );
}

const glyphs = () => Array.from(document.querySelectorAll("[data-caller-glyph]"));

describe("the caller entry bubble", () => {
  it("labels the words with the caller's number, the way the model is told", () => {
    renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "Hello, is that the clinic?");
    const row = document.querySelector("[data-caller-entry]");
    expect(row).not.toBeNull();
    expect(screen.getAllByText("Caller (+44 7700 900123)")).toHaveLength(2); // desktop row and mobile row
    expect(screen.getByText("Hello, is that the clinic?")).toBeInTheDocument();
    // The phone glyph is decoration: hidden from assistive technology.
    for (const glyph of glyphs()) expect(glyph).toHaveAttribute("aria-hidden", "true");
  });

  it("reads Caller (unknown number) when the number was withheld", () => {
    renderCaller({ callId: "call-1" }, "Hello?");
    expect(screen.getAllByText("Caller (unknown number)").length).toBeGreaterThan(0);
  });

  it("puts the phone glyph in the agent avatar's slot, at the agent avatar's size", () => {
    // Mirrors AssistantMessage: a 32px ring-2 circle, outdented from the
    // reading column on desktop (mt-3 -ml-11, md only) inside a gap-3 row,
    // and inline in the mobile identity row.
    renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "Hello?");
    const row = document.querySelector("[data-caller-entry]");
    expect(row).toHaveClass("flex", "items-start", "gap-3");
    const [desktop, mobile] = glyphs();
    expect(desktop).toHaveClass("h-8", "w-8", "rounded-full", "ring-2", "ring-card", "shadow-sm");
    expect(desktop).toHaveClass("hidden", "md:flex", "mt-3", "-ml-11");
    expect(mobile).toHaveClass("h-8", "w-8", "rounded-full", "ring-2", "ring-card", "shadow-sm");
    expect(mobile.parentElement).toHaveClass("md:hidden", "pt-3", "pb-1", "gap-2");
  });

  it("drops the label to the bubble by the agent name's drop to its first bubble", () => {
    // AssistantMessage: the name row is text-xs font-semibold leading-tight pt-3
    // tracking-tight, the content wrapper adds nothing, and the first bubble
    // carries my-1.5. Same classes here, so the two distances are one number.
    renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "Hello?");
    const label = document.querySelector("[data-caller-label]");
    expect(label).toHaveClass("text-xs", "font-semibold", "leading-tight", "pt-3", "tracking-tight", "md:block");
    const bubble = screen.getByText("Hello?");
    expect(bubble).toHaveClass("mt-1.5");
    expect(bubble.parentElement).toHaveClass("text-foreground", "text-base");
    expect(bubble.parentElement?.className).not.toMatch(/\bmt-|\bpt-|\bpy-/);
  });

  it("drops the glyph and keeps the label in the squeezed side-chat, like the assistant", () => {
    renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "Hello?", true);
    expect(glyphs()).toHaveLength(0);
    expect(screen.getAllByText("Caller (+44 7700 900123)").length).toBeGreaterThan(0);
  });

  it("is neither the operator's card bubble nor a system notice strip", () => {
    renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "Hello?");
    const words = screen.getByText("Hello?");
    // Left-aligned row in the live-voice tint, not the operator's bg-card bubble.
    expect(words).toHaveClass("bg-[hsl(var(--brand-icon)/0.06)]");
    expect(words).not.toHaveClass("bg-card");
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector("[data-caller-entry] img")).toBeNull();
    expect(document.querySelector("[data-caller-entry] button")).toBeNull();
  });

  it("renders nothing for a caller entry without its call id or without words", () => {
    const { container: noCall } = renderCaller({ from: "+44 7700 900123" }, "Hello?");
    expect(noCall).toBeEmptyDOMElement();
    const { container: noWords } = renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "   ");
    expect(noWords).toBeEmptyDOMElement();
  });
});
