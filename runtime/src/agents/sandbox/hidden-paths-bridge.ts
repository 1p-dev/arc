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
 */
export function hidePathsFromFsBridge(
  bridge: SandboxFsBridge,
  isHidden: (resolved: SandboxResolvedPath) => boolean,
): SandboxFsBridge {
  const hidden = (params: { filePath: string; cwd?: string }): boolean => {
    let resolved: SandboxResolvedPath;
    try {
      resolved = bridge.resolvePath(params);
    } catch {
      return false;
    }
    return isHidden(resolved);
  };

  const wrapped: SandboxFsBridge = {
    resolvePath: (params) => bridge.resolvePath(params),
    readFile: async (params) => {
      if (hidden(params)) {
        throw notPresent(params.filePath, "open");
      }
      return await bridge.readFile(params);
    },
    writeFile: async (params) => {
      if (hidden(params)) {
        throw notPresent(params.filePath, "open");
      }
      await bridge.writeFile(params);
    },
    mkdirp: async (params) => {
      if (hidden(params)) {
        throw notPresent(params.filePath, "mkdir");
      }
      await bridge.mkdirp(params);
    },
    remove: async (params) => {
      if (hidden(params)) {
        throw notPresent(params.filePath, "unlink");
      }
      await bridge.remove(params);
    },
    rename: async (params) => {
      if (hidden({ filePath: params.from, cwd: params.cwd })) {
        throw notPresent(params.from, "rename");
      }
      if (hidden({ filePath: params.to, cwd: params.cwd })) {
        throw notPresent(params.to, "rename");
      }
      await bridge.rename(params);
    },
    stat: async (params) => {
      if (hidden(params)) {
        return null;
      }
      return await bridge.stat(params);
    },
  };

  // Both optional ops stay optional: `summarise_file` branches on
  // `readFileRange` and `sandbox_search` on `listFiles`, so inventing either
  // would change what a backend claims it can do.
  if (bridge.readFileRange) {
    wrapped.readFileRange = async (params) => {
      if (hidden(params)) {
        throw notPresent(params.filePath, "read");
      }
      return await bridge.readFileRange!(params);
    };
  }
  if (bridge.listFiles) {
    wrapped.listFiles = async (params) => {
      const files = await bridge.listFiles!(params);
      const base = listedDirectory(bridge, params);
      return files.filter((rel) => !isHidden(joinResolved(base, rel)));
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
function listedDirectory(bridge: SandboxFsBridge, params: { dir?: string; cwd?: string }): SandboxResolvedPath {
  try {
    return bridge.resolvePath({ filePath: params.dir ?? ".", cwd: params.cwd });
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
