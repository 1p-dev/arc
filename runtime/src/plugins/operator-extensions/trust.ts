/**
 * The trust rule for operator extensions, stricter than the one tenant
 * plugins pass (plugins/discovery.ts): the operator folder, every package and
 * every file in it must be owned by the trusted uid (root on a real install)
 * and writable by nobody else. The gateway and the agents run as another
 * user, so nothing they can write is ever taken for the operator's.
 *
 * A package may hold only directories and regular files. A symlink of any
 * kind, a hard-linked file, a device, a socket or a pipe refuses the whole
 * package rather than being skipped, so the package that loads is exactly
 * the package that was shipped.
 */

import fs from "node:fs";
import path from "node:path";

/** Deep enough for skills/<name>/references/<file>; anything deeper is not a package. */
const MAX_DEPTH = 6;
/** A package is a manifest, a prompt and some skills, not a tree to crawl. */
const MAX_ENTRIES = 2000;

export type TrustVerdict = { ok: true; files: string[] } | { ok: false; reason: string };

/** Owner and mode check for one entry. Null when it passes. */
export function ownershipProblem(stat: fs.Stats, trustedUid: number): string | null {
  if (stat.uid !== trustedUid) {
    return `owned by uid ${stat.uid}, not ${trustedUid}`;
  }
  if ((stat.mode & 0o022) !== 0) {
    return "writable by group or others";
  }
  return null;
}

/** The operator folder itself: followed if it is a link, then held to the same rule. */
export function checkOperatorFolder(dir: string, trustedUid: number): TrustVerdict {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dir);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (!stat.isDirectory()) {
    return { ok: false, reason: "not a directory" };
  }
  const problem = ownershipProblem(stat, trustedUid);
  return problem ? { ok: false, reason: problem } : { ok: true, files: [] };
}

/** Walk one package. On success, the relative paths of its regular files. */
export function checkPackageTree(root: string, trustedUid: number): TrustVerdict {
  const files: string[] = [];
  let seen = 0;
  const walk = (dir: string, depth: number): string | null => {
    const dirStat = fs.lstatSync(dir);
    if (!dirStat.isDirectory()) {
      return `${path.relative(root, dir) || "."} is not a plain directory`;
    }
    const dirProblem = ownershipProblem(dirStat, trustedUid);
    if (dirProblem) {
      return `${path.relative(root, dir) || "."} is ${dirProblem}`;
    }
    for (const name of fs.readdirSync(dir).toSorted()) {
      seen += 1;
      if (seen > MAX_ENTRIES) {
        return `more than ${MAX_ENTRIES} entries`;
      }
      const full = path.join(dir, name);
      const rel = path.relative(root, full);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        return `${rel} is a symlink`;
      }
      if (stat.isDirectory()) {
        if (depth >= MAX_DEPTH) {
          return `${rel} is nested deeper than ${MAX_DEPTH} levels`;
        }
        const nested = walk(full, depth + 1);
        if (nested) {
          return nested;
        }
        continue;
      }
      if (!stat.isFile()) {
        return `${rel} is not a regular file`;
      }
      if (stat.nlink > 1) {
        return `${rel} is hard-linked`;
      }
      const problem = ownershipProblem(stat, trustedUid);
      if (problem) {
        return `${rel} is ${problem}`;
      }
      files.push(rel);
    }
    return null;
  };
  try {
    const problem = walk(root, 0);
    return problem ? { ok: false, reason: problem } : { ok: true, files };
  } catch (err) {
    return { ok: false, reason: `unreadable: ${(err as NodeJS.ErrnoException).code ?? "error"}` };
  }
}
