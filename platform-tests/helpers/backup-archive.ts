// Extract an import's staged archive for a test to inspect its layout.
//
// The import itself never does this: a restore reads the parts in place and
// extracts only what one entity needs, just before its applier runs
// (`runtime/src/backup/import-run.ts`). A test that asserts what the packers
// wrote reads the whole archive, which is what this gives it.

import { StagedArchive } from "../../runtime/src/backup/import-archive.js";
import { listStagedPartPaths } from "../../runtime/src/backup/import-staging.js";

/** Write every entry of the import's staged parts beneath `dest`. */
export async function extractStagedArchive(importId: string, dest: string): Promise<void> {
  const archive = await StagedArchive.open(importId, listStagedPartPaths(importId), null);
  try {
    await archive.extractPrefix("", dest);
  } finally {
    archive.close();
  }
}
