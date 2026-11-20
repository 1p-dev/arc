import { describe, expect, it } from "vitest";
import {
  classifyMarkdownLink,
  dirnameOf,
  normaliseWorkspaceRelativePath,
} from "./resolveMarkdownLink";

/** Workspace path of a classified link, or null for anything else. */
function pathOf(baseDir: string, href: string): string | null {
  const link = classifyMarkdownLink(baseDir, href);
  return link?.kind === "workspace" ? link.path : null;
}

describe("dirnameOf", () => {
  it("returns the directory of a nested path", () => {
    expect(dirnameOf("docs/guide/index.md")).toBe("docs/guide");
  });
  it("returns empty string for a root-level file", () => {
    expect(dirnameOf("index.md")).toBe("");
  });
  it("normalises backslashes and trailing slashes", () => {
    expect(dirnameOf("docs\\guide\\")).toBe("docs");
  });
});

describe("normaliseWorkspaceRelativePath", () => {
  it("collapses . and redundant slashes", () => {
    expect(normaliseWorkspaceRelativePath("docs/./guide//index.md")).toBe("docs/guide/index.md");
  });
  it("resolves .. segments", () => {
    expect(normaliseWorkspaceRelativePath("docs/guide/../api.md")).toBe("docs/api.md");
  });
  it("returns null when a path escapes the root", () => {
    expect(normaliseWorkspaceRelativePath("docs/../../secret")).toBeNull();
  });
});

describe("classifyMarkdownLink", () => {
  it("treats absolute URLs as external", () => {
    expect(classifyMarkdownLink("docs", "https://example.com/x")).toEqual({
      kind: "external",
      href: "https://example.com/x",
    });
    expect(classifyMarkdownLink("docs", "mailto:a@b.com")?.kind).toBe("external"); // pii-ok -- placeholder email in a test case
    expect(classifyMarkdownLink("docs", "//cdn.example.com/x")?.kind).toBe("external");
  });

  it("treats in-page fragments as anchors", () => {
    expect(classifyMarkdownLink("docs", "#section")).toEqual({ kind: "anchor", href: "#section" });
  });

  it("resolves a sibling file against the base dir", () => {
    expect(classifyMarkdownLink("docs/guide", "./other.md")).toEqual({
      kind: "workspace",
      path: "docs/guide/other.md",
      hash: "",
    });
  });

  it("resolves a parent-relative file", () => {
    expect(classifyMarkdownLink("docs/guide", "../api.md")).toEqual({
      kind: "workspace",
      path: "docs/api.md",
      hash: "",
    });
  });

  it("resolves a bare filename against the base dir", () => {
    expect(pathOf("docs", "other.md")).toBe("docs/other.md");
  });

  it("treats a leading slash as workspace-root-relative", () => {
    expect(pathOf("docs/guide", "/assets/logo.png")).toBe("assets/logo.png");
  });

  it("takes a query off a link to a workspace file: the file is what comes before the ?", () => {
    expect(classifyMarkdownLink("docs", "img/otto.webp?v=2")).toEqual({ kind: "workspace", path: "docs/img/otto.webp", hash: "" });
    expect(classifyMarkdownLink("docs", "/img/otto.webp?v=2&x=1#top")).toEqual({ kind: "workspace", path: "img/otto.webp", hash: "#top" });
    // An encoded ? is part of the name.
    expect(pathOf("docs", "a%3Fb.png")).toBe("docs/a?b.png");
  });

  it("leaves the query of a web address as it is", () => {
    expect(classifyMarkdownLink("docs", "https://cdn.example.com/otto.webp?v=2")).toEqual({
      kind: "external",
      href: "https://cdn.example.com/otto.webp?v=2",
    });
  });

  it("preserves a trailing fragment", () => {
    expect(classifyMarkdownLink("docs", "./other.md#heading")).toEqual({
      kind: "workspace",
      path: "docs/other.md",
      hash: "#heading",
    });
  });

  it("decodes percent-encoded paths", () => {
    expect(pathOf("docs", "./my%20file.md")).toBe("docs/my file.md");
  });

  it("resolves against the workspace root when base dir is empty", () => {
    expect(pathOf("", "./readme.md")).toBe("readme.md");
  });

  it("returns null for links that escape the workspace root", () => {
    expect(classifyMarkdownLink("docs", "../../etc/passwd")).toBeNull();
  });

  it("returns null for empty hrefs", () => {
    expect(classifyMarkdownLink("docs", "   ")).toBeNull();
  });
});
