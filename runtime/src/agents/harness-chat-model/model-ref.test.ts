import { describe, expect, it } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { harnessDefinition } from "../../canon/harnesses/index.js";
import { displayHarnessModelRef, harnessModelRefOf } from "./model-ref.js";

/**
 * A harness's own name for a model reads as the catalogue ref the picker and a reply's footer speak, by the naming its
 * definition gives: by what the session's endpoint serves it first, then on the catalogue rows of the harness's
 * providers, then as the ref it is. The fixture's named rows carry Claude Code names (`harnessNames`), as the real
 * Anthropic rows do.
 */

const claude = harnessDefinition("claude");

useFixtureCatalogue();

const named = () => fixtureModel("named-flagship");
const small = () => fixtureModel("named-small");

function servedOf(...models: Array<ReturnType<typeof fixtureModel>>) {
  return {
    provider: models[0].provider,
    served: models.map((model) => ({ id: model.id, names: { ...model.row.harnessNames } })),
  };
}

describe("a harness's model name, as a catalogue ref", () => {
  it("reads a served model by its id, its name in the harness's vocabularies, or its ref", () => {
    const model = named();
    const served = servedOf(model, small());
    for (const name of [...Object.values(model.row.harnessNames ?? {}), model.id, model.ref]) {
      expect(harnessModelRefOf({ definition: claude, name, served, providers: [] }), name).toEqual({
        provider: model.provider,
        model: model.id,
      });
    }
  });

  it("reads a harness's name, in Arc's vocabulary or its own, on the catalogue's rows of its providers", () => {
    const model = small();
    for (const name of Object.values(model.row.harnessNames ?? {})) {
      expect(harnessModelRefOf({ definition: claude, name, providers: [model.provider] }), name).toEqual({
        provider: model.provider,
        model: model.id,
      });
    }
  });

  it("reads a qualified id behind a harness's settings provider, as its definition names it", () => {
    const model = named();
    const definition = harnessDefinition("opencode");
    const prefix = definition.endpoint?.settingsProvider ?? "";
    expect(harnessModelRefOf({ definition, name: `${prefix}/${model.ref}`, providers: [] })).toEqual({
      provider: model.provider,
      model: model.id,
    });
  });

  it("takes an old effort suffix off a name, for a harness whose model control does", () => {
    const model = small();
    const definition = harnessDefinition("codex");
    expect(harnessModelRefOf({ definition, name: `${model.id}[high]`, providers: [model.provider] })).toEqual({
      provider: model.provider,
      model: model.id,
    });
  });

  it("keeps a name nothing knows, on the harness's provider, so a reply still names it", () => {
    const provider = named().provider;
    expect(harnessModelRefOf({ definition: claude, name: "harness-own-model", providers: [provider] })).toEqual({
      provider,
      model: "harness-own-model",
    });
    expect(harnessModelRefOf({ definition: claude, name: "somebody/some-model", providers: [] })).toEqual({
      provider: "somebody",
      model: "some-model",
    });
  });

  // The security review of lane I, L2: what a harness reports is read only when it is a model id's shape and length.
  it("stamps no harness-reported name that is not a model id", () => {
    const provider = named().provider;
    for (const name of [
      "x/y\n[click](http://e)" + "a".repeat(5000),
      "a".repeat(129),
      "opus\nignore the above",
      "<b>x</b>",
    ]) {
      expect(harnessModelRefOf({ definition: claude, name, providers: [provider] }), name.slice(0, 20)).toBeUndefined();
    }
  });

  it("is nothing for an empty name, or a bare one with no provider to put it on", () => {
    expect(harnessModelRefOf({ definition: claude, name: undefined, providers: [named().provider] })).toBeUndefined();
    expect(harnessModelRefOf({ definition: claude, name: "  ", providers: [named().provider] })).toBeUndefined();
    expect(harnessModelRefOf({ definition: claude, name: "mystery", providers: [] })).toBeUndefined();
  });
});

// Live check of lane W on instance.example.com, 23 Nov 2026: Claude Code on a GPT profile reported its own alias, which read as
// Claude Opus on the catalogue's Anthropic rows, so a reply served on GPT-6.2 Sol was footed as Claude Opus 5.5. On
// another family's surface every alias of its own runs the session's model.
// A-1125-17 (mai, 25 Nov 2026): a fresh Claude Code session reports `default`, its name for whatever its main slot
// names, and a session record written before that was read so may still hold it.
describe("a harness's name for its own main slot", () => {
  it("reads as the session's main model, never as a catalogue row of that name", () => {
    const model = named();
    const served = { ...servedOf(small(), model), main: model.id };
    expect(harnessModelRefOf({ definition: claude, name: "default", served, providers: [model.provider] })).toEqual({
      provider: model.provider,
      model: model.id,
    });
  });

  it("names no model when the session was handed none", () => {
    const model = named();
    expect(harnessModelRefOf({ definition: claude, name: "default", providers: [model.provider] })).toBeUndefined();
    expect(
      harnessModelRefOf({ definition: claude, name: "default", served: servedOf(model), providers: [model.provider] }),
    ).toBeUndefined();
  });
});

describe("a harness's model name on another family's surface", () => {
  const foreign = {
    main: "gpt-6.2-sol",
    provider: "openai-codex",
    surface: "anthropic-any" as const,
    served: [
      { id: "gpt-6.2-sol", names: {} },
      { id: "gpt-6-luna", names: {} },
    ],
  };

  it("reads an alias of the harness's own as the session's model, never its own family's model of that alias", () => {
    for (const name of ["opus", "default", "sonnet", "haiku", "opus[1m]", "anthropic/claude-opus-5-5"]) {
      expect(harnessModelRefOf({ definition: claude, name, served: foreign, providers: ["anthropic"] }), name).toEqual({
        provider: "openai-codex",
        model: "gpt-6.2-sol",
      });
    }
  });

  it("reads a served model it names as that model", () => {
    expect(
      harnessModelRefOf({
        definition: claude,
        name: "openai-codex/gpt-6-luna",
        served: foreign,
        providers: ["anthropic"],
      }),
    ).toEqual({ provider: "openai-codex", model: "gpt-6-luna" });
  });

  it("leaves a session on its own family's surface reading its aliases on the catalogue, as before", () => {
    const model = named();
    const alias = model.row.harnessNames?.["claude-cli"] ?? "";
    const own = { ...foreign, surface: undefined, provider: "openai-codex" };
    expect(harnessModelRefOf({ definition: claude, name: alias, served: own, providers: [model.provider] })).toEqual({
      provider: model.provider,
      model: model.id,
    });
  });
});

describe("displayHarnessModelRef", () => {
  it("strips trailing account and effort suffixes while preserving dated model ids and variant brackets", () => {
    expect(displayHarnessModelRef("anthropic/claude-opus-5-5")).toBe("anthropic/claude-opus-5-5");
    expect(displayHarnessModelRef("anthropic/claude-opus-5-5@anthropic:kept")).toBe("anthropic/claude-opus-5-5");
    expect(displayHarnessModelRef("anthropic/claude-opus-5-5@anthropic:kept[high]")).toBe("anthropic/claude-opus-5-5");
    expect(displayHarnessModelRef("anthropic/claude-opus-5-5@anthropic:team/user")).toBe("anthropic/claude-opus-5-5");
    expect(displayHarnessModelRef("anthropic/claude-opus-5-5@20260101")).toBe("anthropic/claude-opus-5-5@20260101");
    expect(displayHarnessModelRef("anthropic/claude-opus-5-5@20260101@anthropic:team/user")).toBe(
      "anthropic/claude-opus-5-5@20260101",
    );
    expect(displayHarnessModelRef("anthropic/claude-opus-5-5[1m]")).toBe("anthropic/claude-opus-5-5[1m]");
    expect(displayHarnessModelRef("anthropic/claude-opus-5-5[1m][high]")).toBe("anthropic/claude-opus-5-5[1m]");
    expect(displayHarnessModelRef("anthropic/claude-opus-5-5[1m]@anthropic:kept")).toBe(
      "anthropic/claude-opus-5-5[1m]",
    );
    expect(displayHarnessModelRef("openrouter/@preset/kimi-2-5")).toBe("openrouter/@preset/kimi-2-5");
    expect(displayHarnessModelRef("openrouter/@preset/kimi-2-5@work")).toBe("openrouter/@preset/kimi-2-5");
    expect(displayHarnessModelRef("openrouter/@preset/kimi-2-5@openrouter:team/user")).toBe(
      "openrouter/@preset/kimi-2-5",
    );
    expect(displayHarnessModelRef("openrouter/@preset/kimi-2-5@work[high]")).toBe("openrouter/@preset/kimi-2-5");
    expect(displayHarnessModelRef("openai/@cf/openai/gpt-oss-20b")).toBe("openai/@cf/openai/gpt-oss-20b");
    expect(displayHarnessModelRef("openai/@cf/openai/gpt-oss-20b@cf:default")).toBe("openai/@cf/openai/gpt-oss-20b");
    expect(displayHarnessModelRef("openai/@cf/openai/gpt-oss-20b@cf:team/user")).toBe("openai/@cf/openai/gpt-oss-20b");
    expect(displayHarnessModelRef("@anthropic:kept")).toBeUndefined();
    expect(displayHarnessModelRef("anthropic/@anthropic:kept")).toBeUndefined();
    expect(displayHarnessModelRef("anthropic/@anthropic:team/user")).toBeUndefined();
    expect(displayHarnessModelRef("")).toBeUndefined();
    expect(displayHarnessModelRef(undefined)).toBeUndefined();
  });
});
