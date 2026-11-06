import fs from "node:fs/promises";
import path from "node:path";
import { isWithin, relativeWithin } from "../canon/paths.js";
import { assertNoWindowsNetworkPath } from "../infra/local-file-access.js";
import { getDefaultMediaLocalRoots } from "./local-roots.js";

export type LocalMediaAccessErrorCode =
  | "path-not-allowed"
  | "invalid-root"
  | "invalid-file-url"
  | "network-path-not-allowed"
  | "unsafe-bypass"
  | "not-found"
  | "invalid-path"
  | "not-file";

export class LocalMediaAccessError extends Error {
  code: LocalMediaAccessErrorCode;

  constructor(code: LocalMediaAccessErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.name = "LocalMediaAccessError";
  }
}

export function getDefaultLocalRoots(): readonly string[] {
  return getDefaultMediaLocalRoots();
}

/**
 * The canonical spelling of a path, whether or not its leaf exists.
 *
 * Every comparison in this module is between two of these, and a mixed pair --
 * one realpath, one lexical -- is a rule that silently does not apply. A missing
 * leaf therefore still gets the canonical spelling of the directory that holds
 * it, rather than dropping the whole path back to lexical.
 */
async function realpathOrResolve(target: string): Promise<string> {
  const resolved = path.resolve(target);
  try {
    return await fs.realpath(resolved);
  } catch {
    // Leaf absent (or unreadable): canonicalise the part that does exist.
  }
  try {
    return path.join(await fs.realpath(path.dirname(resolved)), path.basename(resolved));
  } catch {
    return resolved;
  }
}

/**
 * True when a component of `target` is a symbolic link that does not resolve.
 *
 * Such a path falls back above to its own spelling inside the root, so it was
 * answered "not found" while a link to an outside file that does exist was
 * answered "not under an allowed directory": an agent could learn whether any
 * path on the host exists by linking to it (#92 review, second round). Where a
 * link leads cannot be seen when it leads nowhere, so it is refused as outside.
 */
async function leadsThroughBrokenLink(target: string): Promise<boolean> {
  try {
    await fs.realpath(target);
    return false;
  } catch {
    // Something on the way is missing or broken: find out which.
  }
  const { root } = path.parse(target);
  let current = root;
  for (const part of target.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let isLink: boolean;
    try {
      isLink = (await fs.lstat(current)).isSymbolicLink();
    } catch {
      // A plain missing component: nothing past it exists, inside or out.
      return false;
    }
    if (isLink) {
      try {
        await fs.realpath(current);
      } catch {
        return true;
      }
    }
  }
  return false;
}

export async function assertLocalMediaAllowed(
  mediaPath: string,
  localRoots: readonly string[] | "any" | undefined,
): Promise<void> {
  if (localRoots === "any") {
    return;
  }
  try {
    assertNoWindowsNetworkPath(mediaPath, "Local media path");
  } catch (err) {
    throw new LocalMediaAccessError("network-path-not-allowed", (err as Error).message, {
      cause: err,
    });
  }
  const roots = localRoots ?? getDefaultLocalRoots();
  const resolved = await realpathOrResolve(mediaPath);
  if (await leadsThroughBrokenLink(path.resolve(mediaPath))) {
    throw new LocalMediaAccessError(
      "path-not-allowed",
      `Local media path is not under an allowed directory: ${mediaPath}`,
    );
  }

  if (localRoots === undefined) {
    const workspaceRoot = roots.find((root) => path.basename(root) === "workspace");
    if (workspaceRoot) {
      // Both sides canonical, or the comparison is meaningless. `resolved` is a
      // realpath; the workspace root arrives from the path resolver, so on any
      // install whose state directory is reached through a symlink the two are
      // spelled differently, `path.relative` answers `../..`-something, and this
      // rule -- the one that refuses a sibling per-agent `workspace-<agent>` tree
      // -- is silently never applied. Identical behaviour where nothing is
      // symlinked: realpath is a no-op there. `relativeWithin` compares by
      // realpath too, so the hand-rolled pairing is not the only defence.
      const stateDir = await realpathOrResolve(path.dirname(workspaceRoot));
      const rel = relativeWithin(stateDir, resolved);
      if (rel) {
        const firstSegment = rel.split(path.sep)[0] ?? "";
        if (firstSegment.startsWith("workspace-")) {
          throw new LocalMediaAccessError(
            "path-not-allowed",
            `Local media path is not under an allowed directory: ${mediaPath}`,
          );
        }
      }
    }
  }

  for (const root of roots) {
    const resolvedRoot = await realpathOrResolve(root);
    if (resolvedRoot === path.parse(resolvedRoot).root) {
      throw new LocalMediaAccessError(
        "invalid-root",
        `Invalid localRoots entry (refuses filesystem root): ${root}. Pass a narrower directory.`,
      );
    }
    // The allowed roots are CONFIGURED `localRoots` entries plus the
    // resolver-derived defaults; `resolved` is a realpath of the media path.
    if (isWithin(resolvedRoot, resolved)) {
      return;
    }
  }

  throw new LocalMediaAccessError(
    "path-not-allowed",
    `Local media path is not under an allowed directory: ${mediaPath}`,
  );
}
