import { describe, expect, it } from "vitest";
import { maskKeyShapes, maskNodeKeyShapes } from "./key-shapes.js";
import { maskSecretValues } from "./secret-fields.js";

// Built from parts, so no key shape stands in the source. secret-scan-ok: synthetic fixtures
const GOOGLE = ["GOCSPX", "FakeFixture_0123456789abcdef"].join("-");
const OPENAI = ["sk", "proj", "FakeFixture0123456789abcdef"].join("-");
const GITHUB = ["ghp", "FakeFixture0123456789abcdef"].join("_");

describe("text shaped like a known key", () => {
  it.each([GOOGLE, OPENAI, GITHUB])("is masked whole wherever a page shows it", async (key) => {
    const page = [
      '- heading "Your new key" [level=2]',
      `- code: ${key}`,
      `- button "Copy ${key}" [ref=e4]`,
      `- textbox "Key" [ref=e5]: ${key}`,
    ].join("\n");
    // The page's field is no secret one, and then a browser that masks its own fields.
    for (const answer of [{ e4: false, e5: false }, null]) {
      const { snapshot } = await maskSecretValues(page, async () => answer);
      expect(snapshot).toBe(
        [
          '- heading "Your new key" [level=2]',
          "- code: ***",
          '- button "Copy ***" [ref=e4]',
          '- textbox "Key" [ref=e5]: ***',
        ].join("\n"),
      );
    }
  });

  it("is masked at any place in a long page", () => {
    const line = `- text: ${"x ".repeat(20)}${GOOGLE}`;
    const masked = maskKeyShapes(Array.from({ length: 1_200 }, () => line).join("\n"));
    expect(masked).not.toMatch(/GOCSPX|0123456789/);
    expect(masked.split("\n")).toHaveLength(1_200);
  });

  it("leaves ordinary text, refs and links alone", () => {
    const page = [
      '- link "sk-learn-pipeline" [ref=e12]:',
      "  - /url: https://example.test/docs/fold_indexing?page=2",
      '- cell "GOCSPX- is the prefix" [ref=e13]',
      "- text: Order 1234567 ships 2026-12-24",
    ].join("\n");
    expect(maskKeyShapes(page)).toBe(page);
  });

  it("is masked in raw accessibility nodes", () => {
    const nodes = [{ ref: "ax1", role: "StaticText", name: `Secret: ${GOOGLE}`, depth: 1 }];
    expect(maskNodeKeyShapes(nodes)).toEqual([{ ref: "ax1", role: "StaticText", name: "Secret: ***", depth: 1 }]);
  });

  it("masks multi-line PEM blocks", () => {
    const begin = ["-----BEGIN", "PRIVATE KEY-----"].join(" "); // secret-scan-ok: synthetic fixture
    const end = ["-----END", "PRIVATE KEY-----"].join(" "); // secret-scan-ok: synthetic fixture
    const page = [
      "- code: |",
      `    ${begin}`,
      "    MIIEFakeFixtureBodyLine1",
      "    MIIEFakeFixtureBodyLine2",
      `    ${end}`,
    ].join("\n");
    expect(maskKeyShapes(page)).toBe(["- code: |", "    ***"].join("\n"));
  });
});
