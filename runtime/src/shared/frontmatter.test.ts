import { describe, expect, it, test } from "vitest";
import {
  applyPlayerOneManifestInstallCommonFields,
  getFrontmatterString,
  normalizeStringList,
  parseFrontmatterBool,
  parsePlayerOneManifestInstallBase,
  resolvePlayerOneManifestBlock,
  resolvePlayerOneManifestInstall,
  resolvePlayerOneManifestOs,
  resolvePlayerOneManifestRequires,
} from "./frontmatter.js";

describe("shared/frontmatter", () => {
  test("normalizeStringList handles strings, arrays, and non-list values", () => {
    expect(normalizeStringList("a, b,,c")).toEqual(["a", "b", "c"]);
    expect(normalizeStringList([" a ", "", "b", 42])).toEqual(["a", "b", "42"]);
    expect(normalizeStringList(null)).toEqual([]);
  });

  test("getFrontmatterString extracts strings only", () => {
    expect(getFrontmatterString({ a: "b" }, "a")).toBe("b");
    expect(getFrontmatterString({ a: 1 }, "a")).toBeUndefined();
  });

  test("parseFrontmatterBool respects explicit values and fallback", () => {
    expect(parseFrontmatterBool("true", false)).toBe(true);
    expect(parseFrontmatterBool("false", true)).toBe(false);
    expect(parseFrontmatterBool(undefined, true)).toBe(true);
    expect(parseFrontmatterBool("maybe", false)).toBe(false);
  });

  test("resolvePlayerOneManifestBlock reads current manifest keys and custom metadata fields", () => {
    expect(
      resolvePlayerOneManifestBlock({
        frontmatter: {
          metadata: "{ 'player-one': { foo: 1, bar: 'baz' } }",
        },
      }),
    ).toEqual({ foo: 1, bar: "baz" });

    expect(
      resolvePlayerOneManifestBlock({
        frontmatter: {
          pluginMeta: "{ 'player-one': { foo: 2 } }",
        },
        key: "pluginMeta",
      }),
    ).toEqual({ foo: 2 });
  });

  test("resolvePlayerOneManifestBlock returns undefined for invalid input", () => {
    expect(resolvePlayerOneManifestBlock({ frontmatter: {} })).toBeUndefined();
    expect(resolvePlayerOneManifestBlock({ frontmatter: { metadata: "not-json5" } })).toBeUndefined();
    expect(resolvePlayerOneManifestBlock({ frontmatter: { metadata: "123" } })).toBeUndefined();
    expect(resolvePlayerOneManifestBlock({ frontmatter: { metadata: "[]" } })).toBeUndefined();
    expect(resolvePlayerOneManifestBlock({ frontmatter: { metadata: "{ nope: { a: 1 } }" } })).toBeUndefined();
  });

  it("normalizes manifest requirement and os lists", () => {
    expect(
      resolvePlayerOneManifestRequires({
        requires: {
          bins: "bun, node",
          anyBins: [" ffmpeg ", ""],
          env: ["PLAYER_ONE_TOKEN", " PLAYER_ONE_URL "],
          config: null,
        },
      }),
    ).toEqual({
      bins: ["bun", "node"],
      anyBins: ["ffmpeg"],
      env: ["PLAYER_ONE_TOKEN", "PLAYER_ONE_URL"],
      config: [],
    });
    expect(resolvePlayerOneManifestRequires({})).toBeUndefined();
    expect(resolvePlayerOneManifestOs({ os: [" darwin ", "linux", ""] })).toEqual(["darwin", "linux"]);
  });

  it("parses and applies install common fields", () => {
    const parsed = parsePlayerOneManifestInstallBase(
      {
        type: " Brew ",
        id: "brew.git",
        label: "Git",
        bins: [" git ", "git"],
      },
      ["brew", "npm"],
    );

    expect(parsed).toEqual({
      raw: {
        type: " Brew ",
        id: "brew.git",
        label: "Git",
        bins: [" git ", "git"],
      },
      kind: "brew",
      id: "brew.git",
      label: "Git",
      bins: ["git", "git"],
    });
    expect(parsePlayerOneManifestInstallBase({ kind: "bad" }, ["brew"])).toBeUndefined();
    expect(
      applyPlayerOneManifestInstallCommonFields<{
        extra: boolean;
        id?: string;
        label?: string;
        bins?: string[];
      }>({ extra: true }, parsed!),
    ).toEqual({
      extra: true,
      id: "brew.git",
      label: "Git",
      bins: ["git", "git"],
    });
  });

  it("prefers explicit kind, ignores invalid common fields, and leaves missing ones untouched", () => {
    const parsed = parsePlayerOneManifestInstallBase(
      {
        kind: " npm ",
        type: "brew",
        id: 42,
        label: null,
        bins: [" ", ""],
      },
      ["brew", "npm"],
    );

    expect(parsed).toEqual({
      raw: {
        kind: " npm ",
        type: "brew",
        id: 42,
        label: null,
        bins: [" ", ""],
      },
      kind: "npm",
    });
    expect(applyPlayerOneManifestInstallCommonFields({ id: "keep", label: "Keep", bins: ["bun"] }, parsed!)).toEqual({
      id: "keep",
      label: "Keep",
      bins: ["bun"],
    });
  });

  it("maps install entries through the parser and filters rejected specs", () => {
    expect(
      resolvePlayerOneManifestInstall(
        {
          install: [{ id: "keep" }, { id: "drop" }, "bad"],
        },
        (entry) => {
          if (typeof entry === "object" && entry !== null && (entry as { id?: string }).id === "keep") {
            return { id: "keep" };
          }
          return undefined;
        },
      ),
    ).toEqual([{ id: "keep" }]);
  });
});
