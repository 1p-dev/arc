/**
 * Minimal ZIP writer in pure Node.js (no external deps).
 *
 * Used to stream a workspace directory into a single zip buffer for the
 * `job.workspace.download` runtime method. Only supports the subset of the
 * ZIP format actually needed: local file headers + central directory +
 * EOCD, with raw deflate compression (or stored if deflate doesn't help).
 */

import * as fs from "fs/promises";
import * as nodePath from "path";
import * as zlib from "zlib";
import { readUnsharedFile } from "./pinned-fs.js";

function writeUint32LE(buf: Buffer, offset: number, value: number): void {
  buf.writeUInt32LE(value >>> 0, offset);
}

function writeUint16LE(buf: Buffer, offset: number, value: number): void {
  buf.writeUInt16LE(value & 0xffff, offset);
}

/** Compute a simple CRC-32 */
function crc32(data: Buffer): number {
  const table = crc32.table;
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = (crc >>> 8) ^ table[(crc ^ data[i]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}
crc32.table = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c;
  }
  return t;
})();

/** DOS date encoding used by ZIP */
function dosDateTime(date: Date): { date: number; time: number } {
  const d = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const t = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  return { date: d, time: t };
}

interface ZipEntry {
  name: string; // relative posix path inside zip
  data: Buffer; // compressed data (deflate raw)
  uncompressed: number; // original size
  crc: number;
  localOffset: number;
  mtime: Date;
}

async function collectFiles(
  dir: string,
  base: string,
  entries: Array<{ absPath: string; relPath: string; mtime: Date }>,
): Promise<void> {
  const items = await fs.readdir(dir, { withFileTypes: true });
  for (const item of items) {
    const absPath = nodePath.join(dir, item.name);
    const relPath = base ? `${base}/${item.name}` : item.name;
    if (item.isDirectory()) {
      await collectFiles(absPath, relPath, entries);
    } else if (item.isFile()) {
      const stat = await fs.stat(absPath);
      // A file another name shares may be a file outside the workspace, read
      // through a name inside it: like a link, it is left out of the archive.
      if (stat.nlink > 1) {
        continue;
      }
      entries.push({ absPath, relPath, mtime: stat.mtime });
    }
  }
}

export type DirZipSummary = {
  fileCount: number;
  dirCount: number;
  totalBytes: number;
  /** Largest files first -- what actually makes a download huge. */
  sample: Array<{ path: string; size: number }>;
  /** True when the walk stopped at the cap; counts are then lower bounds. */
  truncated: boolean;
};

const SUMMARY_MAX_FILES = 20_000;
const SUMMARY_SAMPLE_SIZE = 10;

/**
 * Summarise what buildZipFromDir would package (same walk: every regular file,
 * dotfiles included) without reading file contents. Used for the pre-download
 * confirmation. Walks at most SUMMARY_MAX_FILES files.
 */
export async function summarizeDirForZip(dirPath: string): Promise<DirZipSummary> {
  const files: Array<{ path: string; size: number }> = [];
  let dirCount = 0;
  let totalBytes = 0;
  let truncated = false;

  const walk = async (dir: string, base: string): Promise<void> => {
    if (truncated) {
      return;
    }
    const items = await fs.readdir(dir, { withFileTypes: true });
    for (const item of items) {
      if (truncated) {
        return;
      }
      const absPath = nodePath.join(dir, item.name);
      const relPath = base ? `${base}/${item.name}` : item.name;
      if (item.isDirectory()) {
        dirCount += 1;
        await walk(absPath, relPath);
      } else if (item.isFile()) {
        if (files.length >= SUMMARY_MAX_FILES) {
          truncated = true;
          return;
        }
        try {
          const stat = await fs.stat(absPath);
          if (stat.nlink > 1) {
            continue;
          }
          files.push({ path: relPath, size: stat.size });
          totalBytes += stat.size;
        } catch {
          // unreadable entry -- the zip would fail on it later; skip in summary
        }
      }
    }
  };

  await walk(dirPath, "");
  files.sort((a, b) => b.size - a.size);
  return {
    fileCount: files.length,
    dirCount,
    totalBytes,
    sample: files.slice(0, SUMMARY_SAMPLE_SIZE),
    truncated,
  };
}

export async function buildZipFromDir(dirPath: string, root: string): Promise<Buffer> {
  const rootReal = await fs.realpath(root);
  const fileList: Array<{ absPath: string; relPath: string; mtime: Date }> = [];
  await collectFiles(dirPath, "", fileList);

  const MAX_ZIP_SIZE = 500 * 1024 * 1024; // 500 MB guard
  const parts: Buffer[] = [];
  const central: ZipEntry[] = [];
  let offset = 0;

  for (const { absPath, relPath, mtime } of fileList) {
    // Opened without following a link and re-checked for a shared inode, so a
    // name swapped after the walk is left out rather than read.
    const raw = await readUnsharedFile(rootReal, absPath);
    if (!raw) {
      continue;
    }
    if (offset + raw.length > MAX_ZIP_SIZE) {
      throw new Error("workspace_zip_too_large");
    }

    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    // Use stored if compression doesn't help
    const useDeflate = compressed.length < raw.length;
    const data = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;

    const crc = crc32(raw);
    const nameBytes = Buffer.from(relPath, "utf-8");
    const { date: dosDate, time: dosTime } = dosDateTime(mtime);

    // Local file header (30 bytes + name)
    const localHeader = Buffer.allocUnsafe(30 + nameBytes.length);
    writeUint32LE(localHeader, 0, 0x04034b50); // signature
    writeUint16LE(localHeader, 4, 20); // version needed
    writeUint16LE(localHeader, 6, 0x0800); // flags: UTF-8
    writeUint16LE(localHeader, 8, method);
    writeUint16LE(localHeader, 10, dosTime);
    writeUint16LE(localHeader, 12, dosDate);
    writeUint32LE(localHeader, 14, crc);
    writeUint32LE(localHeader, 18, data.length);
    writeUint32LE(localHeader, 22, raw.length);
    writeUint16LE(localHeader, 26, nameBytes.length);
    writeUint16LE(localHeader, 28, 0); // extra field length
    nameBytes.copy(localHeader, 30);

    central.push({ name: relPath, data, uncompressed: raw.length, crc, localOffset: offset, mtime });
    parts.push(localHeader, data);
    offset += localHeader.length + data.length;
  }

  // Central directory
  const centralStart = offset;
  for (const entry of central) {
    const nameBytes = Buffer.from(entry.name, "utf-8");
    const { date: dosDate, time: dosTime } = dosDateTime(entry.mtime);
    const method = entry.data.length < entry.uncompressed ? 8 : 0;
    const cdHeader = Buffer.allocUnsafe(46 + nameBytes.length);
    writeUint32LE(cdHeader, 0, 0x02014b50); // CD signature
    writeUint16LE(cdHeader, 4, 20); // version made by
    writeUint16LE(cdHeader, 6, 20); // version needed
    writeUint16LE(cdHeader, 8, 0x0800); // flags: UTF-8
    writeUint16LE(cdHeader, 10, method);
    writeUint16LE(cdHeader, 12, dosTime);
    writeUint16LE(cdHeader, 14, dosDate);
    writeUint32LE(cdHeader, 16, entry.crc);
    writeUint32LE(cdHeader, 20, entry.data.length);
    writeUint32LE(cdHeader, 24, entry.uncompressed);
    writeUint16LE(cdHeader, 28, nameBytes.length);
    writeUint16LE(cdHeader, 30, 0); // extra
    writeUint16LE(cdHeader, 32, 0); // comment
    writeUint16LE(cdHeader, 34, 0); // disk start
    writeUint16LE(cdHeader, 36, 0); // internal attr
    writeUint32LE(cdHeader, 38, 0); // external attr
    writeUint32LE(cdHeader, 42, entry.localOffset);
    nameBytes.copy(cdHeader, 46);
    parts.push(cdHeader);
    offset += cdHeader.length;
  }

  // End of central directory record
  const eocd = Buffer.allocUnsafe(22);
  writeUint32LE(eocd, 0, 0x06054b50);
  writeUint16LE(eocd, 4, 0);
  writeUint16LE(eocd, 6, 0);
  writeUint16LE(eocd, 8, central.length);
  writeUint16LE(eocd, 10, central.length);
  writeUint32LE(eocd, 12, offset - centralStart);
  writeUint32LE(eocd, 16, centralStart);
  writeUint16LE(eocd, 20, 0);
  parts.push(eocd);

  return Buffer.concat(parts);
}
