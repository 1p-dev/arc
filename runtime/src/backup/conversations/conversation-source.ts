// Where conversation files are read from: a folder in a workspace.
//
// A workspace is agent-writable, so its files are outside the process: an
// agent's shell can rename, link, fill or replace any of them while the gateway
// reads. Every read here goes through the Space readers, which open a path one
// segment at a time from the workspace root's descriptor, refuse a link and
// anything that is not a regular file, and cap what they read. A conversation
// names its files relative to the folder that holds it, and never reaches out
// of that folder.

import type { Dirent } from "node:fs";
import { join, posix } from "node:path";
import { descriptorPath, descriptorWalkAvailable } from "../../knowledge/memory-space-descriptor-walk.js";
import { listDirectoryEntries } from "../../knowledge/memory-space-directory-listing.js";
import type { OpenedEntry } from "../../knowledge/memory-space-open-step.js";
import { openSafeExistingAsync } from "../../knowledge/memory-space-safe-open.js";
import { readSafeExistingFileAsync, withSafeExistingFileAsync } from "../../knowledge/memory-space-safe-read.js";
import { CONVERSATION_FILE_MAX_BYTES } from "./conversation-file.js";

/** The refusal codes a read carries: a link or an unsafe path, and anything else that failed. */
export const CONVERSATION_PATH_UNSAFE = "conversation_path_unsafe";
export const CONVERSATION_PATH_UNREADABLE = "conversation_path_unreadable";

/** The most conversation files one import reads. A larger export is imported a batch at a time. */
export const CONVERSATION_FILES_PER_IMPORT = 500;

export type ConversationSource = {
  /** The conversation files in the folder, by name, sorted; at most the per-import cap plus one. */
  list(): Promise<string[]>;
  /** One conversation file's text, or null when it is not there. */
  readText(name: string): Promise<string | null>;
  /** A file a conversation names, opened for `consume`; null when it is not there. */
  withFile<T>(relativePath: string, consume: (opened: OpenedEntry) => Promise<T>): Promise<T | null>;
};

/**
 * A relative path an agent gave, as POSIX segments inside its base, or null.
 *
 * Refused: empty, absolute, a drive letter, a backslash, a NUL, and any `.` or
 * `..` segment. Nothing is decoded, so `%2e%2e` is a name like any other.
 */
export function safeRelativePath(value: string): string | null {
  if (!value || value.includes("\u0000") || value.includes("\\") || /^[a-z]:/i.test(value)) {
    return null;
  }
  if (value.startsWith("/")) {
    return null;
  }
  const segments = value.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  return posix.join(...segments);
}

function isConversationFileName(entry: Dirent): boolean {
  return entry.isFile() && entry.name.toLowerCase().endsWith(".json");
}

async function listNames(path: string): Promise<string[]> {
  const names: string[] = [];
  for await (const entry of listDirectoryEntries(path, CONVERSATION_PATH_UNREADABLE)) {
    if (isConversationFileName(entry)) {
      names.push(entry.name);
      if (names.length > CONVERSATION_FILES_PER_IMPORT) {
        break;
      }
    }
  }
  return names.toSorted();
}

/**
 * The folder `folder` (relative, already through `safeRelativePath`, or "" for
 * the root) of the workspace at `workspaceRoot`.
 */
export function workspaceConversationSource(workspaceRoot: string, folder: string): ConversationSource {
  const folderPath = folder ? join(workspaceRoot, folder) : workspaceRoot;
  const inFolder = (relativePath: string): string => {
    const safe = safeRelativePath(relativePath);
    if (!safe) {
      throw new Error(CONVERSATION_PATH_UNSAFE);
    }
    return join(folderPath, safe);
  };

  return {
    async list() {
      if (!descriptorWalkAvailable()) {
        // macOS, Windows: the readers below still refuse a link per file.
        return listNames(folderPath);
      }
      // Linux: list the folder the walk opened, so a folder swapped for a link
      // out of the workspace is refused rather than listed.
      const opened = folder
        ? await openSafeExistingAsync(
            workspaceRoot,
            folderPath,
            "directory",
            CONVERSATION_PATH_UNSAFE,
            CONVERSATION_PATH_UNREADABLE,
          )
        : await openSafeExistingAsync(
            workspaceRoot,
            workspaceRoot,
            "directory",
            CONVERSATION_PATH_UNSAFE,
            CONVERSATION_PATH_UNREADABLE,
          );
      if (!opened) {
        return [];
      }
      try {
        return await listNames(descriptorPath(opened.handle.fd));
      } finally {
        await opened.handle.close();
      }
    },
    readText(name) {
      return readSafeExistingFileAsync(
        workspaceRoot,
        inFolder(name),
        CONVERSATION_PATH_UNSAFE,
        CONVERSATION_PATH_UNREADABLE,
        CONVERSATION_FILE_MAX_BYTES,
      );
    },
    withFile(relativePath, consume) {
      return withSafeExistingFileAsync(
        workspaceRoot,
        inFolder(relativePath),
        CONVERSATION_PATH_UNSAFE,
        CONVERSATION_PATH_UNREADABLE,
        consume,
      );
    },
  };
}
