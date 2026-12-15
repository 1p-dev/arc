/**
 * Resolving a path inside a Memory Space to the exact physical file or
 * directory it names, or refusing it.
 *
 * The rules, written once and driven two ways (a synchronous walk for the
 * registry and contract readers, an fs/promises walk for the Engram scan's
 * pending-work check, which must not hold the gateway's event loop):
 *
 * - the candidate must stay inside the boundary root lexically;
 * - the root itself and every segment from it down is `lstat`ed, and a
 *   symlink (or a junction) anywhere on the way refuses the path, so no link
 *   is followed out of the Space; a link above the root (a home-directory
 *   alias) is followed (`memory-space-safe-open.ts` says why);
 * - the final entry must be the expected kind;
 * - the real paths of the root and the candidate must still be contained,
 *   so a swapped root cannot carry the walk elsewhere.
 *
 * A path that does not exist resolves to `null`, including one that goes
 * between the walk and the real-path check, and one a directory on the way to
 * has been replaced by something that is not a directory (`ENOTDIR`); a
 * refusal throws the caller's unsafe code, and any other failure its
 * unreadable code.
 */

import { lstatSync, realpathSync, statSync, type Stats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export type SafePathKind = "directory" | "file";

export function isContainedPath(root: string, candidate: string): boolean {
  // path-comparison-allow: the boundary root against a path resolved onto it
  // in the same call -- the symlink/traversal half of `resolveSafeExistingPath`.
  const rel = relative(root, candidate);
  // path-comparison-allow: the boundary root against a path resolved onto it in
  // the same call -- the traversal half of `resolveSafeExistingPath`.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The path is not there: deleted or moved (`ENOENT`), or a directory on the way
 * to it is now a file (`ENOTDIR`). The pending-work walk reads a Memory Space
 * that its agent can rename under it, and either answer means nothing is
 * pending at that path, never a fault (the `*_unreadable` codes are
 * unclassified, and reach the global Engram fail-safe). A refused link and a
 * permission error are neither.
 */
export function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export type SafePathWalk = {
  lexicalRoot: string;
  lexicalCandidate: string;
  /** The names from the root down to the candidate; empty when the candidate is the root. */
  segments: string[];
  /** Each path from the root down to the candidate, to `lstat` in order; empty when the candidate is the root. */
  steps: string[];
};

/** The lexical walk from `boundaryRoot` to `candidatePath`, refused with `unsafeCode` when the candidate is not inside it. */
export function planWalk(boundaryRoot: string, candidatePath: string, unsafeCode: string): SafePathWalk {
  const lexicalRoot = resolve(boundaryRoot);
  const lexicalCandidate = resolve(candidatePath);
  if (!isContainedPath(lexicalRoot, lexicalCandidate)) {
    throw new Error(unsafeCode);
  }
  const relativePath = relative(lexicalRoot, lexicalCandidate);
  const segments = relativePath ? relativePath.split(sep).filter(Boolean) : [];
  const steps: string[] = [];
  let current = lexicalRoot;
  for (const segment of segments) {
    current = join(current, segment);
    steps.push(current);
  }
  return { lexicalRoot, lexicalCandidate, segments, steps };
}

function refuseLink(entry: Stats, unsafeCode: string): void {
  if (entry.isSymbolicLink()) {
    throw new Error(unsafeCode);
  }
}

/** A failed walk or real-path check: a missing segment is a missing path (null); a refusal stands; anything else is unreadable. */
function walkFailure(error: unknown, unsafeCode: string, unreadableCode: string): null {
  if (isMissingPathError(error)) {
    return null;
  }
  if ((error as Error).message === unsafeCode) {
    throw error;
  }
  throw new Error(unreadableCode, { cause: error });
}

function assertKind(entry: Stats | undefined, expected: SafePathKind, unsafeCode: string): void {
  if (!entry || (expected === "file" ? !entry.isFile() : !entry.isDirectory())) {
    throw new Error(unsafeCode);
  }
}

function containedPhysical(
  physicalRoot: string,
  physicalRootStat: Stats,
  physicalCandidate: string,
  unsafeCode: string,
): string {
  if (!physicalRootStat.isDirectory() || !isContainedPath(physicalRoot, physicalCandidate)) {
    throw new Error(unsafeCode);
  }
  return physicalCandidate;
}

export type AncestorWalk = {
  lexicalAnchor: string;
  /** Segments from `lexicalAnchor` down to `lexicalRoot` (non-empty). */
  segments: string[];
  /** Each path from `lexicalAnchor` down to `lexicalRoot`, to `lstat` in order. */
  steps: string[];
};

/**
 * When a Space's root sits deeper inside its workspace (for example
 * `<ws>/memories/<slug>` or `<ws>/fold/engram`), every segment between the
 * workspace root and the Space root is agent-writable and must be opened
 * without following links too. Links at or above `anchorRoot` (a home alias
 * or symlinked config home) remain followed.
 */
export function workspaceAncestorWalk(boundaryRoot: string, anchorRoot?: string | null): AncestorWalk | null {
  if (!anchorRoot) {
    return null;
  }
  const lexicalAnchor = resolve(anchorRoot);
  const lexicalRoot = resolve(boundaryRoot);
  if (lexicalAnchor === lexicalRoot || !isContainedPath(lexicalAnchor, lexicalRoot)) {
    return null;
  }
  const relativePath = relative(lexicalAnchor, lexicalRoot);
  const segments = relativePath ? relativePath.split(sep).filter(Boolean) : [];
  if (segments.length === 0) {
    return null;
  }
  const steps: string[] = [];
  let current = lexicalAnchor;
  for (const segment of segments) {
    current = join(current, segment);
    steps.push(current);
  }
  return { lexicalAnchor, segments, steps };
}

/**
 * Whether `systemRoot` itself — or any ancestor directory strictly between
 * `anchorRoot` (the Space's workspace root) and `systemRoot` — is a symlink.
 */
export function hasRootOrAncestorLink(systemRoot: string, anchorRoot?: string | null): boolean {
  const ancestors = workspaceAncestorWalk(systemRoot, anchorRoot);
  if (ancestors) {
    for (const step of ancestors.steps) {
      try {
        if (lstatSync(step).isSymbolicLink()) {
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  }
  try {
    return lstatSync(resolve(systemRoot)).isSymbolicLink();
  } catch {
    return false;
  }
}

export function resolveSafeExistingPath(
  boundaryRoot: string,
  candidatePath: string,
  expectedType: SafePathKind,
  unsafeCode: string,
  unreadableCode: string,
  anchorRoot?: string | null,
): string | null {
  const walk = planWalk(boundaryRoot, candidatePath, unsafeCode);
  const ancestors = workspaceAncestorWalk(walk.lexicalRoot, anchorRoot);
  let finalStat: Stats | undefined;
  try {
    if (ancestors) {
      for (const step of ancestors.steps) {
        finalStat = lstatSync(step);
        refuseLink(finalStat, unsafeCode);
      }
    } else {
      finalStat = lstatSync(walk.lexicalRoot);
      refuseLink(finalStat, unsafeCode);
    }
    for (const step of walk.steps) {
      finalStat = lstatSync(step);
      refuseLink(finalStat, unsafeCode);
    }
  } catch (error) {
    return walkFailure(error, unsafeCode, unreadableCode);
  }
  assertKind(finalStat, expectedType, unsafeCode);
  try {
    const physicalRoot = realpathSync(walk.lexicalRoot);
    if (ancestors) {
      const physicalAnchor = realpathSync(ancestors.lexicalAnchor);
      if (!isContainedPath(physicalAnchor, physicalRoot)) {
        throw new Error(unsafeCode);
      }
    }
    const physicalCandidate = realpathSync(walk.lexicalCandidate);
    return containedPhysical(physicalRoot, statSync(physicalRoot), physicalCandidate, unsafeCode);
  } catch (error) {
    return walkFailure(error, unsafeCode, unreadableCode);
  }
}

/** `resolveSafeExistingPath` through fs/promises: the same walk, checks and codes, without holding the event loop. */
export async function resolveSafeExistingPathAsync(
  boundaryRoot: string,
  candidatePath: string,
  expectedType: SafePathKind,
  unsafeCode: string,
  unreadableCode: string,
  anchorRoot?: string | null,
): Promise<string | null> {
  const walk = planWalk(boundaryRoot, candidatePath, unsafeCode);
  const ancestors = workspaceAncestorWalk(walk.lexicalRoot, anchorRoot);
  let finalStat: Stats | undefined;
  try {
    if (ancestors) {
      for (const step of ancestors.steps) {
        finalStat = await lstat(step);
        refuseLink(finalStat, unsafeCode);
      }
    } else {
      finalStat = await lstat(walk.lexicalRoot);
      refuseLink(finalStat, unsafeCode);
    }
    for (const step of walk.steps) {
      finalStat = await lstat(step);
      refuseLink(finalStat, unsafeCode);
    }
  } catch (error) {
    return walkFailure(error, unsafeCode, unreadableCode);
  }
  assertKind(finalStat, expectedType, unsafeCode);
  try {
    const physicalRoot = await realpath(walk.lexicalRoot);
    if (ancestors) {
      const physicalAnchor = await realpath(ancestors.lexicalAnchor);
      if (!isContainedPath(physicalAnchor, physicalRoot)) {
        throw new Error(unsafeCode);
      }
    }
    const physicalCandidate = await realpath(walk.lexicalCandidate);
    return containedPhysical(physicalRoot, await stat(physicalRoot), physicalCandidate, unsafeCode);
  } catch (error) {
    return walkFailure(error, unsafeCode, unreadableCode);
  }
}
