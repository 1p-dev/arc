import * as nodePath from "node:path";
import { PLAYER_ONE_CLI_LAUNCHER } from "../canon/cli-launcher.js";

export type PackageResolver = (specifier: string) => string;

/**
 * The package name, and the one it answered to before the rename. `easy` is
 * canonical since R1 step 4; `openclaw` resolves to the same package for one
 * release, and an image built before the rename only has the old name. Asking
 * for the new name first is what makes the old one a fallback rather than the
 * authority.
 */
const PACKAGE_NAMES = ["easy", "openclaw"] as const;

/** Resolve the running dist directory across Docker and native installs. */
export function resolvePlayerOneDistDir(resolvePackage: PackageResolver, mainFilename?: string): string {
  let packageEntry: string | undefined;
  for (const name of PACKAGE_NAMES) {
    try {
      packageEntry = resolvePackage(name);
      break;
    } catch {
      // Try the next name, then the process entry point for older layouts.
    }
  }

  const entry = packageEntry ?? mainFilename ?? `/app/${PLAYER_ONE_CLI_LAUNCHER}`;
  const pathApi = /^[A-Za-z]:[\\/]/.test(entry) || entry.includes("\\") ? nodePath.win32 : nodePath.posix;
  const entryDir = pathApi.dirname(entry);
  return pathApi.basename(entryDir) === "dist" ? entryDir : pathApi.join(entryDir, "dist");
}
