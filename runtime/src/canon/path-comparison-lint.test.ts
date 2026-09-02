import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs guard script, no declarations; this is its self-test.
import { findViolations } from "../../scripts/check-path-comparison-centralised.mjs";

/**
 * Self-test for the centralisation guard.
 *
 * A lint's failure mode is failing to fail. This one replaces about fifty
 * hand-rolled containment helpers with one API, and it is only worth its place
 * in `pnpm check` if it still catches the shape that killed deploy 93 -- and
 * only tolerable there if it does NOT cry wolf on the ordinary
 * `startsWith("https://")` and `startsWith("/api")` that fill this codebase.
 * The first draft flagged 272 sites, most of them URLs, JSON pointers and
 * slash-commands; these cases are what pinned the detector down to the real
 * shape.
 */

const at = (source: string) =>
  findViolations(source, "probe.ts").map((v: { kind: string }) => v.kind);

describe("what the guard must catch", () => {
  it("catches the deploy-93 shape: a separator-bearing prefix test", () => {
    expect(at("const ok = candidate.startsWith(`${root}/`);")).toContain("startsWith containment");
    expect(at("const ok = candidate.startsWith(root + path.sep);")).toContain(
      "startsWith containment",
    );
    expect(at("const ok = candidate.startsWith(`${root}${path.sep}`);")).toContain(
      "startsWith containment",
    );
    expect(at('const ok = candidate.startsWith(root + "/");')).toContain("startsWith containment");
  });

  it("catches the other spelling: a path.relative result tested against ..", () => {
    expect(
      at('const relative = path.relative(root, target);\nconst out = relative === "..";'),
    ).toContain("path.relative traversal test");
    expect(
      at('const rel = path.relative(root, target);\nconst out = rel.startsWith("../");'),
    ).toContain("path.relative traversal test");
    expect(
      at(
        "const relative = path.relative(a, b);\nconst out = relative.startsWith(`..${path.sep}`);",
      ),
    ).toContain("path.relative traversal test");
  });
});

describe("what the guard must NOT catch (the cry-wolf controls)", () => {
  it("ignores URL, id and flag prefixes", () => {
    expect(at('const ok = url.startsWith("https://");')).toEqual([]);
    expect(at('const ok = route.startsWith("/api");')).toEqual([]);
    expect(at('const ok = text.startsWith("/help");')).toEqual([]);
    expect(at("const ok = key.startsWith(`${prefix}:`);")).toEqual([]);
    expect(at('const ok = arg.startsWith("--");')).toEqual([]);
  });

  it("ignores a `..` comparison that is not about a relative path", () => {
    // A directory-name check while walking a tree: `entry.name === ".."`.
    expect(at('const skip = entry.name === "..";')).toEqual([]);
    expect(at('const skip = segment === "..";')).toEqual([]);
  });

  it("ignores a template whose substitution is not followed by a separator", () => {
    expect(at("const ok = value.startsWith(`${prefix}-`);")).toEqual([]);
    expect(at("const ok = value.startsWith(`${a}${b}`);")).toEqual([]);
  });
});
