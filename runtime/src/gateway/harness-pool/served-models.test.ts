import { describe, expect, it, vi } from "vitest";

// The models a routed harness may name (`served-models.ts`): what the endpoint serves from the provider the harness's
// model comes from, by the ids it serves them by, with each row's names in the harnesses' vocabularies, and the
// harness's own model only when the endpoint serves it. Roll 120: a harness started on a model the endpoint does not
// serve could not answer one turn.

const route = vi.hoisted(() => ({ model: "anthropic/claude-opus-5-5" as string | undefined }));
vi.mock("../../agents/harness-model.js", () => ({
  resolveHarnessRoute: () => (route.model ? { model: route.model, source: "rule" } : undefined),
}));
vi.mock("./providers.js", () => ({ readHarnessPoolProviders: () => ["anthropic"] }));

const { readHarnessEndpointModels } = await import("./served-models.js");

const listed =
  (...refs: string[]) =>
  async () =>
    refs.map((ref) => ({ model: { provider: ref.slice(0, ref.indexOf("/")), id: ref.slice(ref.indexOf("/") + 1) } }));

describe("the models a routed harness may name", () => {
  it("are the endpoint's models of its model's provider, with the catalogue's names, and its own model when served", async () => {
    route.model = "anthropic/claude-opus-5-5";
    const models = await readHarnessEndpointModels({
      harness: "claude",
      listServed: listed("anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5", "openai/gpt-6-luna"),
    });

    expect(models.main).toBe("claude-opus-5-5");
    expect(models.provider).toBe("anthropic");
    expect(models.served.map((model) => model.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
    expect(models.served[0]?.names).toMatchObject({ "claude-cli": "opus" });
    expect(models.served[1]?.names).toMatchObject({ "claude-cli": "sonnet" });
  });

  it("take the session's own pin over the harness's rule, a catalogue ref or a harness name alike", async () => {
    route.model = "anthropic/claude-opus-5-5";
    const list = listed("anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5");

    expect(
      (await readHarnessEndpointModels({ harness: "claude", listServed: list, pinned: "anthropic/claude-sonnet-5-5" }))
        .main,
    ).toBe("claude-sonnet-5-5");
    expect((await readHarnessEndpointModels({ harness: "claude", listServed: list, pinned: "sonnet" })).main).toBe(
      "claude-sonnet-5-5",
    );
  });

  it("have no main model when the endpoint does not serve the harness's own", async () => {
    route.model = "anthropic/claude-opus-5-5";
    const models = await readHarnessEndpointModels({
      harness: "claude",
      listServed: listed("anthropic/claude-sonnet-5-5"),
    });

    expect(models.main).toBeUndefined();
    expect(models.served.map((model) => model.id)).toEqual(["claude-sonnet-5-5"]);
  });

  it("have no main model for a harness Arc picks no model for, read in its pool's provider", async () => {
    route.model = undefined;
    const models = await readHarnessEndpointModels({
      harness: "claude",
      listServed: listed("anthropic/claude-opus-5-5"),
    });

    expect(models.main).toBeUndefined();
    expect(models.served.map((model) => model.id)).toEqual(["claude-opus-5-5"]);
  });

  it("carry each model's context and output sizes as the endpoint serves it, for a harness that must be told them", async () => {
    // Kimi Code refuses a model with no context size; OpenCode and Pi count what is left of the context from it.
    route.model = "anthropic/claude-opus-5-5";
    const models = await readHarnessEndpointModels({
      harness: "opencode",
      listServed: async () => [
        { model: { provider: "anthropic", id: "claude-opus-5-5", contextWindow: 1_000_000, maxTokens: 128_000 } },
        { model: { provider: "anthropic", id: "claude-opus-5-5", contextWindow: 200_000, maxTokens: 64_000 } },
        { model: { provider: "anthropic", id: "claude-sonnet-5-5", contextWindow: 0, maxTokens: Number.NaN } },
      ],
    });

    expect(models.served).toEqual([
      expect.objectContaining({ id: "claude-opus-5-5", contextWindow: 1_000_000, maxTokens: 128_000 }),
      { id: "claude-sonnet-5-5", names: expect.any(Object), effort: expect.any(Object) },
    ]);
  });

  it("carry each model's effort as its row gives it, for a harness told which efforts its models take", async () => {
    // Codex treats a model it has no metadata for as unknown, with no efforts (roll 133 on mai).
    route.model = "openai-codex/gpt-6.2-sol";
    const models = await readHarnessEndpointModels({
      harness: "codex",
      listServed: listed("openai-codex/gpt-6.2-sol", "openai-codex/not-a-row"),
    });

    expect(models.served[0]?.effort).toEqual({ levels: ["low", "medium", "high", "xhigh", "max"], default: "high" });
    expect(models.served[1]).toEqual({ id: "not-a-row", names: {} });
  });
});
