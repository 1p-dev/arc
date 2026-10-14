/**
 * Every Branding save on an older build stored the product's old name as the
 * site name, so a site that never chose a name carries it (operator ruling 45).
 * It is a default, not a custom name: the site keeps the product's icon, here
 * and in the UI's copy (`ui/src/lib/generate-icon.ts`).
 */
import { describe, expect, it } from "vitest";
import { LEGACY_DEFAULT_SITE_NAMES } from "../canon/legacy-names.js";
import {
  DEFAULT_SITE_NAME,
  PRODUCT_FAVICON_SVG,
  PRODUCT_ICON_SVG,
  fallbackIconSvg,
  isDefaultSiteName,
} from "./defaults.js";

describe("the default site name", () => {
  it("is the product's name before and after the rename", () => {
    expect(DEFAULT_SITE_NAME).toBe("Player One");
    expect(LEGACY_DEFAULT_SITE_NAMES).toEqual(["Easy"]);
    for (const name of ["", "Player One", "Easy", "  Easy  "]) {
      expect(isDefaultSiteName(name), name).toBe(true);
      expect(fallbackIconSvg(name), name).toBe(PRODUCT_ICON_SVG);
      expect(fallbackIconSvg(name, "favicon"), name).toBe(PRODUCT_FAVICON_SVG);
    }
  });

  it("is nothing that merely contains it", () => {
    for (const name of ["easy", "Easy Co", "EasyCo", "Player Two"]) {
      expect(isDefaultSiteName(name), name).toBe(false);
      expect(fallbackIconSvg(name), name).toContain(`>${name.charAt(0).toUpperCase()}</text>`);
    }
  });
});
