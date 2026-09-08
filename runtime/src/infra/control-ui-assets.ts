import fs from "node:fs";
import path from "node:path";

/**
 * Resolve `gateway.controlUi.root` to the directory that holds the dashboard's
 * `index.html`.
 *
 * The configured value may name that directory or the `index.html` inside it;
 * both forms are in use on real hosts. Anything else -- a path that does not
 * exist, a directory without an index, a file that is not an index -- returns
 * null so the caller can say so once at boot and serve nothing, rather than
 * serving from a root it cannot vouch for.
 *
 * There is no fallback. The dashboard ships as its own bundle (the plugin's
 * `ui-dist` on bare metal, the `ui` image elsewhere) and every host that wants
 * the gateway to serve it says where it is.
 */
export function resolveControlUiRootOverrideSync(rootOverride: string): string | null {
  const resolved = path.resolve(rootOverride);
  try {
    const stats = fs.statSync(resolved);
    if (stats.isFile()) {
      return path.basename(resolved) === "index.html" ? path.dirname(resolved) : null;
    }
    if (stats.isDirectory()) {
      const indexPath = path.join(resolved, "index.html");
      return fs.existsSync(indexPath) ? resolved : null;
    }
  } catch {
    return null;
  }
  return null;
}
