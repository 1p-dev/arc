/**
 * The canon catalogue owns the icon allow-list and this lane owns the glyphs:
 * `ICON_NAMES` is the canon's `ICONS` itself (through `host/canon`), and the
 * glyph map must hold exactly those names, so a name the canon adds without a
 * glyph, or a glyph for a name the canon dropped, fails here.
 */
import { COMPONENTS, ICONS } from "../host/canon";
import { render } from "@testing-library/react";
import { CHROME_NAMES, ChromeIcon, GLYPH_NAMES, ICON_NAMES, iconFor } from "./icons";

describe("icon allow-list parity", () => {
  it("takes the allow-list from the canon, which holds 49 names", () => {
    expect(ICON_NAMES).toBe(ICONS);
    expect(ICONS).toHaveLength(49);
    expect(COMPONENTS.Icon.props.name.enum).toEqual(ICONS);
  });

  it("has a glyph for every canon name and for nothing else", () => {
    expect([...GLYPH_NAMES].sort()).toEqual([...ICONS].sort());
    for (const name of ICONS) expect(iconFor(name), name).not.toBeNull();
  });

  it("refuses the reserved families even if a glyph existed for them", () => {
    for (const name of ["lock", "key", "shield", "credit-card", "wallet", "banknote"]) expect(iconFor(name)).toBeNull();
  });

  it("draws Player One's chrome icons only through ChromeIcon: never for a card, and nothing for a name it does not know", () => {
    for (const name of CHROME_NAMES) {
      expect(iconFor(name), name).toBeNull();
      expect(ICONS, name).not.toContain(name);
    }
    const { container } = render(
      <div>
        <ChromeIcon name="lock" size="sm" />
        <ChromeIcon name="check" />
        <ChromeIcon name="no-such-icon" />
      </div>,
    );
    const svgs = container.querySelectorAll("svg.uc-icon");
    expect(svgs).toHaveLength(2);
    expect(svgs[0]).toHaveAttribute("data-size", "sm");
    expect(svgs[0]).toHaveAttribute("aria-hidden", "true");
  });
});

