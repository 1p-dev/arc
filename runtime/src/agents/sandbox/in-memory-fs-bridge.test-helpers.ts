import path from "node:path";
import { relativeWithin } from "../../canon/paths.js";
import type { SandboxFsBridge } from "./fs-bridge.js";

/**
 * A read-only sandbox bridge over in-memory files, for tests of a tool that
 * reads through a sandbox: the sandbox sees the workspace at `containerRoot`.
 * Paths are relative to the workspace; writes throw.
 */
export function inMemorySandboxBridge(
  files: Record<string, Buffer>,
  containerRoot = "/jail/workspace",
): SandboxFsBridge {
  // Paths are workspace-relative, or absolute under the host root the caller passes as `cwd`.
  const relative = (filePath: string, cwd?: string) => {
    const inRoot = (cwd && path.isAbsolute(filePath) && relativeWithin(cwd, filePath, { realpath: false })) || filePath;
    return inRoot === "." ? "" : inRoot.replace(/^\.\//, "");
  };
  const readOnly = async (): Promise<never> => {
    throw new Error("in-memory sandbox bridge is read-only");
  };
  return {
    resolvePath: ({ filePath, cwd }) => ({
      relativePath: relative(filePath, cwd),
      containerPath: path.posix.join(containerRoot, relative(filePath, cwd)),
    }),
    stat: async ({ filePath, cwd }) => {
      const bytes = files[relative(filePath, cwd)];
      return bytes ? { type: "file", size: bytes.length, mtimeMs: 0 } : null;
    },
    readFile: async ({ filePath, cwd }) => files[relative(filePath, cwd)] ?? Buffer.alloc(0),
    readFileRange: async ({ filePath, cwd, offset, length }) =>
      (files[relative(filePath, cwd)] ?? Buffer.alloc(0)).subarray(offset, offset + length),
    writeFile: readOnly,
    mkdirp: readOnly,
    remove: readOnly,
    rename: readOnly,
  };
}
