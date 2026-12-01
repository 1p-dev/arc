import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model, ProviderHeaders, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { PlayerOneConfig } from "../../config/config.js";
import { applyExtraParamsToAgent } from "./extra-params.js";

export type ExtraParamsCapture<TPayload extends Record<string, unknown>> = {
  headers?: ProviderHeaders;
  payload: TPayload;
};

type RunExtraParamsCaseParams<
  TApi extends "openai-completions" | "openai-responses" | "openai-codex-responses",
  TPayload extends Record<string, unknown>,
> = {
  applyModelId?: string;
  applyProvider?: string;
  callerHeaders?: Record<string, string>;
  cfg?: PlayerOneConfig;
  model: Model<TApi>;
  options?: SimpleStreamOptions;
  payload: TPayload;
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
};

export function runExtraParamsCase<
  TApi extends "openai-completions" | "openai-responses" | "openai-codex-responses",
  TPayload extends Record<string, unknown>,
>(params: RunExtraParamsCaseParams<TApi, TPayload>): ExtraParamsCapture<TPayload> {
  const captured: ExtraParamsCapture<TPayload> = {
    payload: params.payload,
  };

  const baseStreamFn: StreamFn = (model, _context, options) => {
    captured.headers = options?.headers;
    options?.onPayload?.(params.payload, model);
    // Provider wrappers wrap the returned stream -- the xai one binds
    // stream.result -- so an empty object throws before the payload assertion
    // this helper exists to make.
    return {
      result: async () => ({}),
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: true as const, value: undefined }),
      }),
    } as unknown as ReturnType<StreamFn>;
  };
  const agent = { streamFn: baseStreamFn };

  applyExtraParamsToAgent(
    agent,
    params.cfg,
    params.applyProvider ?? params.model.provider,
    params.applyModelId ?? params.model.id,
    undefined,
    params.thinkingLevel,
  );

  const context: Context = { messages: [] };
  void agent.streamFn?.(params.model, context, {
    ...params.options,
    headers: params.callerHeaders ?? params.options?.headers,
  });

  return captured;
}
