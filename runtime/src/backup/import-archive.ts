// Split out of import.ts (chunk 21). Bodies verbatim by line range.
//
// Reading the staged zip: the path-containment guard every staged read goes
// through, the master manifest, a whole-archive extract, and a single entry
// into memory. `safeStagingPath` lives here rather than with the validators
// because it is what makes a read of an untrusted archive safe, and the two
// extractors below are its only production callers.

import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import yauzl from "yauzl";
import { isMasterManifest, type MasterManifest } from "./manifest.js";

/** Resolve a manifest-supplied relative path and confirm it stays in `root`.
 *  Exported for tests (the zip-slip / path-containment guard). */
export function safeStagingPath(root: string, relPath: string): string {
  const resolvedRoot = resolve(root);
  const abs = resolve(resolvedRoot, relPath);
  if (abs !== resolvedRoot && !abs.startsWith(resolvedRoot + sep)) {
    throw new Error(`archive entry escapes staging dir: ${relPath}`);
  }
  return abs;
}

// ---------------------------------------------------------------------------
// Zip extraction helpers (yauzl-based)
// ---------------------------------------------------------------------------

export function readMasterManifest(stagingDir: string): MasterManifest | null {
  // Prefer sidecar file.
  const sidecars = readdirSync(stagingDir).filter((f) => f.endsWith(".master-manifest.json"));
  if (sidecars.length > 0) {
    const raw = readFileSync(join(stagingDir, sidecars[0]), "utf-8");
    return JSON.parse(raw) as MasterManifest;
  }
  // Fall back to extracted manifest.json in the staging root (extracted
  // from part 1).
  const candidate = join(stagingDir, "manifest.json");
  if (existsSync(candidate)) {
    const raw = readFileSync(candidate, "utf-8");
    const parsed = JSON.parse(raw) as MasterManifest;
    if (isMasterManifest(parsed)) {
      return parsed;
    }
  }
  return null;
}

export async function extractAllToDir(zipPath: string, destDir: string): Promise<void> {
  await new Promise<void>((resolveP, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        return reject(err);
      }
      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        // Zip-slip guard: reject any entry that would resolve outside destDir
        // (../ traversal, absolute paths, drive letters). Fail the whole import.
        let outPath: string;
        try {
          outPath = safeStagingPath(destDir, entry.fileName);
        } catch (guardErr) {
          zipfile.close();
          reject(guardErr);
          return;
        }
        if (entry.fileName.endsWith("/")) {
          mkdirSync(outPath, { recursive: true });
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (openErr, stream) => {
          if (openErr || !stream) {
            return reject(openErr);
          }
          mkdirSync(join(outPath, ".."), { recursive: true });
          const ws = createWriteStream(outPath);
          // Both ends: `pipe` forwards no error, and a corrupt entry's read stream with
          // no listener would be an uncaught exception rather than a failed import. A
          // failed entry ends the extraction; the next entry is read only after a clean one.
          let failed = false;
          const fail = (entryErr: Error): void => {
            if (failed) {
              return;
            }
            failed = true;
            ws.destroy();
            zipfile.close();
            reject(entryErr);
          };
          stream.on("error", fail);
          ws.on("error", fail);
          stream.pipe(ws);
          ws.on("close", () => {
            if (!failed) {
              zipfile.readEntry();
            }
          });
        });
      });
      zipfile.on("end", () => resolveP());
      zipfile.on("error", reject);
    });
  });
}

export async function extractEntryToBuffer(zipPath: string, entryName: string): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        return reject(err);
      }
      let found: Buffer | null = null;
      zipfile.readEntry();
      zipfile.on("entry", (entry) => {
        if (entry.fileName !== entryName) {
          zipfile.readEntry();
          return;
        }
        zipfile.openReadStream(entry, (openErr, stream) => {
          if (openErr || !stream) {
            return reject(openErr);
          }
          const chunks: Buffer[] = [];
          stream.on("data", (c: Buffer) => chunks.push(c));
          stream.on("end", () => {
            found = Buffer.concat(chunks);
            zipfile.close();
          });
          stream.on("error", reject);
        });
      });
      zipfile.on("close", () => resolve(found));
      zipfile.on("error", reject);
    });
  });
}
