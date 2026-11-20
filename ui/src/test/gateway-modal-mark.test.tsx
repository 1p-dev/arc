import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { GatewayModal } from "@/components/setup/GatewayModal";

// Frank, 10:53: the connection card's logo fills its tile, no border, only a
// shadow like the other components.
describe("GatewayModal logo", () => {
  it("fills its tile on shadow-surface, with no ring or border", () => {
    render(<GatewayModal phase="reconnecting" />);
    const logo = screen.getByRole("img", { name: "Player One" });
    expect(logo).toHaveClass("shadow-surface");
    expect(logo.getAttribute("class")).not.toMatch(/\bring-|\bborder/);
    const container = logo.parentElement as HTMLElement;
    expect(container.getAttribute("class")).not.toMatch(/\bring-|\bborder/);
  });
});
