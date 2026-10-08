import { render, screen } from "@testing-library/react";
import Badge from "./Badge";
import { host } from "./test-host";

describe("Badge", () => {
  it("shows its label in its tone with an optional icon", () => {
    const { container } = render(<Badge {...host()} label="Recommended" tone="info" icon="sparkles" />);
    const badge = screen.getByText("Recommended").closest(".uc-badge") as HTMLElement;
    expect(badge).toHaveAttribute("data-tone", "info");
    expect(container.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
  });

  it("falls back to the neutral tone for a value outside the enum", () => {
    render(<Badge {...host()} label="Updated" tone={"outline" as never} />);
    expect(screen.getByText("Updated").closest(".uc-badge")).toHaveAttribute("data-tone", "neutral");
  });

  it("pulses only while busy on a live card", () => {
    const { rerender } = render(<Badge {...host()} label="Running" tone="info" busy />);
    const badge = () => screen.getByText("Running").closest(".uc-badge") as HTMLElement;
    expect(badge().querySelector(".uc-dot")).not.toBeNull();
    expect(badge()).toHaveAttribute("data-pulse", "true");
    rerender(<Badge {...host({ live: false })} label="Running" tone="info" busy />);
    expect(badge().querySelector(".uc-dot")).not.toBeNull();
    expect(badge()).not.toHaveAttribute("data-pulse");
    rerender(<Badge {...host()} label="Running" tone="info" />);
    expect(badge().querySelector(".uc-dot")).toBeNull();
  });

  it("draws nothing for an empty label: no blank pill in a tile whose stat has no change (the operator's inbox card)", () => {
    for (const label of ["", "  ", undefined, null]) {
      const { container, unmount } = render(<Badge {...host()} label={label as never} tone="warning" />);
      expect(container.querySelector(".uc-badge")).toBeNull();
      expect(container.innerHTML).toBe("");
      unmount();
    }
  });
});
