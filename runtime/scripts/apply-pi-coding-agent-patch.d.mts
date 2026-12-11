export type PiCodingAgentPatchTarget = {
  relativePath: string;
  pristineSha256: string | null;
  patchedSha256: string;
};

export const PI_CODING_AGENT_VERSION: string;
export const PI_CODING_AGENT_PATCH_PATH: string;
export const PI_CODING_AGENT_PATCH_SHA256: string;
export const PI_CODING_AGENT_PATCH_CONTRACT: string;
export const PI_CODING_AGENT_PATCH_CONTRACT_URL: string;
export const PI_CODING_AGENT_PATCH_TARGETS: readonly PiCodingAgentPatchTarget[];

export function applyUnifiedFilePatch(
  sourceText: string,
  patchText: string,
  targetPath: string,
  options?: { reverse?: boolean },
): string;

export interface PiCodingAgentPatchOptions {
  replaceFile?: (sourcePath: string, targetPath: string, targetIndex: number, isNewFile: boolean) => void;
}

export function applyPiCodingAgentPatch(
  packageRoot?: string,
  options?: PiCodingAgentPatchOptions,
): {
  status: "applied" | "already-patched";
  files: string[];
};

export type PiPatchEntry = {
  id: string;
  packageName: string;
  version: string;
  patchPath: string;
  patchSha256: string;
  installRoots: readonly string[];
  targets: readonly PiCodingAgentPatchTarget[];
  downstreamWriters: readonly string[];
  productionInstalled: boolean;
};

export type PnpmOnlyPatchedDependency = {
  lockKey: string;
  reason: string;
};

export type PiPatchRootResult = {
  status: "applied" | "already-patched";
  decidedBy: "pin" | "hunks";
  installRoot: string;
  files: string[];
};

export type PiPatchEntryResult = {
  id: string;
  status: "applied" | "already-patched";
  roots: PiPatchRootResult[];
  files: string[];
};

export const PI_AI_VERSION: string;
export const PI_AI_PATCH_PATH: string;
export const PI_AI_PATCH_SHA256: string;
export const PI_AI_PATCH_TARGETS: readonly PiCodingAgentPatchTarget[];
export const JITI_VERSION: string;
export const JITI_PATCH_PATH: string;
export const JITI_PATCH_SHA256: string;
export const JITI_PATCH_TARGETS: readonly PiCodingAgentPatchTarget[];
export const PI_PATCH_MANIFEST: readonly PiPatchEntry[];
export const PNPM_ONLY_PATCHED_DEPENDENCIES: readonly PnpmOnlyPatchedDependency[];
export const PI_PATCH_DRIVER_SCRIPT: string;

export function applyPiPatchEntry(
  entry: PiPatchEntry,
  packageRoot?: string,
  options?: PiCodingAgentPatchOptions,
): PiPatchEntryResult;

export function applyPiPatches(packageRoot?: string, options?: PiCodingAgentPatchOptions): PiPatchEntryResult[];
