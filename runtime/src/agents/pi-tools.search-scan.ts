/**
 * The file walk behind `sandbox_search`: which files are read, how a file
 * becomes the texts a matcher sees, and how its matches become hits. The
 * matcher and its budget decide what matches and when to stop.
 */
import { clipSearchLine, type SearchBudget, type SearchLineMatcher } from "./pi-tools.search-match.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.js";

/** The most files one search lists. */
export const FILE_SCAN_CAP = 2000;
const MAX_FILE_BYTES = 512 * 1024;
const SNIPPET_MAX = 240;
const BINARY_SNIFF_BYTES = 8000;

export type SearchWorkspace = { root: string; bridge: SandboxFsBridge };

export type SandboxSearchHit = { path: string; line: number; text: string; match: "name" | "content" };

function isBinary(buffer: Buffer): boolean {
  const end = Math.min(buffer.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < end; i += 1) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

/**
 * A file's lines, or null when its content is not searched (not a regular
 * file, too large, unreadable, binary, or the budget ran out while the bridge
 * read it; the walk sees the budget spent before its next file).
 */
async function readSearchableLines(
  workspace: SearchWorkspace,
  rel: string,
  budget: SearchBudget,
): Promise<string[] | null> {
  const { bridge, root } = workspace;
  try {
    const stat = await budget.within((signal) => bridge.stat({ filePath: rel, cwd: root, signal }));
    if (!stat || stat.type !== "file" || stat.size > MAX_FILE_BYTES) {
      return null;
    }
    const buffer = await budget.within((signal) => bridge.readFile({ filePath: rel, cwd: root, signal }));
    return isBinary(buffer) ? null : buffer.toString("utf8").split("\n");
  } catch {
    return null;
  }
}

export type SearchScanResult = {
  hits: SandboxSearchHit[];
  filesScanned: number;
  truncated: boolean;
  /** The budget ran out (deadline or cancel) before every file was matched. */
  stopped: boolean;
  longLinesClipped: number;
};

/**
 * List the files under `dir`, or what the listing failed with. A listing the
 * budget cut short is an empty one, and the walk then reports itself stopped.
 */
export async function listSearchFiles(
  workspace: SearchWorkspace,
  dir: string,
  budget: SearchBudget,
): Promise<{ ok: true; files: string[] } | { ok: false; message: string }> {
  const { bridge, root } = workspace;
  try {
    const files = await budget.within(
      async (signal) => (await bridge.listFiles?.({ dir, cwd: root, maxFiles: FILE_SCAN_CAP, signal })) ?? [],
    );
    return { ok: true, files };
  } catch (err) {
    if (budget.spent()) {
      return { ok: true, files: [] };
    }
    return { ok: false, message: (err as Error)?.message ?? "failed to enumerate workspace files" };
  }
}

/** Match every file against `matcher`, within `limit` hits and the search's budget. */
export async function scanFiles(params: {
  workspace: SearchWorkspace;
  files: readonly string[];
  matcher: SearchLineMatcher;
  budget: SearchBudget;
  limit: number;
}): Promise<SearchScanResult> {
  const { files, matcher, budget, limit } = params;
  const hits: SandboxSearchHit[] = [];
  let filesScanned = 0;
  let stopped = false;
  let longLinesClipped = 0;

  for (const rel of files) {
    if (hits.length >= limit) {
      break;
    }
    if (budget.spent()) {
      stopped = true;
      break;
    }
    filesScanned += 1;
    // Text 0 is the file's name and text i its line i, so an index is the
    // hit's line number, and a name hit is line 0 as it always was.
    const lines = (await readSearchableLines(params.workspace, rel, budget)) ?? [];
    const texts = [rel];
    for (const line of lines) {
      const clipped = clipSearchLine(line);
      longLinesClipped += clipped.clipped ? 1 : 0;
      texts.push(clipped.text);
    }
    const outcome = await matcher.match(texts, limit - hits.length);
    for (const index of outcome.indices) {
      hits.push(
        index === 0
          ? { path: rel, line: 0, text: rel, match: "name" }
          : { path: rel, line: index, text: (texts[index] ?? "").trim().slice(0, SNIPPET_MAX), match: "content" },
      );
    }
    if (outcome.stopped) {
      stopped = true;
      break;
    }
  }
  // A listing the budget cut short arrives empty, with nothing left to stop.
  stopped ||= files.length === 0 && budget.spent();
  const truncated = files.length >= FILE_SCAN_CAP || hits.length >= limit || stopped;
  return { hits, filesScanned, truncated, stopped, longLinesClipped };
}
