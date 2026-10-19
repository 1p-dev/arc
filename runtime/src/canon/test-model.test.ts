import { describe, expect, it } from "vitest";
import { realCatalogue, type ModelHandle } from "../../test/helpers/models.js";
import type { CapabilityGrade } from "../catalog/catalogue-format.js";
import { toModelEntry } from "../catalog/curated-models.js";
import { FAULT_INJECTION_MODEL_FLAG, isFaultInjectionModel, selectProviderTestModel } from "./test-model.js";

type Candidate = Parameters<typeof selectProviderTestModel>[0][number];

const COST_FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const COST_CHEAP = { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 };
const COST_DEAR = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

function candidate(overrides: Partial<Candidate> & { id: string }): Candidate {
  return {
    provider: "acme",
    input: ["text"],
    reasoning: false,
    contextWindow: 128_000,
    cost: COST_CHEAP,
    ...overrides,
  } as Candidate;
}

describe("the flag", () => {
  it("owns the key as a constant so row definitions import it, never restate it", () => {
    expect(FAULT_INJECTION_MODEL_FLAG).toBe("faultInjection");
  });

  it("recognises a flagged row", () => {
    expect(isFaultInjectionModel(candidate({ id: "echo-error", faultInjection: true }))).toBe(true);
    expect(isFaultInjectionModel(candidate({ id: "echo-16k" }))).toBe(false);
  });
});

describe("selectProviderTestModel", () => {
  it("NEVER picks a fault-injection model, even when it is the cheapest (#500 echo-error)", () => {
    // The exact live failure: echo-error was free and picked as "cheapest",
    // so Tests failed sporadically by design of the pick, not the credential.
    const pick = selectProviderTestModel(
      [
        candidate({ id: "echo-error", cost: COST_FREE, faultInjection: true }),
        candidate({ id: "echo-16k", cost: COST_FREE, contextWindow: 16_000 }),
        candidate({ id: "big-model", cost: COST_DEAR }),
      ],
      "acme",
    );
    expect(pick?.id).toBe("echo-16k");
  });

  it("returns undefined rather than a flagged row when nothing else exists", () => {
    const pick = selectProviderTestModel(
      [candidate({ id: "echo-error", cost: COST_FREE, faultInjection: true })],
      "acme",
    );
    expect(pick).toBeUndefined();
  });

  it("picks the lowest-cost text-capable row", () => {
    const pick = selectProviderTestModel(
      [
        candidate({ id: "dear", cost: COST_DEAR }),
        candidate({ id: "cheap", cost: COST_CHEAP }),
        candidate({ id: "free-but-image-only", cost: COST_FREE, input: ["image"] }),
      ],
      "acme",
    );
    expect(pick?.id).toBe("cheap");
  });

  it("puts the lower cost grade first, and a model the catalogue does not grade last", () => {
    // The cost grade is the catalogue's own reading of the price, on one scale
    // across every provider; an ungraded row's cost is not a known fact.
    const pick = selectProviderTestModel(
      [
        candidate({ id: "ungraded", cost: COST_FREE }),
        candidate({ id: "dearer-grade", cost: COST_CHEAP, grades: { provider: { power: 5, cost: 4, speed: 6 } } }),
        candidate({ id: "cheaper-grade", cost: COST_CHEAP, grades: { provider: { power: 3, cost: 2, speed: 6 } } }),
      ],
      "acme",
    );
    expect(pick?.id).toBe("cheaper-grade");
  });

  it("never picks a chat-unsupported specialist, even as the last resort", () => {
    // The fal case: an image-only provider has zero dispatchable rows; probing
    // its image model as chat 401s. Undefined beats a doomed probe.
    const pick = selectProviderTestModel(
      [
        candidate({
          id: "image-specialist",
          cost: COST_FREE,
          capabilities: { chat: "unsupported", image: "native" },
        }),
      ],
      "acme",
    );
    expect(pick).toBeUndefined();
  });

  it("prefers a row that can carry a chat over a cheaper specialist", () => {
    // xAI's live failure: its cheapest text row was a coding specialist whose
    // fixed reasoning refused the probe's request, while chat on the same
    // account worked. The Test asks whether the account can chat.
    const pick = selectProviderTestModel(
      [
        candidate({ id: "coder", cost: COST_FREE, capabilities: { agentic: "limited", coding: "native" } }),
        candidate({ id: "chat", cost: COST_DEAR, capabilities: { agentic: "native" } }),
      ],
      "acme",
    );
    expect(pick?.id).toBe("chat");
  });

  it("falls back to the cheapest text row when no row can carry a chat", () => {
    const pick = selectProviderTestModel(
      [
        candidate({ id: "small", cost: COST_CHEAP, capabilities: { agentic: "limited" } }),
        candidate({ id: "smaller", cost: COST_FREE, capabilities: { agentic: "limited" } }),
      ],
      "acme",
    );
    expect(pick?.id).toBe("smaller");
  });

  it("takes the OLDEST id within a cost grade -- the one most plans actually have", () => {
    // Newest ids are the ones a subscription may not have been granted yet;
    // picking them made GPT/Grok tests fail with "model does not exist".
    const pick = selectProviderTestModel(
      [
        candidate({ id: "grok-4-2", grades: { provider: { power: 5, cost: 3, speed: 6 } } }),
        candidate({ id: "grok-3-5", grades: { provider: { power: 5, cost: 3, speed: 6 } } }),
      ],
      "acme",
    );
    expect(pick?.id).toBe("grok-3-5");
  });

  it("reads a single-segment version as MAJOR.0, not as the oldest row", () => {
    // claude-opus-5 must not sink below claude-opus-4-8 by parsing to zero.
    const pick = selectProviderTestModel(
      [candidate({ id: "claude-opus-5" }), candidate({ id: "claude-opus-4-8" })],
      "acme",
    );
    expect(pick?.id).toBe("claude-opus-4-8");
  });

  it("treats a missing cost as unknown, never as cheapest", () => {
    const pick = selectProviderTestModel(
      [candidate({ id: "unpriced", cost: undefined }), candidate({ id: "priced" })],
      "acme",
    );
    expect(pick?.id).toBe("priced");
  });

  it("prefers the quicker row on a cost tie: non-reasoning, then the smaller window", () => {
    const pick = selectProviderTestModel(
      [
        candidate({ id: "thinker", reasoning: true, contextWindow: 16_000 }),
        candidate({ id: "large", contextWindow: 200_000 }),
        candidate({ id: "small", contextWindow: 32_000 }),
      ],
      "acme",
    );
    expect(pick?.id).toBe("small");
  });

  it("is deterministic on a full tie, by id", () => {
    const pick = selectProviderTestModel([candidate({ id: "b-model" }), candidate({ id: "a-model" })], "acme");
    expect(pick?.id).toBe("a-model");
  });

  it("matches the provider case-insensitively and ignores other providers", () => {
    const pick = selectProviderTestModel(
      [candidate({ id: "other", provider: "different" }), candidate({ id: "mine", provider: "Acme" })],
      "acme",
    );
    expect(pick?.id).toBe("mine");
  });

  it("accepts a row with no input list as text-capable (the catalogue default)", () => {
    const pick = selectProviderTestModel([candidate({ id: "bare", input: undefined })], "acme");
    expect(pick?.id).toBe("bare");
  });
});

/** A shipped row as models.list hands it to the derivation: the fields it reads. */
function asListed(handle: ModelHandle): Candidate {
  const entry = toModelEntry(handle.row);
  const capabilities: Record<string, CapabilityGrade> = {};
  for (const [role, grade] of Object.entries(entry.capabilities ?? {})) {
    if (grade !== undefined) {
      capabilities[role] = grade;
    }
  }
  const providerGrades = entry.grades?.provider;
  return candidate({
    id: entry.id,
    provider: entry.provider,
    cost: entry.cost,
    input: entry.input,
    reasoning: entry.reasoning,
    contextWindow: entry.contextWindow,
    capabilities,
    ...(providerGrades ? { grades: { provider: providerGrades } } : {}),
  });
}

describe("the shipped catalogue", () => {
  it("tests xAI on a row that can carry a chat, never its cheaper coding specialist", () => {
    const rows = realCatalogue
      .all()
      .filter((handle) => handle.provider === "xai")
      .map(asListed);
    const pick = selectProviderTestModel(rows, "xai");
    expect(pick?.capabilities?.agentic).toBe("native");
    expect(pick?.capabilities?.chat).not.toBe("unsupported");
  });
});
