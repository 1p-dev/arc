// #471: workspace_search promises "by name or content" and only delivered content.
//
// The name half was not missing -- it was unusable. `globToNameRegex` anchors its
// pattern (`^...$`), which is right for a glob (`*.md` should match only names
// ending in .md) but means a plain query only matches a filename it equals
// EXACTLY, extension included. So `step0-project` could never find
// `step0-project.md`, which is precisely what the shakedown reproduced.
//
// Every fixture below whose test is about NAME matching contains contents that do
// NOT include the query. That is deliberate: a fixture that merely mentions the
// query in its body passes on content matching and proves nothing about names.
//
// `searchWorkspace` is shared: the Memory Space `workspace_search` tool reaches it
// through easyclaw/src/knowledge/memory-space-provider.ts, so these tests cover both tools and
// both descriptions ("by name or content", "an exact string or filename").

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { searchWorkspace } from "../../easyclaw/src/workspaces/files.js";

const roots: string[] = [];

function makeWorkspace(files: Record<string, string>): { provider: "local"; uri: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-search-filename-"));
  roots.push(root);
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, contents);
  }
  return { provider: "local" as const, uri: root };
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("workspace search: the name half of the contract", () => {
  it("finds a file by its name when the contents do not mention the query", async () => {
    // The shakedown's exact reproduction.
    const ref = makeWorkspace({
      "step0-project.md": "Milestones and owners for the first delivery phase.\n",
      "unrelated.md": "Nothing to see here.\n",
    });

    const result = await searchWorkspace(ref, "step0-project", undefined, 10);

    expect(result.hits.map((hit) => hit.path)).toEqual(["step0-project.md"]);
    expect(result.hits[0]?.match).toBe("name");
    expect(result.hits[0]?.snippet).toBeTruthy();
  });

  it("matches part of a filename, not only the whole thing", async () => {
    const ref = makeWorkspace({
      "quarterly-report.md": "Figures for the period.\n",
      "notes.md": "Unrelated jottings.\n",
    });

    const result = await searchWorkspace(ref, "report", undefined, 10);

    expect(result.hits.map((hit) => hit.path)).toEqual(["quarterly-report.md"]);
  });

  it("matches a name case-insensitively", async () => {
    const ref = makeWorkspace({ "Step0-Project.md": "Contents without the query.\n" });

    const result = await searchWorkspace(ref, "step0-project", undefined, 10);

    expect(result.hits.map((hit) => hit.path)).toEqual(["Step0-Project.md"]);
  });

  it("matches a directory segment of the relative path", async () => {
    const ref = makeWorkspace({
      "reports/january.md": "Figures.\n",
      "notes/january.md": "Jottings.\n",
    });

    const result = await searchWorkspace(ref, "reports", undefined, 10);

    expect(result.hits.map((hit) => hit.path)).toEqual(["reports/january.md"]);
  });

  it("still finds files by content when the name does not match", async () => {
    const ref = makeWorkspace({
      "alpha.md": "the quick brown fox jumps\n",
      "beta.md": "nothing relevant\n",
    });

    const result = await searchWorkspace(ref, "brown fox", undefined, 10);

    expect(result.hits.map((hit) => hit.path)).toEqual(["alpha.md"]);
    expect(result.hits[0]?.match).toBe("content");
    expect(result.hits[0]?.snippet).toContain("brown fox");
  });

  it("returns one hit per file when both the name and the contents match", async () => {
    const ref = makeWorkspace({
      "budget.md": "The budget for next year is fixed.\n",
    });

    const result = await searchWorkspace(ref, "budget", undefined, 10);

    expect(result.hits).toHaveLength(1);
    // Reported as a name match, but the snippet still shows the content, which is
    // the more informative of the two.
    expect(result.hits[0]?.match).toBe("name");
    expect(result.hits[0]?.snippet).toContain("budget");
  });

  it("keeps glob queries anchored and filename-only", async () => {
    const ref = makeWorkspace({
      "notes.md": "alpha\n",
      "notes.txt": "beta\n",
      "deep/inner.md": "gamma\n",
    });

    const result = await searchWorkspace(ref, "*.md", undefined, 10);

    // Anchored: only names ending .md. A glob must not start substring-matching
    // the path, or `*.md` would begin matching directories too.
    expect(result.hits.map((hit) => hit.path).sort()).toEqual(["deep/inner.md", "notes.md"]);
    expect(result.hits.every((hit) => hit.match === "name")).toBe(true);
  });

  it("does not match a glob against a path segment", async () => {
    const ref = makeWorkspace({ "notes/inner.txt": "alpha\n" });

    const result = await searchWorkspace(ref, "notes*", undefined, 10);

    // `notes*` describes a FILENAME beginning with notes, not the directory.
    expect(result.hits).toEqual([]);
  });

  it("respects the hit limit", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 12; i += 1) files[`report-${i}.md`] = "contents\n";
    const ref = makeWorkspace(files);

    const result = await searchWorkspace(ref, "report", undefined, 5);

    expect(result.hits).toHaveLength(5);
  });

  it("returns nothing for a query that matches neither name nor content", async () => {
    const ref = makeWorkspace({ "alpha.md": "contents\n" });

    const result = await searchWorkspace(ref, "nonexistent", undefined, 10);

    expect(result.hits).toEqual([]);
  });
});
