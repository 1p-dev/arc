import { render, screen } from "@testing-library/react";
import Icon from "./Icon";
import { ICON_NAMES, iconFor } from "./icons";
import { host } from "./test-host";

describe("Icon", () => {
  it("draws an allowed name as a decorative glyph", () => {
    const { container } = render(<Icon {...host()} name="check" />);
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute("aria-hidden", "true");
    expect(svg).toHaveAttribute("data-icon", "check");
  });

  it("names the glyph when the card gives it an accessibility label", () => {
    render(<Icon {...host()} name="star" accessibility={{ label: "Favourite" }} />);
    expect(screen.getByRole("img", { name: "Favourite" })).toBeInTheDocument();
  });

  it("draws nothing and warns once for a name outside the allow-list", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { container, rerender } = render(<Icon {...host()} name="marquee" />);
    expect(container.querySelector("svg")).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("marquee");
    rerender(<Icon {...host()} name="marquee" />);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("refuses the reserved names kept for Player One's chrome", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const name of ["lock", "key", "shield", "credit-card", "wallet"]) {
      expect(iconFor(name)).toBeNull();
    }
    const { container } = render(<Icon {...host()} name="lock" />);
    expect(container.querySelector("svg")).toBeNull();
    warn.mockRestore();
  });

  it("holds exactly 49 names, each a lucide component", () => {
    expect(ICON_NAMES).toHaveLength(49);
    expect(new Set(ICON_NAMES).size).toBe(49);
    for (const name of ICON_NAMES) expect(iconFor(name)).not.toBeNull();
    expect(iconFor("__proto__")).toBeNull();
    expect(iconFor("constructor")).toBeNull();
  });
});
