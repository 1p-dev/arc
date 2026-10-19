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

export function resolveSafeExistingPath(
  boundaryRoot: string,
  candidatePath: string,
  expectedType: SafePathKind,
  unsafeCode: string,
  unreadableCode: string,
): string | null {
  const walk = planWalk(boundaryRoot, candidatePath, unsafeCode);
  let finalStat: Stats | undefined;
  try {
    finalStat = lstatSync(walk.lexicalRoot);
    refuseLink(finalStat, unsafeCode);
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
): Promise<string | null> {
  const walk = planWalk(boundaryRoot, candidatePath, unsafeCode);
  let finalStat: Stats | undefined;
  try {
    finalStat = await lstat(walk.lexicalRoot);
    refuseLink(finalStat, unsafeCode);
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
    const physicalCandidate = await realpath(walk.lexicalCandidate);
    return containedPhysical(physicalRoot, await stat(physicalRoot), physicalCandidate, unsafeCode);
  } catch (error) {
    return walkFailure(error, unsafeCode, unreadableCode);
  }
}
