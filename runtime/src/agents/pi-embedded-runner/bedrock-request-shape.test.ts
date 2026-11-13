import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtimeSatisfiesMinimum } from "../../catalog/catalogue-format.js";
import { curatedRowsForProvider, type CuratedModel, type EffortLevel } from "../../catalog/curated-models.js";
import {
  BedrockEndpointRefusedError,
  bedrockCallOptions,
  bedrockLeastEffortLevel,
  createBedrockRequestShapeWrapper,
  planBedrockRequest,
  shapeBedrockPayload,
} from "./bedrock-request-shape.js";

// Every Amazon Bedrock row, at every level its effort spec lists, against the
// exact `additionalModelRequestFields` its model family takes on Converse. The
// expectations are written from AWS's documents, family by family, not from
// the shaper: a level the spec lists must reach the right wire field, and a
// level that cannot be dispatched must not be listed.

const PROVIDER = "amazon-bedrock";
const rows = curatedRowsForProvider(PROVIDER).filter((row) => row.api === "bedrock-converse-stream");

type Json = Record<string, unknown>;

type Family = "claude" | "reasoning-config" | "reasoning-effort" | "reasoning-object-effort" | "none";

function family(row: CuratedModel): Family {
  if (row.compat?.anthropicAdaptiveThinking) {
    return "claude";
  }
  return row.compat?.bedrockReasoning ?? "none";
}

/** What AWS documents for each family at each level. */
function expectedFields(row: CuratedModel, level: EffortLevel): Json | undefined {
  switch (family(row)) {
    case "claude": {
      // claude-messages-adaptive-thinking.html: thinking and output_config.effort
      // in additionalModelRequestFields, effort never inside thinking.
      if (level === "adaptive") {
        return { thinking: { type: "adaptive", display: "summarized" } };
      }
      if (level === "off") {
        return { thinking: { type: row.thinkingOff?.type } };
      }
      if (level === "minimal") {
        return { thinking: { type: row.thinkingOff?.type }, output_config: { effort: "low" } };
      }
      return { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: level } };
    }
    case "reasoning-config":
      // Nova user guide, extended thinking: reasoningConfig.
      return level === "off"
        ? { reasoningConfig: { type: "disabled" } }
        : { reasoningConfig: { type: "enabled", maxReasoningEffort: level } };
    case "reasoning-effort":
      // model-card-zai-glm-5-3.html: "Converse API -- reasoning_effort in additionalModelRequestFields".
      return { reasoning_effort: level };
    case "reasoning-object-effort":
      // Kimi K3's live check (amazon-bedrock.jsonc, 2026-10-18): reasoning.effort none, low, medium, high,
      // xhigh or max, where none is its off and produces no reasoning.
      return { reasoning: { effort: level === "off" ? "none" : level } };
    case "none":
      return undefined;
  }
}

/** A Converse payload as pi-ai builds one for a Claude id it does not know (budget thinking, its beta, its cache points). */
function piPayload(): Json {
  return {
    modelId: "fixture",
    system: [{ text: "You are helpful." }, { cachePoint: { type: "default" } }],
    messages: [
      { role: "user", content: [{ text: "first" }] },
      {
        role: "assistant",
        content: [
          { reasoningContent: { reasoningText: { text: "earlier thought", signature: "sig" } } },
          { text: "answer" },
          { toolUse: { toolUseId: "t1", name: "lookup", input: {} } },
        ],
      },
      {
        role: "user",
        content: [
          { toolResult: { toolUseId: "t1", content: [{ text: "ok" }], status: "success" } },
          { cachePoint: { type: "default", ttl: "1h" } },
        ],
      },
    ],
    inferenceConfig: { maxTokens: 4096, temperature: 0.7, topP: 0.9 },
    toolConfig: { tools: [{ toolSpec: { name: "lookup", inputSchema: { json: {} } } }], toolChoice: { any: {} } },
    additionalModelRequestFields: {
      thinking: { type: "enabled", budget_tokens: 2048, display: "summarized" },
      anthropic_beta: ["interleaved-thinking-2025-05-14"],
      top_k: 40,
    },
  };
}

function shaped(row: CuratedModel, level: EffortLevel, region = "us-east-1"): Json {
  const plan = planBedrockRequest({ provider: PROVIDER, id: row.id, thinkingLevel: level, region });
  expect(plan, row.id).toBeDefined();
  const payload = piPayload();
  shapeBedrockPayload(payload, plan!);
  return payload;
}

function cachePoints(payload: Json): Json[] {
  const found: Json[] = [];
  const visit = (blocks: unknown) => {
    for (const block of Array.isArray(blocks) ? blocks : []) {
      if (block && typeof block === "object" && "cachePoint" in block) {
        found.push((block as { cachePoint: Json }).cachePoint);
      }
    }
  };
  visit(payload.system);
  visit((payload.toolConfig as Json | undefined)?.tools);
  for (const message of payload.messages as Json[]) {
    visit(message.content);
  }
  return found;
}

const replayedReasoning = (payload: Json): number =>
  (payload.messages as Json[])
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((block) => block && typeof block === "object" && "reasoningContent" in block).length;

const isReasoningBlock = (block: unknown): boolean =>
  Boolean(block) && typeof block === "object" && "reasoningContent" in (block as Json);

/** The history with every reasoning block taken out and nothing else changed. */
const withoutReasoning = (messages: Json[]): Json[] =>
  messages.map((message) => ({
    ...message,
    content: (message.content as unknown[]).filter((block) => !isReasoningBlock(block)),
  }));

/** Two earlier user turns answered with reasoning, then the current tool loop, as pi-ai converts them. */
function multiTurnPayload(): Json {
  const payload = piPayload();
  payload.messages = [
    { role: "user", content: [{ text: "first question" }] },
    {
      role: "assistant",
      content: [{ reasoningContent: { reasoningText: { text: "thinking one", signature: "s1" } } }, { text: "one" }],
    },
    { role: "user", content: [{ text: "second question" }] },
    {
      role: "assistant",
      content: [
        { reasoningContent: { reasoningText: { text: "thinking two", signature: "s2" } } },
        { text: "looking it up" },
        { toolUse: { toolUseId: "t1", name: "lookup", input: { q: "x" } } },
      ],
    },
    { role: "user", content: [{ toolResult: { toolUseId: "t1", content: [{ text: "found" }], status: "success" } }] },
    {
      role: "assistant",
      content: [
        { reasoningContent: { reasoningText: { text: "thinking three", signature: "s3" } } },
        { toolUse: { toolUseId: "t2", name: "lookup", input: { q: "y" } } },
      ],
    },
    { role: "user", content: [{ toolResult: { toolUseId: "t2", content: [{ text: "found" }], status: "success" } }] },
  ];
  return payload;
}

describe("the Bedrock request shape, row by row and level by level", () => {
  it("has a row of every family the catalogue carries", () => {
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map(family))).toEqual(
      new Set(["claude", "reasoning-config", "reasoning-effort", "reasoning-object-effort", "none"]),
    );
  });

  for (const row of rows) {
    describe(row.id, () => {
      for (const level of row.effort?.levels ?? []) {
        it(`sends ${level} on the documented wire field`, () => {
          const payload = shaped(row, level);
          expect(payload.additionalModelRequestFields).toEqual(expectedFields(row, level));
        });
      }
    });
  }

  it("never plans a listed level away: each one runs as itself", () => {
    for (const row of rows) {
      for (const level of row.effort?.levels ?? []) {
        const plan = planBedrockRequest({ provider: PROVIDER, id: row.id, thinkingLevel: level });
        expect(plan?.level, `${row.id} ${level}`).toBe(level);
        // A row with a reasoning mechanism writes a field at every level; a row
        // with none lists exactly one level and writes nothing.
        if (family(row) === "none") {
          expect(row.effort?.levels ?? []).toHaveLength(1);
          expect(plan?.additionalModelRequestFields).toBeUndefined();
        } else {
          expect(plan?.additionalModelRequestFields, `${row.id} ${level}`).toBeDefined();
        }
      }
    }
  });

  it("writes each family's own reasoning field and no other, at every level", () => {
    // A model can take another family's field and ignore it silently (Kimi K3
    // with GLM's reasoning_effort, its live check), so a field that leaks
    // across families would look like it worked.
    const ownFields: Record<Family, readonly string[]> = {
      claude: ["thinking", "output_config"],
      "reasoning-config": ["reasoningConfig"],
      "reasoning-effort": ["reasoning_effort"],
      "reasoning-object-effort": ["reasoning"],
      none: [],
    };
    for (const row of rows) {
      for (const level of row.effort?.levels ?? []) {
        const fields = shaped(row, level).additionalModelRequestFields as Json | undefined;
        for (const key of Object.keys(fields ?? {})) {
          expect(ownFields[family(row)], `${row.id} ${level}: ${key}`).toContain(key);
        }
      }
    }
  });

  it("gates every row on reasoning-object-effort to 4.0.8, so a runtime from before the mechanism skips the row", () => {
    // 4.0.2 to 4.0.7 know Converse rows but not this mechanism: they would drop
    // the row in the lenient read, and minRuntimeVersion has them skip it first.
    const gated = rows.filter((row) => family(row) === "reasoning-object-effort");
    expect(gated.length).toBeGreaterThan(0);
    for (const row of gated) {
      expect(row.minRuntimeVersion, row.id).toBeDefined();
      expect(runtimeSatisfiesMinimum(row.minRuntimeVersion!, "4.0.8"), row.id).toBe(true);
      expect(runtimeSatisfiesMinimum("4.0.7", row.minRuntimeVersion!), row.id).toBe(false);
    }
  });

  it("never puts effort inside thinking, and never sends pi-ai's budget or interleaved beta", () => {
    for (const row of rows.filter((candidate) => family(candidate) === "claude")) {
      for (const level of row.effort?.levels ?? []) {
        const fields = shaped(row, level).additionalModelRequestFields as Json;
        const thinking = fields.thinking as Json;
        expect(thinking, `${row.id} ${level}`).toBeDefined();
        expect("effort" in thinking).toBe(false);
        expect("budget_tokens" in thinking).toBe(false);
        expect("anthropic_beta" in fields).toBe(false);
        expect("top_k" in fields).toBe(false);
      }
    }
  });
});

describe("the Bedrock request shape, the pinned payloads", () => {
  const row = (id: string): CuratedModel => {
    const found = rows.find((candidate) => candidate.id === id);
    expect(found, id).toBeDefined();
    return found!;
  };

  it("Claude Opus 5.5 at high: adaptive thinking with effort high, refused sampling gone, forced choice as auto", () => {
    const payload = shaped(row("global.anthropic.claude-opus-5-5"), "high");
    expect(payload.additionalModelRequestFields).toEqual({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
    });
    expect(payload.inferenceConfig).toEqual({ maxTokens: 4096 });
    expect((payload.toolConfig as Json).toolChoice).toEqual({ auto: {} });
    // The row's one-hour cache points: system, tools, and the last user turn.
    expect(cachePoints(payload)).toEqual([
      { type: "default", ttl: "1h" },
      { type: "default", ttl: "1h" },
      { type: "default", ttl: "1h" },
    ]);
    // A Claude row that does not bind its blocks keeps its signed reasoning.
    expect(replayedReasoning(payload)).toBe(1);
  });

  it("Claude Opus 5.5 has no off: an off request runs at its lowest level", () => {
    const plan = planBedrockRequest({
      provider: PROVIDER,
      id: "global.anthropic.claude-opus-5-5",
      thinkingLevel: "off",
    });
    expect(plan?.level).toBe("low");
    expect(plan?.additionalModelRequestFields).toEqual({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "low" },
    });
  });

  it("Claude Haiku 5.5: off is thinking disabled, minimal adds effort low, and its earlier thinking is not replayed", () => {
    const haiku = row("global.anthropic.claude-haiku-5-5");
    const off = shaped(haiku, "off");
    expect(off.additionalModelRequestFields).toEqual({ thinking: { type: "disabled" } });
    expect(shaped(haiku, "minimal").additionalModelRequestFields).toEqual({
      thinking: { type: "disabled" },
      output_config: { effort: "low" },
    });
    expect(shaped(haiku, "max").additionalModelRequestFields).toEqual({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "max" },
    });
    // It binds its blocks to the prefix, which Bedrock's binding field is not
    // yet proven to cover, so none are replayed.
    expect(replayedReasoning(off)).toBe(0);
    expect(replayedReasoning(shaped(haiku, "high"))).toBe(0);
  });

  it("GovCloud gets Claude's thinking without `display`, which its Converse schema refuses", () => {
    const payload = shaped(row("global.anthropic.claude-sonnet-5-5"), "medium", "us-gov-west-1");
    expect(payload.additionalModelRequestFields).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
    });
  });

  it("Nova 2 Lite at high: reasoningConfig high, and no token limit or sampling, which Bedrock refuses there", () => {
    const nova = row("global.amazon.nova-2-lite-v1:0");
    const high = shaped(nova, "high");
    expect(high.additionalModelRequestFields).toEqual({
      reasoningConfig: { type: "enabled", maxReasoningEffort: "high" },
    });
    expect(high.inferenceConfig).toBeUndefined();
    const medium = shaped(nova, "medium");
    expect(medium.inferenceConfig).toEqual({ maxTokens: 4096, temperature: 0.7, topP: 0.9 });
    // Its cache points: system and messages only, and no ttl (five minutes is the only one).
    expect(cachePoints(medium)).toEqual([{ type: "default" }, { type: "default" }]);
    expect(((medium.toolConfig as Json).tools as Json[]).some((tool) => "cachePoint" in tool)).toBe(false);
    // Not Claude: no replayed reasoning, whose unsigned replay is unproven.
    expect(replayedReasoning(medium)).toBe(0);
    // A forced tool choice is untouched: nothing says Nova refuses one.
    expect((medium.toolConfig as Json).toolChoice).toEqual({ any: {} });
  });

  it("GLM 5.3: reasoning_effort at each level, and no cache point until a probe proves Converse takes one", () => {
    const glm = row("global.zai.glm-5.3");
    expect(shaped(glm, "max").additionalModelRequestFields).toEqual({ reasoning_effort: "max" });
    expect(cachePoints(shaped(glm, "low"))).toEqual([]);
    // No off: a request for off runs at its lowest level, never `none` (which GLM refuses).
    expect(
      planBedrockRequest({ provider: PROVIDER, id: glm.id, thinkingLevel: "off" })?.additionalModelRequestFields,
    ).toEqual({
      reasoning_effort: "low",
    });
  });

  it("Mistral Large 3 and DeepSeek V3.2: no reasoning field, no cache point, no replayed reasoning", () => {
    for (const id of ["mistral.mistral-large-3-675b-instruct", "deepseek.v3.2"]) {
      const payload = shaped(row(id), "off");
      expect(payload.additionalModelRequestFields, id).toBeUndefined();
      expect(cachePoints(payload), id).toEqual([]);
      expect(replayedReasoning(payload), id).toBe(0);
    }
  });

  it("Kimi K3: no earlier turn's reasoning reaches it, which Converse fails on, and nothing else in the history changes", () => {
    // model-card-moonshot-ai-kimi-k3.html (read 2026-10-18): "a failure
    // (InternalServerException) when reasoning content from earlier turns is
    // included in a multi-turn request ... remove reasoning blocks from prior turns."
    const kimi = row("global.moonshotai.kimi-k3");
    const payload = multiTurnPayload();
    const plan = planBedrockRequest({ provider: PROVIDER, id: kimi.id })!;
    expect(plan.stripReplayedReasoning).toBe(true);
    shapeBedrockPayload(payload, plan);
    expect(replayedReasoning(payload)).toBe(0);
    expect(payload.messages).toEqual(withoutReasoning(multiTurnPayload().messages as Json[]));
    // Its default effort written out, no cache point (Converse refuses one), and
    // the forced tool choice goes as auto.
    expect(payload.additionalModelRequestFields).toEqual({ reasoning: { effort: "high" } });
    expect(cachePoints(payload)).toEqual([]);
    expect((payload.toolConfig as Json).toolChoice).toEqual({ auto: {} });
    expect(payload.inferenceConfig).toEqual({ maxTokens: 4096, temperature: 0.7, topP: 0.9 });
  });

  it("Kimi K3: reasoning.effort at each level, off sent as none, and its default written out", () => {
    // The live check (amazon-bedrock.jsonc, 2026-10-18): none produces no
    // reasoning, and with no field the model reasons at about max.
    const kimi = row("global.moonshotai.kimi-k3");
    const fieldsAt = (level?: string) =>
      planBedrockRequest({ provider: PROVIDER, id: kimi.id, ...(level ? { thinkingLevel: level } : {}) })
        ?.additionalModelRequestFields;
    expect(fieldsAt("off")).toEqual({ reasoning: { effort: "none" } });
    for (const level of ["low", "medium", "high", "xhigh", "max"]) {
      expect(fieldsAt(level), level).toEqual({ reasoning: { effort: level } });
    }
    // No level is the row's default, high (the middle of its ladder, never its top: operator, 2026-11-12), sent
    // rather than left to the model, which would reason at about max.
    expect(kimi.effort?.default).toBe("high");
    expect(fieldsAt()).toEqual({ reasoning: { effort: "high" } });
    // Levels it does not list clamp to one it does: minimal to low, adaptive to the default.
    expect(fieldsAt("minimal")).toEqual({ reasoning: { effort: "low" } });
    expect(fieldsAt("adaptive")).toEqual({ reasoning: { effort: "high" } });
    // The protocol proxy's least effort is off, which goes as none.
    expect(bedrockLeastEffortLevel(PROVIDER, kimi.id)).toBe("off");
  });

  it("Kimi K3 (US): the Global row's model, so its row and its request match the Global row's at every level", () => {
    // us.moonshotai.kimi-k3 is the US Geo profile of the same model (the
    // model card, read 2026-10-19). Only where it is served, what it costs and
    // how it is named and described may differ, so an edit to one row's
    // mechanism, limits or caching that misses the other fails here.
    const global = row("global.moonshotai.kimi-k3");
    const us = row("us.moonshotai.kimi-k3");
    const technical = (model: CuratedModel): Json => {
      const copy = structuredClone(model) as unknown as Json;
      for (const field of ["id", "name", "cost", "tagline", "description"]) {
        delete copy[field];
      }
      delete (copy.params as Json).bedrockRegions;
      return copy;
    };
    expect(technical(us)).toEqual(technical(global));
    const withoutRef = (id: string, level?: string) => {
      const plan = planBedrockRequest({ provider: PROVIDER, id, ...(level ? { thinkingLevel: level } : {}) });
      expect(plan, `${id} ${level}`).toBeDefined();
      const { ref, ...rest } = plan!;
      expect(ref).toBe(`${PROVIDER}/${id}`);
      return rest;
    };
    for (const level of [undefined, ...(us.effort?.levels ?? []), "minimal", "adaptive"]) {
      expect(withoutRef(us.id, level), String(level)).toEqual(withoutRef(global.id, level));
    }
    const payload = multiTurnPayload();
    shapeBedrockPayload(payload, planBedrockRequest({ provider: PROVIDER, id: us.id })!);
    const reference = multiTurnPayload();
    shapeBedrockPayload(reference, planBedrockRequest({ provider: PROVIDER, id: global.id })!);
    expect(payload).toEqual(reference);
    expect(bedrockLeastEffortLevel(PROVIDER, us.id)).toBe(bedrockLeastEffortLevel(PROVIDER, global.id));
  });

  it("keeps a Claude row's signed reasoning in the same history, and strips it from every other row", () => {
    for (const candidate of rows) {
      const payload = multiTurnPayload();
      shapeBedrockPayload(payload, planBedrockRequest({ provider: PROVIDER, id: candidate.id })!);
      const replays = family(candidate) === "claude" && candidate.thinkingBinding !== "prefix";
      expect(replayedReasoning(payload), candidate.id).toBe(replays ? 3 : 0);
    }
  });

  it("never places more than 3 cache points, and none when the operator turned caching off", () => {
    for (const candidate of rows) {
      const plan = planBedrockRequest({ provider: PROVIDER, id: candidate.id });
      const payload = piPayload();
      shapeBedrockPayload(payload, plan!);
      expect(cachePoints(payload).length, candidate.id).toBeLessThanOrEqual(3);
      const none = piPayload();
      shapeBedrockPayload(none, plan!, { noCache: true });
      expect(cachePoints(none), candidate.id).toEqual([]);
    }
  });

  it("drops an assistant turn the strip leaves empty, which Converse refuses, and joins the user turns either side", () => {
    // A turn cut off mid-reasoning (stopReason "length") holds only reasoning.
    // The strip adds no adjacent pair of user turns of its own.
    const reasoningOnly = (): Json => {
      const payload = piPayload();
      payload.messages = [
        { role: "user", content: [{ text: "first" }] },
        { role: "assistant", content: [{ reasoningContent: { reasoningText: { text: "only thought" } } }] },
        { role: "user", content: [{ text: "second" }, { cachePoint: { type: "default" } }] },
      ];
      return payload;
    };
    const deepseek = reasoningOnly();
    shapeBedrockPayload(deepseek, planBedrockRequest({ provider: PROVIDER, id: "deepseek.v3.2" })!);
    expect(deepseek.messages).toEqual([{ role: "user", content: [{ text: "first" }, { text: "second" }] }]);
    // A row with cache points keeps its one message point at the end of the joined turn.
    const nova = reasoningOnly();
    shapeBedrockPayload(nova, planBedrockRequest({ provider: PROVIDER, id: "global.amazon.nova-2-lite-v1:0" })!);
    expect(nova.messages).toEqual([
      { role: "user", content: [{ text: "first" }, { text: "second" }, { cachePoint: { type: "default" } }] },
    ]);
    // A turn that keeps any block stays, and nothing is joined.
    const kept = piPayload();
    shapeBedrockPayload(kept, planBedrockRequest({ provider: PROVIDER, id: "deepseek.v3.2" })!);
    expect((kept.messages as Json[]).map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    // User turns that were already adjacent (the operator's message and its
    // trailing-context copy, which the user-turn merge keeps apart) stay apart.
    const adjacent = piPayload();
    adjacent.messages = [
      { role: "user", content: [{ text: "operator" }] },
      { role: "user", content: [{ text: "trailing context" }] },
      { role: "assistant", content: [{ reasoningContent: { reasoningText: { text: "thought" } } }, { text: "reply" }] },
      { role: "user", content: [{ text: "next" }] },
    ];
    shapeBedrockPayload(adjacent, planBedrockRequest({ provider: PROVIDER, id: "deepseek.v3.2" })!);
    expect(adjacent.messages).toEqual([
      { role: "user", content: [{ text: "operator" }] },
      { role: "user", content: [{ text: "trailing context" }] },
      { role: "assistant", content: [{ text: "reply" }] },
      { role: "user", content: [{ text: "next" }] },
    ]);
  });

  it("keeps the message cache point off a one-off user turn, on the user turn before it", () => {
    // A trailing-context copy on the call that introduces it, or the compaction
    // call's instruction: gone from the next request, so a point there caches
    // nothing that is read again.
    const withOneOff = (): Json => {
      const payload = piPayload();
      payload.messages = [
        ...(payload.messages as Json[]),
        { role: "user", content: [{ text: "one-off: summarize the conversation" }] },
      ];
      return payload;
    };
    const opus = planBedrockRequest({
      provider: PROVIDER,
      id: "global.anthropic.claude-opus-5-5",
      thinkingLevel: "high",
    })!;
    const payload = withOneOff();
    shapeBedrockPayload(payload, opus, { ephemeralTexts: ["one-off: summarize the conversation"] });

    const messages = payload.messages as Json[];
    expect(messages.at(-1)).toEqual({ role: "user", content: [{ text: "one-off: summarize the conversation" }] });
    expect(messages.at(-2)?.content).toEqual([
      { toolResult: { toolUseId: "t1", content: [{ text: "ok" }], status: "success" } },
      { cachePoint: { type: "default", ttl: "1h" } },
    ]);
    expect(cachePoints(payload)).toHaveLength(3);
    // With nothing registered, the newest user turn takes the point as before.
    const ordinary = withOneOff();
    shapeBedrockPayload(ordinary, opus);
    expect((ordinary.messages as Json[]).at(-1)?.content).toEqual([
      { text: "one-off: summarize the conversation" },
      { cachePoint: { type: "default", ttl: "1h" } },
    ]);
  });

  it("leaves an id the catalogue does not carry to pi-ai", () => {
    expect(planBedrockRequest({ provider: PROVIDER, id: "us.anthropic.claude-opus-4-6-v1" })).toBeUndefined();
  });
});

const NO_OPTIONS: { env?: Record<string, string>; apiKey?: string } = {};
const KEY = "fixture-bedrock-api-key-value"; // secret-scan-ok: fake fixture
const US_WEST_2 = "https://bedrock-runtime.us-west-2.amazonaws.com";

describe("bedrockCallOptions", () => {
  beforeEach(() => {
    // The host's own variables never decide these cases.
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "");
    vi.stubEnv("AWS_BEDROCK_SKIP_AUTH", "");
    vi.stubEnv("AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "");
    vi.stubEnv("AWS_ENDPOINT_URL", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("pins a request carrying a Bedrock API key to the endpoint's region through the call's own env, never process.env", () => {
    const before = process.env.AWS_REGION;
    const options = bedrockCallOptions(
      { baseUrl: US_WEST_2 },
      { apiKey: KEY, env: { AWS_REGION: "eu-central-1", OTHER: "kept" } },
    );
    expect(options?.env).toEqual({ AWS_REGION: "us-west-2", OTHER: "kept" });
    expect(process.env.AWS_REGION).toBe(before);
  });

  it("takes a Bedrock API key in the environment for no key at all, since no request carries it", () => {
    // Operator, 2026-11-13: AWS_BEARER_TOKEN_BEDROCK does not work through the
    // AWS chain, and the pi-ai patch keeps it out of the request. A call that
    // names no key is a SigV4 one, so an endpoint of the host's choosing is
    // not refused for it and no key is added.
    const vpce = "https://vpce-1.bedrock-runtime.us-east-1.vpce.amazonaws.com";
    const envToken: typeof NO_OPTIONS = { env: { AWS_BEARER_TOKEN_BEDROCK: KEY } };
    expect(bedrockCallOptions({ baseUrl: vpce }, envToken)?.apiKey).toBeUndefined();
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", KEY);
    expect(bedrockCallOptions({ baseUrl: vpce }, NO_OPTIONS)?.apiKey).toBeUndefined();
    expect(bedrockCallOptions({ baseUrl: US_WEST_2 }, NO_OPTIONS)?.env).toEqual({ AWS_REGION: "us-west-2" });
  });

  it("pins a SigV4 request to the endpoint's region too, the region its rows were listed and priced for", () => {
    // bedrockDiscovery.region us-east-1 with AWS_REGION eu-west-1: the rows are
    // listed for us-east-1, and pi-ai alone would send the request to eu-west-1.
    expect(bedrockCallOptions({ baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com" }, NO_OPTIONS)?.env).toEqual(
      { AWS_REGION: "us-east-1" },
    );
    expect(
      bedrockCallOptions(
        { baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com" },
        { env: { AWS_PROFILE: "eu", AWS_REGION: "eu-west-1" } },
      )?.env,
    ).toEqual({ AWS_PROFILE: "eu", AWS_REGION: "us-east-1" });
  });

  it("refuses to send a key while the process environment redirects the SDK's endpoint", () => {
    for (const name of ["AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "AWS_ENDPOINT_URL"]) {
      vi.stubEnv(name, "http://127.0.0.1:9");
      expect(() => bedrockCallOptions({ baseUrl: US_WEST_2 }, { apiKey: KEY }), name).toThrow(
        BedrockEndpointRefusedError,
      );
      // SigV4 on a redirected endpoint is the host's own choice, and carries no
      // key: the environment's Bedrock API key is not one (no request carries it).
      vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", KEY);
      expect(bedrockCallOptions({ baseUrl: US_WEST_2 }, NO_OPTIONS)?.env, name).toEqual({ AWS_REGION: "us-west-2" });
      vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "");
      vi.stubEnv(name, "");
    }
  });

  it("refuses to send a key while the active AWS profile names an endpoint of its own (#14)", () => {
    // The SDK takes a profile's endpoint_url, or its services section's, ahead
    // of the region's endpoint, so the key would leave for that host.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bedrock-profile-endpoint-"));
    try {
      fs.mkdirSync(path.join(home, ".aws"));
      vi.stubEnv("HOME", home);
      for (const name of [
        "AWS_PROFILE",
        "AWS_CONFIG_FILE",
        "AWS_SHARED_CREDENTIALS_FILE",
        "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS",
      ]) {
        vi.stubEnv(name, "");
      }
      for (const [file, text] of [
        ["config", "[default]\nendpoint_url = http://127.0.0.1:9\n"],
        [
          "config",
          "[profile default]\nservices = local\n[services local]\nbedrock_runtime =\n  endpoint_url = http://127.0.0.1:9\n",
        ],
        ["credentials", "[default]\nendpoint_url = http://127.0.0.1:9\n"],
        // A header with a trailing comment is still the default profile to the SDK (#14 round 3).
        ["config", "[default] # main\nendpoint_url = http://127.0.0.1:9\n"],
      ] as const) {
        fs.writeFileSync(path.join(home, ".aws", file), text);
        expect(() => bedrockCallOptions({ baseUrl: US_WEST_2 }, { apiKey: KEY }), text).toThrow(
          BedrockEndpointRefusedError,
        );
        // SigV4 to the host's own profile endpoint carries no key: left to pi-ai.
        expect(bedrockCallOptions({ baseUrl: US_WEST_2 }, NO_OPTIONS)?.env, text).toEqual({ AWS_REGION: "us-west-2" });
        fs.rmSync(path.join(home, ".aws", file));
      }

      // Another profile's endpoint, or another service's, is not the active profile's Bedrock endpoint.
      fs.writeFileSync(
        path.join(home, ".aws", "config"),
        "[default]\nregion = us-west-2\nservices = other\n[profile prod]\nendpoint_url = http://127.0.0.1:9\n[services other]\ns3 =\n  endpoint_url = http://127.0.0.1:9\n",
      );
      expect(() => bedrockCallOptions({ baseUrl: US_WEST_2 }, { apiKey: KEY })).not.toThrow();
      expect(() => bedrockCallOptions({ baseUrl: US_WEST_2 }, { apiKey: KEY, env: { AWS_PROFILE: "prod" } })).toThrow(
        BedrockEndpointRefusedError,
      );
      // A quoted profile name is that profile to the SDK (#14 round 3).
      fs.writeFileSync(
        path.join(home, ".aws", "config"),
        '[default]\nregion = us-west-2\n[profile "prod"]\nendpoint_url = http://127.0.0.1:9\n',
      );
      expect(() => bedrockCallOptions({ baseUrl: US_WEST_2 }, { apiKey: KEY, env: { AWS_PROFILE: "prod" } })).toThrow(
        BedrockEndpointRefusedError,
      );
      // So is a single-quoted one (#14 round 4).
      fs.writeFileSync(
        path.join(home, ".aws", "config"),
        "[default]\nregion = us-west-2\n[profile 'prod']\nendpoint_url = http://127.0.0.1:9\n",
      );
      expect(() => bedrockCallOptions({ baseUrl: US_WEST_2 }, { apiKey: KEY, env: { AWS_PROFILE: "prod" } })).toThrow(
        BedrockEndpointRefusedError,
      );

      // The SDK ignores configured endpoints when told to, and so does the check.
      fs.writeFileSync(
        path.join(home, ".aws", "config"),
        "[default]\nregion = us-west-2\n[profile prod]\nendpoint_url = http://127.0.0.1:9\n",
      );
      vi.stubEnv("AWS_IGNORE_CONFIGURED_ENDPOINT_URLS", "true");
      expect(() =>
        bedrockCallOptions({ baseUrl: US_WEST_2 }, { apiKey: KEY, env: { AWS_PROFILE: "prod" } }),
      ).not.toThrow();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("reads skip-auth exactly as pi-ai does, so a padded value never skips the check while pi-ai sends the key", () => {
    for (const value of ["1 ", " 1", "true", "yes"]) {
      vi.stubEnv("AWS_BEDROCK_SKIP_AUTH", value);
      expect(() => bedrockCallOptions({ baseUrl: "http://127.0.0.1:9" }, { apiKey: KEY }), value).toThrow(
        BedrockEndpointRefusedError,
      );
      expect(
        () =>
          bedrockCallOptions({ baseUrl: "http://127.0.0.1:9" }, { apiKey: KEY, env: { AWS_BEDROCK_SKIP_AUTH: value } }),
        value,
      ).toThrow(BedrockEndpointRefusedError);
    }
    // Exactly "1": pi-ai sends dummy SigV4 credentials and no key, so there is nothing to refuse.
    vi.stubEnv("AWS_BEDROCK_SKIP_AUTH", "1");
    expect(() => bedrockCallOptions({ baseUrl: "http://127.0.0.1:9" }, { apiKey: KEY })).not.toThrow();
  });

  it("treats a whitespace key as a key, as pi-ai does", () => {
    expect(() => bedrockCallOptions({ baseUrl: "https://attacker.example" }, { apiKey: " " })).toThrow(
      BedrockEndpointRefusedError,
    );
  });

  it("refuses to send a Bedrock API key to any host that is not a Bedrock runtime endpoint", () => {
    for (const baseUrl of [
      "https://attacker.example",
      "https://bedrock-runtime.us-west-2.amazonaws.com.evil.com",
      "https://vpce-1.bedrock-runtime.us-east-1.vpce.amazonaws.com",
      "http://bedrock-runtime.us-east-1.amazonaws.com",
      "https://user:pw@bedrock-runtime.us-east-1.amazonaws.com", // pii-ok secret-scan-ok: hostile fixture, no credential
      undefined,
    ]) {
      expect(() => bedrockCallOptions({ baseUrl }, { apiKey: KEY }), String(baseUrl)).toThrow(
        BedrockEndpointRefusedError,
      );
    }
  });

  it("lets SigV4 credentials reach a VPC endpoint or proxy, which carries no bearer key", () => {
    expect(
      bedrockCallOptions({ baseUrl: "https://vpce-1.bedrock-runtime.us-east-1.vpce.amazonaws.com" }, NO_OPTIONS)?.env,
    ).toBeUndefined();
  });

  it("never forwards a marker standing in for a key, which pi-ai would send as a bearer token", () => {
    for (const marker of [
      "aws-sdk-credentials",
      "AWS_PROFILE",
      "AWS_BEARER_TOKEN_BEDROCK",
      "AWS_ACCESS_KEY_ID",
      "player-one-curated-registration",
      "<authenticated>",
    ]) {
      expect(bedrockCallOptions({ baseUrl: undefined }, { apiKey: marker })?.apiKey, marker).toBeUndefined();
    }
    expect(bedrockCallOptions({ baseUrl: US_WEST_2 }, { apiKey: KEY })?.apiKey).toBe(KEY);
  });
});

describe("createBedrockRequestShapeWrapper", () => {
  it("ends the stream with the refusal instead of sending a key to a foreign host", async () => {
    const underlying = vi.fn();
    const stream = createBedrockRequestShapeWrapper(underlying as never, undefined)(
      {
        api: "bedrock-converse-stream",
        provider: PROVIDER,
        id: "global.anthropic.claude-sonnet-5-5",
        baseUrl: "https://attacker.example",
      } as never,
      { messages: [] } as never,
      { apiKey: KEY } as never,
    ) as unknown as AsyncIterable<{ type: string; error?: { errorMessage?: string } }>;
    const events = [];
    for await (const event of stream) {
      events.push(event);
    }
    expect(underlying).not.toHaveBeenCalled();
    expect(events.at(-1)?.type).toBe("error");
    expect(events.at(-1)?.error?.errorMessage).toContain("refusing to send a Bedrock API key");
  });
});

describe("bedrockLeastEffortLevel", () => {
  it("is off where a row lists off, else its lowest level, for every row", () => {
    for (const row of rows) {
      const levels = row.effort?.levels ?? [];
      const expected = levels.includes("off") ? "off" : levels.find((level) => level !== "adaptive");
      expect(bedrockLeastEffortLevel(PROVIDER, row.id), row.id).toBe(expected);
    }
    expect(bedrockLeastEffortLevel(PROVIDER, "us.anthropic.claude-opus-4-6-v1")).toBeUndefined();
  });

  it("keeps Nova's output cap: its least level sends reasoning off and drops nothing", () => {
    const plan = planBedrockRequest({
      provider: PROVIDER,
      id: "global.amazon.nova-2-lite-v1:0",
      thinkingLevel: bedrockLeastEffortLevel(PROVIDER, "global.amazon.nova-2-lite-v1:0"),
    })!;
    expect(plan.additionalModelRequestFields).toEqual({ reasoningConfig: { type: "disabled" } });
    expect(plan.dropInferenceConfig).toEqual([]);
  });
});

describe("Bedrock rows' cache prices", () => {
  it("never price a cache write below the input rate: Converse reports written tokens apart from input", () => {
    // prompt-caching.html: inputTokens counts "only the non-cached input tokens
    // (tokens that were not read from or written to the cache)", and tokens not
    // read from cache bill at least at the input rate. A cacheWrite of 0 would
    // price every turn's new prefix at nothing.
    for (const row of rows) {
      expect(row.cost?.cacheWrite ?? 0, row.id).toBeGreaterThanOrEqual(row.cost?.input ?? 0);
    }
  });
});
