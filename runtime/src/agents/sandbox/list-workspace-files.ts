import fsPromises from "node:fs/promises";
import path from "node:path";

/**
 * Bounded, symlink-skipping recursive file listing over a host mirror directory.
 *
 * Shared by every hostPath-backed sandbox fs-bridge (Docker mirror, host test
 * bridges). Uses lstat semantics (`readdir` withFileTypes): symlinks are never
 * followed and never returned, so the walk cannot escape `rootHostPath` even if a
 * subdirectory is a symlink out. Skips `.git`/`node_modules`. Returns posix paths
 * relative to `rootHostPath`, capped at `max`. Each returned path is still meant to
 * be read via the bridge's readFile, which re-validates the sandbox boundary.
 */
export async function listRegularFilesUnderHostPath(rootHostPath: string, max: number): Promise<string[]> {
  const out: string[] = [];
  const limit = Math.max(0, Math.floor(max));
  const walk = async (absDir: string, relDir: string): Promise<void> => {
    if (out.length >= limit) {
      return;
    }
    let entries;
    try {
      entries = await fsPromises.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= limit) {
        return;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.name === ".git" || entry.name === "node_modules") {
        continue;
      }
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(absDir, entry.name), rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  await walk(rootHostPath, "");
  return out;
}
