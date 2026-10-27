/**
 * fflate for the 3D viewer, with a budget on what it unpacks. three's loaders import a copy of fflate they bundle
 * (`three/examples/jsm/libs/fflate.module.js`, 0.8.2, whose ZIP64 reader loops forever on a crafted archive, advisory
 * GHSA-px8p-9vwx-vf98); the build points them here instead (o3dv-libs-plugin.ts), so they run on the npm release this
 * re-exports (0.8.3, pinned in ui/package.json) under these limits. Every model file is treated as hostile: the agent
 * or another installation's share can put one in a workspace, and a file tab that hangs the page hangs it again on
 * every reload.
 *
 * - `unzipSync` (3MF, compressed AMF) first reads what the archive declares, stopping at the first entry past the
 *   budget. fflate sizes each entry's buffer by its declared size and never grows it, so the declared sizes bound
 *   what is allocated.
 * - `unzlibSync` (FBX's compressed arrays, which declare nothing) inflates in chunks and stops once one parse has
 *   unpacked more than the budget: three's FBXLoader parses a file in one synchronous run, so the budget is spent
 *   across that run and refilled after it.
 */
import { Unzlib, unzipSync as unzipWhole, type UnzipOptions, type Unzipped } from "fflate";

export * from "fflate";

/** The most a model may unpack to, in all and per parse. */
export const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;
/** The most entries a zip-based model may hold. */
export const MAX_ZIP_ENTRIES = 10_000;

export class DecompressionBudgetError extends Error {}

export type ZipBudgetFault = "unpacks-too-large" | "unreadable-archive";

/** A zip's own account of what it unpacks to, read without inflating anything and stopped as soon as it is too much. */
export function checkZipBudget(bytes: Uint8Array): ZipBudgetFault | null {
  let total = 0;
  let entries = 0;
  try {
    unzipWhole(bytes, {
      filter: (entry) => {
        entries += 1;
        total += entry.originalSize;
        if (entries > MAX_ZIP_ENTRIES || total > MAX_UNPACKED_BYTES) throw new DecompressionBudgetError("zip over budget");
        return false;
      },
    });
  } catch (error) {
    return error instanceof DecompressionBudgetError ? "unpacks-too-large" : "unreadable-archive";
  }
  return null;
}

export function unzipSync(data: Uint8Array, opts?: UnzipOptions): Unzipped {
  const fault = checkZipBudget(data);
  if (fault === "unpacks-too-large") throw new DecompressionBudgetError("The model unpacks to more than the preview can hold.");
  return unzipWhole(data, opts);
}

/** zlib data inflated in chunks, refused as soon as it passes `limit` bytes. */
export function inflateWithin(data: Uint8Array, limit: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  let length = 0;
  const inflater = new Unzlib((chunk) => {
    length += chunk.length;
    if (length > limit) throw new DecompressionBudgetError("The model unpacks to more than the preview can hold.");
    chunks.push(chunk);
  });
  inflater.push(data, true);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** What the current synchronous parse has unpacked; refilled once it ends. */
let spent = 0;

export function unzlibSync(data: Uint8Array): Uint8Array {
  if (spent === 0) queueMicrotask(() => (spent = 0));
  const out = inflateWithin(data, MAX_UNPACKED_BYTES - spent);
  spent += out.length;
  return out;
}
