import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelCatalogEntry } from "./model-catalog.js";
import {
  modelRefusalFromResolverError,
  resolveAgentModelCatalogueRefusal,
  resolveNamedEffortChoice,
  resolveSessionModelChoice,
  resolveSessionModelLadder,
} from "./session-model-authority.js";

const CATALOG = [
  { provider: "anthropic", id: "claude-opus-4-8", name: "Claude Opus 4.8" },
  { provider: "anthropic", id: "claude-sonnet-5", name: "Claude Sonnet 5" },
  { provider: "openai", id: "gpt-5.6", name: "GPT-5.6" },
] as unknown as ModelCatalogEntry[];

function cfg(extra?: Partial<PlayerOneConfig>): PlayerOneConfig {
  return { ...extra } as PlayerOneConfig;
}

describe("resolveSessionModelChoice — the order", () => {
  it("puts a model named for the RUN above an explicit session pin", () => {
    // [BEHAVIOUR, cron ruling 2026-09-09] The tier exists because a cron fires
    // into a long-lived session again and again: if the payload's model sat
    // below the pin, whoever last repinned that chat would silently downgrade
    // a job the operator configured, on every fire after the first.
    const choice = resolveSessionModelChoice({
      cfg: cfg({ agents: { defaults: { subagents: { model: "openai/gpt-5.6" } } } } as Partial<PlayerOneConfig>),
      agentId: "main",
      run: { model: "anthropic/claude-sonnet-5" },
      sessionPin: { model: "claude-opus-4-8", provider: "anthropic" },
    });
    expect(choice).toMatchObject({ model: "anthropic/claude-sonnet-5", source: "run" });
  });

  it("lets the session pin govern when nothing named a model for the run", () => {
    // The other side of the same gate: the run tier wins only when somebody
    // filled it, so a job naming nothing resolves exactly as it always did.
    const choice = resolveSessionModelChoice({
      cfg: cfg({ agents: { defaults: { subagents: { model: "openai/gpt-5.6" } } } } as Partial<PlayerOneConfig>),
      agentId: "main",
      run: {},
      sessionPin: { model: "claude-opus-4-8", provider: "anthropic" },
    });
    expect(choice).toMatchObject({ model: "claude-opus-4-8", source: "session-pin" });
  });

  it("puts an explicit session pin above everything, whoever set it", () => {
    const choice = resolveSessionModelChoice({
      cfg: cfg({ agents: { defaults: { subagents: { model: "openai/gpt-5.6" } } } } as Partial<PlayerOneConfig>),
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
      cfg: cfg({ agents: { defaults: { subagents: { model: "openai/gpt-5.6" } } } } as Partial<PlayerOneConfig>),
      agentId: "main",
      spawn: { model: "anthropic/claude-sonnet-5" },
    });
    expect(choice).toMatchObject({ model: "anthropic/claude-sonnet-5", source: "spawn" });
  });

  it("falls to the role default when neither a pin nor a spawn model named one", () => {
    const choice = resolveSessionModelChoice({
      cfg: cfg({ agents: { defaults: { subagents: { model: "openai/gpt-5.6" } } } } as Partial<PlayerOneConfig>),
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
      } as Partial<PlayerOneConfig>),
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
      cfg: cfg({ agents: { defaults: { subagents: { model: "openai/gpt-5.6" } } } } as Partial<PlayerOneConfig>),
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
      } as Partial<PlayerOneConfig>),
      agentId: "main",
    });
    expect(choice).toMatchObject({ model: "anthropic/claude-sonnet-5", source: "role-default" });
  });
});

describe("resolveSessionModelLadder — every tier that named one, highest first", () => {
  it("orders the run, the pin, the spawn and the role default", () => {
    expect(
      resolveSessionModelLadder({
        cfg: cfg({ agents: { defaults: { subagents: { model: "openai/gpt-5.6" } } } } as Partial<PlayerOneConfig>),
        agentId: "main",
        run: { model: "anthropic/claude-sonnet-5" },
        sessionPin: { model: "claude-opus-4-8", provider: "anthropic" },
        spawn: { model: "openai/gpt-5.6" },
      }),
    ).toEqual([
      { model: "anthropic/claude-sonnet-5", source: "run" },
      { model: "claude-opus-4-8", provider: "anthropic", source: "session-pin" },
      { model: "openai/gpt-5.6", source: "spawn" },
      { model: "openai/gpt-5.6", source: "role-default" },
    ]);
  });

  it("lists only the tiers that named a model, and nothing when none did", () => {
    // A caller resolving each candidate against a catalogue needs the tiers
    // BELOW the winner too: cron drops through a stale pin to the role default
    // rather than failing a scheduled run, and this list is what keeps the
    // order of that fallthrough owned here.
    expect(resolveSessionModelLadder({ cfg: cfg(), sessionPin: { model: "claude-opus-4-8" } })).toEqual([
      { model: "claude-opus-4-8", source: "session-pin" },
    ]);
    expect(resolveSessionModelLadder({ cfg: cfg(), agentId: "main" })).toEqual([]);
  });
});

describe("resolveSessionModelChoice — effort travels with the model", () => {
  it("puts an effort named for the run above the session's", () => {
    const choice = resolveSessionModelChoice({
      cfg: cfg(),
      run: { effort: "minimal" },
      sessionPin: { effort: "high" },
      spawn: { effort: "low" },
    });
    expect(choice).toMatchObject({ effort: "minimal", effortSource: "run" });
  });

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

describe("a spawn that pinned the session — what its FIRST turn resolves", () => {
  /**
   * The whole point of writing the spawn's choice as a session PIN rather than
   * carrying it as a spawn argument for ever.
   *
   * `teammate action=start` and `task_spawn_worker` pin the model and effort on
   * the session they create, before the first delivery. From that moment the
   * spawn tier is history: every turn the new session runs, starting with its
   * first, reads the pin -- so the teammate never has to switch itself, and an
   * operator who later repins from the dashboard writes the SAME field and
   * simply wins from their turn onwards.
   */
  it("reads the pin, not the spawn, and carries the pinned effort with it", () => {
    const choice = resolveSessionModelChoice({
      cfg: cfg({
        agents: {
          defaults: { subagents: { model: "openai/gpt-5.6", thinking: "low" } },
        },
      } as Partial<PlayerOneConfig>),
      agentId: "research",
      // What `sessions.patch` wrote when the starter named them.
      sessionPin: { model: "claude-opus-4-8", provider: "anthropic", effort: "high" },
      // Still on the spawn call, and correctly outranked now that it is pinned.
      spawn: { model: "anthropic/claude-sonnet-5", effort: "minimal" },
    });
    expect(choice).toEqual({
      model: "claude-opus-4-8",
      provider: "anthropic",
      source: "session-pin",
      effort: "high",
      effortSource: "session-pin",
    });
  });

  it("keeps the spawn's effort on the first turn when only the model was pinned", () => {
    // A starter may name one without the other; the tiers are read per field,
    // so a model pin does not drag the effort up with it.
    const choice = resolveSessionModelChoice({
      cfg: cfg(),
      agentId: "research",
      sessionPin: { model: "claude-opus-4-8", provider: "anthropic" },
      spawn: { effort: "max" },
    });
    expect(choice).toMatchObject({
      source: "session-pin",
      effort: "max",
      effortSource: "spawn",
    });
  });
});

describe("resolveAgentModelCatalogueRefusal — strict, and by name", () => {
  it("admits a model the catalogue carries", () => {
    expect(
      resolveAgentModelCatalogueRefusal({ catalog: CATALOG, provider: "anthropic", model: "claude-sonnet-5" }),
    ).toBeNull();
  });

  it("refuses a model the catalogue has never heard of, spelling it back", () => {
    // Stricter than the write's own `resolveAllowedModelRef`, on purpose:
    // with no allowlist that helper answers `allowAny` and admits anything
    // well-formed. The ruling is "any model IN THE CATALOGUE may be named",
    // and this arm is agent-only so the operator keeps that latitude.
    const refusal = resolveAgentModelCatalogueRefusal({
      catalog: CATALOG,
      provider: "anthropic",
      model: "claude-imaginary-9",
    });
    expect(refusal?.kind).toBe("MODEL_NOT_IN_CATALOGUE");
    expect(refusal?.candidate).toBe("anthropic/claude-imaginary-9");
    expect(refusal?.message).toContain("claude-imaginary-9");
    expect(refusal?.message).toContain("rather than substituted");
  });

  it("fails OPEN on an empty catalogue: nothing to check against is not a refusal", () => {
    // An instance whose catalogue has not built yet must still be able to
    // spawn; "we do not know" is not "not in the catalogue".
    expect(
      resolveAgentModelCatalogueRefusal({ catalog: [], provider: "anthropic", model: "claude-imaginary-9" }),
    ).toBeNull();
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
