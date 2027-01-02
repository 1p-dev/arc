import path from "node:path";
import {
  SandboxPathEscapeError,
  type SandboxFsBridge,
  type SandboxListPrune,
  type SandboxResolvedPath,
} from "./fs-bridge.js";

/**
 * A sandbox fs bridge on which the paths `isHidden` names do not exist.
 *
 * The one implementation behind every "a jailed agent cannot see this" rule:
 * the agent-write-only files (`./write-only-files.ts`) and other chats'
 * uploads (`./chat-uploads.ts`). Every file a jailed agent can reach comes
 * through the bridge, and a jailed agent has no shell, so a path rule here is
 * enforceable rather than advisory.
 *
 * THE REFUSAL IS THE BORING ONE. A hidden path answers exactly as a missing one
 * does: `stat` is null, a read or a write throws ENOENT, a listing leaves it
 * out. Anything else tells the agent there is something there it may not see.
 *
 * THE DECISION IS ON THE RESOLVED PATH. `isHidden` is handed the bridge's own
 * resolution (workspace-relative, container and host spellings), never what the
 * model typed, so `./x`, `a/../x` and the absolute spellings are one path. A
 * path the bridge refuses to resolve is passed through for the bridge to refuse
 * in its own words. A listing entry is judged as the path it names: the listed
 * directory's resolution joined with the entry.
 *
 * AND ON WHERE IT REALLY LEADS. A symlink anywhere in the workspace would
 * otherwise carry a path that passes the rule to a file the rule hides: the
 * bridges follow links after this check. Once a document converter runs inside
 * the jail, a bug in it can plant one as the jail's user, so "only the owner
 * can make a link" no longer holds (A5 review, 2026-10-20). When the backend
 * offers `canonicalPath`, every operation's target is judged a second time in
 * its symlink-resolved spelling, and a listing's directory too; the entries of
 * a listing are regular files (the walk skips links and does not descend into
 * linked directories), so the resolved directory joined with an entry is where
 * that file is. A backend without the op keeps the lexical rule alone.
 *
 * AND THE READ IS OF WHAT WAS JUDGED (A4 review, round 2). A link swapped in
 * between this check and the bridge's own read, by code running in the jail at
 * that moment, would otherwise carry the read somewhere unjudged. On a backend
 * that `readsWithoutFollowing` (the SSH bridge every jailed agent uses), a read,
 * ranged read, stat or listing is handed the resolved path that was judged,
 * with `noFollow`: the bridge reads exactly that path and refuses a link
 * anywhere on it. A path an outer guard already resolved arrives with
 * `noFollow` set and is judged and passed on as given, never resolved again;
 * on a backend that cannot read without following, a `noFollow` from a caller
 * buys nothing and the path is judged in full.
 * Writes keep the check-then-use order (a jailed agent has no write tool), and
 * so do backends that cannot read without following (the local Docker bridge,
 * whose open pins the mount but follows a link inside it, and OpenShell, which
 * has no `canonicalPath`).
 *
 * NO ANSWER IS A NO (A4 review, round 2). When the backend cannot say where a
 * path leads (a remote command that failed or timed out, a directory it may
 * not search), the path is treated as hidden for that operation, and a
 * listing whose directory cannot be resolved lists nothing: the lexical check
 * alone would let the bridge follow a link the second check never saw. The one
 * exception is the bridge's own `SandboxPathEscapeError`, which the operation
 * itself repeats in its own words.
 */
export function hidePathsFromFsBridge(
  bridge: SandboxFsBridge,
  isHidden: (resolved: SandboxResolvedPath) => boolean,
  pruneForList?: (listedBase: SandboxResolvedPath) => SandboxListPrune | undefined,
): SandboxFsBridge {
  /**
   * Where `params` leads once links are followed: `"same"` when that is where
   * it says (or the backend cannot follow links for us), the resolved path when
   * it differs, `"escape"` for the bridge's own refusal, `"unknown"` when the
   * backend could not answer.
   */
  const canonicalOf = async (
    params: { filePath: string; cwd?: string; signal?: AbortSignal },
    lexical: SandboxResolvedPath,
  ): Promise<SandboxResolvedPath | "same" | "escape" | "unknown"> => {
    if (!bridge.canonicalPath) {
      return "same";
    }
    let containerPath: string;
    try {
      containerPath = await bridge.canonicalPath(params);
    } catch (error) {
      return isEscapeRefusal(error) ? "escape" : "unknown";
    }
    return containerPath === lexical.containerPath ? "same" : { relativePath: containerPath, containerPath };
  };

  /**
   * Hidden, or the container path that was judged: the resolved one when links
   * lead elsewhere, the path as named when they do not, none when the bridge
   * refused it (the operation repeats the refusal).
   */
  const judge = async (params: {
    filePath: string;
    cwd?: string;
    noFollow?: boolean;
    signal?: AbortSignal;
  }): Promise<{ hidden: true } | { hidden: false; judgedPath?: string }> => {
    let resolved: SandboxResolvedPath;
    try {
      resolved = bridge.resolvePath(params);
    } catch {
      return { hidden: false };
    }
    if (isHidden(resolved)) {
      return { hidden: true };
    }
    if (params.noFollow && bridge.readsWithoutFollowing) {
      // Resolved by an outer guard already, and this backend reads it without
      // following links: judged as given, read as given. Anywhere else the
      // flag would only skip the second check, so it is judged again.
      return { hidden: false };
    }
    const canonical = await canonicalOf(params, resolved);
    if (canonical === "unknown" || (typeof canonical === "object" && isHidden(canonical))) {
      return { hidden: true };
    }
    if (canonical === "escape") {
      return { hidden: false };
    }
    return { hidden: false, judgedPath: canonical === "same" ? resolved.containerPath : canonical.containerPath };
  };

  const hidden = async (params: { filePath: string; cwd?: string; signal?: AbortSignal }): Promise<boolean> =>
    (await judge(params)).hidden;

  /** The params to read with: the judged path, without following, where the backend can. */
  const readOf = <P extends { filePath: string; noFollow?: boolean }>(params: P, judgedPath?: string): P =>
    bridge.readsWithoutFollowing && judgedPath !== undefined
      ? { ...params, filePath: judgedPath, noFollow: true }
      : params;

  const wrapped: SandboxFsBridge = {
    ...(bridge.readsWithoutFollowing ? { readsWithoutFollowing: true } : {}),
    resolvePath: (params) => bridge.resolvePath(params),
    readFile: async (params) => {
      const judged = await judge(params);
      if (judged.hidden) {
        throw notPresent(params.filePath, "open");
      }
      return await bridge.readFile(readOf(params, judged.judgedPath));
    },
    writeFile: async (params) => {
      if (await hidden(params)) {
        throw notPresent(params.filePath, "open");
      }
      await bridge.writeFile(params);
    },
    mkdirp: async (params) => {
      if (await hidden(params)) {
        throw notPresent(params.filePath, "mkdir");
      }
      await bridge.mkdirp(params);
    },
    remove: async (params) => {
      if (await hidden(params)) {
        throw notPresent(params.filePath, "unlink");
      }
      await bridge.remove(params);
    },
    rename: async (params) => {
      if (await hidden({ filePath: params.from, cwd: params.cwd, signal: params.signal })) {
        throw notPresent(params.from, "rename");
      }
      if (await hidden({ filePath: params.to, cwd: params.cwd, signal: params.signal })) {
        throw notPresent(params.to, "rename");
      }
      await bridge.rename(params);
    },
    stat: async (params) => {
      const judged = await judge(params);
      if (judged.hidden) {
        return null;
      }
      return await bridge.stat(readOf(params, judged.judgedPath));
    },
  };

  // The optional ops stay optional: `summarise_file` branches on
  // `readFileRange`, `sandbox_search` on `listFiles`, and a guard wrapped
  // around this one on `canonicalPath`, so inventing any of them would change
  // what a backend claims it can do.
  if (bridge.readFileRange) {
    wrapped.readFileRange = async (params) => {
      const judged = await judge(params);
      if (judged.hidden) {
        throw notPresent(params.filePath, "read");
      }
      return await bridge.readFileRange!(readOf(params, judged.judgedPath));
    };
  }
  if (bridge.canonicalPath) {
    wrapped.canonicalPath = async (params) => await bridge.canonicalPath!(params);
  }
  if (bridge.listFiles) {
    wrapped.listFiles = async (params) => {
      const dir = { filePath: params.dir ?? ".", cwd: params.cwd, signal: params.signal };
      const base = listedDirectory(bridge, dir);
      if (isHidden(base)) {
        return [];
      }
      if (params.noFollow && bridge.readsWithoutFollowing) {
        // Resolved by an outer guard already: listed as given, judged as named.
        const prune = mergeListPrune(params.prune, pruneForList?.(base));
        if (prune?.skipDirs?.includes("")) {
          return [];
        }
        const files = await bridge.listFiles!(prune ? { ...params, prune } : params);
        return files.filter((rel) => !isHidden(joinResolved(base, rel)));
      }
      const canonicalBase = await canonicalOf(dir, base);
      if (canonicalBase === "unknown" || canonicalBase === "escape") {
        // The walk would run somewhere this guard cannot place: list nothing.
        return [];
      }
      if (typeof canonicalBase === "object" && isHidden(canonicalBase)) {
        return [];
      }
      const prune = mergeListPrune(
        params.prune,
        pruneForList?.(base),
        typeof canonicalBase === "object" ? pruneForList?.(canonicalBase) : undefined,
      );
      if (prune?.skipDirs?.includes("")) {
        return [];
      }
      const judgedDir = canonicalBase === "same" ? base.containerPath : canonicalBase.containerPath;
      const nextParams =
        bridge.readsWithoutFollowing && judgedDir ? { ...params, dir: judgedDir, noFollow: true } : params;
      const files = await bridge.listFiles!(prune ? { ...nextParams, prune } : nextParams);
      return files.filter(
        (rel) =>
          !isHidden(joinResolved(base, rel)) &&
          !(typeof canonicalBase === "object" && isHidden(joinResolved(canonicalBase, rel))),
      );
    };
  }

  return wrapped;
}

/**
 * The listed directory as the bridge resolves it. The bridge resolved it a
 * moment ago to list it, so a failure here is not expected; if it does fail,
 * entries are judged by their own relative spelling, which still carries every
 * segment below the listed directory.
 */
function listedDirectory(bridge: SandboxFsBridge, params: { filePath: string; cwd?: string }): SandboxResolvedPath {
  try {
    return bridge.resolvePath(params);
  } catch {
    return { relativePath: "", containerPath: "" };
  }
}

function mergeListPrune(...prunes: Array<SandboxListPrune | undefined>): SandboxListPrune | undefined {
  const skipDirs: string[] = [];
  const keepOnlyChildIn: Array<{ dir: string; keepChild?: string }> = [];
  const keepOnlyChildAt: Array<{ segments: readonly string[]; keepChild?: string }> = [];
  for (const prune of prunes) {
    if (!prune) {
      continue;
    }
    if (prune.skipDirs) {
      skipDirs.push(...prune.skipDirs);
    }
    if (prune.keepOnlyChildIn) {
      keepOnlyChildIn.push(...prune.keepOnlyChildIn);
    }
    if (prune.keepOnlyChildAt) {
      keepOnlyChildAt.push(...prune.keepOnlyChildAt);
    }
  }
  if (skipDirs.length === 0 && keepOnlyChildIn.length === 0 && keepOnlyChildAt.length === 0) {
    return undefined;
  }
  return {
    ...(skipDirs.length > 0 ? { skipDirs } : {}),
    ...(keepOnlyChildIn.length > 0 ? { keepOnlyChildIn } : {}),
    ...(keepOnlyChildAt.length > 0 ? { keepOnlyChildAt } : {}),
  };
}

function joinResolved(base: SandboxResolvedPath, rel: string): SandboxResolvedPath {
  return {
    relativePath: path.posix.join(base.relativePath, rel),
    containerPath: path.posix.join(base.containerPath, rel),
    ...(base.hostPath ? { hostPath: path.join(base.hostPath, rel) } : {}),
  };
}

/** The bridge's own "this path leaves the mounts", which the operation repeats. */
function isEscapeRefusal(error: unknown): boolean {
  return (
    error instanceof SandboxPathEscapeError ||
    (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "sandbox_path_escape")
  );
}

function notPresent(filePath: string, syscall: string): NodeJS.ErrnoException {
  const error = new Error(`ENOENT: no such file or directory, ${syscall} '${filePath}'`) as NodeJS.ErrnoException;
  error.code = "ENOENT";
  error.errno = -2;
  error.syscall = syscall;
  error.path = filePath;
  return error;
}
