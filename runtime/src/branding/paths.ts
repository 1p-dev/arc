/**
 * Filesystem paths for branding assets. All path construction goes through
 * here so the traversal guard (basename) lives in exactly one place — the
 * HTTP handler derives filenames from the request URL, so this is security
 * relevant.
 */
import * as path from "path";
import { BRANDING_DIRNAME } from "./spec.js";

export function brandingDir(stateDir: string): string {
  return path.join(stateDir, BRANDING_DIRNAME);
}

/**
 * Resolve a file inside the branding dir. `basename` strips any directory
 * components, so a URL-derived name like `../../openclaw.json` collapses to
 * `openclaw.json` and can never escape the branding dir.
 */
export function brandingFile(stateDir: string, file: string): string {
  return path.join(brandingDir(stateDir), path.basename(file));
}
