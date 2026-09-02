// Backup import: the entry point.
//
// An import is staged as uploaded zip parts, previewed into a diff, planned
// into an immutable plan, and applied. The pieces live in siblings, split out
// of this file by responsibility (chunk 21) with their bodies unchanged:
//
//   import-types.ts          what a preview reports and an apply is told
//   import-staging.ts        where an upload lands, and counting parts in
//   import-run.ts            preview and apply
//   import-plan.ts           the immutable plan
//   import-validate.ts       archive integrity and the path-escape guard
//   import-legacy-shapes.ts  the v4/v5/v6 archive readers, import-only
//   import-archive.ts        reading the staged zip
//
// The siblings export everything at top level. What is INTERNAL to this domain
// is internal by absence from the re-export list below, which is pinned name
// by name in export-surface.test.ts.

export type { EntityDiff, ImportDiff, ImportResolution } from "./import-types.js";
export { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
export { applyImport, previewImport } from "./import-run.js";
export { planImport } from "./import-plan.js";
export { safeStagingPath } from "./import-archive.js";

