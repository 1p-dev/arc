import * as fs from "fs/promises";
import * as path from "path";
import { homedir } from "os";
import type { WorkspaceRef } from "./types.js";

const WORKSPACE_BASE = path.join(homedir(), ".openclaw", "workspaces");
const MAX_SEARCH_FILE_SIZE = 1_000_000; // 1MB
const MAX_DOWNLOAD_FILE_SIZE = 1_000_000_000; // 1GB
const MAX_UPLOAD_FILE_SIZE = 1_000_000_000; // 1GB

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".js": "application/javascript",
  ".ts": "application/typescript",
  ".tsx": "application/typescript",
  ".jsx": "application/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".xml": "application/xml",
  ".yml": "text/yaml",
  ".yaml": "text/yaml",
  ".csv": "text/csv",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};

export type WorkspaceDirEntry = {
  name: string;
  path: string;
  kind: "directory" | "file";
  size?: number;
  modifiedAt: string;
};

export type WorkspaceSearchHit = {
  path: string;
  match: "name" | "content";
  snippet?: string;
};

export async function initLocalWorkspace(jobId: string, uri?: string): Promise<WorkspaceRef> {
  const dir = uri || path.join(WORKSPACE_BASE, jobId);
  await fs.mkdir(dir, { recursive: true });
  return { provider: "local", uri: dir };
}

export async function workspaceExists(ref: WorkspaceRef): Promise<boolean> {
  if (ref.provider !== "local") return false;
  try {
    await fs.stat(ref.uri);
    return true;
  } catch {
    return false;
  }
}

function normaliseRelativePath(input?: string): string {
  if (!input) return ".";
  const normalised = input.replaceAll("\\", "/").replace(/^\/+/, "");
  return normalised.length === 0 ? "." : normalised;
}

function ensureLocalWorkspace(ref: WorkspaceRef): void {
  if (ref.provider !== "local") {
    throw new Error(`unsupported_workspace_provider:${ref.provider}`);
  }
}

function resolveWorkspacePath(ref: WorkspaceRef, relativePath?: string): { root: string; abs: string; relative: string } {
  ensureLocalWorkspace(ref);

  const root = path.resolve(ref.uri);
  const relative = normaliseRelativePath(relativePath);
  const abs = path.resolve(root, relative);

  const rootPrefix = `${root}${path.sep}`;
  if (abs !== root && !abs.startsWith(rootPrefix)) {
    throw new Error("invalid_workspace_path");
  }

  return { root, abs, relative: relative === "." ? "" : relative };
}

function isLikelyText(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 4096);
  let zeroCount = 0;
  for (const byte of sample) {
    if (byte === 0) zeroCount += 1;
  }
  return zeroCount === 0;
}

function buildSnippet(content: string, query: string): string | undefined {
  const lowerContent = content.toLowerCase();
  const idx = lowerContent.indexOf(query.toLowerCase());
  if (idx < 0) return undefined;

  const start = Math.max(0, idx - 60);
  const end = Math.min(content.length, idx + query.length + 60);
  return content.slice(start, end).replace(/\s+/g, " ").trim();
}

function extensionMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export async function listWorkspaceDirectory(
  ref: WorkspaceRef,
  relativePath?: string,
  includeHidden = false,
): Promise<{ root: string; path: string; entries: WorkspaceDirEntry[] }> {
  const { root, abs, relative } = resolveWorkspacePath(ref, relativePath);

  const dirStat = await fs.stat(abs);
  if (!dirStat.isDirectory()) {
    throw new Error("workspace_path_not_directory");
  }

  const dirents = await fs.readdir(abs, { withFileTypes: true });
  const entries: WorkspaceDirEntry[] = [];

  for (const dirent of dirents) {
    if (!includeHidden && dirent.name.startsWith(".")) continue;
    if (!dirent.isDirectory() && !dirent.isFile()) continue;

    const childRel = relative ? path.posix.join(relative.replaceAll("\\", "/"), dirent.name) : dirent.name;
    const childAbs = path.resolve(abs, dirent.name);
    const stat = await fs.stat(childAbs);

    entries.push({
      name: dirent.name,
      path: childRel.replaceAll("\\", "/"),
      kind: dirent.isDirectory() ? "directory" : "file",
      size: dirent.isFile() ? stat.size : undefined,
      modifiedAt: stat.mtime.toISOString(),
    });
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return { root, path: relative, entries };
}

export async function searchWorkspace(
  ref: WorkspaceRef,
  query: string,
  relativePath?: string,
  limit = 100,
): Promise<{ root: string; path: string; query: string; hits: WorkspaceSearchHit[] }> {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) return { root: ref.uri, path: normaliseRelativePath(relativePath), query: "", hits: [] };

  const { root, abs, relative } = resolveWorkspacePath(ref, relativePath);
  const rootStat = await fs.stat(abs);
  if (!rootStat.isDirectory()) {
    throw new Error("workspace_path_not_directory");
  }

  const stack: string[] = [abs];
  const queryLower = trimmedQuery.toLowerCase();
  const hits: WorkspaceSearchHit[] = [];

  while (stack.length > 0 && hits.length < limit) {
    const dir = stack.pop();
    if (!dir) break;

    const dirents = await fs.readdir(dir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (dirent.name.startsWith(".")) continue;

      const entryAbs = path.join(dir, dirent.name);
      const entryRel = path.relative(root, entryAbs).replaceAll("\\", "/");

      if (dirent.isDirectory()) {
        stack.push(entryAbs);
        continue;
      }

      if (!dirent.isFile()) continue;

      if (dirent.name.toLowerCase().includes(queryLower)) {
        hits.push({ path: entryRel, match: "name" });
        if (hits.length >= limit) break;
      }

      try {
        const stat = await fs.stat(entryAbs);
        if (stat.size > MAX_SEARCH_FILE_SIZE) continue;

        const raw = await fs.readFile(entryAbs);
        if (!isLikelyText(raw)) continue;

        const text = raw.toString("utf-8");
        const snippet = buildSnippet(text, trimmedQuery);
        if (snippet) {
          hits.push({ path: entryRel, match: "content", snippet });
          if (hits.length >= limit) break;
        }
      } catch {
        // Ignore unreadable files in search.
      }
    }
  }

  return { root, path: relative, query: trimmedQuery, hits };
}

export async function readWorkspaceFileForDownload(
  ref: WorkspaceRef,
  relativePath: string,
): Promise<{ root: string; path: string; fileName: string; mimeType: string; size: number; contentBase64: string }> {
  const { root, abs, relative } = resolveWorkspacePath(ref, relativePath);
  const stat = await fs.stat(abs);
  if (!stat.isFile()) {
    throw new Error("workspace_path_not_file");
  }

  if (stat.size > MAX_DOWNLOAD_FILE_SIZE) {
    throw new Error("workspace_file_too_large");
  }

  const raw = await fs.readFile(abs);
  return {
    root,
    path: relative,
    fileName: path.basename(abs),
    mimeType: extensionMime(abs),
    size: stat.size,
    contentBase64: raw.toString("base64"),
  };
}

export async function writeWorkspaceFileFromBase64(
  ref: WorkspaceRef,
  relativePath: string,
  contentBase64: string,
  overwrite = true,
): Promise<{ root: string; path: string; fileName: string; size: number; modifiedAt: string }> {
  const { root, abs, relative } = resolveWorkspacePath(ref, relativePath);

  const raw = Buffer.from(contentBase64, "base64");
  if (raw.length > MAX_UPLOAD_FILE_SIZE) {
    throw new Error("workspace_upload_too_large");
  }

  const parentDir = path.dirname(abs);
  await fs.mkdir(parentDir, { recursive: true });

  if (!overwrite) {
    try {
      await fs.stat(abs);
      throw new Error("workspace_file_exists");
    } catch (error) {
      if (error instanceof Error && error.message === "workspace_file_exists") throw error;
      // File doesn't exist, continue.
    }
  }

  await fs.writeFile(abs, raw);
  const stat = await fs.stat(abs);
  return {
    root,
    path: relative,
    fileName: path.basename(abs),
    size: stat.size,
    modifiedAt: stat.mtime.toISOString(),
  };
}
