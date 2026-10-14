import * as nodePath from "node:path";
import { PLAYER_ONE_CLI_LAUNCHER } from "../canon/cli-launcher.js";
import { PLAYER_ONE_PACKAGE_NAME } from "../canon/package-name.js";

export type PackageResolver = (specifier: string) => string;

/** Resolve the running dist directory across Docker and native installs. */
export function resolvePlayerOneDistDir(resolvePackage: PackageResolver, mainFilename?: string): string {
  let packageEntry: string | undefined;
  try {
    packageEntry = resolvePackage(PLAYER_ONE_PACKAGE_NAME);
  } catch {
    // Fall back to the process entry point for older layouts.
  }

  const entry = packageEntry ?? mainFilename ?? `/app/${PLAYER_ONE_CLI_LAUNCHER}`;
  const pathApi = /^[A-Za-z]:[\\/]/.test(entry) || entry.includes("\\") ? nodePath.win32 : nodePath.posix;
  const entryDir = pathApi.dirname(entry);
  return pathApi.basename(entryDir) === "dist" ? entryDir : pathApi.join(entryDir, "dist");
}
