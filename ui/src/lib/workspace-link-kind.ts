/**
 * What a `workspace://` link points at, read from its path, and the icon a
 * chip for it wears. A reply's links used to all wear a folder, so a page, a
 * PDF and a folder looked the same (operator, 2026-10-13). The path decides,
 * the same way the tab opener decides what to open: a last name with an
 * extension is a file, anything else (no path, a trailing slash, no
 * extension) is a folder. Pure, so any surface that draws a workspace link can
 * share it.
 */

import {
  AppWindow,
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import {
  isAudioFile,
  isDocumentFile,
  isImageFile,
  isSpreadsheetFile,
  isVideoFile,
} from "@/components/workspace/fileTypes";
import type { WorkspaceOpenTarget } from "@/lib/workspace-link";

export type WorkspaceLinkKind =
  | "folder"
  | "flow"
  | "page"
  | "document"
  | "image"
  | "audio"
  | "video"
  | "spreadsheet"
  | "json"
  | "code"
  | "archive"
  | "file";

/** Opens as a live page beside the chat. */
const PAGE_EXTENSIONS = new Set(["html", "htm", "xhtml"]);
/** Read as text, beyond the office formats `isDocumentFile` already knows. */
const TEXT_EXTENSIONS = new Set(["md", "markdown", "mdx", "txt", "text", "rtf", "log"]);
const JSON_EXTENSIONS = new Set(["json", "jsonl", "ndjson", "jsonc", "json5", "geojson"]);
const CODE_EXTENSIONS = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx",
  "py", "rb", "go", "rs", "java", "kt", "kts", "swift", "scala", "dart", "lua", "pl", "php", "r",
  "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "fs", "ex", "exs", "erl", "hs", "ml", "clj",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "css", "scss", "sass", "less", "vue", "svelte",
  "sql", "graphql", "gql", "proto",
  "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "xml", "tf", "hcl", "nix",
]);
/** Containers: compressed archives, packages and installers built on them, and disk images. */
const ARCHIVE_EXTENSIONS = new Set([
  "zip", "tar", "gz", "tgz", "bz2", "tbz2", "xz", "txz", "zst", "lz", "lzma", "7z", "rar", "cab",
  "jar", "war", "apk", "deb", "rpm",
  "iso", "dmg", "img",
]);

/** The last name of a path, without a trailing slash. */
function lastName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? "";
}

/** A last name with an extension is taken for a file (the tab opener's rule, `ChatArtifactWorkspace`). */
export function looksLikeFilePath(path: string): boolean {
  return /^[^.].*\.[A-Za-z0-9]{1,10}$/.test(lastName(path));
}

/** A flow's file: `<name>.flow.md`, or the `FLOW.md` of a flow's folder. */
export function isFlowFilePath(path: string | undefined | null): boolean {
  if (!path) return false;
  return /\.flow\.md$|(?:^|[\\/])FLOW\.md$/i.test(path);
}

/** What the link opens, decided by its path. A `?preview=` link is always a file. */
export function workspaceLinkKind(target: Pick<WorkspaceOpenTarget, "path" | "preview">): WorkspaceLinkKind {
  const path = target.path ?? "";
  if (!path || path.endsWith("/")) return "folder";
  if (!looksLikeFilePath(path)) return target.preview ? "file" : "folder";
  if (isFlowFilePath(path)) return "flow";
  const name = lastName(path);
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (PAGE_EXTENSIONS.has(ext)) return "page";
  if (isImageFile(name)) return "image";
  if (isVideoFile(name)) return "video";
  if (isAudioFile(name)) return "audio";
  if (isSpreadsheetFile(name)) return "spreadsheet";
  if (isDocumentFile(name) || TEXT_EXTENSIONS.has(ext)) return "document";
  if (JSON_EXTENSIONS.has(ext)) return "json";
  if (CODE_EXTENSIONS.has(ext)) return "code";
  if (ARCHIVE_EXTENSIONS.has(ext)) return "archive";
  return "file";
}

/** A compressed tarball's name ends in two extensions, and both say what it is. */
const TARBALL = /\.(tar\.(?:gz|bz2|xz|zst|lz|lzma))$/i;

/** What a file is, in words, from its name: "ZIP archive", "TAR.GZ archive", "BIN file", or "File" with no extension. */
export function fileKindLabel(fileName: string): string {
  const name = lastName(fileName.replace(/\\/g, "/"));
  const dot = name.lastIndexOf(".");
  const ext = (TARBALL.exec(name)?.[1] ?? (dot > 0 ? name.slice(dot + 1) : "")).toUpperCase();
  if (!ext) return "File";
  return `${ext} ${workspaceLinkKind({ path: name, preview: "standard" }) === "archive" ? "archive" : "file"}`;
}

/** The icon for each kind. A flow wears the icon the app's Flows pages use. */
export const WORKSPACE_LINK_ICONS: Record<WorkspaceLinkKind, LucideIcon> = {
  folder: Folder,
  flow: Workflow,
  page: AppWindow,
  document: FileText,
  image: FileImage,
  audio: FileAudio,
  video: FileVideo,
  spreadsheet: FileSpreadsheet,
  json: FileJson,
  code: FileCode,
  archive: FileArchive,
  file: File,
};

export function workspaceLinkIcon(target: Pick<WorkspaceOpenTarget, "path" | "preview">): LucideIcon {
  return WORKSPACE_LINK_ICONS[workspaceLinkKind(target)];
}

/**
 * The app's own page for a link, for a surface with nowhere beside it to open
 * one (no tabs, no viewer window): the workspace's Files page, at the folder
 * or with the file open.
 */
export function workspaceLinkRoute(target: WorkspaceOpenTarget): string {
  const base = `/workspaces/${encodeURIComponent(target.workspaceId)}`;
  const rawPath = target.path ?? "";
  const isFolder = rawPath.endsWith("/");
  const path = rawPath.replace(/\/+$/, "");
  if (!path) return base;
  const param = isFolder ? "path" : "file";
  return `${base}?${new URLSearchParams({ [param]: path }).toString()}`;
}
