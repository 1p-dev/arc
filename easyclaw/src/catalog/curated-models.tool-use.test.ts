import { describe, expect, it } from "vitest";
import {
  CURATED,
  capabilitiesDeclareNoToolUse,
  type CuratedModel,
  toModelDefinition,
} from "./curated-models.js";

const BASE: CuratedModel = {
  id: "fixture-1",
  name: "Fixture 1",
  provider: "fixture",
  api: "openai-completions",
  contextWindow: 128_000,
  maxTokens: 8_192, // secret-scan-ok: model output limit
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const row = (overrides: Partial<CuratedModel>): CuratedModel => ({ ...BASE, ...overrides });

describe("capabilitiesDeclareNoToolUse", () => {
  it("fires only on an explicit unsupported grade", () => {
    expect(capabilitiesDeclareNoToolUse({ "tool-use": "unsupported" })).toBe(true);
    expect(capabilitiesDeclareNoToolUse({ "tool-use": "limited" })).toBe(false);
    expect(capabilitiesDeclareNoToolUse({ "tool-use": "native" })).toBe(false);
  });

  it("treats an ungraded or unknown model as tool-capable", () => {
    // `supportsTools` is opt-out, so silence must never mean "no tools".
    expect(capabilitiesDeclareNoToolUse({})).toBe(false);
    expect(capabilitiesDeclareNoToolUse(undefined)).toBe(false);
    expect(capabilitiesDeclareNoToolUse({ agentic: "limited" })).toBe(false);
  });
});

describe("toModelDefinition tool-support projection", () => {
  it("projects supportsTools: false from the capability grade", () => {
    const def = toModelDefinition(row({ capabilities: { "tool-use": "unsupported" } }));
    expect(def.compat?.supportsTools).toBe(false);
  });

  it("keeps authored compat alongside the derived flag", () => {
    const def = toModelDefinition(
      row({
        capabilities: { "tool-use": "unsupported" },
        compat: { supportsToolSearch: true },
      }),
    );
    expect(def.compat).toMatchObject({ supportsTools: false, supportsToolSearch: true });
  });

  it("leaves a tool-capable row's compat untouched", () => {
    expect(toModelDefinition(row({})).compat).toBeUndefined();
    expect(
      toModelDefinition(row({ capabilities: { "tool-use": "native" } })).compat,
    ).toBeUndefined();
    expect(toModelDefinition(row({ compat: { supportsToolSearch: true } })).compat).toStrictEqual({
      supportsToolSearch: true,
    });
  });

  it("never leaves supportsTools set on a row that can use tools", () => {
    // The inverse of the guard: a stray `false` here would silently strip the
    // tool surface of a perfectly capable model.
    expect(
      toModelDefinition(row({ capabilities: { "tool-use": "limited" } })).compat?.supportsTools,
    ).toBeUndefined();
  });
});

describe("the shipped catalogue", () => {
  const all = Object.values(CURATED).flat() as CuratedModel[];

  it("keeps the grade and the dispatch flag in step for every row", () => {
    for (const model of all) {
      const def = toModelDefinition(model);
      const graded = capabilitiesDeclareNoToolUse(def.capabilities);
      expect(
        { id: `${model.provider}/${model.id}`, supportsTools: def.compat?.supportsTools },
        `${model.provider}/${model.id}`,
      ).toStrictEqual({
        id: `${model.provider}/${model.id}`,
        supportsTools: graded ? false : undefined,
      });
    }
  });

  it("grades every display-only image and translation specialist tool-less", () => {
    // These rows carry no `api`, so they cannot serve chat dispatch at all --
    // they exist to be selectable in the Images and translation surfaces. An
    // image-generation or realtime-translate endpoint takes a prompt, never a
    // tool schema, and explicit operator fallbacks are deliberately NOT filtered
    // by the model allowlist, so one could otherwise be routed to as a fallback.
    const specialists = all.filter(
      (m) =>
        !m.api && (m.capabilities?.image === "native" || m.capabilities?.translate === "native"),
    );
    expect(specialists.length).toBeGreaterThan(0);
    for (const model of specialists) {
      expect(
        toModelDefinition(model).capabilities?.["tool-use"],
        `${model.provider}/${model.id} is a display-only specialist and must be graded tool-use: "unsupported"`,
      ).toBe("unsupported");
    }
  });

  it("never grades a dispatchable chat model tool-less", () => {
    // The dangerous direction. A row with `api` and `cost` is served to real
    // chats, so grading it unsupported would strip its entire tool surface --
    // exactly the #283 failure, self-inflicted. Weak-but-working models are
    // `limited`; `unsupported` means genuinely cannot.
    for (const model of all.filter((m) => m.api && m.cost)) {
      expect(
        toModelDefinition(model).compat?.supportsTools,
        `${model.provider}/${model.id} is dispatchable for chat and must keep its tools`,
      ).not.toBe(false);
    }
  });

  it("declares tool support nowhere but the capability grade", () => {
    // Rows cannot author `supportsTools` -- it has one home, so the two can
    // never drift apart. If this ever fails, someone widened CuratedModelCompat.
    for (const model of all) {
      expect(model.compat ?? {}).not.toHaveProperty("supportsTools");
    }
  });
});
