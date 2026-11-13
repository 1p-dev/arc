import { describe, expect, it } from "vitest";
import type { FoldSpacesClient } from "../knowledge/fold-spaces/client.js";
import { SEARCH_FILE_MAX_BYTES } from "../search/read-limits.js";
import { createFoldSpacesBackend, foldSpaceSourceConfig, hitFromFoldSpacesHit } from "./fold-spaces-backend.js";

const row = { backend: "fold-spaces", slug: "notes", space: "team-notes", queryUrl: "https://query.fold.test" };

describe("a Fold Space's source row", () => {
  it("is read with its space, its query address and the vault item its token is in", () => {
    expect(foldSpaceSourceConfig({ ...row, credentialRef: { id: "item-1" }, token: "never-kept" })).toEqual({
      ...row,
      credentialRef: { id: "item-1" },
    });
  });

  it("names the source by its space when the row gives no slug", () => {
    expect(foldSpaceSourceConfig({ ...row, slug: " " })?.slug).toBe("team-notes");
  });

  it.each([
    ["a bundled Fold row", { slug: "docs", projectId: "p1", url: "https://fold.test", tokenVar: "FOLD_TOKEN" }],
    ["a space id that is a path", { ...row, space: "../other" }],
    ["an address that is not a URL", { ...row, queryUrl: "query.fold.test" }],
    ["an address that is not HTTP", { ...row, queryUrl: "file:///etc/passwd" }],
    ["no config", null],
  ])("is not usable as %s", (_name, config) => {
    expect(foldSpaceSourceConfig(config)).toBeNull();
  });
});

describe("a Fold Space hit keeps every fact the search row is built from", () => {
  it("takes the path, the summary as its text, raw similarity as its score and each related section", () => {
    const related = {
      path: "managed/ports.md",
      title: "",
      summary: "TLS on 8443.",
      lineStart: 20,
      lineEnd: 24,
      score: 0.4,
      related: [],
    };
    expect(
      hitFromFoldSpacesHit({
        path: "managed/ports.md",
        title: "Ports",
        summary: "The gateway listens on 18789.",
        lineStart: 3,
        lineEnd: 9,
        score: 0.61,
        created: "2026-11-01T00:00:00Z",
        related: [related],
      }),
    ).toEqual({
      filePath: "managed/ports.md",
      title: "Ports",
      text: "The gateway listens on 18789.",
      score: 0.61,
      lineStart: 3,
      lineEnd: 9,
      createdAt: "2026-11-01T00:00:00Z",
      sections: [{ lineStart: 20, lineEnd: 24, score: 0.4, text: "TLS on 8443." }],
    });
  });
});

describe("the Fold Spaces backend asks one space", () => {
  function clientRecording() {
    const searches: Array<{ space: string; body: { query: string; limit: number } }> = [];
    const reads: Array<{ space: string; filePath: string; maxBytes: number }> = [];
    const client: FoldSpacesClient = {
      getSpace: async (space) => {
        throw new Error(`the backend never asks for a space's status (${space})`);
      },
      search: async (space, body) => {
        searches.push({ space, body });
        return { results: [], indexing: false };
      },
      readFile: async (space, filePath, maxBytes) => {
        reads.push({ space, filePath, maxBytes });
        return "text";
      },
    };
    return { client, searches, reads };
  }

  it.each([
    [50, 20],
    [15, 15],
    [0, 1],
  ])("holds a limit of %i to %i, the range Fold Spaces accepts", async (asked, sent) => {
    const { client, searches } = clientRecording();
    await createFoldSpacesBackend(client, "team-notes").search({ query: "q", limit: asked });
    expect(searches).toEqual([{ space: "team-notes", body: { query: "q", limit: sent } }]);
  });

  it("never sends date bounds, which Fold Spaces refuses, and says it cannot filter by date", async () => {
    const { client, searches } = clientRecording();
    const backend = createFoldSpacesBackend(client, "team-notes");
    await backend.search({ query: "q", limit: 5, after: "2026-01-01T00:00:00Z", before: "2026-02-01T00:00:00Z" });
    expect(searches[0]?.body).toEqual({ query: "q", limit: 5 });
    expect(backend.capabilities.dateFilter).toBe(false);
    expect(backend.kind).toBe("fold-spaces");
  });

  it("reads a file whole up to the search's own ceiling", async () => {
    const { client, reads } = clientRecording();
    await expect(createFoldSpacesBackend(client, "team-notes").readFile("managed/a.md")).resolves.toBe("text");
    expect(reads).toEqual([{ space: "team-notes", filePath: "managed/a.md", maxBytes: SEARCH_FILE_MAX_BYTES }]);
  });
});
