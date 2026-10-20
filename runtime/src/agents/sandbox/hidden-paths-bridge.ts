import path from "node:path";
import type { SandboxFsBridge, SandboxResolvedPath } from "./fs-bridge.js";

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
 * that file is. A backend without the op keeps the lexical rule alone. What
 * remains is a race: a link swapped between this check and the bridge's own
 * read, which needs code running in the jail at that moment.
 */
export function hidePathsFromFsBridge(
  bridge: SandboxFsBridge,
  isHidden: (resolved: SandboxResolvedPath) => boolean,
): SandboxFsBridge {
  /** Where `params` leads once links are followed, when that differs from where it says. */
  const canonicalOf = async (
    params: { filePath: string; cwd?: string; signal?: AbortSignal },
    lexical: SandboxResolvedPath,
  ): Promise<SandboxResolvedPath | undefined> => {
    if (!bridge.canonicalPath) {
      return undefined;
    }
    let containerPath: string;
    try {
      containerPath = await bridge.canonicalPath(params);
    } catch {
      // Escaping the mounts is the bridge's refusal, made by the operation itself.
      return undefined;
    }
    return containerPath === lexical.containerPath ? undefined : { relativePath: containerPath, containerPath };
  };

  const hidden = async (params: { filePath: string; cwd?: string; signal?: AbortSignal }): Promise<boolean> => {
    let resolved: SandboxResolvedPath;
    try {
      resolved = bridge.resolvePath(params);
    } catch {
      return false;
    }
    if (isHidden(resolved)) {
      return true;
    }
    const canonical = await canonicalOf(params, resolved);
    return canonical !== undefined && isHidden(canonical);
  };

  const wrapped: SandboxFsBridge = {
    resolvePath: (params) => bridge.resolvePath(params),
    readFile: async (params) => {
      if (await hidden(params)) {
        throw notPresent(params.filePath, "open");
      }
      return await bridge.readFile(params);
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
      if (await hidden(params)) {
        return null;
      }
      return await bridge.stat(params);
    },
  };

  // The optional ops stay optional: `summarise_file` branches on
  // `readFileRange`, `sandbox_search` on `listFiles`, and a guard wrapped
  // around this one on `canonicalPath`, so inventing any of them would change
  // what a backend claims it can do.
  if (bridge.readFileRange) {
    wrapped.readFileRange = async (params) => {
      if (await hidden(params)) {
        throw notPresent(params.filePath, "read");
      }
      return await bridge.readFileRange!(params);
    };
  }
  if (bridge.canonicalPath) {
    wrapped.canonicalPath = async (params) => await bridge.canonicalPath!(params);
  }
  if (bridge.listFiles) {
    wrapped.listFiles = async (params) => {
      const files = await bridge.listFiles!(params);
      const dir = { filePath: params.dir ?? ".", cwd: params.cwd, signal: params.signal };
      const base = listedDirectory(bridge, dir);
      const canonicalBase = await canonicalOf(dir, base);
      return files.filter(
        (rel) => !isHidden(joinResolved(base, rel)) && !(canonicalBase && isHidden(joinResolved(canonicalBase, rel))),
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

function joinResolved(base: SandboxResolvedPath, rel: string): SandboxResolvedPath {
  return {
    relativePath: path.posix.join(base.relativePath, rel),
    containerPath: path.posix.join(base.containerPath, rel),
    ...(base.hostPath ? { hostPath: path.join(base.hostPath, rel) } : {}),
  };
}

function notPresent(filePath: string, syscall: string): NodeJS.ErrnoException {
  const error = new Error(`ENOENT: no such file or directory, ${syscall} '${filePath}'`) as NodeJS.ErrnoException;
  error.code = "ENOENT";
  error.errno = -2;
  error.syscall = syscall;
  error.path = filePath;
  return error;
}
