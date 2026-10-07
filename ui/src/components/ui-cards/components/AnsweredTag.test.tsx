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

  it("takes the card's own word and drops the x when read-only or not changeable", () => {
    const { rerender } = render(<AnsweredTag {...host("tag", { readOnly: true })} label="Booked" />);
    expect(screen.getByText("Booked")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<AnsweredTag {...host("tag")} changeable={false} />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
