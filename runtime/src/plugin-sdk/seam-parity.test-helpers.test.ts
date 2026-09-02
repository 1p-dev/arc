/**
 * The controls for the seam-parity parser. These are the two cases that made
 * the raw-text idiom wrong in both directions, so they are asserted directly
 * rather than trusted.
 */
import { describe, expect, it } from "vitest";

import { ambientDeclaredNames } from "./seam-parity.test-helpers.js";

const BLOCK = `declare module "easy/plugin-sdk/example" {
  // MIGRATION SEAM. writeSiteSettings is deliberately not exported here.
  /** What materialiseBranding wrote, as the client echo reports it. */
  export type BrandingIndexLike = { hasLogo: boolean };

  export function readSiteSettings(stateDir: string): Promise<unknown>;
  export const SOME_CONSTANT: string;
}`;

describe("ambientDeclaredNames", () => {
  it("returns the declared exports and nothing else", () => {
    expect(ambientDeclaredNames(BLOCK)).toEqual([
      "BrandingIndexLike",
      "readSiteSettings",
      "SOME_CONSTANT",
    ]);
  });

  it("does not trip on a forbidden name that appears only in a comment", () => {
    // The false POSITIVE that caught this: `materialiseBranding` and
    // `writeSiteSettings` are named in prose above, and a raw-text match said
    // the seam carried them.
    expect(BLOCK).toContain("materialiseBranding");
    expect(BLOCK).toContain("writeSiteSettings");
    expect(ambientDeclaredNames(BLOCK)).not.toContain("materialiseBranding");
    expect(ambientDeclaredNames(BLOCK)).not.toContain("writeSiteSettings");
  });

  it("still reports a name that IS exported", () => {
    // The false NEGATIVE the same idiom would have allowed: without this, a
    // parser that returned nothing would satisfy every "does not carry" case
    // in every parity test at once.
    const grown = BLOCK.replace(
      "  export const SOME_CONSTANT: string;",
      "  export const SOME_CONSTANT: string;\n  export function writeSiteSettings(): void;",
    );
    expect(ambientDeclaredNames(grown)).toContain("writeSiteSettings");
  });

  it("reads an export at the start of a line only, not one inside a string", () => {
    const tricky = `declare module "x" {
  /** see "export function ghost(): void" in the old copy */
  export function real(): void;
}`;
    expect(ambientDeclaredNames(tricky)).toEqual(["real"]);
  });
});
