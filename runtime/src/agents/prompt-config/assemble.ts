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
 * The per-call total is what the model holds in context on every call: the
 * system prompt and the tools sent in full. Deferred tool definitions go out
 * with every request too, but the model does not hold them in its context until
 * the agent loads one (measured on 2026-11-10: main's first calls on Opus used
 * about 34.4k prompt tokens, against 35.2k system tokens and 153.9k for its 202
 * deferred tools), so they are sized apart and left out of that total. The
 * total is an estimate and leaves out the conversation a real call adds.
 *
 * The runner is loaded lazily (`assemble.runtime.ts`), so `rpc.ts` and
 * everything importing it stay light.
 */
import { isOwnerOperatorCaller } from "../../gateway/server-methods/agent-config-writer.js";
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
    /**
     * The tools sent in full: on the request and not deferred, so in the
     * model's context on every call. On a model with no deferred loading the
     * dry run defers nothing, and this is every tool.
     */
    eagerTools: PromptToolsSize;
    /**
     * The tools in `deferredToolNames`: sent with every request, but loaded
     * into the model's context only when the agent needs one.
     */
    deferredTools: PromptToolsSize;
    /**
     * What the model holds in context on every call: the system prompt plus the
     * eager tools. The deferred definitions are sent too, but are not in context.
     */
    callBytes: number;
    callTokens: number;
  };
};

/** A group of the request's tools, sized as the request serializes them: name, description and schema. */
export type PromptToolsSize = {
  count: number;
  bytes: number;
  tokens: number;
};

function sizeTools(tools: AssembledPromptTool[], tokenizerFamily: string): PromptToolsSize {
  const json = tools.length > 0 ? JSON.stringify(tools) : "";
  return {
    count: tools.length,
    bytes: Buffer.byteLength(json, "utf8"),
    tokens: estimateTokensFromText(json, tokenizerFamily), // secret-scan-ok: a token count
  };
}

/** Sizes are UTF-8 bytes; tokens are estimates in the model's tokenizer family. */
export function buildPromptAssembleReport(params: {
  agentId: string;
  surface: PromptAssembleSurface;
  input: AssembledPromptInput;
  tokenizerFamily: string;
  assembledAt: number;
}): PromptAssembleReport {
  const { input, tokenizerFamily } = params;
  // The split is the dry run's own answer for the model the chat would use,
  // read off the request's tools so the two groups always add up to the list.
  const deferredNames = new Set(input.deferredToolNames);
  const eagerTools = sizeTools(
    input.tools.filter((tool) => !deferredNames.has(tool.name)),
    tokenizerFamily,
  );
  const deferredTools = sizeTools(
    input.tools.filter((tool) => deferredNames.has(tool.name)),
    tokenizerFamily,
  );
  const systemBytes = Buffer.byteLength(input.systemPrompt, "utf8");
  const systemTokens = estimateTokensFromText(input.systemPrompt, tokenizerFamily); // secret-scan-ok: a token count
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
      systemBytes,
      systemTokens,
      eagerTools,
      deferredTools,
      callBytes: systemBytes + eagerTools.bytes,
      callTokens: systemTokens + eagerTools.tokens, // secret-scan-ok: a token count
    },
  };
}

function readSurface(value: unknown): PromptAssembleSurface | undefined {
  if (value === undefined || value === null || value === "") {
    return "webchat";
  }
  return PROMPT_ASSEMBLE_SURFACES.find((surface) => surface === value);
}

export async function handlePromptConfigAssemble({
  params,
  respond,
  client,
}: GatewayRequestHandlerOptions): Promise<void> {
  if (client && !isOwnerOperatorCaller(client)) {
    respond(false, {
      error: "owner_only",
      message: "Only an owner connection may assemble agent system prompts.",
    });
    return;
  }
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
