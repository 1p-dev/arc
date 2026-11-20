import { describe, expect, it } from "vitest";
import { fileMarkdownUrlTransform } from "@/lib/markdown-file-url";
import { isWorkspaceLink } from "@/lib/workspace-link";

// One rule for what a file's Markdown may carry into the page, for the file tab and the print view alike: react-markdown's
// own (web, mail and chat schemes, relative paths), and for a picture's source also a workspace:// link, which the
// picture resolver signs, and an inline data:image/. Nothing else reaches an element.

const picture = { tagName: "img" } as never;
const link = { tagName: "a" } as never;

describe("isWorkspaceLink", () => {
  it.each(["workspace://ws/a.png", "WORKSPACE://ws/a.png", "Workspace://ws"])("reads %s as a workspace link", (href) => {
    expect(isWorkspaceLink(href)).toBe(true);
  });

  it.each(["https://example.com/workspace://x", "/workspace://x", "workspace:/x", "javascript:workspace://x", ""])(
    "does not read %s as one",
    (href) => {
      expect(isWorkspaceLink(href)).toBe(false);
    },
  );
});

describe("the URL transform of a file's Markdown", () => {
  it.each(["workspace://ws/a%20b.png", "WORKSPACE://ws/a.png", "data:image/png;base64,AAAA", "DATA:IMAGE/SVG+XML,%3Csvg%3E", "https://example.com/a.png", "img/a.png"])(
    "keeps %s as a picture's source",
    (url) => {
      expect(fileMarkdownUrlTransform(url, "src", picture)).toBe(url);
    },
  );

  it.each(["javascript:alert(1)", "vbscript:msgbox(1)", "data:text/html;base64,AAAA", "data:application/javascript,1", "file:///etc/passwd", " javascript:alert(1)"])(
    "strips %s from a picture's source",
    (url) => {
      expect(fileMarkdownUrlTransform(url, "src", picture)).toBe("");
    },
  );

  it.each(["workspace://ws/a.png", "data:image/png;base64,AAAA", "javascript:alert(1)"])("strips %s from a link's address", (url) => {
    expect(fileMarkdownUrlTransform(url, "href", link)).toBe("");
  });

  it("keeps a web link and an anchor", () => {
    expect(fileMarkdownUrlTransform("https://example.com", "href", link)).toBe("https://example.com");
    expect(fileMarkdownUrlTransform("#top", "href", link)).toBe("#top");
  });
});
