import { describe, expect, it } from "vitest";
import type { EasyConfig } from "../config/config.js";
import type { ModelCatalogEntry } from "./model-catalog.js";
import {
  modelRefusalFromResolverError,
  resolveNamedEffortChoice,
  resolveNamedModelChoice,
  resolveSessionModelChoice,
} from "./session-model-authority.js";

const CATALOG = [
  { provider: "anthropic", id: "claude-opus-4-8", name: "Claude Opus 4.8" },
  { provider: "anthropic", id: "claude-sonnet-5", name: "Claude Sonnet 5" },
  { provider: "openai", id: "gpt-5.6", name: "GPT-5.6" },
] as unknown as ModelCatalogEntry[];

function cfg(extra?: Partial<EasyConfig>): EasyConfig {
  return { ...extra } as EasyConfig;
}

describe("resolveSessionModelChoice — the order", () => {
  it("puts an explicit session pin above everything, whoever set it", () => {
    const choice = resolveSessionModelChoice({
      cfg: cfg({ agents: { defaults: { subagents: { model: "openai/gpt-5.6" } } } } as Partial<EasyConfig>),
      agentId: "main",
      sessionPin: { model: "claude-opus-4-8", provider: "anthropic" },
      spawn: { model: "anthropic/claude-sonnet-5" },
    });
    expect(choice).toMatchObject({
      model: "claude-opus-4-8",
      provider: "anthropic",
      source: "session-pin",
    });
  });

  it("takes the spawn call's model when the session carries no pin", () => {
    const choice = resolveSessionModelChoice({
      cfg: cfg({ agents: { defaults: { subagents: { model: "openai/gpt-5.6" } } } } as Partial<EasyConfig>),
      agentId: "main",
      spawn: { model: "anthropic/claude-sonnet-5" },
    });
    expect(choice).toMatchObject({ model: "anthropic/claude-sonnet-5", source: "spawn" });
  });

  it("falls to the role default when neither a pin nor a spawn model named one", () => {
    const choice = resolveSessionModelChoice({
      cfg: cfg({ agents: { defaults: { subagents: { model: "openai/gpt-5.6" } } } } as Partial<EasyConfig>),
      agentId: "main",
    });
    expect(choice).toMatchObject({ model: "openai/gpt-5.6", source: "role-default" });
  });

  it("prefers the per-agent role default over the global one", () => {
    const choice = resolveSessionModelChoice({
      cfg: cfg({
        agents: {
          defaults: { subagents: { model: "openai/gpt-5.6" } },
          list: [{ id: "research", subagents: { model: "anthropic/claude-opus-4-8" } }],
        },
      } as Partial<EasyConfig>),
      agentId: "research",
    });
    expect(choice).toMatchObject({ model: "anthropic/claude-opus-4-8", source: "role-default" });
  });

  it("answers `chain` — with NO model — when nothing named one", () => {
    // [BEHAVIOUR, D1 2026-08-31] The bottom tier must stay an absence. Pinning
    // the router's head here cannot see the child's taskKind or scope and
    // silently outranks the run-time resolution.
    const choice = resolveSessionModelChoice({ cfg: cfg(), agentId: "main" });
    expect(choice.source).toBe("chain");
    expect(choice.model).toBeUndefined();
  });

  it("suppresses the role default when the caller passes null", () => {
    const choice = resolveSessionModelChoice({
      cfg: cfg({ agents: { defaults: { subagents: { model: "openai/gpt-5.6" } } } } as Partial<EasyConfig>),
      agentId: "main",
      roleDefault: null,
    });
    expect(choice.source).toBe("chain");
    expect(choice.model).toBeUndefined();
  });

  it("reads a role default written as an object with a primary", () => {
    const choice = resolveSessionModelChoice({
      cfg: cfg({
        agents: { defaults: { subagents: { model: { primary: "anthropic/claude-sonnet-5" } } } },
      } as Partial<EasyConfig>),
      agentId: "main",
    });
    expect(choice).toMatchObject({ model: "anthropic/claude-sonnet-5", source: "role-default" });
  });
});

describe("resolveSessionModelChoice — effort travels with the model", () => {
  it("puts a session-level effort above the spawn's", () => {
    const choice = resolveSessionModelChoice({
      cfg: cfg(),
      sessionPin: { effort: "high" },
      spawn: { effort: "low" },
    });
    expect(choice).toMatchObject({ effort: "high", effortSource: "session-pin" });
  });

  it("takes the spawn's effort when the session names none", () => {
    const choice = resolveSessionModelChoice({ cfg: cfg(), spawn: { effort: "xhigh" } });
    expect(choice).toMatchObject({ effort: "xhigh", effortSource: "spawn" });
  });

  it("leaves the level to the ladder when nobody named one", () => {
    const choice = resolveSessionModelChoice({ cfg: cfg() });
    expect(choice.effortSource).toBe("ladder");
    expect(choice.effort).toBeUndefined();
  });

  it("carries the spawn's effort even when the model comes from a different tier", () => {
    // The two halves resolve independently: a session already pinned to a
    // model can still be spawned at an effort, and vice versa.
    const choice = resolveSessionModelChoice({
      cfg: cfg(),
      sessionPin: { model: "anthropic/claude-opus-4-8" },
      spawn: { effort: "medium" },
    });
    expect(choice).toMatchObject({
      model: "anthropic/claude-opus-4-8",
      source: "session-pin",
      effort: "medium",
      effortSource: "spawn",
    });
  });
});

describe("resolveNamedModelChoice — strict, and by name", () => {
  it("resolves a model that is in the catalogue", () => {
    const result = resolveNamedModelChoice({
      cfg: cfg(),
      catalog: CATALOG,
      raw: "anthropic/claude-sonnet-5",
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-8",
    });
    expect(result).toMatchObject({ ok: true, provider: "anthropic", model: "claude-sonnet-5" });
  });

  it("refuses a model the catalogue has never heard of, spelling it back", () => {
    // Stricter than resolveAllowedModelRef on purpose: with no allowlist that
    // helper answers `allowAny` and lets an uncatalogued reference through.
    // The operator's ruling is "any model IN THE CATALOGUE may be named".
    const result = resolveNamedModelChoice({
      cfg: cfg(),
      catalog: CATALOG,
      raw: "anthropic/claude-imaginary-9",
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-8",
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("expected a refusal");
    }
    expect(result.refusal.code).toBe("model_unknown");
    expect(result.refusal.message).toContain("claude-imaginary-9");
    expect(result.refusal.message).toContain("nothing was substituted");
  });

  it("refuses an empty model rather than silently taking the default", () => {
    const result = resolveNamedModelChoice({
      cfg: cfg(),
      catalog: CATALOG,
      raw: "   ",
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-8",
    });
    expect(result.ok).toBe(false);
  });
});

describe("modelRefusalFromResolverError", () => {
  it("names the model the gateway refused", () => {
    const refusal = modelRefusalFromResolverError("model not allowed: openai/gpt-9", "gpt-9");
    expect(refusal.code).toBe("model_not_allowed");
    expect(refusal.candidate).toBe("openai/gpt-9");
    expect(refusal.message).toContain("openai/gpt-9");
  });

  it("falls back to the candidate the caller wrote for any other error", () => {
    const refusal = modelRefusalFromResolverError("invalid model: ??", "??");
    expect(refusal.code).toBe("model_unknown");
    expect(refusal.candidate).toBe("??");
    expect(refusal.message).toContain("nothing was substituted");
  });
});

describe("resolveNamedEffortChoice", () => {
  it("accepts every level of the vocabulary", () => {
    for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max", "adaptive"]) {
      expect(resolveNamedEffortChoice(level)).toMatchObject({ ok: true, effort: level });
    }
  });

  it("accepts the generous spellings the platform already takes", () => {
    expect(resolveNamedEffortChoice("extra-high")).toMatchObject({ ok: true, effort: "xhigh" });
    expect(resolveNamedEffortChoice("auto")).toMatchObject({ ok: true, effort: "adaptive" });
  });

  it("refuses an unknown level by name instead of dropping to the ladder", () => {
    const result = resolveNamedEffortChoice("enormous");
    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("expected a refusal");
    }
    expect(result.refusal.code).toBe("effort_unknown");
    expect(result.refusal.message).toContain("enormous");
  });
});
