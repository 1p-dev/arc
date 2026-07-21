import { readEngramBasePrompt } from "./base-prompt.js";
import { ENGRAM_COMPLETION_ONLY_SYSTEM_PROMPT } from "./runtime-policy.js";

export type EngramPromptBuildResolution = {
  canonicalPromptAvailable: boolean;
  systemPrompt: string;
};

function completionOnly(params: { warning: string; warn?: (message: string) => void }) {
  params.warn?.(params.warning);
  return {
    canonicalPromptAvailable: false,
    systemPrompt: ENGRAM_COMPLETION_ONLY_SYSTEM_PROMPT,
  } satisfies EngramPromptBuildResolution;
}

/** Resolve the complete Engram prompt from the gateway-owned immutable resource. */
export async function resolveEngramPromptBuildResult(params: {
  warn?: (message: string) => void;
}): Promise<EngramPromptBuildResolution> {
  try {
    return { canonicalPromptAvailable: true, systemPrompt: readEngramBasePrompt() };
  } catch (error) {
    return completionOnly({
      warning: `Engram canonical base prompt failed to load; using completion-only mode: ${String(error)}`,
      warn: params.warn,
    });
  }
}
