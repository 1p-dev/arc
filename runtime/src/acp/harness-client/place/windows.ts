/**
 * What every native Windows place shares (`types.ts`): Win32 path rules, drive-letter absolute checks, and validation
 * for canon `install.computerPaths.windows` entries and private files under `%USERPROFILE%\.player-one`.
 */

import path from "node:path";
import { REMOTE_ENDPOINT_FOLDER } from "./folders.js";
import type { PlacePaths } from "./types.js";

/** A local Windows drive path (`C:\...`): never a POSIX path, drive-relative `\foo`, or UNC `\\host\share`. */
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:\\/u;

/** A command Windows hands to `cmd.exe` or PowerShell, which must never run a harness adapter or helper. */
export const WINDOWS_SHELL_SHIM = /(^|[\\/])cmd(\.exe)?$|\.(cmd|bat|ps1)$/iu;

/** Windows reserved DOS device names, rejected as any path segment under `.player-one`. */
const WINDOWS_RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

/** Allowed canon `install.computerPaths.windows` entries: only `%LOCALAPPDATA%`, `%APPDATA%`, or `%USERPROFILE%`, ending in `.exe`. */
const WINDOWS_COMPUTER_PATH = /^%(LOCALAPPDATA|APPDATA|USERPROFILE)%\\([^%<>:"|?*\r\n]+)\.exe$/iu;

const PRIVATE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

function hasLineBreakOrNul(value: string): boolean {
  return value.includes("\u0000") || value.includes("\r") || value.includes("\n");
}

/** Whether `value` is a single-line local Windows drive path (`C:\...`) with no control characters. */
export function isWindowsDrivePath(value: string): boolean {
  return WINDOWS_DRIVE_PATH.test(value) && !hasLineBreakOrNul(value);
}

/** Whether `command` is an `.exe` executable and never `cmd.exe` or a `.cmd`/`.bat`/`.ps1` shim. */
export function isWindowsSafeExe(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || trimmed !== command || hasLineBreakOrNul(trimmed)) {
    return false;
  }
  return /\.exe$/iu.test(trimmed) && !WINDOWS_SHELL_SHIM.test(trimmed);
}

/** Validates a canon `install.computerPaths.windows` entry before sending it to the computer. */
export function validateWindowsComputerPath(pattern: string): string {
  const match = hasLineBreakOrNul(pattern) ? null : WINDOWS_COMPUTER_PATH.exec(pattern);
  if (!match) {
    throw new Error(
      `Invalid Windows computer path ${JSON.stringify(pattern)}: must start with %LOCALAPPDATA%, %APPDATA% or %USERPROFILE% and end in .exe.`,
    );
  }
  const rest = `${match[2]}.exe`;
  if (rest.includes("/")) {
    throw new Error(`Invalid Windows computer path ${JSON.stringify(pattern)}: use backslashes only.`);
  }
  const segments = rest.split("\\");
  if (
    segments.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        part.endsWith(".") ||
        part.endsWith(" ") ||
        WINDOWS_RESERVED_DEVICE.test(part),
    )
  ) {
    throw new Error(`Invalid Windows computer path ${JSON.stringify(pattern)}: unsafe path segment.`);
  }
  return pattern;
}

/**
 * Validates and splits a private file path under `%USERPROFILE%\.player-one` into safe Windows segments. Accepts
 * either a relative path under `.player-one` (using `\` or `/`) or an absolute Windows path inside `<home>\.player-one\`.
 */
export function windowsPrivateRelativeSegments(filePath: string, home?: string): string[] {
  if (!filePath || hasLineBreakOrNul(filePath)) {
    throw new Error("A private file path on Windows must be one non-empty line.");
  }
  let rel = filePath;
  if (isWindowsDrivePath(rel) || rel.startsWith("/") || rel.startsWith("\\") || /^[A-Za-z]:/u.test(rel)) {
    if (!home || !isWindowsDrivePath(home)) {
      throw new Error("A private file on Windows must stay under %USERPROFILE%\\.player-one.");
    }
    const base = path.win32.join(home, ".player-one");
    const normalized = path.win32.normalize(rel);
    const prefix = base.endsWith("\\") ? base : `${base}\\`;
    if (!normalized.toLowerCase().startsWith(prefix.toLowerCase())) {
      throw new Error("A private file on Windows must stay under %USERPROFILE%\\.player-one.");
    }
    rel = normalized.slice(prefix.length);
  }
  const segments = rel.split(/[\\/]/u);
  if (
    segments.length < 1 ||
    segments.length > 8 ||
    segments.some(
      (part) =>
        !PRIVATE_SEGMENT.test(part) ||
        part === "." ||
        part === ".." ||
        part.includes("..") ||
        part.endsWith(".") ||
        part.endsWith(" ") ||
        WINDOWS_RESERVED_DEVICE.test(part),
    )
  ) {
    throw new Error(`"${filePath}" is not a valid private file path under %USERPROFILE%\\.player-one.`);
  }
  return segments;
}

export const WINDOWS_PATHS: PlacePaths = {
  sep: path.win32.sep,
  join: (...parts) => path.win32.join(...parts),
  isAbsolute: isWindowsDrivePath,
  // The folder is the answer of the helper that makes it (`remote-home.ts`): it is not known before.
  agentHome: () => undefined,
  endpointHome: (harness, root) => {
    if (root === undefined) {
      throw new Error(
        "A computer's settings homes are under its own folder of Arc's for harnesses, which was not given.",
      );
    }
    return path.win32.join(root, harness, REMOTE_ENDPOINT_FOLDER);
  },
};
