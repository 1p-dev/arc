/** @vitest-environment jsdom */

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

describe("a radio is a circle", () => {
  it("opts out of the global squircle, chosen or not", () => {
    // `src/index.css` puts `corner-shape: squircle` on every element, which turns the full radius of a 16px control
    // into a rounded square. The Add Fold Source form's unchosen "Fold Space" radio showed it beside the chosen one.
    render(
      <RadioGroup defaultValue="server" aria-label="Kind">
        <RadioGroupItem value="server" aria-label="Fold server" />
        <RadioGroupItem value="space" aria-label="Fold Space" />
      </RadioGroup>,
    );
    const chosen = screen.getByRole("radio", { name: "Fold server" });
    const unchosen = screen.getByRole("radio", { name: "Fold Space" });
    expect(chosen).toBeChecked();
    expect(unchosen).not.toBeChecked();
    for (const radio of [chosen, unchosen]) expect(radio).toHaveClass("rounded-full", "[corner-shape:round]");
  });
});
