import path from "node:path";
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
  const relative = (filePath: string) => (filePath === "." ? "" : filePath.replace(/^\.\//, ""));
  const readOnly = async (): Promise<never> => {
    throw new Error("in-memory sandbox bridge is read-only");
  };
  return {
    resolvePath: ({ filePath }) => ({
      relativePath: relative(filePath),
      containerPath: path.posix.join(containerRoot, relative(filePath)),
    }),
    stat: async ({ filePath }) => {
      const bytes = files[relative(filePath)];
      return bytes ? { type: "file", size: bytes.length, mtimeMs: 0 } : null;
    },
    readFile: async ({ filePath }) => files[relative(filePath)] ?? Buffer.alloc(0),
    readFileRange: async ({ filePath, offset, length }) =>
      (files[relative(filePath)] ?? Buffer.alloc(0)).subarray(offset, offset + length),
    writeFile: readOnly,
    mkdirp: readOnly,
    remove: readOnly,
    rename: readOnly,
  };
}
