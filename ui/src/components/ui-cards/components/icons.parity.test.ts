/**
 * The canon catalogue owns the icon allow-list and this lane owns the glyphs:
 * `ICON_NAMES` is the canon's `ICONS` itself (through `host/canon`), and the
 * glyph map must hold exactly those names, so a name the canon adds without a
 * glyph, or a glyph for a name the canon dropped, fails here.
 */
import { COMPONENTS, ICONS } from "../host/canon";
import { GLYPH_NAMES, ICON_NAMES, iconFor } from "./icons";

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
});
