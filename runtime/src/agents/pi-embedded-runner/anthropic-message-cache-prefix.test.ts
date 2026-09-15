import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";
import {
  createAnthropicEffortWrapper,
  createAnthropicOAuthPreambleWrapper,
  createAnthropicSystemRoleMessagesWrapper,
  resolveCacheRetention,
} from "./anthropic-stream-wrappers.js";
import { createAnthropicNativeCacheControlWrapper } from "./proxy-stream-wrappers.js";
import { wrapStreamFnSanitizeMalformedToolCalls } from "./run/attempt.js";
import { withTrailingModelContext } from "./trailing-model-context.js";

/**
 * The Anthropic message cache across the consecutive provider requests of ONE
 * turn.
 *
 * Anthropic reads a cache entry only when the request's prefix up to a previous
 * breakpoint is byte-identical, so the final message breakpoint must sit on
 * content the NEXT request still carries in the same place. A breakpoint on the
 * last message of the array can never satisfy that: the next step appends the
 * assistant turn and its tool result behind it, so the cached prefix ends where
 * the new request has different content, the whole message cache is lost, and
 * the request falls back to the system breakpoint.
 *
 * That is the shape the tenant measurement showed on 2026-09-15: cacheRead flat
 * at the system-prompt size for fourteen consecutive steps while cacheWrite grew
 * with the conversation.
 *
 * The payloads here are the real ones. pi-ai builds them and hands them to
 * `onPayload` before dispatch, and every wrapper patch has run by then, so the
 * capture below is exactly what would have gone on the wire.
 */

type Payload = Record<string, unknown>;
type Block = Record<string, unknown>;

const OAUTH_KEY = "sk-ant-oat-message-cache-prefix-test";
const TRAILING_CONTEXT = "Surfaces attached: Dashboard (window 3). Conversation mode: focus.";
const FIXED_TIMESTAMP = 1_700_000_000_000;

/** One tool, so the turn's tool results are legal and the tools breakpoint is real. */
const TOOLS = [
  {
    name: "read",
    description: "Read a file from the workspace.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
];

function anthropicModel(): Model<"anthropic-messages"> {
  return {
    id: "claude-fable-5-1",
    name: "Claude Fable 5.1",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 4096, // secret-scan-ok: model output limit
  } as unknown as Model<"anthropic-messages">;
}

/**
 * The four shapes an agent's cache configuration can take on a direct Anthropic
 * model, all of which reach the provider as a real `cache_control` marker.
 *
 * Only the first is the catalogue's native param. The other three leave pi-ai's
 * own marker in place -- and pi-ai puts it on the LAST user-role message, which
 * is exactly where an ephemeral injection lands. So the relocation has to run
 * for all four, or the shapes that skip our native translation lose the message
 * cache on every turn that injects trailing context.
 */
const CACHE_SHAPES: Array<{ label: string; extraParams: Record<string, unknown> | undefined }> = [
  { label: "native cache_control", extraParams: { cache_control: { type: "ephemeral", ttl: "1h" } } },
  { label: "generic cacheRetention", extraParams: { cacheRetention: "long" } },
  { label: "legacy cacheControlTtl", extraParams: { cacheControlTtl: "1h" } },
  { label: "no cache params (pi-ai default)", extraParams: undefined },
];

/**
 * The one part of `createStreamFnWithExtraParams` that decides this payload:
 * the generic retention reaches pi-ai as a stream option, and pi-ai turns it
 * into the marker. The retention itself comes from the production resolver, so
 * the TTL each shape gets is not restated here.
 */
function withExtraParamsStreamOptions(inner: StreamFn, extraParams: Record<string, unknown> | undefined): StreamFn {
  if (!extraParams || Object.keys(extraParams).length === 0) {
    return inner;
  }
  const cacheRetention = resolveCacheRetention(extraParams, "anthropic");
  if (!cacheRetention) {
    return inner;
  }
  return (model, context, options) => inner(model, context, { cacheRetention, ...options } as never);
}

/**
 * The Anthropic half of the stream-function stack `attempt.ts` builds, in the
 * same order: the trailing-model-context wrapper outermost, the per-call
 * transcript sanitiser under it (it re-runs `finalizeSystemMessagesForModel` on
 * the exact provider payload), then the extra-params wrappers with the native
 * cache-control wrapper inside them.
 */
function buildStack(trailingContext: string | undefined, extraParams: Record<string, unknown> | undefined): StreamFn {
  let fn: StreamFn = streamSimple as unknown as StreamFn;
  fn = withExtraParamsStreamOptions(fn, extraParams);
  fn = createAnthropicOAuthPreambleWrapper(fn, { agentId: "main" });
  fn = createAnthropicNativeCacheControlWrapper(fn, extraParams);
  fn = createAnthropicEffortWrapper(fn, "high");
  fn = createAnthropicSystemRoleMessagesWrapper(fn);
  fn = wrapStreamFnSanitizeMalformedToolCalls(fn, new Set(["read"]), {
    validateAnthropicTurns: true,
    validateGeminiTurns: false,
  });
  if (trailingContext) {
    const inner = fn;
    fn = (model, context, options) =>
      inner(model, withTrailingModelContext(context as unknown as Context, trailingContext) as never, options);
  }
  return fn;
}

function contentBlocks(message: Block): Block[] {
  if (!Array.isArray(message.content)) {
    return [];
  }
  return message.content.filter((b): b is Block => Boolean(b) && typeof b === "object" && !Array.isArray(b));
}

function blockText(block: Block): string {
  return typeof block.text === "string" ? block.text : "";
}

/** Every cache_control site in the payload, in wire order. */
function markerSites(payload: Payload): string[] {
  const sites: string[] = [];
  if (Array.isArray(payload.tools)) {
    payload.tools.forEach((tool, index) => {
      if (tool && typeof tool === "object" && (tool as Block).cache_control) {
        sites.push(`tools[${index}]`);
      }
    });
  }
  if (Array.isArray(payload.system)) {
    payload.system.forEach((block, index) => {
      if (block && typeof block === "object" && (block as Block).cache_control) {
        sites.push(`system[${index}]`);
      }
    });
  }
  if (Array.isArray(payload.messages)) {
    (payload.messages as Block[]).forEach((message, index) => {
      contentBlocks(message).forEach((block, blockIndex) => {
        if (block.cache_control) {
          sites.push(`messages[${index}](${String(message.role)}).content[${blockIndex}]`);
        }
      });
    });
  }
  return sites;
}

type MarkerPosition = { message: number; block: number };

/** Where the LAST message-array breakpoint sits, or undefined when there is none. */
function lastMessageMarker(payload: Payload): MarkerPosition | undefined {
  const messages = Array.isArray(payload.messages) ? (payload.messages as Block[]) : [];
  let found: MarkerPosition | undefined;
  messages.forEach((message, index) => {
    contentBlocks(message).forEach((block, blockIndex) => {
      if (block.cache_control) {
        found = { message: index, block: blockIndex };
      }
    });
  });
  return found;
}

/** The cache_control carried at a message-array marker position. */
function markerControl(payload: Payload, marker: MarkerPosition): unknown {
  const messages = Array.isArray(payload.messages) ? (payload.messages as Block[]) : [];
  return contentBlocks(messages[marker.message] ?? {})[marker.block]?.cache_control;
}

/**
 * Every cache_control the payload carries. Anthropic rejects a 1h breakpoint
 * placed after a 5m one, so relocating the message marker must not leave the
 * payload with mixed TTLs.
 */
function allMarkerControls(payload: Payload): unknown[] {
  const controls: unknown[] = [];
  const collect = (entries: unknown): void => {
    if (!Array.isArray(entries)) {
      return;
    }
    for (const entry of entries) {
      if (entry && typeof entry === "object" && (entry as Block).cache_control) {
        controls.push((entry as Block).cache_control);
      }
    }
  };
  collect(payload.tools);
  collect(payload.system);
  if (Array.isArray(payload.messages)) {
    for (const message of payload.messages as Block[]) {
      collect(contentBlocks(message));
    }
  }
  return controls;
}

/**
 * The message content Anthropic keys the entry on: everything up to and
 * including the marked block, with the markers themselves (request metadata,
 * not cached content) removed.
 */
function serializeMessagePrefix(payload: Payload, marker: MarkerPosition): string {
  const messages = Array.isArray(payload.messages) ? (payload.messages as Block[]) : [];
  const prefix = messages.slice(0, marker.message + 1).map((message, index) => {
    const blocks = contentBlocks(message);
    const kept = index === marker.message ? blocks.slice(0, marker.block + 1) : blocks;
    return {
      role: message.role,
      content: kept.map(({ cache_control: _marker, ...rest }) => rest),
    };
  });
  return JSON.stringify(prefix);
}

function userText(text: string): AgentMessage {
  return { role: "user", content: text, timestamp: FIXED_TIMESTAMP } as unknown as AgentMessage;
}

function assistantToolCall(id: string): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name: "read", arguments: { path: `${id}.txt` } }],
    timestamp: FIXED_TIMESTAMP,
    // A replayed assistant turn carries its provider identity and usage; the
    // adapter reads both while rebuilding the request.
    provider: "anthropic",
    api: "anthropic-messages",
    model: "claude-fable-5-1",
    stopReason: "toolUse",
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
    },
  } as unknown as AgentMessage;
}

function toolResult(id: string): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text", text: `contents of ${id}.txt` }],
    isError: false,
    timestamp: FIXED_TIMESTAMP,
  } as unknown as AgentMessage;
}

/** A persisted typed system entry, exactly as a channel turn leaves one. */
function systemEntry(text: string): AgentMessage {
  return buildSystemEntryMessage({ type: "system-notice", text, now: FIXED_TIMESTAMP });
}

describe("Anthropic message cache prefix across the steps of one turn", () => {
  let realFetch: typeof globalThis.fetch;

  beforeEach(() => {
    realFetch = globalThis.fetch;
    // Nothing is dispatched: pi-ai awaits onPayload before sending, so the
    // capture is complete by the time the transport is asked for.
    globalThis.fetch = (() => Promise.reject(new Error("payload captured"))) as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** Drive the consecutive provider requests of one multi-step turn. */
  async function runTurn(params: {
    history: AgentMessage[];
    steps: number;
    trailing?: string;
    extraParams?: Record<string, unknown>;
  }): Promise<Payload[]> {
    const model = anthropicModel();
    const live: AgentMessage[] = [...params.history];
    const payloads: Payload[] = [];

    for (let step = 0; step < params.steps; step += 1) {
      const stack = buildStack(params.trailing, params.extraParams);
      let captured: Payload | undefined;
      let failure: unknown;
      let onPayloadCalls = 0;
      try {
        const stream = await stack(
          model as never,
          { messages: [...live], tools: TOOLS } as never,
          {
            apiKey: OAUTH_KEY,
            onPayload: (payload: unknown) => {
              onPayloadCalls += 1;
              captured ??= JSON.parse(JSON.stringify(payload)) as Payload;
            },
          } as never,
        );
        const result = (await stream.result()) as unknown as Record<string, unknown>;
        failure = result?.errorMessage ?? result?.stopReason ?? "resolved";
      } catch (error) {
        // The transport is deliberately absent; the payload is what matters.
        failure = error;
      }
      expect(
        captured,
        `request ${step} built no payload (onPayload calls ${onPayloadCalls}): ${String(failure)}`,
      ).toBeDefined();
      payloads.push(captured as Payload);
      const id = `call_${step}`;
      live.push(assistantToolCall(id), toolResult(id));
    }
    return payloads;
  }

  const history = (): AgentMessage[] => [
    userText("Read both files and summarise them."),
    systemEntry("time: 2026-09-15 09:18 (Europe/London)"),
  ];

  describe.each(CACHE_SHAPES)("configured with $label", ({ extraParams }) => {
    it("never leaves the final message breakpoint on the ephemeral trailing context", async () => {
      const payloads = await runTurn({ history: history(), steps: 4, trailing: TRAILING_CONTEXT, extraParams });

      for (const [index, payload] of payloads.entries()) {
        const marker = lastMessageMarker(payload);
        expect(marker, `request ${index} carries no message breakpoint`).toBeDefined();
        const messages = payload.messages as Block[];
        const marked = messages[(marker as MarkerPosition).message];
        const markedText = contentBlocks(marked).map(blockText).join("\n");
        expect(
          markedText.includes(TRAILING_CONTEXT),
          `request ${index} marked the ephemeral trailing context: ${JSON.stringify(markerSites(payload))}`,
        ).toBe(false);
        // The ephemeral tail must be the LAST message and must sit behind the marker.
        expect((marker as MarkerPosition).message).toBeLessThan(messages.length - 1);
      }
    });

    it("keeps the marked prefix byte-identical in the next request of the turn", async () => {
      const payloads = await runTurn({ history: history(), steps: 4, trailing: TRAILING_CONTEXT, extraParams });

      for (let index = 1; index < payloads.length; index += 1) {
        const marker = lastMessageMarker(payloads[index - 1]);
        expect(marker).toBeDefined();
        const cached = serializeMessagePrefix(payloads[index - 1], marker as MarkerPosition);
        const replayed = serializeMessagePrefix(payloads[index], marker as MarkerPosition);
        expect(
          replayed,
          `request ${index} cannot read request ${index - 1}'s entry; sites ${JSON.stringify(
            markerSites(payloads[index - 1]),
          )} then ${JSON.stringify(markerSites(payloads[index]))}`,
        ).toBe(cached);
      }
    });

    it("relocates the marker without changing the TTL the configuration gets", async () => {
      const [withTrailing] = await runTurn({ history: history(), steps: 1, trailing: TRAILING_CONTEXT, extraParams });
      const [withoutTrailing] = await runTurn({ history: history(), steps: 1, extraParams });

      const moved = lastMessageMarker(withTrailing);
      const untouched = lastMessageMarker(withoutTrailing);
      expect(moved).toBeDefined();
      expect(untouched).toBeDefined();
      // The relocated marker carries the TTL this turn would have used anyway,
      const relocated = markerControl(withTrailing, moved as MarkerPosition);
      expect(relocated).toEqual(markerControl(withoutTrailing, untouched as MarkerPosition));
      // and every other breakpoint still agrees with it.
      for (const control of allMarkerControls(withTrailing)) {
        expect(control).toEqual(relocated);
      }
    });

    it("marks stable content on a turn with no trailing context either", async () => {
      const payloads = await runTurn({ history: history(), steps: 3, extraParams });

      for (let index = 1; index < payloads.length; index += 1) {
        const marker = lastMessageMarker(payloads[index - 1]);
        expect(marker).toBeDefined();
        expect(serializeMessagePrefix(payloads[index], marker as MarkerPosition)).toBe(
          serializeMessagePrefix(payloads[index - 1], marker as MarkerPosition),
        );
      }
    });
  });

  it("strips the per-request system-role tag from every payload", async () => {
    const payloads = await runTurn({
      history: history(),
      steps: 3,
      trailing: TRAILING_CONTEXT,
      extraParams: { cache_control: { type: "ephemeral", ttl: "1h" } },
    });
    expect(JSON.stringify(payloads)).not.toContain("[[oc-system-role:");
  });
});
