import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { buildToolsLoadCallArgs } from "../../tools/policy/tools-load-call.js";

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
 * The model's original arguments for a call rewritten into `tools_load`, kept
 * per stream by tool-call id alongside the tool it named. The rewritten call
 * carries them as its `call` field, so the transcript, the model's next-turn
 * context and the live-attach replay all read the call the model made from
 * the call itself.
 */
type RememberedCall = { name: string; args: unknown };

type RewriteParams = {
  allowedToolNames: Set<string>;
  loadableToolNames: Set<string>;
  onRewrite?: (toolName: string) => void;
  autoLoadByToolCallId?: Map<string, RememberedCall>;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

/** The model's original arguments, before the block was rewritten. */
function readOriginalArgs(block: ToolCallBlock): unknown {
  return block.input ?? block.args ?? block.arguments;
}

/**
 * Whether `args` is this wrapper's own rewrite for `requestedName`, with or
 * without its `call`, rather than the arguments of the model's real call.
 */
function isRewrittenLoadArgs(args: unknown, requestedName: string): args is { tools: string[]; call?: unknown } {
  if (!isPlainObject(args)) {
    return false;
  }
  const tools = args.tools;
  return (
    Array.isArray(tools) &&
    tools.length === 1 &&
    tools[0] === requestedName &&
    Object.keys(args).every((key) => key === "tools" || key === "call")
  );
}

/**
 * `arguments` is the field pi reads and serialises; `input` and `args` are
 * rewritten only where the block already carries them, so a large call is not
 * stored three times over in the transcript.
 */
function rewriteBlockToToolsLoad(block: ToolCallBlock, requestedName: string, callArgs: unknown): boolean {
  const nextInput = buildToolsLoadCallArgs(requestedName, callArgs);
  const before = JSON.stringify([block.name, block.input, block.args, block.arguments]);
  block.name = TOOLS_LOAD_NAME;
  block.arguments = nextInput;
  if (Object.hasOwn(block, "input")) {
    block.input = nextInput;
  }
  if (Object.hasOwn(block, "args")) {
    block.args = nextInput;
  }
  return JSON.stringify([block.name, block.input, block.args, block.arguments]) !== before;
}

/**
 * Rewrite one sighting of a call the guard already rewrote under this id. A
 * later sighting can carry more canonical arguments than the first (a provider
 * repair, a decode, the completed stream event); those replace the remembered
 * ones. A sighting that is this wrapper's own rewrite keeps what is remembered,
 * so a copy of the synthetic load never erases the model's call.
 */
function rewriteRememberedBlock(block: ToolCallBlock, remembered: RememberedCall): boolean {
  const current = readOriginalArgs(block);
  if (current !== undefined && !isRewrittenLoadArgs(current, remembered.name)) {
    remembered.args = current;
  }
  return rewriteBlockToToolsLoad(block, remembered.name, remembered.args);
}

function rewriteFirstSighting(block: ToolCallBlock, requestedName: string, params: RewriteParams): boolean {
  const originalArgs = readOriginalArgs(block);
  const id = getToolCallId(block);
  if (id) {
    params.autoLoadByToolCallId?.set(id, { name: requestedName, args: originalArgs });
  }
  rewriteBlockToToolsLoad(block, requestedName, originalArgs);
  params.onRewrite?.(requestedName);
  return true;
}

function rewriteToolCallBlock(block: ToolCallBlock, params: RewriteParams): boolean {
  const requestedName = normalizeToolNameValue(block.name);
  if (!requestedName) {
    return false;
  }
  const id = getToolCallId(block);
  const remembered = id ? params.autoLoadByToolCallId?.get(id) : undefined;
  if (remembered && requestedName === TOOLS_LOAD_NAME) {
    return rewriteRememberedBlock(block, remembered);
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
  return rewriteFirstSighting(block, requestedName, params);
}

export function rewriteUnloadedToolCallRecordToToolsLoad(toolCall: unknown, params: RewriteParams): boolean {
  if (!toolCall || typeof toolCall !== "object") {
    return false;
  }
  return rewriteToolCallBlock(toolCall as ToolCallBlock, params);
}

export function rewriteUnloadedToolCallsToToolsLoad(message: unknown, params: RewriteParams): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return false;
  }

  let changed = false;
  for (const block of content) {
    if (isToolCallBlock(block) && rewriteToolCallBlock(block, params)) {
      changed = true;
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
      (stream as { [Symbol.asyncIterator]: typeof originalAsyncIterator })[Symbol.asyncIterator] = function () {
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
