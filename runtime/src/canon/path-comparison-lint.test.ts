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

const at = (source: string) => findViolations(source, "probe.ts").map((v: { kind: string }) => v.kind);

describe("what the guard must catch", () => {
  it("catches the deploy-93 shape: a separator-bearing prefix test", () => {
    expect(at("const ok = candidate.startsWith(`${root}/`);")).toContain("startsWith containment");
    expect(at("const ok = candidate.startsWith(root + path.sep);")).toContain("startsWith containment");
    expect(at("const ok = candidate.startsWith(`${root}${path.sep}`);")).toContain("startsWith containment");
    expect(at('const ok = candidate.startsWith(root + "/");')).toContain("startsWith containment");
  });

  it("catches the other spelling: a path.relative result tested against ..", () => {
    expect(at('const relative = path.relative(root, target);\nconst out = relative === "..";')).toContain(
      "path.relative traversal test",
    );
    expect(at('const rel = path.relative(root, target);\nconst out = rel.startsWith("../");')).toContain(
      "path.relative traversal test",
    );
    expect(at("const relative = path.relative(a, b);\nconst out = relative.startsWith(`..${path.sep}`);")).toContain(
      "path.relative traversal test",
    );
  });
});

describe("the resolve-then-equality shape (added 2026-09-14)", () => {
  it("catches resolve on both sides, directly", () => {
    expect(at("const ok = path.resolve(a) === path.resolve(b);")).toContain("resolve-then-equality");
    expect(at("const no = nodePath.resolve(a) !== nodePath.resolve(b);")).toContain("resolve-then-equality");
  });

  it("catches it through the consts the real sites used", () => {
    // `sameFlow` in flowdown-check-readiness and `samePath` in
    // ingress/trigger-matching, as they stood on mai: resolve into two consts,
    // then compare those. Reading only the comparison line sees two plain
    // identifiers, which is why the guard tracks what they were resolved from.
    const sameFlow = [
      "const left = nodePath.resolve(subscription.flowPath);",
      "const right = nodePath.resolve(resolved);",
      'const ok = process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;',
    ].join("\n");
    expect(at(sameFlow)).toContain("resolve-then-equality");
  });

  it("catches the win32 lowercase branch on its own", () => {
    const source = [
      "const leftResolved = path.resolve(left);",
      "const rightResolved = path.resolve(right);",
      "const ok = leftResolved.toLowerCase() === rightResolved.toLowerCase();",
    ].join("\n");
    expect(at(source)).toContain("resolve-then-equality");
  });

  it("ignores equality where only one side is a resolved path", () => {
    // Both ends must be resolved paths. One resolved side against an id, a
    // literal or a basename is not this class, and flagging it would put the
    // guard back where its first draft was.
    expect(at('const ok = path.resolve(a) === "";')).toEqual([]);
    expect(at("const ok = path.resolve(a) === name;")).toEqual([]);
    expect(at("const ok = left === right;")).toEqual([]);
  });

  it("ignores a resolve that is not a path.resolve", () => {
    const source = [
      "const left = Promise.resolve(a);",
      "const right = Promise.resolve(b);",
      "const ok = left === right;",
    ].join("\n");
    expect(at(source)).toEqual([]);
  });

  it("takes the inline marker like the other shapes", () => {
    const source = [
      "// path-comparison-allow: one string, one call.",
      "const ok = path.resolve(a) === path.resolve(b);",
    ].join("\n");
    expect(at(source)).toEqual([]);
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
