/** "512 B" / "3.4 KB" / "38.2 MB" / "1.20 GB" -- shared byte formatting. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** How many bytes `text` takes as UTF-8, the way the runtime measures a text limit. */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}
