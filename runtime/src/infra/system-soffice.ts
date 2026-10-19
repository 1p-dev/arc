import fsSync from "node:fs";
import path from "node:path";

/**
 * LibreOffice for the gateway's own conversions (the PowerPoint preview, a
 * workspace file's "Download as PDF"), found at a fixed path the way
 * `system-python.ts` finds python3: never `soffice` by name, because `PATH`
 * begins with the group-writable tools tree, and a `soffice` an agent
 * principal put there would run as the gateway user.
 *
 * `PLAYER_ONE_SOFFICE_PATH` still comes first. It is the host's alone: the
 * config env block and a skill's env both refuse it
 * (`infra/runtime-location-env.ts`), so an agent cannot set it.
 */
const SYSTEM_SOFFICE_CANDIDATES = [
  // Debian and Ubuntu (the image, the bare-metal hosts): a link to the program directory's own.
  "/usr/bin/soffice",
  "/usr/lib/libreoffice/program/soffice",
  "/usr/local/bin/soffice",
  "/opt/libreoffice/program/soffice",
  // The macOS app bundle, and Homebrew's link to it.
  "/Applications/LibreOffice.app/Contents/MacOS/soffice",
  "/opt/homebrew/bin/soffice",
] as const;

/** The LibreOffice applications a conversion needs, each its own package on Debian. */
export type OfficeModule = "writer" | "calc" | "impress" | "draw";

export const OFFICE_MODULES: readonly OfficeModule[] = ["writer", "calc", "impress", "draw"];

function canExecute(binPath: string): boolean {
  try {
    fsSync.accessSync(binPath, fsSync.constants.X_OK);
    return fsSync.statSync(binPath).isFile();
  } catch {
    return false;
  }
}

/** An absolute `soffice` the gateway may run, or undefined when this host has none. */
export function resolveSystemSoffice(
  candidates: readonly string[] = SYSTEM_SOFFICE_CANDIDATES,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const override = env.PLAYER_ONE_SOFFICE_PATH?.trim();
  for (const candidate of [override, ...candidates]) {
    if (candidate && path.isAbsolute(candidate) && canExecute(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Which applications this LibreOffice has, read from the registry files each
 * one installs beside the core (`share/registry/writer.xcd` and so on;
 * `Resources/registry` in the macOS bundle). The binary alone proves nothing:
 * a host with LibreOffice Core and Impress but no Writer has `soffice`, and a
 * Word file then fails with "source file could not be loaded" and no PDF
 * (engram document-toolchain, the bare-metal Impress gotcha). A layout with
 * no registry directory at all is one we cannot read, so every module counts
 * as present and a failed conversion says so instead.
 */
export function officeModulesOf(sofficePath: string): Record<OfficeModule, boolean> {
  let programDir: string;
  try {
    programDir = path.dirname(fsSync.realpathSync(sofficePath));
  } catch {
    return { writer: false, calc: false, impress: false, draw: false };
  }
  const registry = [
    path.join(programDir, "..", "share", "registry"),
    path.join(programDir, "..", "Resources", "registry"),
  ].find((dir) => fsSync.existsSync(dir));
  const present = (module: OfficeModule) => !registry || fsSync.existsSync(path.join(registry, `${module}.xcd`));
  return { writer: present("writer"), calc: present("calc"), impress: present("impress"), draw: present("draw") };
}
