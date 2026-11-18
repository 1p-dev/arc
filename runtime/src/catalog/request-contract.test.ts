import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import type { CuratedModel, EffortSpec } from "./catalogue-format.js";
import { curatedRequestContract } from "./curated-models.js";
import { requestViolations, sweepRowRequestContract } from "./request-contract-check.js";
import { holdOptions, holdRequest, type RequestContract, requestContractOf } from "./request-contract.js";

// The request contract's rules, one per field a model can refuse, on each wire
// (request-contract.ts), and the sweep the publish gate runs over every row
// (request-contract-check.ts). The paths that send are swept against the
// shipped catalogue in agents/request-contract.test.ts.

const LADDER: EffortSpec = { levels: ["low", "medium", "high", "xhigh", "max"], native: "high", default: "high" };
const WITH_OFF: EffortSpec = { levels: ["off", "low", "medium", "high"], native: "medium", default: "medium" };
const TWO_RUNGS: EffortSpec = { levels: ["low", "high"], native: "high", default: "high" };
const ADAPTIVE_ONLY: EffortSpec = { levels: ["adaptive"], native: "adaptive", default: "adaptive" };

function contract(api: string, over: Partial<RequestContract> = {}): RequestContract {
  return { api, effort: LADDER, refusedParams: [], forcedToolChoice: true, ...over };
}

describe("reasoning effort on the OpenAI-shaped wires", () => {
  it("sends none as the lowest rung to a row that cannot switch thinking off", () => {
    const request = { reasoning: { effort: "none", summary: "auto" } };
    expect(holdRequest(contract("openai-responses"), request)).toEqual([
      { field: "effort", detail: "none sent as low" },
    ]);
    expect(request.reasoning).toEqual({ effort: "low", summary: "auto" });
  });

  it("keeps none for a row that lists off, and a level the row lists", () => {
    for (const effort of ["none", "high"]) {
      const request = { reasoning_effort: effort };
      expect(holdRequest(contract("openai-completions", { effort: WITH_OFF }), request)).toEqual([]);
      expect(request.reasoning_effort).toBe(effort);
    }
  });

  it("puts a level the row does not list on its ladder", () => {
    const minimal = { reasoning: { effort: "minimal" } };
    holdRequest(contract("openai-responses"), minimal);
    expect(minimal.reasoning.effort).toBe("low");
    // A proxied caller's medium to a row of low and high: the tie goes up.
    const medium = { reasoning_effort: "medium" };
    holdRequest(contract("openai-completions", { effort: TWO_RUNGS }), medium);
    expect(medium.reasoning_effort).toBe("high");
  });

  it("sends no effort to a row that takes none, keeping the rest of reasoning", () => {
    const request: Record<string, unknown> = {
      reasoning: { effort: "high", summary: "auto" },
      reasoning_effort: "high",
    };
    holdRequest(contract("openai-responses", { effort: ADAPTIVE_ONLY }), request);
    expect(request).toEqual({ reasoning: { summary: "auto" } });
  });

  it("never edits the caller's own nested objects", () => {
    const reasoning = { effort: "none" };
    const request = { reasoning };
    holdRequest(contract("openai-responses"), request);
    expect(reasoning.effort).toBe("none");
    expect(request.reasoning).toEqual({ effort: "low" });
  });

  it("holds each place an effort is written, not only the first", () => {
    const request = { reasoning_effort: "high", reasoning: { effort: "none" } };
    holdRequest(contract("openai-completions"), request);
    expect(request).toEqual({ reasoning_effort: "high", reasoning: { effort: "low" } });
  });

  it("leaves effort on the other wires to their own shapers", () => {
    const request = { reasoning_effort: "none" };
    expect(holdRequest(contract("anthropic-messages"), request)).toEqual([]);
  });
});

describe("Google's thinking level", () => {
  const GEMINI: EffortSpec = { levels: ["minimal", "medium", "high"], native: "high", default: "high" };
  const level = (thinkingLevel: string) => ({ config: { thinkingConfig: { includeThoughts: true, thinkingLevel } } });

  it("is sent in Google's spelling, the proxy's lowercase word included", () => {
    const request = level("medium");
    expect(holdRequest(contract("google-generative-ai", { effort: GEMINI }), request)).toEqual([
      { field: "thinkingLevel", detail: "medium sent as MEDIUM" },
    ]);
    expect(request).toEqual(level("MEDIUM"));
  });

  it("is put on the row's ladder when the row does not list it", () => {
    const request = level("LOW");
    holdRequest(contract("google-generative-ai", { effort: GEMINI }), request);
    expect(request).toEqual(level("MEDIUM"));
    expect(requestViolations(contract("google-generative-ai", { effort: GEMINI }), level("LOW"))).toHaveLength(1);
  });

  it("is left as built where the row lists it, and alone on a row that takes no effort", () => {
    expect(holdRequest(contract("google-generative-ai", { effort: GEMINI }), level("HIGH"))).toEqual([]);
    expect(holdRequest(contract("google-generative-ai", { effort: ADAPTIVE_ONLY }), level("LOW"))).toEqual([]);
  });
});

describe("refused parameters, wherever each wire carries them", () => {
  const refusedParams = ["temperature", "top_p", "top_k", "parallel_tool_calls", "verbosity"] as const;

  it.each([
    [
      "openai-completions",
      { temperature: 0.3, top_p: 0.9, top_k: 40, parallel_tool_calls: true, verbosity: "low" },
      {},
    ],
    [
      "openai-codex-responses",
      { temperature: 0.3, parallel_tool_calls: true, text: { verbosity: "low", format: { type: "text" } } },
      { text: { format: { type: "text" } } },
    ],
    ["anthropic-messages", { temperature: 0.3, top_p: 0.9, top_k: 40 }, {}],
    [
      "google-generative-ai",
      { config: { temperature: 0.3, topP: 0.9, topK: 40, maxOutputTokens: 10 } },
      { config: { maxOutputTokens: 10 } },
    ],
    [
      "bedrock-converse-stream",
      { inferenceConfig: { temperature: 0.3, topP: 0.9, maxTokens: 10 }, additionalModelRequestFields: { top_k: 40 } },
      { inferenceConfig: { maxTokens: 10 }, additionalModelRequestFields: {} },
    ],
    ["ollama", { options: { temperature: 0.3, top_p: 0.9, top_k: 40, num_ctx: 8 } }, { options: { num_ctx: 8 } }],
  ])("are left out on %s", (api, request, expected) => {
    const held = contract(api, { refusedParams });
    expect(requestViolations(held, request).length).toBeGreaterThan(0);
    holdRequest(held, request);
    expect(request).toEqual(expected);
    expect(requestViolations(held, request)).toEqual([]);
  });

  it("are left alone where the row takes them", () => {
    const request = { temperature: 0.3, top_p: 0.9 };
    expect(holdRequest(contract("openai-completions"), request)).toEqual([]);
    expect(request).toEqual({ temperature: 0.3, top_p: 0.9 });
  });
});

describe("the output cap", () => {
  it.each([
    [
      "openai-completions",
      { max_tokens: 99_999, max_completion_tokens: 99_999 },
      { max_tokens: 64_000, max_completion_tokens: 64_000 },
    ],
    ["openai-responses", { max_output_tokens: 99_999 }, { max_output_tokens: 64_000 }],
    ["google-generative-ai", { config: { maxOutputTokens: 99_999 } }, { config: { maxOutputTokens: 64_000 } }],
    ["bedrock-converse-stream", { inferenceConfig: { maxTokens: 99_999 } }, { inferenceConfig: { maxTokens: 64_000 } }],
    ["ollama", { options: { num_predict: 99_999 } }, { options: { num_predict: 64_000 } }],
  ])("is at most the row's maxTokens on %s", (api, request, expected) => {
    holdRequest(contract(api, { maxOutputTokens: 64_000 }), request);
    expect(request).toEqual(expected);
  });

  it("keeps an Anthropic thinking budget under a lowered cap", () => {
    const request = { max_tokens: 99_999, thinking: { type: "enabled", budget_tokens: 80_000 } };
    holdRequest(contract("anthropic-messages", { maxOutputTokens: 64_000 }), request);
    expect(request).toEqual({ max_tokens: 64_000, thinking: { type: "enabled", budget_tokens: 63_999 } });
  });

  it("leaves out thinking under a cap too small for the smallest budget", () => {
    const request = { max_tokens: 99_999, thinking: { type: "enabled", budget_tokens: 2_048 } };
    holdRequest(contract("anthropic-messages", { maxOutputTokens: 1_000 }), request);
    expect(request).toEqual({ max_tokens: 1_000 });
  });

  it("is left alone under the cap, and where the row gives none", () => {
    const under = { max_tokens: 512 };
    expect(holdRequest(contract("anthropic-messages", { maxOutputTokens: 64_000 }), under)).toEqual([]);
    const uncapped = { max_tokens: 99_999 };
    expect(holdRequest(contract("anthropic-messages"), uncapped)).toEqual([]);
  });
});

describe("a forced tool choice, where the row refuses one", () => {
  it.each([
    ["openai-completions", { tool_choice: "required" }, { tool_choice: "auto" }],
    ["openai-responses", { tool_choice: { type: "function", name: "lookup" } }, { tool_choice: "auto" }],
    [
      "anthropic-messages",
      { tool_choice: { type: "tool", name: "lookup", disable_parallel_tool_use: true } },
      { tool_choice: { type: "auto", disable_parallel_tool_use: true } },
    ],
    [
      "google-generative-ai",
      { config: { toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["lookup"] } } } },
      { config: { toolConfig: { functionCallingConfig: { mode: "AUTO" } } } },
    ],
    [
      "bedrock-converse-stream",
      { toolConfig: { toolChoice: { tool: { name: "lookup" } } } },
      { toolConfig: { toolChoice: { auto: {} } } },
    ],
  ])("is sent as auto on %s", (api, request, expected) => {
    holdRequest(contract(api, { forcedToolChoice: false }), request);
    expect(request).toEqual(expected);
  });

  it("keeps a list of allowed tools, in auto mode", () => {
    const tools = [{ type: "function", name: "lookup" }];
    const required = { tool_choice: { type: "allowed_tools", mode: "required", tools } };
    holdRequest(contract("openai-responses", { forcedToolChoice: false }), required);
    expect(required.tool_choice).toEqual({ type: "allowed_tools", mode: "auto", tools });
    const auto = { tool_choice: { type: "allowed_tools", mode: "auto", tools } };
    expect(holdRequest(contract("openai-responses", { forcedToolChoice: false }), auto)).toEqual([]);
    const option = holdOptions(contract("openai-responses", { forcedToolChoice: false }), {
      toolChoice: { type: "allowed_tools", mode: "required", tools },
    });
    expect(option.options?.toolChoice).toEqual({ type: "allowed_tools", mode: "auto", tools });
    expect(
      holdOptions(contract("openai-responses", { forcedToolChoice: false }), {
        toolChoice: { type: "allowed_tools", mode: "auto", tools },
      }).changes,
    ).toEqual([]);
  });

  it("is sent as asked where the row takes one, and auto is never touched", () => {
    const forced = { tool_choice: "required" };
    expect(holdRequest(contract("openai-completions"), forced)).toEqual([]);
    const auto = { tool_choice: "auto" };
    expect(holdRequest(contract("openai-completions", { forcedToolChoice: false }), auto)).toEqual([]);
  });
});

describe("the stream options, before a request is built", () => {
  it("leave out a refused temperature and top_p, cap the output and relax a forced choice", () => {
    const held = holdOptions(
      contract("ollama", { refusedParams: ["temperature", "top_p"], maxOutputTokens: 4_096, forcedToolChoice: false }),
      { temperature: 0.3, topP: 0.9, maxTokens: 8_000, toolChoice: "any", sessionId: "s" },
    );
    expect(held.options).toEqual({ maxTokens: 4_096, toolChoice: "auto", sessionId: "s" });
    expect(held.changes.map((change) => change.field)).toEqual(["temperature", "top_p", "maxTokens", "tool_choice"]);
  });

  it("are handed back as they were when nothing changes", () => {
    const options = { temperature: 0.3, maxTokens: 512 };
    expect(holdOptions(contract("openai-completions", { maxOutputTokens: 4_096 }), options).options).toBe(options);
  });
});

describe("adaptive Claude thinking, as the Anthropic shaper writes it", () => {
  const adaptive = (offType?: "disabled" | "between_tools") =>
    contract("anthropic-messages", { adaptiveThinking: offType ? { offType } : {} });

  it("is a violation as a budget, or as an off setting the row does not have", () => {
    expect(requestViolations(adaptive(), { thinking: { type: "enabled", budget_tokens: 2_048 } })).toHaveLength(1);
    expect(requestViolations(adaptive(), { thinking: { type: "disabled" } })).toHaveLength(1);
    expect(requestViolations(adaptive("between_tools"), { thinking: { type: "disabled" } })).toHaveLength(1);
    expect(
      requestViolations(adaptive(), { thinking: { type: "adaptive" }, output_config: { effort: "minimal" } }),
    ).toHaveLength(1);
  });

  it("is clean as adaptive at a level the row lists, or its own off setting", () => {
    expect(requestViolations(adaptive(), { thinking: { type: "adaptive" }, output_config: { effort: "low" } })).toEqual(
      [],
    );
    expect(requestViolations(adaptive("disabled"), { thinking: { type: "disabled" } })).toEqual([]);
  });

  it("is a violation as an effort above its off setting's ceiling, at that setting only", () => {
    const capped = contract("anthropic-messages", { adaptiveThinking: { offType: "disabled", maxEffort: "high" } });
    expect(
      requestViolations(capped, { thinking: { type: "disabled" }, output_config: { effort: "max" } }),
    ).toHaveLength(1);
    expect(requestViolations(capped, { thinking: { type: "disabled" }, output_config: { effort: "high" } })).toEqual(
      [],
    );
    expect(requestViolations(capped, { thinking: { type: "adaptive" }, output_config: { effort: "max" } })).toEqual([]);
  });

  it("is a violation as off or adaptive in the effort's place, which are thinking settings, whatever the row lists", () => {
    const listsBoth = contract("anthropic-messages", {
      adaptiveThinking: { offType: "disabled" },
      effort: { levels: ["off", "minimal", "low", "high", "adaptive"], native: "adaptive", default: "high" },
    });
    for (const effort of ["off", "adaptive", "minimal"]) {
      expect(
        requestViolations(listsBoth, { thinking: { type: "adaptive" }, output_config: { effort } }),
        effort,
      ).toHaveLength(1);
    }
  });
});

describe("thinking switched off on Anthropic's budget thinking, which no shaper writes from the row", () => {
  // pi-ai writes `thinking: {type: "disabled"}` for any call with no level to a reasoning row on this wire, and Kimi
  // Code's K3.1 Pro, whose levels have no off, answers it with a 400 (catalogue 221).
  it("is left out for a row that cannot switch thinking off, so the model thinks as it does by default", () => {
    const request: Record<string, unknown> = { max_tokens: 1_024, thinking: { type: "disabled" } };
    expect(holdRequest(contract("anthropic-messages"), request)).toEqual([
      { field: "thinking", detail: "disabled left out" },
    ]);
    expect(request).toEqual({ max_tokens: 1_024 });
    expect(requestViolations(contract("anthropic-messages"), { thinking: { type: "disabled" } })).toHaveLength(1);
  });

  it("is kept for a row that lists off, and a budget is never touched", () => {
    const off = { thinking: { type: "disabled" } };
    expect(holdRequest(contract("anthropic-messages", { effort: WITH_OFF }), off)).toEqual([]);
    expect(off.thinking).toEqual({ type: "disabled" });
    const budget = { max_tokens: 4_096, thinking: { type: "enabled", budget_tokens: 2_048 } };
    expect(holdRequest(contract("anthropic-messages"), budget)).toEqual([]);
    expect(requestViolations(contract("anthropic-messages"), budget)).toEqual([]);
  });

  it("is an adaptive Claude row's shaper's to decide, not this rule's", () => {
    const request = { thinking: { type: "disabled" } };
    expect(holdRequest(contract("anthropic-messages", { adaptiveThinking: { offType: "disabled" } }), request)).toEqual(
      [],
    );
    expect(request.thinking).toEqual({ type: "disabled" });
  });

  it("is left out for Kimi Code's K3.1 Pro and kept for Kimi for Coding, by their rows", () => {
    const k31 = curatedRequestContract("kimi", "k3.1-pro", "anthropic-messages");
    const forCoding = curatedRequestContract("kimi", "kimi-for-coding", "anthropic-messages");
    expect(k31 && forCoding).toBeTruthy();
    const toK31: Record<string, unknown> = { thinking: { type: "disabled" } };
    holdRequest(k31 as RequestContract, toK31);
    expect(toK31.thinking).toBeUndefined();
    const toForCoding = { thinking: { type: "disabled" } };
    holdRequest(forCoding as RequestContract, toForCoding);
    expect(toForCoding.thinking).toEqual({ type: "disabled" });
  });
});

describe("the contract a request is held to (curatedRequestContract)", () => {
  it("is its wire's, and the row's own wire's on one of the runtime's route names", () => {
    const { provider, id, row } = realCatalogue.recommended("anthropic");
    expect(curatedRequestContract(provider, id, "openai-completions")?.api).toBe("openai-completions");
    expect(curatedRequestContract(provider, id, "player-one-anthropic-vertex-simple:default")?.api).toBe(row.api);
    expect(curatedRequestContract("custom", "uncurated-model", "openai-completions")).toBeUndefined();
  });
});

describe("the publish gate's sweep (sweepRowRequestContract)", () => {
  it("finds nothing the contract cannot serve on any row the catalogue ships", () => {
    const problems = realCatalogue.all().flatMap((handle) => sweepRowRequestContract(handle.provider, handle.row));
    expect(problems).toEqual([]);
  });

  const row = (over: Partial<CuratedModel>): CuratedModel =>
    ({ ...realCatalogue.recommended("openai").row, ...over }) as CuratedModel;

  it("refuses a row on a wire the contract does not know", () => {
    const problems = sweepRowRequestContract("openai", row({ api: "made-up-wire" as CuratedModel["api"] }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('api "made-up-wire" has no request contract');
  });

  it("refuses a row whose output cap is above its window", () => {
    const problems = sweepRowRequestContract("openai", row({ contextWindow: 8_000, maxTokens: 16_000 }));
    expect(problems).toEqual([`openai/${row({}).id}: maxTokens 16000 is above its contextWindow 8000`]);
  });

  it("holds each wire's worst case to its row: a request the contract left unchanged would fail", () => {
    const held = requestContractOf(row({}), LADDER, "openai-responses");
    expect(requestViolations(held, { reasoning: { effort: "none" }, max_output_tokens: 2 ** 31 - 1 })).not.toEqual([]);
  });
});
