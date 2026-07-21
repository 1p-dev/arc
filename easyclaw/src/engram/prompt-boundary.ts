import type {
  PluginHookAgentContext,
  PluginHookBeforePromptBuildResult,
} from "../plugins/types.js";
import { ENGRAM_COMPLETION_ONLY_SYSTEM_PROMPT } from "./runtime-policy.js";
import { TRUSTED_ENGRAM_PLUGIN_ID } from "./trusted-plugin.js";

export type EngramPromptBuildResolution = {
  canonicalPromptAvailable: boolean;
  systemPrompt: string;
};

export type EngramPromptBuildHookRunner = {
  runBeforePromptBuildForPlugin: (
    pluginId: string,
    event: { prompt: string; messages: unknown[]; phase: "context" },
    ctx: PluginHookAgentContext,
  ) => Promise<PluginHookBeforePromptBuildResult | undefined>;
};

function completionOnly(params: { warning: string; warn?: (message: string) => void }) {
  params.warn?.(params.warning);
  return {
    canonicalPromptAvailable: false,
    systemPrompt: ENGRAM_COMPLETION_ONLY_SYSTEM_PROMPT,
  } satisfies EngramPromptBuildResolution;
}

/** Resolve the complete Engram prompt only from the trusted plugin's hook. */
export async function resolveEngramPromptBuildResult(params: {
  prompt: string;
  hookCtx: PluginHookAgentContext;
  hookRunner?: EngramPromptBuildHookRunner | null;
  warn?: (message: string) => void;
}): Promise<EngramPromptBuildResolution> {
  try {
    if (!params.hookRunner) {
      return completionOnly({
        warning: "Engram canonical prompt hook is unavailable; using completion-only mode",
        warn: params.warn,
      });
    }
    const result = await params.hookRunner.runBeforePromptBuildForPlugin(
      TRUSTED_ENGRAM_PLUGIN_ID,
      { prompt: params.prompt, messages: [], phase: "context" },
      params.hookCtx,
    );
    const canonicalPrompt =
      typeof result?.systemPrompt === "string" ? result.systemPrompt.trim() : "";
    if (!canonicalPrompt) {
      return completionOnly({
        warning: "Engram canonical prompt hook returned no prompt; using completion-only mode",
        warn: params.warn,
      });
    }
    return { canonicalPromptAvailable: true, systemPrompt: canonicalPrompt };
  } catch (error) {
    return completionOnly({
      warning: `Engram canonical prompt hook failed; using completion-only mode: ${String(error)}`,
      warn: params.warn,
    });
  }
}
