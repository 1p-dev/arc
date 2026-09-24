import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import {
  CURATED,
  capabilitiesDeclareNoToolUse,
  curatedSupportsForcedToolChoice,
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
    expect(toModelDefinition(row({ capabilities: { "tool-use": "native" } })).compat).toBeUndefined();
    expect(toModelDefinition(row({ compat: { supportsToolSearch: true } })).compat).toStrictEqual({
      supportsToolSearch: true,
    });
  });

  it("never leaves supportsTools set on a row that can use tools", () => {
    // The inverse of the guard: a stray `false` here would silently strip the
    // tool surface of a perfectly capable model.
    expect(toModelDefinition(row({ capabilities: { "tool-use": "limited" } })).compat?.supportsTools).toBeUndefined();
  });
});

describe("the shipped catalogue", () => {
  const all = Object.values(CURATED).flat();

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

  it("grades every display-only image, translation and judgment specialist tool-less", () => {
    // These rows carry no `api`, so they cannot serve chat dispatch at all --
    // they exist to be selectable in the Images, translation and judgment
    // surfaces. An image-generation, realtime-translate or judgment endpoint
    // takes a prompt or typed questions, never a tool schema, and explicit
    // operator fallbacks are deliberately NOT filtered by the model allowlist,
    // so one could otherwise be routed to as a fallback.
    const specialists = all.filter(
      (m) =>
        !m.api &&
        (m.capabilities?.image === "native" ||
          m.capabilities?.translate === "native" ||
          m.capabilities?.judgement === "native"),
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
    // `limited`; `unsupported` means genuinely cannot. Exempt: a row graded
    // `chat: "unsupported"`, a specialist sent only by its own adapter (such as
    // Perplexity's Sonar, sent by the web-search adapter), never by a chat, so
    // no tools ever reach it. curated-models.chat-specialists.test.ts pins that
    // no chat picker, implicit default or role chain reaches such a row.
    for (const model of all.filter((m) => m.api && m.cost && m.capabilities?.chat !== "unsupported")) {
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

describe("curatedSupportsForcedToolChoice", () => {
  const all = Object.values(CURATED).flat();

  it("denies only an explicit false, so silence never downgrades a caller", () => {
    // Opt-OUT, like supportsTools. An ungraded or uncurated model must keep the
    // caller's forced tool_choice: a wrong false silently weakens every
    // provider, while a wrong true is one visible 400.
    const accepts = realCatalogue.where(
      "a row that says nothing about forcing",
      (row) => row.forcedToolChoice === undefined,
    );
    expect(curatedSupportsForcedToolChoice(accepts.provider, accepts.id)).toBe(true);
    expect(curatedSupportsForcedToolChoice(accepts.provider, "not-a-real-model")).toBe(true);
    expect(curatedSupportsForcedToolChoice("no-such-provider", "whatever")).toBe(true);
  });

  it("denies every row that says false, which the provider documents as a 400", () => {
    // The documented refusals: tool_choice {"type":"any"} and
    // {"type":"tool",...} both return 400 invalid_request_error.
    const refusing = all.filter((model) => model.forcedToolChoice === false);
    expect(refusing.length).toBeGreaterThan(0);
    for (const model of refusing) {
      expect(curatedSupportsForcedToolChoice(model.provider, model.id), `${model.provider}/${model.id}`).toBe(false);
    }
  });

  it("refuses forcing without stranding the row out of tool-using routes", () => {
    // The trap this field exists to avoid. Grading the refusal as
    // tool-use: "unsupported" would project compat.supportsTools:false, and a
    // tool-using fallback chain would then refuse the model outright -- worse
    // than the 400 it was meant to fix. A row that refuses a FORCED tool call
    // still uses tools.
    for (const model of all.filter((row) => row.forcedToolChoice === false)) {
      expect(model.capabilities?.["tool-use"], `${model.provider}/${model.id}`).not.toBe("unsupported");
      expect(toModelDefinition(model).compat?.supportsTools, `${model.provider}/${model.id}`).toBeUndefined();
    }
  });
});
