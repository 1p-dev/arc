import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  listWorkspaceDirectory,
  searchWorkspace,
} from "../../plugin/src/workspace.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("Workspace traversal policy", () => {
  it("prunes a denied nested tree before listing metadata or reading search content", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-traversal-policy-"));
    roots.push(root);
    fs.mkdirSync(path.join(root, "nested", "deep"), { recursive: true });
    fs.writeFileSync(path.join(root, "visible.md"), "public text\n");
    fs.writeFileSync(path.join(root, "nested", "deep", "secret.md"), "private canary\n");
    const ref = { provider: "local" as const, uri: root };

    const listedPaths: string[] = [];
    const listed = await listWorkspaceDirectory(ref, undefined, false, {
      allowEntry: async (relativePath) => {
        listedPaths.push(relativePath);
        return relativePath !== "nested";
      },
    });
    expect(listed.entries.map((entry) => entry.path)).toEqual(["visible.md"]);
    expect(listedPaths).toContain("nested");
    expect(listedPaths.some((entry) => entry.startsWith("nested/"))).toBe(false);

    const searchedPaths: string[] = [];
    const searched = await searchWorkspace(ref, "private canary", undefined, 10, {
      allowEntry: async (relativePath) => {
        searchedPaths.push(relativePath);
        return relativePath !== "nested";
      },
    });
    expect(searched.hits).toEqual([]);
    expect(searchedPaths).toContain("nested");
    expect(searchedPaths.some((entry) => entry.startsWith("nested/"))).toBe(false);
  });
});
