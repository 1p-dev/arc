/**
 * The per-attempt resolver over a stub config and the deterministic fake
 * provider (router-testing: never a curated id). `player-one-dev-fake/*` is
 * uncurated, so its supported levels are the generic base list and its
 * catalogue default is "off" for a non-reasoning model, which makes the clamp
 * and the fall-through both observable.
 */
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveAttemptThinking } from "./thinking-resolution.js";

const PROVIDER = "player-one-dev-fake";
const MODEL = "echo-32k";
const KEY = `${PROVIDER}/${MODEL}`;
const OTHER = `${PROVIDER}/echo-64k`;

const base = { cfg: {} as PlayerOneConfig, provider: PROVIDER, model: MODEL };

describe("resolveAttemptThinking", () => {
  it("answers from the catalogue when nothing else names a level", () => {
    const result = resolveAttemptThinking(base);
    expect(result.source).toBe("catalogue");
    expect(result.level).toBe("off");
    expect(result.requested).toBeUndefined();
    expect(result.allowed).toContain("high");
  });

  it("reads the Effort tab's global and per-model defaults in that order", () => {
    const global = { agents: { defaults: { thinkingDefault: "high" } } } as PlayerOneConfig;
    expect(resolveAttemptThinking({ ...base, cfg: global })).toMatchObject({ level: "high", source: "global-default" });

    const perModel = {
      agents: { defaults: { thinkingDefault: "high", models: { [KEY]: { params: { thinking: "medium" } } } } },
    } as unknown as PlayerOneConfig;
    expect(resolveAttemptThinking({ ...base, cfg: perModel })).toMatchObject({
      level: "medium",
      source: "model-default",
    });
  });

  it("puts the per-agent default above the per-model default and reads it only for that agent", () => {
    const cfg = {
      agents: {
        defaults: { models: { [KEY]: { params: { thinking: "medium" } } } },
        list: [{ id: "dev-fake-agent", thinkingDefault: "low" }],
      },
    } as unknown as PlayerOneConfig;
    expect(resolveAttemptThinking({ ...base, cfg, agentId: "dev-fake-agent" })).toMatchObject({
      level: "low",
      source: "agent-default",
    });
    expect(resolveAttemptThinking({ ...base, cfg, agentId: "someone-else" })).toMatchObject({
      level: "medium",
      source: "model-default",
    });
  });

  it("gives a stand-in the level written for the model it stands in for, and no other entry's", () => {
    const asked = { provider: PROVIDER, model: "echo-64k" };
    const level = (params: Partial<Parameters<typeof resolveAttemptThinking>[0]>) =>
      resolveAttemptThinking({ ...base, requestedModel: asked, ...params }).level;
    const written = { source: "default", thinking: { [OTHER]: "high" }, standInThinking: "high" } as const;
    expect(level({ route: written, standIn: true })).toBe("high");
    // A fallback that isn't a stand-in keeps its own default.
    expect(level({ route: written })).toBe("off");
    // The turn asked for a model the first entry doesn't name, such as one set for a channel.
    const elsewhere = { ...written, thinking: { [`${PROVIDER}/echo-128k`]: "high" } } as const;
    expect(level({ route: elsewhere, standIn: true })).toBe("off");
    // The first entry's model was refused before this turn, so the turn asks for what stands in for it.
    const moved = { route: elsewhere, requestedModel: { provider: PROVIDER, model: MODEL } };
    expect(level({ ...moved, startsOnStandIn: true })).toBe("high");
    expect(level(moved)).toBe("off");
    // An entry of its own says its own level.
    const own = { ...written, thinking: { ...written.thinking, [KEY]: "low" } } as const;
    expect(level({ route: own, standIn: true })).toBe("low");
  });

  it("takes the chain entry's level for the attempted model, by key, and reports the rule", () => {
    const route = {
      source: "rule",
      matchedRuleId: "voice-tiers",
      thinking: { [KEY]: "minimal", [OTHER]: "high" },
    } as const;
    const cfg = { agents: { list: [{ id: "a", thinkingDefault: "low" }] } } as unknown as PlayerOneConfig;
    expect(resolveAttemptThinking({ ...base, cfg, agentId: "a", route })).toMatchObject({
      level: "minimal",
      source: "entry",
      routeSource: "rule",
      ruleId: "voice-tiers",
    });
    // The fallback's own entry, when the fallback is the model being attempted.
    expect(resolveAttemptThinking({ ...base, cfg, agentId: "a", route, model: "echo-64k" })).toMatchObject({
      level: "high",
      source: "entry",
    });
  });

  it("falls through when the attempted model has no entry in the chain", () => {
    const route = { source: "rule", matchedRuleId: "r", thinking: { [OTHER]: "high" } } as const;
    expect(resolveAttemptThinking({ ...base, route })).toMatchObject({ level: "off", source: "catalogue" });
    expect(resolveAttemptThinking({ ...base, route }).ruleId).toBeUndefined();
  });

  it("names the route tier for an entry on the default chain or a per-chat route", () => {
    for (const source of ["default", "session"]) {
      const result = resolveAttemptThinking({ ...base, route: { source, thinking: { [KEY]: "low" } } });
      expect(result).toMatchObject({ level: "low", source: "entry", routeSource: source });
      expect(result.ruleId).toBeUndefined();
    }
  });

  it("lets the session inputs win in the ruled order", () => {
    const route = { source: "rule", thinking: { [KEY]: "minimal" } } as const;
    expect(resolveAttemptThinking({ ...base, route, session: "high" })).toMatchObject({
      level: "high",
      source: "session",
    });
    expect(resolveAttemptThinking({ ...base, route, session: "high", explicit: "low" })).toMatchObject({
      level: "low",
      source: "explicit",
    });
    expect(resolveAttemptThinking({ ...base, route, session: "high", explicit: "low", once: "medium" })).toMatchObject({
      level: "medium",
      source: "once",
    });
  });

  it("clamps to what the model supports and says what was asked for", () => {
    // The fake provider is uncurated: its base list has no xhigh, so an entry
    // at xhigh runs at the nearest supported level with the request recorded.
    const route = { source: "rule", thinking: { [KEY]: "xhigh" } } as const;
    const result = resolveAttemptThinking({ ...base, route });
    expect(result.source).toBe("entry");
    expect(result.requested).toBe("xhigh");
    expect(result.level).not.toBe("xhigh");
    expect(result.allowed).toContain(result.level);
  });

  it("clamps whichever rung won, not only an entry", () => {
    // The clamp is the last step for every source ({971}: the ladder table
    // must include it). xhigh is outside the fake provider's base list, so
    // each rung that can carry it reports the same clamp under its own name.
    const rungs = [
      { inputs: { once: "xhigh" as const }, source: "once" },
      { inputs: { explicit: "xhigh" as const }, source: "explicit" },
      { inputs: { session: "xhigh" as const }, source: "session" },
      { inputs: { route: { source: "rule", thinking: { [KEY]: "xhigh" as const } } }, source: "entry" },
      {
        inputs: {
          cfg: { agents: { list: [{ id: "a", thinkingDefault: "xhigh" }] } } as unknown as PlayerOneConfig,
          agentId: "a",
        },
        source: "agent-default",
      },
      {
        inputs: {
          cfg: {
            agents: { defaults: { models: { [KEY]: { params: { thinking: "xhigh" } } } } },
          } as unknown as PlayerOneConfig,
        },
        source: "model-default",
      },
      {
        inputs: { cfg: { agents: { defaults: { thinkingDefault: "xhigh" } } } as unknown as PlayerOneConfig },
        source: "global-default",
      },
    ];
    for (const rung of rungs) {
      const result = resolveAttemptThinking({ ...base, ...rung.inputs });
      expect(`${rung.source}:${result.source}`).toBe(`${rung.source}:${rung.source}`);
      expect(`${rung.source}:${result.requested}`).toBe(`${rung.source}:xhigh`);
      expect(result.level).not.toBe("xhigh");
      expect(result.allowed).toContain(result.level);
    }
  });

  it("leaves the chat's own level out of a candidate serving in place of the requested model", () => {
    // The live fault of 2026-09-15: the requested model was rate-limited every
    // turn, and the model that answered ran at the requested model's effort
    // instead of its own configured default. Ruling: the model default is
    // followed, the session pin is not, because providers do not share an
    // effort vocabulary.
    const cfg = {
      agents: { defaults: { models: { [OTHER]: { params: { thinking: "high" } } } } },
    } as unknown as PlayerOneConfig;
    const route = { source: "rule", thinking: { [KEY]: "medium" } } as const;
    const requestedModel = { provider: PROVIDER, model: MODEL };

    // The requested model itself is untouched: entry, pin and all.
    expect(resolveAttemptThinking({ ...base, cfg, route, requestedModel })).toMatchObject({
      level: "medium",
      source: "entry",
    });
    expect(resolveAttemptThinking({ ...base, cfg, route, session: "low", requestedModel })).toMatchObject({
      level: "low",
      source: "session",
    });
    expect(
      resolveAttemptThinking({ ...base, cfg, route, session: "low", requestedModel }).displacedFromRequested,
    ).toBeUndefined();

    // The candidate that answers resolves from its OWN row: never the
    // requested model's entry, never the pin chosen against it.
    const served = resolveAttemptThinking({
      ...base,
      cfg,
      route,
      session: "low",
      requestedModel,
      model: "echo-64k",
    });
    expect(served).toMatchObject({ level: "high", source: "model-default", displacedFromRequested: true });
  });

  it("gives a displaced candidate the route's own entry for it when the chain names one", () => {
    // Rule 1: the route's default effort for the SERVED model wins over its
    // configured default, exactly as it would had it been the requested model.
    const cfg = {
      agents: { defaults: { models: { [OTHER]: { params: { thinking: "high" } } } } },
    } as unknown as PlayerOneConfig;
    const route = { source: "rule", thinking: { [KEY]: "medium", [OTHER]: "minimal" } } as const;
    expect(
      resolveAttemptThinking({
        ...base,
        cfg,
        route,
        session: "low",
        requestedModel: { provider: PROVIDER, model: MODEL },
        model: "echo-64k",
      }),
    ).toMatchObject({ level: "minimal", source: "entry", displacedFromRequested: true });
  });

  it("honours the pin when the served model IS the pinned provider and model id", () => {
    // Same provider is not enough: the rule is the same provider AND model id.
    const requestedModel = { provider: PROVIDER, model: MODEL };
    expect(resolveAttemptThinking({ ...base, session: "high", requestedModel })).toMatchObject({
      level: "high",
      source: "session",
    });
    expect(resolveAttemptThinking({ ...base, session: "high", requestedModel, model: "echo-64k" }).source).not.toBe(
      "session",
    );
  });

  it("carries a level typed on this turn to whichever candidate answers", () => {
    // `once` and `explicit` are live instructions for this turn, not a pin, so
    // they ride along and are clamped to what the served model supports.
    const requestedModel = { provider: PROVIDER, model: MODEL };
    expect(resolveAttemptThinking({ ...base, once: "medium", requestedModel, model: "echo-64k" })).toMatchObject({
      level: "medium",
      source: "once",
    });
    expect(resolveAttemptThinking({ ...base, explicit: "low", requestedModel, model: "echo-64k" })).toMatchObject({
      level: "low",
      source: "explicit",
    });
  });

  it("applies the pin unchanged when the caller names no requested model", () => {
    // The composer chip's read-back and the routing simulator never fall back:
    // the attempt IS the request, so they leave `requestedModel` out and see
    // exactly the behaviour they saw before the gate existed.
    expect(resolveAttemptThinking({ ...base, session: "high", model: "echo-64k" })).toMatchObject({
      level: "high",
      source: "session",
    });
  });

  it("ignores a configured level outside the vocabulary", () => {
    const cfg = {
      agents: { defaults: { thinkingDefault: "loud", models: { [KEY]: { params: { thinking: 42 } } } } },
    } as unknown as PlayerOneConfig;
    expect(resolveAttemptThinking({ ...base, cfg })).toMatchObject({ level: "off", source: "catalogue" });
  });
});
