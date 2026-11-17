/**
 * Pins for the canon's product name.
 *
 * Frank ruled on 17 Nov 2026 that the product is Arc and that Player One is the
 * platform, the company and the team. Two things can
 * quietly undo that: the constant itself, and a printing site that stops
 * importing it and spells the name again. The second is what actually happened
 * before this module existed -- four sites printed the same line from four
 * literals, and a rename of three of them would have shipped.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PRODUCT_EMOJI, PRODUCT_NAME, formatProductVersionLine } from "./product-name.js";

const src = (relative: string): string => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

/** Every surface that prints the product's own name to a person. */
const PRINTING_SITES = [
  "../entry.ts",
  "../cli/program/help.ts",
  "../cli/banner.ts",
  "../auto-reply/status.ts",
] as const;

describe("the product name", () => {
  it("is Arc, the product, and not Player One, the company", () => {
    expect(PRODUCT_NAME).toBe("Arc");
    expect(PRODUCT_EMOJI).toBe("🎮");
  });

  it("formats the version line with and without a commit", () => {
    expect(formatProductVersionLine("0.3.182-dev", "abc1234")).toBe("Arc 0.3.182-dev (abc1234)");
    expect(formatProductVersionLine("0.3.182-dev")).toBe("Arc 0.3.182-dev");
    expect(formatProductVersionLine("0.3.182-dev", null)).toBe("Arc 0.3.182-dev");
  });

  it("is the only spelling in every surface that prints it", () => {
    // A source read rather than a behaviour assertion, because the defect is a
    // site that stops importing the canon and spells the name itself. That
    // reads correctly today and is wrong on the next rename, and no output
    // assertion catches it while the literal happens to agree.
    for (const site of PRINTING_SITES) {
      const text = src(site);
      expect(text, site).toMatch(/from "[^"]*canon\/product-name\.js"/);
      expect(text, site).not.toMatch(/(?<![A-Za-z0-9_$])(?:Arc|Player One)(?![A-Za-z0-9_$])/);
    }
  });

  it("keeps the name out of the other spellings' business", () => {
    // The npm package, the CLI command word, the config directory, the unit and
    // the Windows scheduled task each own their own spelling. A test that only
    // asserted "no Player One anywhere" would demand they all change, which is
    // the opposite of the ruling.
    expect(src("./cli-launcher.ts")).toContain("1p.mjs");
  });
});
