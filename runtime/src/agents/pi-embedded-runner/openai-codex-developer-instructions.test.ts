import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import openaiCodexPlugin from "../../../extensions/openai-codex/index.js";
import openaiPlugin from "../../../extensions/openai/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { runExtraParamsCase } from "./extra-params.test-support.js";
import {
  createOpenAICodexDeveloperInstructionsWrapper,
  OPENAI_CODEX_STUB_INSTRUCTIONS,
} from "./openai-stream-wrappers.js";

// Bundled plugins through vitest's own import, not the plugin loader: the
// loader would jiti-transpile the runtime's source graph behind them, 40-120 s
// on a busy runner (test/helpers/bundled-provider-plugins.ts).
vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([openaiPlugin, openaiCodexPlugin]);

function codexModel(id = "gpt-6.2-sol"): Model<"openai-codex-responses"> {
  return {
    api: "openai-codex-responses",
    provider: "openai-codex",
    id,
    baseUrl: "https://chatgpt.com/backend-api",
  } as Model<"openai-codex-responses">;
}

describe("createOpenAICodexDeveloperInstructionsWrapper", () => {
  it("moves non-stub instructions to input[0] as a developer message and sets stub instructions", () => {
    const originalInput = [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }];
    const { payload } = runExtraParamsCase({
      applyProvider: "openai-codex",
      applyModelId: "gpt-6.2-sol",
      model: codexModel(),
      payload: {
        model: "gpt-6.2-sol",
        instructions: "Standing system prompt with skills and policies.",
        input: originalInput,
      },
    });

    expect(payload.instructions).toBe(OPENAI_CODEX_STUB_INSTRUCTIONS);
    expect(payload.input).toEqual([
      {
        role: "developer",
        content: [{ type: "input_text", text: "Standing system prompt with skills and policies." }],
      },
      ...originalInput,
    ]);
    // Does not mutate the caller's original input array.
    expect(originalInput).toHaveLength(1);
  });

  it("leaves already-stub or empty instructions untouched", () => {
    for (const instructions of [OPENAI_CODEX_STUB_INSTRUCTIONS, "", "   ", undefined]) {
      const input = [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }];
      const { payload } = runExtraParamsCase({
        applyProvider: "openai-codex",
        applyModelId: "gpt-6.2-sol",
        model: codexModel(),
        payload: {
          model: "gpt-6.2-sol",
          ...(instructions !== undefined ? { instructions } : {}),
          input,
        },
      });
      expect(payload.input).toEqual(input);
      expect(payload.instructions).toBe(instructions);
    }
  });

  it("is idempotent when input[0] already carries the matching developer message", () => {
    const prompt = "Standing system prompt.";
    const { payload } = runExtraParamsCase({
      applyProvider: "openai-codex",
      applyModelId: "gpt-6.2-sol",
      model: codexModel(),
      payload: {
        model: "gpt-6.2-sol",
        instructions: prompt,
        input: [
          { role: "developer", content: [{ type: "input_text", text: prompt }] },
          { role: "user", content: [{ type: "input_text", text: "Hello" }] },
        ],
      },
    });

    expect(payload.instructions).toBe(OPENAI_CODEX_STUB_INSTRUCTIONS);
    expect(payload.input).toHaveLength(2);
  });

  it("leaves non-codex APIs untouched", () => {
    const { payload } = runExtraParamsCase({
      applyProvider: "openai",
      applyModelId: "gpt-6.2-sol",
      model: {
        api: "openai-responses",
        provider: "openai",
        id: "gpt-6.2-sol",
        baseUrl: "https://api.openai.com/v1",
      } as Model<"openai-responses">,
      payload: {
        model: "gpt-6.2-sol",
        instructions: "Keep me intact on openai-responses.",
        input: [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }],
      },
    });

    expect(payload.instructions).toBe("Keep me intact on openai-responses.");
    expect(payload.input).toHaveLength(1);
  });

  it("chains caller onPayload after rewriting the payload", () => {
    const seen: Record<string, unknown>[] = [];
    const base: StreamFn = (model, _context, options) => {
      const body: Record<string, unknown> = {
        model: model.id,
        instructions: "System instructions.",
        input: [{ role: "user", content: [{ type: "input_text", text: "Hi" }] }],
      };
      options?.onPayload?.(body, model);
      return {} as ReturnType<StreamFn>;
    };

    const wrapped = createOpenAICodexDeveloperInstructionsWrapper(base);
    void wrapped(codexModel(), { messages: [] } as Context, {
      onPayload: (payload) => {
        seen.push(payload as Record<string, unknown>);
      },
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.instructions).toBe(OPENAI_CODEX_STUB_INSTRUCTIONS);
    expect(seen[0]?.input).toEqual([
      { role: "developer", content: [{ type: "input_text", text: "System instructions." }] },
      { role: "user", content: [{ type: "input_text", text: "Hi" }] },
    ]);
  });
});
