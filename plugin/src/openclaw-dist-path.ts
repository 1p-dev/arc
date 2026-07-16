import * as nodePath from "node:path";

export type PackageResolver = (specifier: string) => string;

/** Resolve the running OpenClaw dist directory across Docker and native installs. */
export function resolveOpenClawDistDir(
  resolvePackage: PackageResolver,
  mainFilename?: string,
): string {
  let packageEntry: string | undefined;
  try {
    packageEntry = resolvePackage("openclaw");
  } catch {
    // Fall back to the process entry point for older install layouts.
  }

  const entry = packageEntry ?? mainFilename ?? "/app/openclaw.mjs";
  const pathApi =
    /^[A-Za-z]:[\\/]/.test(entry) || entry.includes("\\") ? nodePath.win32 : nodePath.posix;
  const entryDir = pathApi.dirname(entry);
  return pathApi.basename(entryDir) === "dist" ? entryDir : pathApi.join(entryDir, "dist");
}
