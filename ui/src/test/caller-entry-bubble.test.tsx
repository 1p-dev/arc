/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

function renderCaller(data: Record<string, unknown>, text: string) {
  return render(<SystemNoticeCard system={{ type: "caller", severity: "info", data }} text={text} />);
}

describe("the caller entry bubble", () => {
  it("labels the words with the caller's number, the way the model is told", () => {
    renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "Hello, is that the clinic?");
    const row = document.querySelector("[data-caller-entry]");
    expect(row).not.toBeNull();
    expect(screen.getByText("Caller (+44 7700 900123)")).toBeInTheDocument();
    expect(screen.getByText("Hello, is that the clinic?")).toBeInTheDocument();
    // The phone glyph is decoration: its wrapper is hidden from assistive technology.
    expect(row?.querySelector("svg")?.closest("[aria-hidden=\"true\"]")).not.toBeNull();
  });

  it("reads Caller (unknown number) when the number was withheld", () => {
    renderCaller({ callId: "call-1" }, "Hello?");
    expect(screen.getByText("Caller (unknown number)")).toBeInTheDocument();
  });

  it("is neither the operator's card bubble nor a system notice strip", () => {
    renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "Hello?");
    const words = screen.getByText("Hello?");
    // Left-aligned row in the live-voice tint, not the operator's bg-card bubble.
    expect(words).toHaveClass("bg-[hsl(var(--brand-icon)/0.06)]");
    expect(words).not.toHaveClass("bg-card");
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.querySelector("[data-caller-entry]")?.parentElement?.querySelector("img")).toBeNull();
  });

  it("renders nothing for a caller entry without its call id or without words", () => {
    const { container: noCall } = renderCaller({ from: "+44 7700 900123" }, "Hello?");
    expect(noCall).toBeEmptyDOMElement();
    const { container: noWords } = renderCaller({ callId: "call-1", from: "+44 7700 900123" }, "   ");
    expect(noWords).toBeEmptyDOMElement();
  });
});
