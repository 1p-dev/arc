/**
 * Reading one of this instance's Memory Spaces out whole, for a copy to Fold
 * (section 07, "Migrating a space to Fold"). The space's folder is checked as
 * the backup checks it (inside its registered Workspace, by name and on disk),
 * and the walk follows no link, so a copy carries nothing from outside the
 * space. What a copy cannot carry as text (a file over Fold's size, or not
 * UTF-8, or the indexes and trash the backup also leaves) is listed, never
 * guessed at. The original is only read.
 */

import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import type { CopyFile, CopyOutPart } from "../types.js";

/** The most a file may be: Fold's own limit on a file it takes as text. */
const MAX_FILE_BYTES = 1024 * 1024;
/** The most files one copy reads, past any Memory Space's size. */
const MAX_FILES = 5000;

/** The space's folder, checked as the backup checks it. Loaded when a copy runs, never with search. */
async function requireSpaceRoot(slug: string): Promise<string> {
  const { getMemorySystem } = await import("../../knowledge/memory-systems.js");
  const { memoryWorkspace } = await import("../../backup/pack-knowledge.js");
  const row = getMemorySystem(slug);
  if (!row) {
    throw new FoldSourcesError("memory_space_not_found", `There is no Memory Space ${slug} on this instance.`);
  }
  memoryWorkspace(row);
  return row.system_root;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

function textOf(bytes: Uint8Array): string | null {
  try {
    return UTF8.decode(bytes);
  } catch {
    return null;
  }
}

async function walk(
  root: string,
  rel: string,
  include: (relPath: string) => boolean,
  out: CopyFile[],
  left: Array<{ path: string; why: string }>,
) {
  for (const entry of await readdir(path.join(root, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    const stat = await lstat(path.join(root, child));
    if (stat.isSymbolicLink()) {
      left.push({ path: child, why: "a link, which a copy does not follow" });
      continue;
    }
    if (!include(child)) {
      continue;
    }
    if (stat.isDirectory()) {
      await walk(root, child, include, out, left);
      continue;
    }
    if (!stat.isFile()) {
      continue;
    }
    if (out.length >= MAX_FILES) {
      left.push({ path: child, why: `past the ${MAX_FILES} files one copy carries` });
      continue;
    }
    if (stat.size > MAX_FILE_BYTES) {
      left.push({ path: child, why: "over 1 MiB, the most Fold takes as one file" });
      continue;
    }
    const bytes = await readFile(path.join(root, child));
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (text.includes("�")) {
      left.push({ path: child, why: "not text" });
      continue;
    }
    out.push({ path: child, text });
  }
}

/** The README's first heading as the title, and the rest as the purpose. */
export function readmeGuidance(readme: string, fallback: string): { title: string; purpose: string } {
  const lines = readme.split("\n");
  const heading = lines.findIndex((line) => /^#\s+\S/u.test(line));
  const title = heading >= 0 ? lines[heading]!.replace(/^#\s+/u, "").trim() : fallback;
  const purpose = lines
    .filter((_line, index) => index !== heading)
    .join("\n")
    .trim();
  return { title: title || fallback, purpose: purpose || `The memory space ${fallback}, copied from Player One.` };
}

export const foldCommunityCopyOut: CopyOutPart = {
  async read(space) {
    const root = await requireSpaceRoot(space);
    // The backup's own rule for what a space holds, not its indexes or its trash.
    const { includeMemoryFile } = await import("../../backup/pack-knowledge.js");
    const files: CopyFile[] = [];
    const left: Array<{ path: string; why: string }> = [];
    await walk(root, "", includeMemoryFile, files, left);
    return { files, left };
  },
  async describe(space) {
    const root = await requireSpaceRoot(space);
    const readme = await readFile(path.join(root, "README.md"), "utf8").catch(() => "");
    return readmeGuidance(readme, space);
  },
};
