/**
 * One owner for the project tree in the UI (private-repo/1p/plans/projects/sections/07-project-parents.md,
 * C10): `lib/project-tree.ts` is the only module that reads a project's
 * `parentId`. Every list draws the tree from its helpers, so a second walk of
 * the parent pointer, with its own order or its own idea of depth, cannot
 * creep into one picker and leave the others behind.
 *
 * The scan is textual, so it lists the files that read a `.parentId` that is
 * not a project's. A new hit is a decision to make out loud: route it through
 * `lib/project-tree.ts`, or add the file here with the reason.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const UI_SRC = path.resolve(__dirname, "..");

const ALLOWED: Record<string, string> = {
  "lib/project-tree.ts": "the owner",
  "monitors/projects.ts": "the wire boundary, which parses `project.list` into `Project.parentId`",
  "hooks/useChatFolders.ts": "chat folders, a tree of their own inside one project",
  "components/sidebar/recent-chats/FolderTree.tsx": "chat folders, a tree of their own inside one project",
};

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== "test" && entry !== "node_modules") files.push(...sourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      files.push(full);
    }
  }
  return files;
}

describe("the project tree's one owner", () => {
  it("only lib/project-tree.ts reads .parentId", () => {
    const readers = sourceFiles(UI_SRC)
      .filter((file) => /\.parentId\b/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(UI_SRC, file).split(path.sep).join("/"))
      .sort();

    expect(readers).toEqual(Object.keys(ALLOWED).sort());
  });
});
