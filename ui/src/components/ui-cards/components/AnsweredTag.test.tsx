import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import AnsweredTag from "./AnsweredTag";
import { host } from "./test-host-b";

describe("AnsweredTag", () => {
  it("carries a round x named Change answer that emits reopen", () => {
    const h = host("tag");
    render(<AnsweredTag {...h} />);
    expect(screen.getByText("Answered")).toBeInTheDocument();
    const change = screen.getByRole("button", { name: "Change answer" });
    fireEvent.click(change);
    expect(h.onAction).toHaveBeenCalledWith({ name: "reopen" });
  });

  // The accessibility audit of 2026-10-13 (lane cards-a11y), item 5: drawn with its word, a status region is not heard;
  // the chat mount says the answer through the card's footer region, which is there before it (chat/UiCardEntry.tsx).
  it("is no live region of its own", () => {
    const { container } = render(<AnsweredTag {...host("tag")} />);
    expect(container.querySelector('[role="status"], [aria-live]')).toBeNull();
  });

  it("has its whole word on hover, where a phone may cut a long one", () => {
    render(<AnsweredTag {...host("tag")} text="Changes asked for today" />);
    expect(screen.getByText("Changes asked for today")).toHaveAttribute("title", "Changes asked for today");
  });

  it("takes the card's own word and drops the x when read-only or not reopenable", () => {
    const { rerender } = render(<AnsweredTag {...host("tag", { readOnly: true })} text="Booked" />);
    expect(screen.getByText("Booked")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<AnsweredTag {...host("tag")} reopenable={false} />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
