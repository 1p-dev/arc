/**
 * The `workspace://` link grammar, on its own.
 *
 * Three callers stand on this parser (the media tools, the paired reply's file
 * offers, and a PUBLIC route's link rewrite), so it is held here directly and
 * not only through them. Pure: no workspace, no disk.
 */

import { describe, expect, it } from "vitest";
import {
  invalidWorkspaceMediaReference,
  parseWorkspaceMediaReference,
  WorkspaceMediaError,
  workspaceFileUrl,
  workspaceMarkdownLink,
} from "./media-reference-grammar.js";
import { parseWorkspaceMediaReference as parseThroughTheOldDoor } from "./media-references.js";

const ID = "5f0c2a9e-7b1d-4c3a-9e8f-2d6b4a1c0e7f";

function refusal(value: string): unknown {
  try {
    parseWorkspaceMediaReference(value);
    return "parsed";
  } catch (error) {
    return error instanceof WorkspaceMediaError ? error.code : error;
  }
}

describe("the workspace link grammar", () => {
  it("reads an id and a path, and names the file and the folder it is in", () => {
    expect(parseWorkspaceMediaReference(`workspace://${ID}/out/q3/price-list.pdf`)).toEqual({
      workspaceIdOrSlug: ID,
      relativePath: "out/q3/price-list.pdf",
      basePath: "out/q3",
      fileName: "price-list.pdf",
    });
    // A file at the workspace's root has no folder to name, and a slug is as good as an id.
    expect(parseWorkspaceMediaReference("workspace://marketing/logo.png")).toEqual({
      workspaceIdOrSlug: "marketing",
      relativePath: "logo.png",
      fileName: "logo.png",
    });
  });

  it("decodes what a link encodes, and is blind to the scheme's case, outer space, a query and a fragment", () => {
    expect(parseWorkspaceMediaReference(`  WORKSPACE://${ID}/img/shop%20front.png?v=2#top `)).toMatchObject({
      relativePath: "img/shop front.png",
      fileName: "shop front.png",
    });
    expect(parseWorkspaceMediaReference(`workspace://${ID}/r%C3%A9sum%C3%A9.pdf`).fileName).toBe("résumé.pdf");
  });

  it("refuses what only looks like a link, with the one typed error", () => {
    for (const notOne of [
      "",
      "workspace://",
      `workspace://${ID}`,
      `workspace://${ID}/`,
      `workspace:/${ID}/a.txt`,
      `https://${ID}/a.txt`,
      `file://${ID}/a.txt`,
      `see workspace://${ID}/a.txt`,
      `workspace://${ID}/%E0%A4%A.txt`,
    ]) {
      expect(refusal(notOne), JSON.stringify(notOne)).toBe("workspace_media_reference_invalid");
    }
    expect(invalidWorkspaceMediaReference()).toMatchObject({ kind: "unsupported", retriable: false });
  });

  it("refuses a path that could leave the workspace or name nothing: dot segments, empty segments, a backslash, a NUL", () => {
    for (const hostile of [
      `workspace://${ID}/../secrets.txt`,
      `workspace://${ID}/out/../../secrets.txt`,
      `workspace://${ID}/out/%2E%2E/secrets.txt`,
      `workspace://${ID}/./a.txt`,
      `workspace://${ID}/out//a.txt`,
      `workspace://${ID}/out%5Ca.txt`,
      `workspace://${ID}/a%00.txt`,
      `workspace://a%2Fb/a.txt`,
    ]) {
      expect(refusal(hostile), hostile).toBe("workspace_media_reference_invalid");
    }
  });

  it("is ONE parser: the module it moved out of hands back the very same function", () => {
    expect(parseThroughTheOldDoor).toBe(parseWorkspaceMediaReference);
  });
});

describe("the workspace link builder (#871)", () => {
  // A space broke the whole link in Markdown; `#`, `?` and `%` change what a
  // URL means; brackets and an unbalanced parenthesis end a Markdown link; and
  // a name need not be ASCII.
  const AWKWARD = [
    "Roberta Myler - Consultancy Profile.pdf",
    "report #3 (final.pdf",
    "what? 100% done.txt",
    "[draft] notes].md",
    "café résumé 履歴書.docx",
  ];

  it("percent-encodes the id, every path segment and the query, and keeps the separators", () => {
    expect(workspaceFileUrl(ID, "roberta-profile/Roberta Myler - Consultancy Profile.pdf", { preview: "wide" })).toBe(
      `workspace://${ID}/roberta-profile/Roberta%20Myler%20-%20Consultancy%20Profile.pdf?preview=wide`,
    );
    expect(workspaceFileUrl(ID, "a/report #3 (final.pdf")).toBe(`workspace://${ID}/a/report%20%233%20%28final.pdf`);
    expect(workspaceFileUrl(ID, "what? 100% done.txt")).toBe(`workspace://${ID}/what%3F%20100%25%20done.txt`);
    expect(workspaceFileUrl(ID, "[draft] notes].md")).toBe(`workspace://${ID}/%5Bdraft%5D%20notes%5D.md`);
    expect(workspaceFileUrl(ID, "café.docx")).toBe(`workspace://${ID}/caf%C3%A9.docx`);
    expect(workspaceFileUrl(ID, "plain/name.txt")).toBe(`workspace://${ID}/plain/name.txt`);
  });

  it("reads back through the one parser as the name that was written", () => {
    for (const name of AWKWARD) {
      const parsed = parseWorkspaceMediaReference(workspaceFileUrl(ID, `folder one/${name}`, { preview: "wide" }));
      expect(parsed, name).toMatchObject({
        workspaceIdOrSlug: ID,
        relativePath: `folder one/${name}`,
        basePath: "folder one",
        fileName: name,
      });
    }
  });

  it("writes a Markdown link whose label cannot end the link early", () => {
    expect(
      workspaceMarkdownLink("Reopen preview: [draft] notes].md", ID, "[draft] notes].md", { preview: "wide" }),
    ).toBe(`[Reopen preview: \\[draft\\] notes\\].md](workspace://${ID}/%5Bdraft%5D%20notes%5D.md?preview=wide)`);
    expect(workspaceMarkdownLink("a\\b `c`\nd.txt", ID, "x.txt")).toBe(
      `[a\\\\b \\\`c\\\` d.txt](workspace://${ID}/x.txt)`,
    );
  });
});
