/**
 * A dispatchable row graded `chat: "unsupported"` (a specialist sent only by
 * its own adapter, such as Perplexity's Sonar for web search) may take no
 * tools: curated-models.tool-use.test.ts exempts it from "a dispatchable chat
 * model keeps its tools" on the ground that no chat reaches it. This pins that
 * ground on the shipped catalogue: such a row is never a provider's implicit
 * default, never in a role chain, never in a media fallback chain and never a
 * pick by need (cheap or fast). The chat pickers' side is ui/src/test/chat-picker-drops-specialists.test.tsx.
 */
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { MODEL_ROLES } from "./catalogue-format.js";
import {
  curatedMediaFallbackChain,
  curatedPicksForNeed,
  curatedModelsForRole,
  recommendedModelForProvider,
} from "./curated-models.js";

const specialists = realCatalogue
  .all()
  .filter((model) => model.row.api !== undefined && model.row.capabilities?.chat === "unsupported");

describe("a dispatchable specialist no chat reaches", () => {
  it("exists in the shipped catalogue, so the checks below bite", () => {
    expect(specialists.length).toBeGreaterThan(0);
  });

  it("is graded agentic limited, so the router's implicit default skips it", () => {
    for (const model of specialists) {
      expect(model.row.capabilities?.agentic, model.ref).toBe("limited");
    }
  });

  it("is never its provider's recommended row or a pick by need", () => {
    for (const model of specialists) {
      expect(model.row.recommended, model.ref).not.toBe(true);
      expect(recommendedModelForProvider(model.provider), model.ref).not.toBe(model.id);
      for (const need of ["cheap", "fast"] as const) {
        const picks = curatedPicksForNeed(need, { providers: [model.provider] });
        expect(
          picks.some((pick) => pick.provider === model.provider && pick.id === model.id),
          `${model.ref} ${need}`,
        ).toBe(false);
      }
    }
  });

  it("is in no role chain and no media fallback chain", () => {
    const chains = [
      ...MODEL_ROLES.map((role) => curatedModelsForRole(role)),
      curatedMediaFallbackChain("image"),
      curatedMediaFallbackChain("document"),
    ];
    for (const model of specialists) {
      for (const chain of chains) {
        expect(chain, model.ref).not.toContain(model.ref);
      }
    }
  });
});
