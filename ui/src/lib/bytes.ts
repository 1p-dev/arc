/** "512 B" / "3.4 KB" / "38.2 MB" / "1.20 GB" -- shared byte formatting. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * "512 B" / "3.4 kB" / "38.2 MB" / "4.51 GB" / "1.20 TB" in decimal units
 * (1 GB is 1,000,000,000 bytes), the way disks, downloads and file managers
 * size things. Every size on the backup pages is written with it.
 */
export function formatDecimalBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1e3) return `${Math.round(bytes)} B`;
  if (bytes < 1e6) return `${(bytes / 1e3).toFixed(1)} kB`;
  if (bytes < 1e9) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes < 1e12) return `${(bytes / 1e9).toFixed(2)} GB`;
  return `${(bytes / 1e12).toFixed(2)} TB`;
}

/** How many bytes `text` takes as UTF-8, the way the runtime measures a text limit. */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}
