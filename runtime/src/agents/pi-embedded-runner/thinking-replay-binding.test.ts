import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { streamSimple } from "../pi-api-registry.js";
import { __testing as providerCapabilitiesTesting } from "../provider-capabilities.js";
import { resolveTranscriptPolicy } from "../transcript-policy.js";
import { thinkingBlockBinding } from "./anthropic-request-shape.js";
import { bindsThinkingToPrefixStopgap, createAnthropicEffortWrapper } from "./anthropic-stream-wrappers.js";
import { __testing as extraParamsTesting, applyExtraParamsToAgent } from "./extra-params.js";
import { dropThinkingBlocks } from "./thinking.js";

/**
 * #888 step 2: whether thinking blocks go back is the replay switch's
 * (`models.thinkingReplayByProvider.<id>`, read into the transcript policy the
 * run strips by); what the provider does with a block whose prefix changed is
 * the request shaper's alone (`anthropic-request-shape.ts`), which puts one
 * `thinking.block_binding` and one binding beta on every adaptive request to a
 * binding model, replay on or off. These drive the real provider stack over
 * pi-ai's own serialiser and capture what would go on the wire.
 */

const BINDING_BETA = "thinking-binding-controls-2026-08-01";
// pragma: allowlist nextline secret
const API_KEY = "sk-ant-api03-thinking-replay-test"; // secret-scan-ok -- a fake test key
const SIGNATURE = "signature-of-the-first-tool-round";

const ROW = realCatalogue.where(
  "a direct Anthropic row whose thinking blocks bind to the conversation prefix",
  (row) =>
    row.provider === "anthropic" &&
    row.api === "anthropic-messages" &&
    (row.thinkingBinding === "prefix" || bindsThinkingToPrefixStopgap(row.id)),
);

const model = {
  id: ROW.id,
  name: ROW.id,
  api: "anthropic-messages",
  provider: ROW.provider,
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8_192, // secret-scan-ok: model output limit
} as unknown as Model<"anthropic-messages">;

/** A turn one tool round in: the assistant thought, called a tool, and got its result. */
function history(): AgentMessage[] {
  return [
    { role: "user", content: "Read the file.", timestamp: 1 },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "", thinkingSignature: SIGNATURE },
        { type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a.txt" } },
      ],
      api: model.api,
      provider: model.provider,
      model: model.id,
      stopReason: "toolUse",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: "toolu_1",
      toolName: "read",
      content: [{ type: "text", text: "contents of a.txt" }],
      isError: false,
      timestamp: 3,
    },
  ] as unknown as AgentMessage[];
}

type Sent = { payload: Record<string, unknown>; betas: string[] };

let lastBetas: string[] = [];

/**
 * One request of the run: the strip `run/attempt.ts` applies when the policy
 * says so, over the provider stack `applyExtraParamsToAgent` builds.
 */
async function send(config: PlayerOneConfig | undefined): Promise<Sent> {
  const policy = resolveTranscriptPolicy({
    modelApi: model.api,
    provider: model.provider,
    modelId: model.id,
    ...(config ? { config } : {}),
  });
  const agent: { streamFn?: StreamFn } = { streamFn: streamSimple as unknown as StreamFn };
  applyExtraParamsToAgent(agent, config, model.provider, model.id, undefined, "high", "main");
  const stack = agent.streamFn as StreamFn;
  const messages = policy.dropThinkingBlocks ? dropThinkingBlocks(history()) : history();
  let payload: Record<string, unknown> | undefined;
  lastBetas = [];
  try {
    const stream = await stack(
      model as never,
      {
        messages,
        tools: [
          {
            name: "read",
            description: "Read a file.",
            parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
          },
        ],
      } as never,
      {
        apiKey: API_KEY,
        onPayload: (next: unknown) => {
          payload ??= JSON.parse(JSON.stringify(next)) as Record<string, unknown>;
        },
      } as never,
    );
    await stream.result();
  } catch {
    // Nothing is dispatched; the payload and headers are what matter.
  }
  expect(payload, "the request built no payload").toBeDefined();
  return { payload: payload as Record<string, unknown>, betas: [...lastBetas] };
}

function thinkingBlocksSent(payload: Record<string, unknown>): unknown[] {
  const messages = (payload.messages ?? []) as Array<{ role?: string; content?: unknown }>;
  return messages
    .filter((message) => message.role === "assistant" && Array.isArray(message.content))
    .flatMap((message) => (message.content as Array<{ type?: string }>).filter((block) => block.type === "thinking"));
}

/** Every `block_binding` in the payload, wherever it sits. */
function bindingValues(payload: Record<string, unknown>): unknown[] {
  const found: unknown[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (key === "block_binding") {
          found.push(entry);
        }
        walk(entry);
      }
    }
  };
  walk(payload);
  return found;
}

const REPLAY_ON = { models: { thinkingReplayByProvider: { [ROW.provider]: true } } } as PlayerOneConfig;

describe("thinking replay and the one owner of the binding field (#888)", () => {
  let realFetch: typeof globalThis.fetch;

  beforeAll(() => {
    // The plugin provider hooks are not what this pins.
    extraParamsTesting.setProviderRuntimeDepsForTest({
      prepareProviderExtraParams: () => undefined,
      wrapProviderStreamFn: () => undefined,
    });
    providerCapabilitiesTesting.setResolveProviderCapabilitiesWithPluginForTest(() => undefined);
  });

  afterAll(() => {
    extraParamsTesting.resetProviderRuntimeDepsForTest();
    providerCapabilitiesTesting.resetDepsForTests();
  });

  beforeEach(() => {
    realFetch = globalThis.fetch;
    globalThis.fetch = ((input: unknown, init?: { headers?: unknown }) => {
      const source = init?.headers ?? (input instanceof Request ? input.headers : undefined);
      let beta: string | undefined;
      if (source instanceof Headers) {
        beta = source.get("anthropic-beta") ?? undefined;
      } else if (source && typeof source === "object") {
        const entry = Object.entries(source as Record<string, unknown>).find(
          ([key]) => key.toLowerCase() === "anthropic-beta",
        );
        beta = typeof entry?.[1] === "string" ? entry[1] : undefined;
      }
      lastBetas = (beta ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      return Promise.resolve(new Response(JSON.stringify({ error: { message: "captured" } }), { status: 400 }));
    }) as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.unstubAllEnvs();
  });

  it("with replay on, sends the thinking block back with exactly one binding value and one beta", async () => {
    const { payload, betas } = await send(REPLAY_ON);

    expect(thinkingBlocksSent(payload)).toEqual([{ type: "thinking", thinking: "", signature: SIGNATURE }]);
    expect(bindingValues(payload)).toEqual([{ prefix_mismatch_behavior: "drop_block" }]);
    expect(betas.filter((beta) => beta === BINDING_BETA)).toHaveLength(1);
  });

  it("with replay off, strips the block, and the shaper's drop_block goes out once, harmlessly", async () => {
    const { payload, betas } = await send(undefined);

    expect(thinkingBlocksSent(payload)).toEqual([]);
    expect(bindingValues(payload)).toEqual([{ prefix_mismatch_behavior: "drop_block" }]);
    expect(betas.filter((beta) => beta === BINDING_BETA)).toHaveLength(1);
  });

  it("asks for a refusal instead, once, when the process says error", async () => {
    vi.stubEnv("PLAYER_ONE_THINKING_BINDING_MISMATCH", "error");
    const { payload, betas } = await send(REPLAY_ON);

    expect(thinkingBlocksSent(payload)).toHaveLength(1);
    expect(bindingValues(payload)).toEqual([{ prefix_mismatch_behavior: "error" }]);
    expect(betas.filter((beta) => beta === BINDING_BETA)).toHaveLength(1);
  });

  it("keeps stripping when the config turns replay on for another provider", async () => {
    const { payload } = await send({
      models: { thinkingReplayByProvider: { "anthropic-vertex": true } },
    } as PlayerOneConfig);

    expect(thinkingBlocksSent(payload)).toEqual([]);
  });

  // The stopgap beside the shaper, for a binding model the catalogue does not
  // shape (a custom provider's): the same one value, from the same place.
  it("gives the stopgap path the same value, override included", () => {
    const sendCustom = (): unknown[] => {
      const payload: Record<string, unknown> = { thinking: { type: "enabled", budget_tokens: 16_384 } };
      const underlying: StreamFn = (m, _context, options) => {
        options?.onPayload?.(payload, m);
        return {} as ReturnType<StreamFn>;
      };
      void createAnthropicEffortWrapper(underlying, "high")(
        { api: "anthropic-messages", provider: "custom-claude-proxy", id: ROW.id } as Model<"anthropic-messages">,
        { messages: [] } as Context,
        { apiKey: API_KEY },
      );
      return bindingValues(payload);
    };

    expect(sendCustom()).toEqual([{ prefix_mismatch_behavior: "drop_block" }]);
    vi.stubEnv("PLAYER_ONE_THINKING_BINDING_MISMATCH", "error");
    expect(sendCustom()).toEqual([{ prefix_mismatch_behavior: "error" }]);
  });

  it("says drop_block unless the process asks for error", () => {
    expect(thinkingBlockBinding({} as NodeJS.ProcessEnv)).toEqual({ prefix_mismatch_behavior: "drop_block" });
    expect(thinkingBlockBinding({ PLAYER_ONE_THINKING_BINDING_MISMATCH: "error" } as NodeJS.ProcessEnv)).toEqual({
      prefix_mismatch_behavior: "error",
    });
    expect(
      thinkingBlockBinding({ PLAYER_ONE_THINKING_BINDING_MISMATCH: "anything else" } as NodeJS.ProcessEnv),
    ).toEqual({
      prefix_mismatch_behavior: "drop_block",
    });
  });
});
