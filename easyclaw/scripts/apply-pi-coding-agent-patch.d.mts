export type PiModelRuntimeTarget = {
  relativePath: string;
  pristineSha256: string;
  patchedSha256: string;
};

export const PI_CODING_AGENT_VERSION: string;
export const PI_CODING_AGENT_PATCH_PATH: string;
export const PI_CODING_AGENT_PATCH_SHA256: string;
export const PI_MODEL_RUNTIME_TARGETS: readonly PiModelRuntimeTarget[];

export function applyUnifiedFilePatch(
  sourceText: string,
  patchText: string,
  targetPath: string,
  options?: { reverse?: boolean },
): string;

export interface PiCodingAgentPatchOptions {
  replaceFile?: (sourcePath: string, targetPath: string, targetIndex: number) => void;
}

export function applyPiCodingAgentPatch(
  packageRoot?: string,
  options?: PiCodingAgentPatchOptions,
): {
  status: "applied" | "already-patched";
  files: string[];
};
