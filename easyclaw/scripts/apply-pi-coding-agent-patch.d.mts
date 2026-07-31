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
  replaceFile?: (
    sourcePath: string,
    targetPath: string,
    targetIndex: number,
    isNewFile: boolean,
  ) => void;
}

export function applyPiCodingAgentPatch(
  packageRoot?: string,
  options?: PiCodingAgentPatchOptions,
): {
  status: "applied" | "already-patched";
  files: string[];
};
