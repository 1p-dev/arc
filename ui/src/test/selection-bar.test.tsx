/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Archive } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SelectionAction, SelectionCount } from "@/components/SelectionBar";

// jsdom lays nothing out, so the widths are proved in a browser (ui/e2e/selection-bar.spec.ts). What these pin is the
// shape that makes them hold: the count cannot be squeezed, the actions can, and a bar takes no height of its own.
describe("the selection bar's parts", () => {
  afterEach(cleanup);

  it("reads the count in full and gives it no way to shrink or wrap", () => {
    render(<SelectionCount count={5} className="text-xs" />);

    const count = screen.getByText("5 selected");
    expect(count).toHaveAttribute("aria-live", "polite");
    expect(count).toHaveClass("shrink-0", "whitespace-nowrap", "tabular-nums", "text-xs");
    // Never an ellipsis: that was the fault ("5 se...").
    expect(count).not.toHaveClass("truncate");
    expect(count).not.toHaveClass("overflow-hidden");
  });

  it("is an icon button with its name and a tooltip, that narrows before the count does", () => {
    const onClick = vi.fn();
    render(<SelectionAction icon={Archive} label="Hide selected chats" title="Hide" onClick={onClick} />);

    const button = screen.getByRole("button", { name: "Hide selected chats" });
    expect(button).toHaveAttribute("title", "Hide");
    expect(button).toHaveAttribute("type", "button");
    // 32px drawn, free to narrow to 24px, and it grows no taller for a touch screen: the hit area is a pseudo-element.
    expect(button).toHaveClass("h-8", "w-8", "min-w-6", "shrink");
    expect(button.className).toContain("[@media(pointer:coarse)]:before:-inset-1.5");
    expect(button.className).not.toContain("h-11");
    expect(button.textContent).toBe("");

    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("names the action by its label and titles it the same when no title is given", () => {
    render(<SelectionAction icon={Archive} label="Restore selection (3)" text="Restore selection" />);

    const button = screen.getByRole("button", { name: "Restore selection (3)" });
    expect(button).toHaveAttribute("title", "Restore selection (3)");
    // The words are there for a bar with room (a container query shows them), and the name carries the count.
    expect(screen.getByText("Restore selection")).toHaveClass("hidden");
    expect(button.className).toContain("[@container_selection-bar_(min-width:44rem)]:w-auto");
  });

  it("spins in place of the icon while its action runs, and styles the destructive one", () => {
    const { container } = render(<SelectionAction icon={Archive} label="Delete selected chats" busy destructive disabled />);

    const button = screen.getByRole("button", { name: "Delete selected chats" });
    expect(button).toBeDisabled();
    expect(button).toHaveClass("text-destructive");
    expect(container.querySelector("svg.animate-spin")).not.toBeNull();
  });
});
