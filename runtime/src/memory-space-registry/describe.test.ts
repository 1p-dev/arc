import { describe, expect, it } from "vitest";
import {
  builtDescription,
  clipDescription,
  describeFrom,
  DESCRIPTION_MAX_CHARS,
  displayTitle,
  guideOpening,
} from "./describe.js";

// Frank, 2026-11-20: descriptions decide where memories are filed, so every
// space has a real one, first found wins: the provider's, the opening of the
// space's own guide, then a line built from what is known.

describe("the description fallback chain", () => {
  it("takes the provider's description first", () => {
    expect(
      describeFrom({ providerDescription: "Pricing decisions.", guide: "# Guide\n\nOther words.", built: "x" }),
    ).toEqual({
      description: "Pricing decisions.",
      from: "provider",
    });
  });

  it("takes the opening of the space's own guide when the provider says nothing", () => {
    const guide =
      "---\ntitle: x\n---\n# Engram\n\n![badge](b.svg)\n\nThis repository's memory: decisions,\nproblems and the dated history.\n\n## More\nLater text.";
    expect(describeFrom({ providerDescription: "  ", guide, built: "x" })).toEqual({
      description: "This repository's memory: decisions, problems and the dated history.",
      from: "guide",
    });
  });

  it("builds a line from what is known when neither says anything", () => {
    expect(
      describeFrom({ providerDescription: "", guide: "# Only a heading\n", built: "Ops: a space at Fold." }),
    ).toEqual({
      description: "Ops: a space at Fold.",
      from: "built",
    });
  });

  it("names a repository space's repository in its built line", () => {
    const line = builtDescription({
      title: "arc",
      kind: "connected",
      providerName: "Fold Community",
      noun: "project",
      repository: { owner: "acme", repo: "arc", branch: "main" },
    });
    expect(line).toContain("acme/arc");
    expect(line).toContain("branch main");
  });

  it("skips fenced code in a guide and stops at the first paragraph", () => {
    expect(guideOpening("```\ncode first\n```\nFirst paragraph.\n\nSecond.")).toBe("First paragraph.");
    expect(guideOpening(null)).toBe("");
  });

  it("takes out what hides or reorders text in a provider's words, keeping word breaks", () => {
    expect(clipDescription("Pricing\u202E notes\nfor\u200B sales")).toBe("Pricing notes for sales");
    expect(
      displayTitle({ title: `${"Long ".repeat(60)}`, spaceId: "x", providerName: "Fold" }).length,
    ).toBeLessThanOrEqual(120);
  });

  it("clips a long description to one line at a word", () => {
    const clipped = clipDescription(`${"word ".repeat(200)}`);
    expect(clipped.length).toBeLessThanOrEqual(DESCRIPTION_MAX_CHARS);
    expect(clipped.endsWith("…")).toBe(true);
    expect(clipped).not.toContain("\n");
  });
});

describe("a title is never a raw id", () => {
  const id = "8f0e2c1a-7c4b-4b8e-9b0e-2f1d3c4b5a69";

  it("keeps the provider's title", () => {
    expect(displayTitle({ title: "Research", spaceId: id, providerName: "Fold" })).toBe("Research");
  });

  it.each([
    ["missing", null],
    ["empty", "  "],
    ["the space's own id", id],
    ["the id in upper case", id.toUpperCase()],
  ])("reads a %s title as what the space is and where", (_what, title) => {
    const shown = displayTitle({
      title,
      spaceId: id,
      providerName: "Fold Community",
      noun: "project",
      host: "fold.example.com",
    });
    expect(shown).toBe("Untitled project at Fold Community (fold.example.com)");
    expect(shown).not.toContain(id);
  });
});
