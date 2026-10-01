// A finished whole set as one file: an uncompressed ustar archive of every
// part, the manifest and the plain-language note, assembled as it is sent
// (serve-file's composite serve), never written out. The parts are already
// compressed or encrypted, so the archive adds only its headers. Each file's
// offset follows from the names and sizes alone, so the same range is the
// same bytes every time and a broken download resumes by `Range`.

import { Header } from "tar";
import type { ServedSegment } from "../agents/tools/serve-file.js";

/** One file of the set, in the order it goes into the archive. */
export interface BundleFile {
  /** Its name in the archive: a plain file name, no folder. */
  name: string;
  /** Where it is on disk. */
  path: string;
  /** Its size when the set completed; the serve refuses once it differs. */
  size: number;
}

const BLOCK = 512;

/** The archive as pieces: per file a header, its bytes and padding to a block, then two empty blocks. */
export function tarSegments(files: readonly BundleFile[], mtime: Date): { segments: ServedSegment[]; size: number } {
  const segments: ServedSegment[] = [];
  let size = 0;
  for (const file of files) {
    if (!/^[^/\\]+$/.test(file.name) || file.name === "." || file.name === "..") {
      throw new Error(`backup: ${file.name} is not a plain file name`);
    }
    const header = Buffer.alloc(BLOCK);
    const encoded = new Header({
      path: file.name,
      mode: 0o644,
      uid: 0,
      gid: 0,
      size: file.size,
      mtime,
      type: "File",
      uname: "",
      gname: "",
    });
    encoded.encode(header, 0);
    if (encoded.needPax) {
      throw new Error(`backup: ${file.name} does not fit a plain tar header`);
    }
    segments.push({ kind: "bytes", data: header }, { kind: "file", path: file.path, size: file.size });
    const pad = (BLOCK - (file.size % BLOCK)) % BLOCK;
    if (pad > 0) {
      segments.push({ kind: "bytes", data: Buffer.alloc(pad) });
    }
    size += BLOCK + file.size + pad;
  }
  segments.push({ kind: "bytes", data: Buffer.alloc(2 * BLOCK) });
  return { segments, size: size + 2 * BLOCK };
}
