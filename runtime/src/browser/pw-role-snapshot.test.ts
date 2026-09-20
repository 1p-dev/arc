import { describe, expect, it } from "vitest";
import {
  buildRoleSnapshotFromAiSnapshot,
  buildRoleSnapshotFromAriaSnapshot,
  getRoleSnapshotStats,
  isSnapshotRef,
  parseRoleRef,
  emptyFilterExplanation,
} from "./pw-role-snapshot.js";

/**
 * Real output of `page.ariaSnapshot({ mode: "ai" })` from playwright-core 1.61.1, captured against
 * headless Chromium on a page holding two iframes, one of which holds another. It is a fixture
 * because every test around these files mocks playwright-core; nothing here drives a live browser.
 *
 * Note what the frame refs do: the doubly nested frame is `f3`, not `f1f2`, and `f2` is the second
 * iframe of the top page even though `f3` sits inside `f1`, because the sequence counts the order
 * frames attached. Each frame restarts its own element counter, so `e1` and `f1e1` are different
 * elements, and the numbers skip (the sibling frame's first rendered element is `f2e2`).
 */
const AI_SNAPSHOT_WITH_FRAMES = [
  "- generic [active] [ref=e1]:",
  '  - button "Top button" [ref=e2]',
  "  - iframe [ref=e3]:",
  "    - generic [active] [ref=f1e1]:",
  '      - button "Frame one button" [ref=f1e2]',
  '      - link "Frame one link" [ref=f1e3] [cursor=pointer]:',
  '        - /url: "#x"',
  "      - iframe [ref=f1e4]:",
  "        - generic [active] [ref=f3e1]:",
  '          - button "Nested button" [ref=f3e2]',
  '          - textbox "Nested field" [ref=f3e3]: v',
  "  - iframe [ref=e4]:",
  '    - button "Sibling button" [ref=f2e2]',
].join("\n");

describe("pw-role-snapshot", () => {
  it("adds refs for interactive elements", () => {
    const aria = [
      '- heading "Example" [level=1]',
      "- paragraph: hello",
      '- button "Submit"',
      "  - generic",
      '- link "Learn more"',
    ].join("\n");

    const res = buildRoleSnapshotFromAriaSnapshot(aria, { interactive: true });
    expect(res.snapshot).toContain("[ref=e1]");
    expect(res.snapshot).toContain("[ref=e2]");
    expect(res.snapshot).toContain('- button "Submit" [ref=e1]');
    expect(res.snapshot).toContain('- link "Learn more" [ref=e2]');
    expect(Object.keys(res.refs)).toEqual(["e1", "e2"]);
    expect(res.refs.e1).toMatchObject({ role: "button", name: "Submit" });
    expect(res.refs.e2).toMatchObject({ role: "link", name: "Learn more" });
  });

  it("uses nth only when duplicates exist", () => {
    const aria = ['- button "OK"', '- button "OK"', '- button "Cancel"'].join("\n");
    const res = buildRoleSnapshotFromAriaSnapshot(aria);
    expect(res.snapshot).toContain("[ref=e1]");
    expect(res.snapshot).toContain("[ref=e2] [nth=1]");
    expect(res.refs.e1?.nth).toBe(0);
    expect(res.refs.e2?.nth).toBe(1);
    expect(res.refs.e3?.nth).toBeUndefined();
  });
  it("respects maxDepth", () => {
    const aria = ['- region "Main"', "  - group", '    - button "Deep"'].join("\n");
    const res = buildRoleSnapshotFromAriaSnapshot(aria, { maxDepth: 1 });
    expect(res.snapshot).toContain('- region "Main"');
    expect(res.snapshot).toContain("  - group");
    expect(res.snapshot).not.toContain("button");
  });

  it("computes stats", () => {
    const aria = ['- button "OK"', '- button "Cancel"'].join("\n");
    const res = buildRoleSnapshotFromAriaSnapshot(aria);
    const stats = getRoleSnapshotStats(res.snapshot, res.refs);
    expect(stats.refs).toBe(2);
    expect(stats.interactive).toBe(2);
    expect(stats.lines).toBeGreaterThan(0);
    expect(stats.chars).toBeGreaterThan(0);
  });

  it("returns a helpful message when no interactive elements exist", () => {
    const aria = ['- heading "Hello"', "- paragraph: world"].join("\n");
    const res = buildRoleSnapshotFromAriaSnapshot(aria, { interactive: true });
    expect(res.snapshot).toBe("(no interactive elements)");
    expect(Object.keys(res.refs)).toEqual([]);
  });

  it("parses role refs", () => {
    expect(parseRoleRef("e12")).toBe("e12");
    expect(parseRoleRef("@e12")).toBe("e12");
    expect(parseRoleRef("ref=e12")).toBe("e12");
    expect(parseRoleRef("12")).toBeNull();
    expect(parseRoleRef("")).toBeNull();
  });

  it("parses frame refs the same three ways as page refs", () => {
    expect(parseRoleRef("f1e3")).toBe("f1e3");
    expect(parseRoleRef("@f1e3")).toBe("f1e3");
    expect(parseRoleRef("ref=f1e3")).toBe("f1e3");
    expect(parseRoleRef("f12e345")).toBe("f12e345");
  });

  it("preserves Playwright aria-ref ids in ai snapshots", () => {
    const ai = [
      "- navigation [ref=e1]:",
      '  - link "Home" [ref=e5]',
      '  - heading "Title" [ref=e6]',
      '  - button "Save" [ref=e7] [cursor=pointer]:',
      "  - paragraph: hello",
    ].join("\n");

    const res = buildRoleSnapshotFromAiSnapshot(ai, { interactive: true });
    expect(res.snapshot).toContain("[ref=e5]");
    expect(res.snapshot).toContain('- link "Home"');
    expect(res.snapshot).toContain('- button "Save"');
    expect(res.snapshot).not.toContain("navigation");
    expect(res.snapshot).not.toContain("heading");
    expect(Object.keys(res.refs).toSorted()).toEqual(["e5", "e7"]);
    expect(res.refs.e5).toMatchObject({ role: "link", name: "Home" });
    expect(res.refs.e7).toMatchObject({ role: "button", name: "Save" });
  });
});

describe("pw-role-snapshot ref grammar", () => {
  it("accepts what Playwright writes and nothing else", () => {
    for (const ref of ["e1", "e13", "e1234", "f1e3", "f12e345", "f0e0"]) {
      expect(isSnapshotRef(ref)).toBe(true);
    }
    // A nested prefix is not a thing Playwright produces, and `aria-ref=` would refuse it.
    for (const ref of ["f1f2e1", "f1", "fe1", "e", "1e2", "ax189", "E1", "F1e3", "e1 ", "btn-1"]) {
      expect(isSnapshotRef(ref)).toBe(false);
    }
  });
});

describe("pw-role-snapshot frame refs", () => {
  it("keeps every ref Playwright wrote, frames included, spelled as Playwright spelled it", () => {
    const res = buildRoleSnapshotFromAiSnapshot(AI_SNAPSHOT_WITH_FRAMES);

    expect(Object.keys(res.refs).toSorted()).toEqual(
      ["e1", "e2", "e3", "e4", "f1e1", "f1e2", "f1e3", "f1e4", "f2e2", "f3e1", "f3e2", "f3e3"].toSorted(),
    );
    expect(res.refs.f1e3).toMatchObject({ role: "link", name: "Frame one link" });
    expect(res.refs.f3e3).toMatchObject({ role: "textbox", name: "Nested field" });
    // The iframe element itself belongs to the frame that holds it, not the one it opens.
    expect(res.refs.f1e4).toMatchObject({ role: "iframe" });
  });

  it("does not invent a ref for a line that has none", () => {
    const res = buildRoleSnapshotFromAiSnapshot(
      ["- paragraph: hello", '- /url: "#x"', "- generic", '- button "Real" [ref=f1e9]'].join("\n"),
    );

    expect(Object.keys(res.refs)).toEqual(["f1e9"]);
    // The text is still passed through whole, refs or not.
    expect(res.snapshot).toContain("- paragraph: hello");
    expect(res.snapshot).toContain('- /url: "#x"');
  });

  it("counts frame elements in the stats", () => {
    const res = buildRoleSnapshotFromAiSnapshot(AI_SNAPSHOT_WITH_FRAMES);
    const stats = getRoleSnapshotStats(res.snapshot, res.refs);

    expect(stats.refs).toBe(12);
    // button x4, link, textbox. The iframe and generic rows carry refs but are not interactive.
    expect(stats.interactive).toBe(6);
  });

  it("keeps frame elements in an interactive snapshot", () => {
    const res = buildRoleSnapshotFromAiSnapshot(AI_SNAPSHOT_WITH_FRAMES, { interactive: true });

    expect(Object.keys(res.refs)).toEqual(["e2", "f1e2", "f1e3", "f3e2", "f3e3", "f2e2"]);
    expect(res.snapshot.split("\n")).toEqual([
      '- button "Top button" [ref=e2]',
      '- button "Frame one button" [ref=f1e2]',
      '- link "Frame one link" [ref=f1e3] [cursor=pointer]:',
      '- button "Nested button" [ref=f3e2]',
      '- textbox "Nested field" [ref=f3e3]: v',
      '- button "Sibling button" [ref=f2e2]',
    ]);
  });

  it("prints each ref once, not once per parser that found it", () => {
    // mode=efficient sets interactive, which re-rendered the ref on top of Playwright's own,
    // giving lines like `- button "Top button" [ref=e2] [ref=e2]`.
    const res = buildRoleSnapshotFromAiSnapshot(AI_SNAPSHOT_WITH_FRAMES, {
      interactive: true,
      compact: true,
      maxDepth: 6,
    });

    for (const line of res.snapshot.split("\n")) {
      expect(line.match(/\[ref=/g) ?? []).toHaveLength(1);
    }
  });

  it("leaves a frame element out when it sits below maxDepth", () => {
    // Depth is depth: the doubly nested frame's contents are five levels in.
    const res = buildRoleSnapshotFromAiSnapshot(AI_SNAPSHOT_WITH_FRAMES, { interactive: true, maxDepth: 3 });

    expect(Object.keys(res.refs)).toEqual(["e2", "f1e2", "f1e3", "f2e2"]);
  });
});

// A snapshot that comes back blank reads to a model as a page it cannot see,
// and the next thing it reaches for is a CSS selector. Measured on x.com
// (2026-09-20), where a depth of 3 keeps nothing at all.
describe("emptyFilterExplanation", () => {
  const deep = [
    "- generic [ref=e1]:",
    "  - generic [ref=e2]:",
    "    - generic [ref=e3]:",
    "      - generic [ref=e4]:",
    '        - button "Post" [ref=e5]',
  ].join("\n");

  it("says what was asked for, how deep the page is, and what to ask instead", () => {
    const said = emptyFilterExplanation(deep, {}, { maxDepth: 1, interactive: true });
    expect(said).toContain("depth=1");
    expect(said).toContain("interactive=true");
    expect(said).toContain("5 elements");
    expect(said).toContain("depth=4");
  });

  it("stays quiet when the filters kept something, and on a page with nothing to keep", () => {
    expect(emptyFilterExplanation(deep, { e1: { role: "generic" } }, { maxDepth: 1 })).toBeNull();
    expect(emptyFilterExplanation("- generic", {}, { maxDepth: 1 })).toBeNull();
  });
});
