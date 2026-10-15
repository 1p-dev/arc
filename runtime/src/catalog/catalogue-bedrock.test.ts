import { describe, expect, it } from "vitest";
import { checkSourceProviderFile, readProviderFile } from "./catalogue-format.js";

// The catalogue rules for rows on Amazon Bedrock's Converse API
// (`api: "bedrock-converse-stream"`): a row lists only the levels its request
// shaper can send (agents/pi-embedded-runner/bedrock-request-shape.ts), and a
// runtime that cannot send a row's reasoning mechanism drops the row rather
// than dispatch every level the same. Synthetic rows only, so the suite pins
// the format and never moves with the real catalogue.

const PROVIDER = "fixture-bedrock";

const converseRow = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Fixture ${id}`,
  api: "bedrock-converse-stream",
  reasoning: false,
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 8_000, // secret-scan-ok: model output limit
  cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 0 },
  tokenizerFamily: "fixture-bedrock",
  capabilities: { agentic: "native", vision: "unsupported" },
  effort: { levels: ["off"], native: "off", default: "off" },
  ...extra,
});

const claudeRow = (extra: Record<string, unknown> = {}) =>
  converseRow("fixture.claude", {
    reasoning: true,
    effort: { levels: ["low", "medium", "high", "adaptive"], native: "adaptive", default: "high", adaptive: true },
    compat: { anthropicAdaptiveThinking: true },
    refusedParams: ["temperature", "top_p", "top_k"],
    forcedToolChoice: false,
    ...extra,
  });

const file = (models: unknown[]) => ({
  provider: PROVIDER,
  models: models.map((row, i) => (i === 0 ? { ...(row as object), recommended: true } : row)),
  superseded: {},
  removed: [],
  disabled: [],
});

const errorsOf = (raw: unknown) => {
  const read = readProviderFile(raw, { provider: PROVIDER });
  return read.ok ? [] : read.errors;
};

describe("the bedrock-converse-stream api in the strict read", () => {
  it("accepts a Claude row with Anthropic's fields, and rows on each Bedrock reasoning mechanism", () => {
    const models = [
      claudeRow(),
      converseRow("fixture.nova", {
        reasoning: true,
        effort: { levels: ["off", "low", "medium", "high"], native: "off", default: "medium" },
        compat: { bedrockReasoning: "reasoning-config" },
      }),
      converseRow("fixture.glm", {
        reasoning: true,
        effort: { levels: ["low", "medium", "high", "xhigh", "max"], native: "max", default: "max" },
        compat: { bedrockReasoning: "reasoning-effort" },
      }),
      converseRow("fixture.plain"),
    ];
    expect(errorsOf(file(models))).toEqual([]);
    expect(checkSourceProviderFile(PROVIDER, file(models))).toEqual([]);
  });

  it("takes the off setting and the binding on an adaptive Claude row", () => {
    const haiku = claudeRow({
      effort: {
        levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max", "adaptive"],
        native: "adaptive",
        default: "high",
        adaptive: true,
      },
      thinkingOff: { type: "disabled", maxEffort: "high" },
      thinkingBinding: "prefix",
    });
    expect(errorsOf(file([haiku]))).toEqual([]);
  });

  it("keeps the tool-type refusals and the sign-in claim to Anthropic's own API", () => {
    const at = `${PROVIDER}.models[0] (fixture.claude)`;
    expect(
      errorsOf(file([claudeRow({ refusedToolTypes: ["fixture_computer_20250101"], signInClientVersion: "2.1.0" })])),
    ).toEqual([
      `${at}.refusedToolTypes needs api "anthropic-messages"`,
      `${at}.signInClientVersion needs api "anthropic-messages"`,
    ]);
  });

  it("refuses a mechanism it does not know, one on another api, and one beside Anthropic's fields", () => {
    const at = `${PROVIDER}.models[0]`;
    expect(errorsOf(file([converseRow("fixture.x", { compat: { bedrockReasoning: "thinking-budget" } })]))).toContain(
      `${at} (fixture.x).compat.bedrockReasoning must be one of reasoning-config, reasoning-effort, not "thinking-budget"`,
    );
    expect(
      errorsOf(
        file([
          converseRow("fixture.x", { api: "openai-completions", compat: { bedrockReasoning: "reasoning-effort" } }),
        ]),
      ),
    ).toContain(`${at} (fixture.x).compat.bedrockReasoning needs api "bedrock-converse-stream"`);
    expect(
      errorsOf(
        file([claudeRow({ compat: { anthropicAdaptiveThinking: true, bedrockReasoning: "reasoning-effort" } })]),
      ),
    ).toContain(`${at} (fixture.claude).compat.bedrockReasoning and anthropicAdaptiveThinking cannot both be set`);
  });

  it("refuses a level the row's mechanism cannot send", () => {
    const at = `${PROVIDER}.models[0] (fixture.x).effort.levels`;
    const effortRow = (levels: string[]) =>
      converseRow("fixture.x", {
        reasoning: true,
        effort: { levels, native: levels[0], default: levels[0] },
        compat: { bedrockReasoning: "reasoning-effort" },
      });
    expect(errorsOf(file([effortRow(["off", "low", "high"])]))).toEqual([
      `${at} "off" cannot be sent by compat.bedrockReasoning "reasoning-effort" (it sends low, medium, high, xhigh, max)`,
    ]);
    expect(errorsOf(file([effortRow(["minimal", "low"])]))).toEqual([
      `${at} "minimal" cannot be sent by compat.bedrockReasoning "reasoning-effort" (it sends low, medium, high, xhigh, max)`,
    ]);
    expect(errorsOf(file([effortRow(["low", "high", "adaptive"])]))).toEqual([
      `${at} "adaptive" cannot be sent by compat.bedrockReasoning "reasoning-effort" (it sends low, medium, high, xhigh, max)`,
    ]);
    const configRow = converseRow("fixture.x", {
      reasoning: true,
      effort: { levels: ["off", "low", "high", "xhigh"], native: "off", default: "low" },
      compat: { bedrockReasoning: "reasoning-config" },
    });
    expect(errorsOf(file([configRow]))).toEqual([
      `${at} "xhigh" cannot be sent by compat.bedrockReasoning "reasoning-config" (it sends off, low, medium, high)`,
    ]);
  });

  it("refuses several levels on a row that declares no way to send them", () => {
    const row = converseRow("fixture.x", {
      reasoning: true,
      effort: { levels: ["low", "high"], native: "high", default: "high" },
    });
    expect(errorsOf(file([row]))).toEqual([
      `${PROVIDER}.models[0] (fixture.x) lists 2 effort levels on api "bedrock-converse-stream" but declares no way to send them: set compat.anthropicAdaptiveThinking or compat.bedrockReasoning, or list one level`,
    ]);
  });

  it("requires an adaptive Converse row that can switch thinking off to say how (publish gate)", () => {
    const row = claudeRow({
      effort: { levels: ["off", "low", "high", "adaptive"], native: "adaptive", default: "high", adaptive: true },
    });
    expect(errorsOf(file([row]))).toEqual([]);
    expect(checkSourceProviderFile(PROVIDER, file([row])).join("\n")).toContain("has no thinkingOff");
  });
});

describe("the bedrock-converse-stream api in the lenient read", () => {
  it("drops a row whose reasoning mechanism this runtime does not know, and keeps the rest", () => {
    const models = [
      converseRow("fixture.plain"),
      converseRow("fixture.future", {
        reasoning: true,
        effort: { levels: ["low", "high"], native: "high", default: "high" },
        compat: { bedrockReasoning: "reasoning-tokens" },
      }),
    ];
    const read = readProviderFile(file(models), { provider: PROVIDER, lenient: true });
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.value.models.map((row) => row.id)).toEqual(["fixture.plain"]);
    expect(read.ignored.join("\n")).toContain('compat.bedrockReasoning "reasoning-tokens"');
  });

  it("drops every row on an api this runtime does not know, as a runtime from before Converse drops these rows", () => {
    const models = [converseRow("fixture.plain", { api: "bedrock-converse-next" })];
    const read = readProviderFile(file(models), { provider: PROVIDER, lenient: true });
    expect(read.ok).toBe(true);
    if (!read.ok) {
      return;
    }
    expect(read.value.models).toEqual([]);
    expect(read.ignored.join("\n")).toContain('api "bedrock-converse-next"');
  });
});
