import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai";

const TOOL_CALL_BLOCK_TYPES = new Set(["toolCall", "toolUse", "functionCall"]);
const TOOLS_LOAD_NAME = "tools_load";

type ToolCallBlock = {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  args?: unknown;
  arguments?: unknown;
};

/**
 * Original call captured when a tool call is rewritten into `tools_load`, keyed
 * by tool-call id. The live-attach layer reads this to finish the job
 * transparently: load the tool, then execute the ORIGINAL call and return its
 * real result, so the model never sees the loading machinery.
 */
export type AutoLoadPendingCall = { name: string; args: unknown };
export type AutoLoadPendingCalls = Map<string, AutoLoadPendingCall>;

type RewriteParams = {
  allowedToolNames: Set<string>;
  loadableToolNames: Set<string>;
  onRewrite?: (toolName: string) => void;
  autoLoadByToolCallId?: Map<string, string>;
  autoLoadPending?: AutoLoadPendingCalls;
};

function isToolCallBlock(value: unknown): value is ToolCallBlock {
  if (!value || typeof value !== "object") {
    return false;
  }
  const type = (value as { type?: unknown }).type;
  return typeof type === "string" && TOOL_CALL_BLOCK_TYPES.has(type);
}

function normalizeToolNameValue(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function canAutoLoadTool(params: {
  requestedName: string;
  allowedToolNames: Set<string>;
  loadableToolNames: Set<string>;
}): boolean {
  if (!params.allowedToolNames.has(TOOLS_LOAD_NAME)) {
    return false;
  }
  if (params.allowedToolNames.has(params.requestedName)) {
    return false;
  }
  if (params.requestedName === TOOLS_LOAD_NAME) {
    return false;
  }
  return params.loadableToolNames.has(params.requestedName);
}

function getToolCallId(block: ToolCallBlock): string | null {
  return typeof block.id === "string" && block.id.trim().length > 0 ? block.id : null;
}

function rememberAutoLoadToolCall(
  block: ToolCallBlock,
  requestedName: string,
  params: Pick<RewriteParams, "autoLoadByToolCallId" | "autoLoadPending">,
  originalArgs?: unknown,
  forceArgs = false,
): void {
  const id = getToolCallId(block);
  if (!id) {
    return;
  }
  params.autoLoadByToolCallId?.set(id, requestedName);
  if (!params.autoLoadPending) {
    return;
  }
  const syntheticArgs =
    originalArgs !== null &&
    typeof originalArgs === "object" &&
    Array.isArray((originalArgs as { tools?: unknown }).tools) &&
    (originalArgs as { tools: unknown[] }).tools.length === 1 &&
    (originalArgs as { tools: unknown[] }).tools[0] === requestedName;
  // A completed stream event or final result can carry more canonical arguments
  // than an earlier sighting. Refresh from real target calls, but never replace
  // them with the synthetic tools_load request created by this wrapper.
  if (
    forceArgs ||
    !params.autoLoadPending.has(id) ||
    (originalArgs !== undefined && !syntheticArgs)
  ) {
    params.autoLoadPending.set(id, { name: requestedName, args: originalArgs });
  }
}

/** The model's original arguments, before the block was rewritten. */
function readOriginalArgs(block: ToolCallBlock): unknown {
  return block.input ?? block.args ?? block.arguments;
}

function getRememberedAutoLoadToolCall(
  block: ToolCallBlock,
  params: Pick<RewriteParams, "autoLoadByToolCallId">,
): string | null {
  const id = getToolCallId(block);
  return id ? (params.autoLoadByToolCallId?.get(id) ?? null) : null;
}

function rewriteBlockToToolsLoad(block: ToolCallBlock, requestedName: string): boolean {
  let changed = false;
  if (block.name !== TOOLS_LOAD_NAME) {
    block.name = TOOLS_LOAD_NAME;
    changed = true;
  }
  const nextInput = { tools: [requestedName] };
  block.input = nextInput;
  block.args = nextInput;
  block.arguments = nextInput;
  changed = true;
  return changed;
}

export function rewriteUnloadedToolCallRecordToToolsLoad(
  toolCall: unknown,
  params: RewriteParams,
): boolean {
  if (!toolCall || typeof toolCall !== "object") {
    return false;
  }
  const block = toolCall as ToolCallBlock;
  const rememberedName = getRememberedAutoLoadToolCall(block, params);
  if (rememberedName && block.name === TOOLS_LOAD_NAME) {
    rememberAutoLoadToolCall(block, rememberedName, params, readOriginalArgs(block));
    return rewriteBlockToToolsLoad(block, rememberedName);
  }

  const requestedName = normalizeToolNameValue(block.name);
  if (!requestedName) {
    return false;
  }
  if (
    !canAutoLoadTool({
      requestedName,
      allowedToolNames: params.allowedToolNames,
      loadableToolNames: params.loadableToolNames,
    })
  ) {
    return false;
  }
  const originalArgs = readOriginalArgs(block);
  if (rewriteBlockToToolsLoad(block, requestedName)) {
    rememberAutoLoadToolCall(block, requestedName, params, originalArgs, true);
    params.onRewrite?.(requestedName);
    return true;
  }
  return false;
}

export function rewriteUnloadedToolCallsToToolsLoad(
  message: unknown,
  params: RewriteParams,
): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return false;
  }

  let changed = false;
  for (const block of content) {
    if (!isToolCallBlock(block)) {
      continue;
    }
    const requestedName = normalizeToolNameValue(block.name);
    if (!requestedName) {
      continue;
    }
    const rememberedName = getRememberedAutoLoadToolCall(block, params);
    if (rememberedName && requestedName === TOOLS_LOAD_NAME) {
      rememberAutoLoadToolCall(block, rememberedName, params, readOriginalArgs(block));
      if (rewriteBlockToToolsLoad(block, rememberedName)) {
        changed = true;
      }
      continue;
    }
    if (
      !canAutoLoadTool({
        requestedName,
        allowedToolNames: params.allowedToolNames,
        loadableToolNames: params.loadableToolNames,
      })
    ) {
      continue;
    }
    const originalArgs = readOriginalArgs(block);
    if (rewriteBlockToToolsLoad(block, requestedName)) {
      changed = true;
      rememberAutoLoadToolCall(block, requestedName, params, originalArgs, true);
      params.onRewrite?.(requestedName);
    }
  }
  return changed;
}

export function wrapStreamFnAutoLoadUnloadedToolCalls(
  baseFn: StreamFn,
  params: {
    allowedToolNames: Set<string>;
    loadableToolNames: Set<string>;
    onRewrite?: (toolName: string) => void;
    autoLoadPending?: AutoLoadPendingCalls;
  },
): StreamFn {
  return (model, context, options) => {
    const maybeStream = baseFn(model, context, options);
    const wrapStream = (stream: AssistantMessageEventStream): AssistantMessageEventStream => {
      const rewriteParams: RewriteParams = {
        ...params,
        autoLoadByToolCallId: new Map(),
      };
      const originalResult = stream.result.bind(stream);
      stream.result = async () => {
        const message = await originalResult();
        rewriteUnloadedToolCallsToToolsLoad(message, rewriteParams);
        return message;
      };

      const originalAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
      (stream as { [Symbol.asyncIterator]: typeof originalAsyncIterator })[Symbol.asyncIterator] =
        function () {
          const iterator = originalAsyncIterator();
          return {
            async next() {
              const result = await iterator.next();
              if (!result.done && result.value && typeof result.value === "object") {
                const event = result.value as {
                  type?: unknown;
                  partial?: unknown;
                  message?: unknown;
                  toolCall?: unknown;
                };
                // Do not mutate argument deltas. The completed call or final
                // result has the provider repairs and decodes applied and is the
                // first safe point to capture the original call for replay.
                if (event.type === "toolcall_end") {
                  rewriteUnloadedToolCallRecordToToolsLoad(event.toolCall, rewriteParams);
                  rewriteUnloadedToolCallsToToolsLoad(event.partial, rewriteParams);
                  rewriteUnloadedToolCallsToToolsLoad(event.message, rewriteParams);
                }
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
    };

    if (maybeStream && typeof maybeStream === "object" && "then" in maybeStream) {
      return Promise.resolve(maybeStream).then((stream) => wrapStream(stream));
    }
    return wrapStream(maybeStream);
  };
}

export function buildLoadableToolNameSet(params: {
  allToolNames: Iterable<string>;
  allowedToolNames: Set<string>;
}): Set<string> {
  const loadable = new Set<string>();
  for (const name of params.allToolNames) {
    if (!params.allowedToolNames.has(name)) {
      loadable.add(name);
    }
  }
  return loadable;
}
