import path from "node:path";

/**
 * Where a log file's earlier lines go once it reaches `logging.maxFileBytes`:
 * `player-one-2026-12-21.log` becomes `player-one-2026-12-21.1.log`, and a
 * file without an extension gets `.1` appended. The writer keeps one such part
 * per file, so a file and its part together hold at most twice the cap.
 */
export function previousLogPartPath(file: string): string {
  const ext = path.extname(file);
  if (!ext) {
    return `${file}.1`;
  }
  return `${file.slice(0, -ext.length)}.1${ext}`;
}
