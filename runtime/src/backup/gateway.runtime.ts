/**
 * The export and import machinery behind the `backup.*` methods, loaded by the
 * handlers that use it (`gateway.ts`). The methods themselves must register
 * synchronously at boot, but their zip writer and reader (archiver, yauzl and
 * the apply flows, about 230 modules) are only needed when someone exports or
 * imports. `gateway/gateway-eager-graph.test.ts` keeps them out of the eager graph.
 */
export { startExport } from "./export.js";
export { applyImport, createImportRecord, planImport, previewImport } from "./import.js";
export { discardImport } from "./import-discard.js";
export { checkImportFits, listImportParts, stagingFreeBytes } from "./import-staging.js";
export { RestoreRequestError, planImportV7, startApply, startPreview } from "./import-background.js";
export { resolveGatewayApplyApprovingTurn } from "./import-origin.js";
