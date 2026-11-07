/**
 * `prompt-config.assemble`: the agent's real prompt, built on demand.
 *
 * It runs a prompt dry run (`pi-embedded-runner/run/prompt-dry-run.ts`) of a
 * first turn in a fresh web chat with the agent, on the model that chat would
 * start on, and answers with exactly what that request would carry: the system
 * prompt, the tools with their schemas, the deferred tool names, and their
 * sizes. No model is called and nothing is kept. It is independent of
 * `diagnostics.promptCapture`, which records turns that really ran; this
 * builds one that never runs. The Prompt tab's system prompt and tools card
 * reads it.
 *
 * The runner is loaded lazily (`assemble.runtime.ts`), so `rpc.ts` and
 * everything importing it stay light.
 */
import type { GatewayRequestHandlerOptions } from "../../gateway/server-methods/types.js";
import { estimateTokensFromText } from "../../sessions/tokenizer-calibration.js";
import type { AssembledPromptInput, AssembledPromptTool } from "../pi-embedded-runner/run/prompt-dry-run.js";

/** The surfaces a dry run can stand on. Only the web chat today. */
export const PROMPT_ASSEMBLE_SURFACES = ["webchat"] as const;
export type PromptAssembleSurface = (typeof PROMPT_ASSEMBLE_SURFACES)[number];

const EXPECTED_FAILURES = new Set(["unknown_agent", "no_model", "not_assembled"]);

export type PromptAssembleReport = {
  agentId: string;
  surface: PromptAssembleSurface;
  /** The throwaway session key the dry run used; no such chat exists afterwards. */
  sessionKey: string | null;
  assembledAt: number;
  provider: string;
  model: string;
  systemPrompt: string;
  tools: AssembledPromptTool[];
  deferredToolNames: string[];
  counts: {
    systemBytes: number;
    systemTokens: number;
    toolCount: number;
    /** The tools as the request serializes them: name, description and schema. */
    toolsBytes: number;
    toolsTokens: number;
  };
};

/** Sizes are UTF-8 bytes; tokens are estimates in the model's tokenizer family. */
export function buildPromptAssembleReport(params: {
  agentId: string;
  surface: PromptAssembleSurface;
  input: AssembledPromptInput;
  tokenizerFamily: string;
  assembledAt: number;
}): PromptAssembleReport {
  const { input, tokenizerFamily } = params;
  const toolsJson = input.tools.length > 0 ? JSON.stringify(input.tools) : "";
  return {
    agentId: params.agentId,
    surface: params.surface,
    sessionKey: input.sessionKey ?? null,
    assembledAt: params.assembledAt,
    provider: input.provider,
    model: input.model,
    systemPrompt: input.systemPrompt,
    tools: input.tools,
    deferredToolNames: input.deferredToolNames,
    counts: {
      systemBytes: Buffer.byteLength(input.systemPrompt, "utf8"),
      systemTokens: estimateTokensFromText(input.systemPrompt, tokenizerFamily), // secret-scan-ok: a token count
      toolCount: input.tools.length,
      toolsBytes: Buffer.byteLength(toolsJson, "utf8"),
      toolsTokens: estimateTokensFromText(toolsJson, tokenizerFamily), // secret-scan-ok: a token count
    },
  };
}

function readSurface(value: unknown): PromptAssembleSurface | undefined {
  if (value === undefined || value === null || value === "") {
    return "webchat";
  }
  return PROMPT_ASSEMBLE_SURFACES.find((surface) => surface === value);
}

export async function handlePromptConfigAssemble({ params, respond }: GatewayRequestHandlerOptions): Promise<void> {
  const agentId = typeof params?.agentId === "string" ? params.agentId.trim() : "";
  if (!agentId) {
    respond(false, { error: "missing_agent_id" });
    return;
  }
  const surface = readSurface(params?.surface);
  if (!surface) {
    respond(false, {
      error: "invalid_surface",
      message: `surface must be one of: ${PROMPT_ASSEMBLE_SURFACES.join(", ")}`,
    });
    return;
  }
  try {
    const { runPromptDryRun } = await import("./assemble.runtime.js");
    const outcome = await runPromptDryRun({ agentId });
    respond(
      true,
      buildPromptAssembleReport({
        agentId,
        surface,
        input: outcome.input,
        tokenizerFamily: outcome.tokenizerFamily,
        assembledAt: Date.now(),
      }),
    );
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    respond(false, {
      error: typeof code === "string" && EXPECTED_FAILURES.has(code) ? code : "assemble_failed",
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
