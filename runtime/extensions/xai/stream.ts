import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  type AssistantMessageEvent,
  createAssistantMessageEventStream,
  type ProviderHeaders,
} from "@earendil-works/pi-ai";
import {
  clampEffortLevel,
  curatedEffortSpec,
  type EffortLevel,
  isEffortAdjustable,
} from "player-one/plugin-sdk/curated-models";
import {
  buildStreamErrorAssistantMessage,
  promptCacheRoutingKey,
  readStreamAuthProfileId,
  streamSimple,
  streamWithPayloadPatch,
} from "player-one/plugin-sdk/provider-stream";
import { createSubsystemLogger } from "player-one/plugin-sdk/runtime-env";

const log = createSubsystemLogger("xai/responses-fallback");

const XAI_CONVERSATION_ID_HEADER = "x-grok-conv-id";

function hasXaiConversationIdHeader(headers: ProviderHeaders | undefined): boolean {
  return Object.keys(headers ?? {}).some((name) => name.toLowerCase() === XAI_CONVERSATION_ID_HEADER);
}

/**
 * Keep xAI Chat Completions requests on the same cache server. Prompt caching
 * itself is automatic, but xAI stores entries per server and recommends this
 * header to maximize cache hits. It carries the agent's prompt cache key, so
 * every chat of an agent lands on the server that holds its shared prefix
 * (#849); outside the agent runner it falls back to the session id.
 */
export function createXaiPromptCacheAffinityWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const routingKey = promptCacheRoutingKey(options);
    if (
      !routingKey ||
      model.api !== "openai-completions" ||
      model.provider !== "xai" ||
      hasXaiConversationIdHeader(model.headers) ||
      hasXaiConversationIdHeader(options?.headers)
    ) {
      return underlying(model, context, options);
    }

    return underlying(model, context, {
      ...options,
      headers: {
        ...options?.headers,
        [XAI_CONVERSATION_ID_HEADER]: routingKey,
      },
    });
  };
}

/**
 * Send xAI's top-level `reasoning_effort` per the catalogue effort spec.
 * pi-ai's openai-completions adapter only emits the param behind a compat
 * flag that the xai models never set, so the user's level was silently
 * dropped and grok-4.3 always ran at its provider default (low). Values per
 * docs.x.ai: "none"|"low"|"medium"|"high", grok-4.3 only. A row whose effort
 * is not adjustable (always-on grok-build-0.1, a non-reasoning variant) is
 * left alone: xAI 400s on the param's mere presence there (#189), and the
 * transport seam keeps it off the wire whatever any layer wrote
 * (agents/request-contract.ts).
 */
export function createXaiEffortWrapper(
  baseStreamFn: StreamFn | undefined,
  thinkingLevel: string | undefined,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (model.api !== "openai-completions" || model.provider !== "xai") {
      return underlying(model, context, options);
    }
    const spec = curatedEffortSpec("xai", model.id ?? "");
    if (!spec || !isEffortAdjustable(spec)) {
      return underlying(model, context, options);
    }
    const level = clampEffortLevel((thinkingLevel ?? spec.default) as EffortLevel, spec);

    return streamWithPayloadPatch(underlying, model, context, options, (payloadObj) => {
      payloadObj.reasoning_effort = level === "off" ? "none" : level;
    });
  };
}

/**
 * xAI on the Responses API, falling back to Chat Completions for an account
 * the Responses surface refuses (#867).
 *
 * - Only a 403 that arrives BEFORE any output triggers fallback; the retry
 *   re-enters the underlying xAI stack on `openai-completions` so every
 *   API-specific wrapper applies to the retry.
 * - Sticky per auth profile for the life of the process, and logged once.
 */
const refusedProfiles = new Set<string>();

/** pi-ai formats a provider refusal as "<prefix> (<status>): <detail>". */
function isRefusedBeforeOutput(event: AssistantMessageEvent): boolean {
  return event.type === "error" && event.reason === "error" && /\(403\):/.test(event.error?.errorMessage ?? "");
}

export function createXaiResponsesFallbackWrapper(
  baseStreamFn: StreamFn | undefined,
  params?: { authProfileId?: string; onWarn?: (message: string) => void },
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (model.provider !== "xai" || model.api !== "openai-responses") {
      return underlying(model, context, options);
    }
    const profile = params?.authProfileId?.trim() || readStreamAuthProfileId(options) || "xai";
    const completionsModel = { ...model, api: "openai-completions" } as typeof model;
    if (refusedProfiles.has(profile)) {
      return underlying(completionsModel, context, options);
    }
    const out = createAssistantMessageEventStream();
    void (async () => {
      try {
        let first = true;
        for await (const event of await underlying(model, context, options)) {
          if (first) {
            first = false;
            if (isRefusedBeforeOutput(event)) {
              refusedProfiles.add(profile);
              const warn = params?.onWarn ?? ((message: string) => log.warn(message));
              warn(
                `xAI Responses refused auth profile ${profile} before any output (HTTP 403); ` +
                  "using Chat Completions for it until the gateway restarts",
              );
              for await (const retried of await underlying(completionsModel, context, options)) {
                out.push(retried);
              }
              out.end();
              return;
            }
          }
          out.push(event);
        }
        out.end();
      } catch (error) {
        out.push({
          type: "error",
          reason: "error",
          error: buildStreamErrorAssistantMessage({
            model,
            errorMessage: error instanceof Error ? error.message : String(error),
          }),
        });
        out.end();
      }
    })();
    return out;
  };
}

export const __xaiResponsesFallbackTesting = {
  resetRefusedProfilesForTest(): void {
    refusedProfiles.clear();
  },
  isProfileOnCompletionsForTest(profile: string): boolean {
    return refusedProfiles.has(profile);
  },
};

function stripUnsupportedStrictFlag(tool: unknown): unknown {
  if (!tool || typeof tool !== "object") {
    return tool;
  }
  const toolObj = tool as Record<string, unknown>;
  const fn = toolObj.function;
  if (!fn || typeof fn !== "object") {
    return tool;
  }
  const fnObj = fn as Record<string, unknown>;
  if (typeof fnObj.strict !== "boolean") {
    return tool;
  }
  const nextFunction = { ...fnObj };
  delete nextFunction.strict;
  return { ...toolObj, function: nextFunction };
}

export function createXaiToolPayloadCompatibilityWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  const underlying: StreamFn = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const originalOnPayload = options?.onPayload;
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        if (payload && typeof payload === "object") {
          const payloadObj = payload as Record<string, unknown>;
          if (Array.isArray(payloadObj.tools)) {
            payloadObj.tools = payloadObj.tools.map((tool) => stripUnsupportedStrictFlag(tool));
          }
        }
        return originalOnPayload?.(payload, model);
      },
    });
  };
}

function decodeHtmlEntities(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#34;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&#60;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&#62;", ">")
    .replaceAll("&amp;", "&")
    .replaceAll("&#38;", "&");
}

function decodeHtmlEntitiesInObject(value: unknown): unknown {
  if (typeof value === "string") {
    return decodeHtmlEntities(value);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => decodeHtmlEntitiesInObject(entry));
  }
  const record = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(record)) {
    record[key] = decodeHtmlEntitiesInObject(entry);
  }
  return record;
}

function decodeXaiToolCallArgumentsInMessage(message: unknown): void {
  if (!message || typeof message !== "object") {
    return;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return;
  }
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const typedBlock = block as { type?: unknown; arguments?: unknown };
    if (typedBlock.type !== "toolCall" || !typedBlock.arguments) {
      continue;
    }
    if (typeof typedBlock.arguments === "object") {
      typedBlock.arguments = decodeHtmlEntitiesInObject(typedBlock.arguments);
    }
  }
}

function wrapStreamDecodeXaiToolCallArguments(
  stream: ReturnType<typeof streamSimple>,
): ReturnType<typeof streamSimple> {
  if (!stream || typeof stream.result !== "function") {
    return stream;
  }
  const originalResult = stream.result.bind(stream);
  stream.result = async () => {
    const message = await originalResult();
    decodeXaiToolCallArgumentsInMessage(message);
    return message;
  };

  const originalAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
  (stream as { [Symbol.asyncIterator]: typeof originalAsyncIterator })[Symbol.asyncIterator] = function () {
    const iterator = originalAsyncIterator();
    return {
      async next() {
        const result = await iterator.next();
        if (!result.done && result.value && typeof result.value === "object") {
          const event = result.value as { partial?: unknown; message?: unknown };
          decodeXaiToolCallArgumentsInMessage(event.partial);
          decodeXaiToolCallArgumentsInMessage(event.message);
        }
        return result;
      },
      async return(value?: unknown) {
        return iterator.return?.(value) ?? { done: true as const, value: undefined };
      },
      async throw(error?: unknown) {
        return iterator.throw?.(error) ?? { done: true as const, value: undefined };
      },
    };
  };
  return stream;
}

export function createXaiToolCallArgumentDecodingWrapper(baseStreamFn: StreamFn): StreamFn {
  return (model, context, options) => {
    const maybeStream = baseStreamFn(model, context, options);
    if (maybeStream && typeof maybeStream === "object" && "then" in maybeStream) {
      return Promise.resolve(maybeStream).then((stream) => wrapStreamDecodeXaiToolCallArguments(stream));
    }
    return wrapStreamDecodeXaiToolCallArguments(maybeStream);
  };
}
