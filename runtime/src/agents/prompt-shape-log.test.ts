import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type Context, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { fixtureModel } from "../../test/helpers/models.js";
import { describePromptShape, promptShapeLogEnabled, wrapStreamFnPromptShapeLog } from "./prompt-shape-log.js";

const MODEL_ID = fixtureModel("api-flagship").id;
const SECRET = "the operator's private words";
const ON = { PLAYER_ONE_DEBUG_PROMPT_SHAPE: "1" } as NodeJS.ProcessEnv;

function model(api: string): Model<"openai-completions"> {
  return { api, provider: "xai", id: MODEL_ID } as unknown as Model<"openai-completions">;
}

/** A transport that builds a Chat Completions body from the context and hands it to onPayload. */
function completionsTransport(): { fn: StreamFn; sent: Array<Record<string, unknown>> } {
  const sent: Array<Record<string, unknown>> = [];
  const fn: StreamFn = async (m, context, options) => {
    const body: Record<string, unknown> = {
      model: m.id,
      messages: [
        { role: "system", content: context.systemPrompt },
        ...context.messages.map((message) => ({
          role: message.role,
          content: (message as { content?: unknown }).content,
        })),
      ],
      tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
    };
    const next = await options?.onPayload?.(body, m);
    sent.push((next ?? body) as Record<string, unknown>);
    return createAssistantMessageEventStream();
  };
  return { fn, sent };
}

function context(systemPrompt: string): Context {
  return {
    systemPrompt,
    messages: [{ role: "user", content: `hello, ${SECRET}`, timestamp: 1 }],
  } as unknown as Context;
}

describe("PLAYER_ONE_DEBUG_PROMPT_SHAPE", () => {
  it("is off unless set, and then leaves the transport untouched", () => {
    const { fn } = completionsTransport();
    expect(promptShapeLogEnabled({})).toBe(false);
    expect(wrapStreamFnPromptShapeLog(fn, { env: {} })).toBe(fn);
    expect(promptShapeLogEnabled(ON)).toBe(true);
  });

  it("logs each request's shape (lengths and hashes) and never its content", async () => {
    const lines: string[] = [];
    const { fn } = completionsTransport();
    const wrapped = wrapStreamFnPromptShapeLog(fn, {
      env: ON,
      sessionKey: "agent:main:aa:1",
      write: (line) => lines.push(line),
    });

    await wrapped(model("openai-completions"), context(`Standing rules. ${SECRET} `.repeat(200)), {});

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^prompt shape /);
    expect(lines[0]).not.toContain(SECRET);
    const shape = JSON.parse(lines[0].slice("prompt shape ".length)) as ReturnType<typeof describePromptShape> & {
      session: string;
    };
    expect(shape.session).toBe("agent:main:aa:1");
    expect(shape.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(shape.system?.chunks.map((c) => c.o).slice(0, 3)).toEqual([0, 1000, 2000]);
    expect(shape.tools?.count).toBe(1);
  });

  it("names the first 1,000-character chunk where two requests' system prompts part", () => {
    const base = "x".repeat(10_000);
    const moved = `${base.slice(0, 4_500)}Y${base.slice(4_501)}`;
    const describe = (text: string) =>
      describePromptShape({
        payload: { messages: [{ role: "system", content: text }] },
        api: "openai-completions",
        provider: "xai",
        model: MODEL_ID,
      });
    const a = describe(base).system!.chunks;
    const b = describe(moved).system!.chunks;
    const firstDifferent = a.findIndex((chunk, index) => chunk.h !== b[index]?.h);
    expect(firstDifferent).toBe(4);
    expect(a[firstDifferent]?.o).toBe(4_000);
  });

  it("describes the payload after every outer patch, with the outer headers hashed by name", async () => {
    const lines: string[] = [];
    const { fn } = completionsTransport();
    const inner = wrapStreamFnPromptShapeLog(fn, { env: ON, write: (line) => lines.push(line) });
    // An outer wrapper, as the runtime's are: it adds a header and patches the body.
    const outer: StreamFn = (m, ctx, options) =>
      inner(m, ctx, {
        ...options,
        headers: { ...options?.headers, "x-grok-conv-id": "player-one-agent-key" },
        onPayload: (payload) => {
          (payload as Record<string, unknown>).tool_stream = true;
          return options?.onPayload?.(payload, m);
        },
      });

    await outer(model("openai-completions"), context("rules"), {});

    const shape = JSON.parse(lines[0].slice("prompt shape ".length)) as ReturnType<typeof describePromptShape>;
    expect(shape.bodyKeys).toContain("tool_stream");
    expect(Object.keys(shape.headers)).toEqual(["x-grok-conv-id"]);
    expect(shape.headers["x-grok-conv-id"]).toMatch(/^[0-9a-f]{10}$/);
    expect(lines[0]).not.toContain("player-one-agent-key");
  });

  it("reads the Responses shape too, and ignores other APIs", async () => {
    const shape = describePromptShape({
      payload: {
        instructions: "rules ".repeat(400),
        input: [{ role: "user", content: [{ type: "input_text", text: SECRET }] }],
      },
      api: "openai-responses",
      provider: "xai",
      model: MODEL_ID,
    });
    expect(shape.system?.chars).toBe(2_400);
    expect(shape.messages).toHaveLength(1);
    expect(JSON.stringify(shape)).not.toContain(SECRET);

    const lines: string[] = [];
    const { fn } = completionsTransport();
    await wrapStreamFnPromptShapeLog(fn, { env: ON, write: (line) => lines.push(line) })(
      model("anthropic-messages"),
      context("rules"),
      {},
    );
    expect(lines).toEqual([]);
  });
});
