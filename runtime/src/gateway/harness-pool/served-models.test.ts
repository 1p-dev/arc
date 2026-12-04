import { describe, expect, it, vi } from "vitest";

// The models a routed harness may name (`served-models.ts`): what the endpoint serves from the provider the harness's
// model comes from, by the ids it serves them by, with each row's names in the harnesses' vocabularies, and the
// harness's own model only when the endpoint serves it. Roll 120: a harness started on a model the endpoint does not
// serve could not answer one turn.

const route = vi.hoisted(() => ({ model: "anthropic/claude-opus-5-5" as string | undefined }));
// Whether the harness runs on a plan, and the refs the one rule keeps out of chat.
const rules = vi.hoisted(() => ({ onPlan: true, keptOut: new Set<string>() }));
vi.mock("../../agents/harness-model.js", () => ({
  resolveHarnessRoute: () => (route.model ? { model: route.model, source: "rule" } : undefined),
  harnessRunsOnPlan: () => rules.onPlan,
  routableHarnessRef: () => (ref: string) => !rules.keptOut.has(ref),
}));
vi.mock("./providers.js", () => ({ readHarnessPoolProviders: () => ["anthropic"] }));

const { readHarnessEndpointModels } = await import("./served-models.js");
const { curatedRowsForProvider } = await import("../../catalog/curated-models.js");

/** A Copilot harness on its built-in profile, whose models the endpoint serves none of. */
const copilotBuiltIn = () => ({
  profile: "copilot-cli",
  builtIn: true as const,
  models: [
    { provider: "github-copilot", id: "claude-sonnet-5.5" },
    { provider: "github-copilot", id: "gpt-6-sol" },
  ],
  providers: ["github-copilot"],
});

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

  // Lane W's live check on host.example.com, 23 Nov 2026: a GitHub Copilot Free account is served GPT-4.1 alone, which its
  // harness's built-in profile (its family's coding rows) does not name, so an agent with no model of its own was refused. A harness's own built-in
  // profile falls to the first model the endpoint serves it; what the endpoint lists is only what each account may use.
  it("fall, on a harness's own built-in profile, to the first model the endpoint serves it when it serves none of the profile's", async () => {
    route.model = "anthropic/claude-opus-5-5";
    const models = await readHarnessEndpointModels({
      harness: "claude",
      listServed: listed("anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"),
      ready: () => true,
    });

    expect(models.main).toBe("claude-sonnet-5-5");
    expect(models.chain).toBeUndefined();
    expect(models.served.map((model) => model.id)).toEqual(["claude-sonnet-5-5", "claude-haiku-5-5"]);
  });

  it("fall so for a built-in profile with no model at all, read in its pool's provider", async () => {
    route.model = undefined;
    const models = await readHarnessEndpointModels({
      harness: "claude",
      listServed: listed("anthropic/claude-opus-5-5"),
      ready: () => true,
    });

    expect(models.main).toBe("claude-opus-5-5");
  });

  it("hold a profile someone named to its own models: no main model when the endpoint serves none of them", async () => {
    const models = await readHarnessEndpointModels({
      harness: "claude",
      profile: "mine",
      listServed: listed("anthropic/claude-sonnet-5-5"),
      readCandidates: () => ({
        profile: "mine",
        models: [{ provider: "anthropic", id: "claude-opus-5-5" }],
        providers: ["anthropic"],
      }),
      ready: () => true,
    });

    expect(models.main).toBeUndefined();
    expect(models.profile).toBe("mine");
  });

  it("fall only to a model the endpoint lists, never a catalogue row it does not serve the account", async () => {
    // The endpoint lists only what each account may use (`agents/providers/github-copilot-models.ts`); a model that
    // bills past an allowance the account does not allow is not listed, so it is never fallen to.
    const models = await readHarnessEndpointModels({
      harness: "copilot",
      listServed: listed("github-copilot/gpt-4.1"),
      readCandidates: copilotBuiltIn,
      ready: () => true,
    });

    expect(models.main).toBe("gpt-4.1");
    expect(models.served.map((model) => model.id)).toEqual(["gpt-4.1"]);
  });

  // Review of lane W, 23 Nov 2026: the fall took the first served id alphabetically, for any harness, past the rule.
  it("fall in the catalogue's order, not the endpoint's or the alphabet's", async () => {
    const rows = curatedRowsForProvider("github-copilot").map((row) => row.id);
    expect(rows.indexOf("kimi-k3")).toBeLessThan(rows.indexOf("gpt-4.1"));
    const models = await readHarnessEndpointModels({
      harness: "copilot",
      listServed: listed("github-copilot/gpt-4.1", "github-copilot/kimi-k3"),
      readCandidates: copilotBuiltIn,
      ready: () => true,
    });

    expect(models.main).toBe("kimi-k3");
  });

  it("never fall to a model the one rule keeps out of chat", async () => {
    rules.keptOut = new Set(["github-copilot/kimi-k3"]);
    try {
      const models = await readHarnessEndpointModels({
        harness: "copilot",
        listServed: listed("github-copilot/gpt-4.1", "github-copilot/kimi-k3"),
        readCandidates: copilotBuiltIn,
        ready: () => true,
      });

      expect(models.main).toBe("gpt-4.1");
    } finally {
      rules.keptOut = new Set();
    }
  });

  it("never fall for a harness that bills per token: it runs no model nobody chose", async () => {
    const google = curatedRowsForProvider("google")[0]?.id ?? "";
    const gemini = {
      harness: "gemini",
      listServed: async () => [{ model: { provider: "google", id: google, api: "google-generative-ai" } }],
      readCandidates: () => ({ profile: "gemini-cli", builtIn: true as const, models: [], providers: ["google"] }),
      ready: () => true,
    };
    rules.onPlan = false;
    try {
      expect((await readHarnessEndpointModels(gemini)).main).toBeUndefined();
    } finally {
      rules.onPlan = true;
    }
    // On a plan, the same profile falls to that model: the plan alone decides.
    expect((await readHarnessEndpointModels(gemini)).main).toBe(google);
  });

  it("carry each model's context and output sizes as the endpoint serves it, for a harness that must be told them", async () => {
    // Kimi Code refuses a model with no context size; OpenCode counts what is left of the context from it.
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

// Routing profiles (lane W, 22 Nov 2026): a session's models come from its agent's routing profile. Its model is the
// first of the profile's that the endpoint serves and its harness's list can serve now; a harness whose own surface does
// not serve that model is pointed at its wire's translating surface, and one whose wire has none is not routed on it.
describe("the models a routed harness may name, from its routing profile", () => {
  const rows =
    (...refs: Array<[string, string]>) =>
    async () =>
      refs.map(([ref, api]) => ({
        model: {
          provider: ref.slice(0, ref.indexOf("/")),
          id: ref.slice(ref.indexOf("/") + 1),
          api,
          contextWindow: 400_000,
        },
      }));
  const candidates =
    (profile: string, ...refs: string[]) =>
    () => ({
      profile,
      models: refs.map((ref) => ({ provider: ref.slice(0, ref.indexOf("/")), id: ref.slice(ref.indexOf("/") + 1) })),
      providers: [...new Set(refs.map((ref) => ref.slice(0, ref.indexOf("/"))))],
    });
  const served = rows(
    ["anthropic/claude-opus-5-5", "anthropic-messages"],
    ["openai-codex/gpt-6.2-sol", "openai-codex-responses"],
    ["openai-codex/gpt-6-luna", "openai-codex-responses"],
    ["openrouter/z-ai/glm-5", "openai-completions"],
  );

  it("point Claude Code on a GPT model at the translating surface, with every profile provider's models", async () => {
    const models = await readHarnessEndpointModels({
      harness: "claude",
      listServed: served,
      readCandidates: candidates("gpt-coding", "openai-codex/gpt-6.2-sol", "anthropic/claude-opus-5-5"),
      ready: () => true,
    });

    expect(models).toMatchObject({ main: "gpt-6.2-sol", provider: "openai-codex", profile: "gpt-coding" });
    expect(models.surface).toBe("anthropic-any");
    expect(models.chain).toEqual(["openai-codex/gpt-6.2-sol", "anthropic/claude-opus-5-5"]);
    expect(models.served.map((model) => `${model.provider}/${model.id}`)).toEqual([
      "openai-codex/gpt-6.2-sol",
      "openai-codex/gpt-6-luna",
      "anthropic/claude-opus-5-5",
    ]);
  });

  it("keep Claude Code on its own strict surface for a Claude model, naming no other surface", async () => {
    const models = await readHarnessEndpointModels({
      harness: "claude",
      listServed: served,
      readCandidates: candidates("claude-code", "anthropic/claude-opus-5-5"),
      ready: () => true,
    });

    expect(models.main).toBe("claude-opus-5-5");
    expect(models.surface).toBeUndefined();
    expect(models.chain).toBeUndefined();
  });

  it("start on the profile's next model when no account in the list can serve the first now", async () => {
    const models = await readHarnessEndpointModels({
      harness: "codex",
      listServed: served,
      readCandidates: candidates("mixed", "openai-codex/gpt-6.2-sol", "openrouter/z-ai/glm-5"),
      ready: (provider) => provider !== "openai-codex",
    });

    expect(models).toMatchObject({ main: "z-ai/glm-5", provider: "openrouter" });
  });

  it("start on the profile's first model when every account is at its limit, so the pool answers with the reset", async () => {
    const models = await readHarnessEndpointModels({
      harness: "codex",
      listServed: served,
      readCandidates: candidates("mixed", "openai-codex/gpt-6.2-sol", "openrouter/z-ai/glm-5"),
      ready: () => false,
    });

    expect(models.main).toBe("gpt-6.2-sol");
  });

  it("route Gemini CLI on no model its wire cannot reach, saying which", async () => {
    const models = await readHarnessEndpointModels({
      harness: "gemini",
      listServed: served,
      readCandidates: candidates("gpt-coding", "openai-codex/gpt-6.2-sol"),
      ready: () => true,
    });

    expect(models.main).toBeUndefined();
    expect(models.offWire).toBe("openai-codex/gpt-6.2-sol");
  });

  it("never start on a profile model the endpoint does not serve", async () => {
    const models = await readHarnessEndpointModels({
      harness: "codex",
      listServed: served,
      readCandidates: candidates("ghost", "openai-codex/not-served", "openai-codex/gpt-6-luna"),
      ready: () => true,
    });

    expect(models.main).toBe("gpt-6-luna");
  });

  it("never falls back onto a manualOnly row on a built-in plan profile while keeping pins working", async () => {
    const opus46Only = async () => [
      { model: { provider: "anthropic", id: "claude-opus-4-6", api: "anthropic-messages" } },
    ];
    const builtInFallback = await readHarnessEndpointModels({
      harness: "claude",
      listServed: opus46Only,
      readCandidates: () => ({
        profile: "claude-code",
        builtIn: true as const,
        providers: ["anthropic"],
        models: [{ provider: "anthropic", id: "claude-opus-5-5" }],
      }),
      ready: () => true,
    });
    expect(builtInFallback.main).toBeUndefined();

    const explicitPin = await readHarnessEndpointModels({
      harness: "claude",
      pinned: "anthropic/claude-opus-4-6",
      listServed: opus46Only,
      readCandidates: () => ({
        pinned: { provider: "anthropic", id: "claude-opus-4-6" },
        providers: ["anthropic"],
        models: [{ provider: "anthropic", id: "claude-opus-4-6" }],
      }),
      ready: () => true,
    });
    expect(explicitPin.main).toBe("claude-opus-4-6");
  });

  it("carries the winning fallback entry's thinking level onto HarnessEndpointModels and resolves effort for configured anthropic-messages providers", async () => {
    const configuredCfg = {
      models: {
        providers: {
          "1p-provider": {
            api: "anthropic-messages",
            models: [{ id: "claude-sonnet-5-5" }, { id: "claude-opus-5-5" }],
          },
        },
      },
    };
    const models = await readHarnessEndpointModels({
      harness: "claude",
      cfg: configuredCfg as never,
      listServed: rows(
        ["anthropic/claude-opus-5-5", "anthropic-messages"],
        ["1p-provider/claude-sonnet-5-5", "anthropic-messages"],
      ),
      readCandidates: () => ({
        profile: "claude-code",
        builtIn: true as const,
        models: [
          { provider: "anthropic", id: "claude-opus-5-5", thinking: "low" as const },
          { provider: "1p-provider", id: "claude-sonnet-5-5", thinking: "high" as const },
        ],
        providers: ["anthropic", "1p-provider"],
      }),
      ready: (provider) => provider === "1p-provider",
    });

    expect(models.main).toBe("claude-sonnet-5-5");
    expect(models.provider).toBe("1p-provider");
    expect(models.thinking).toBe("high");
    const servedSonnet = models.served.find((m) => m.provider === "1p-provider" && m.id === "claude-sonnet-5-5");
    expect(servedSonnet?.effort).toEqual({
      levels: ["low", "medium", "high", "xhigh", "max", "adaptive"],
      default: "high",
    });

    const withoutLevel = await readHarnessEndpointModels({
      harness: "claude",
      cfg: configuredCfg as never,
      listServed: rows(
        ["anthropic/claude-opus-5-5", "anthropic-messages"],
        ["1p-provider/claude-sonnet-5-5", "anthropic-messages"],
      ),
      readCandidates: () => ({
        profile: "claude-code",
        builtIn: true as const,
        models: [
          { provider: "anthropic", id: "claude-opus-5-5", thinking: "low" as const },
          { provider: "1p-provider", id: "claude-sonnet-5-5" },
        ],
        providers: ["anthropic", "1p-provider"],
      }),
      ready: (provider) => provider === "1p-provider",
    });
    expect(withoutLevel.main).toBe("claude-sonnet-5-5");
    expect(withoutLevel.thinking).toBeUndefined();
  });

  it("carries delegated effort for a router model with canonicalRef and omits it when thinking is dropped", async () => {
    const { clearDiscoveredModelMetadata, setDiscoveredModelMetadata } =
      await import("../../agents/providers/router-feature-carry.js");
    setDiscoveredModelMetadata("cliproxy", "claude-sonnet-5-5", {
      canonicalRef: "anthropic/claude-sonnet-5-5",
    });
    setDiscoveredModelMetadata("dropped-router", "claude-sonnet-5-5", {
      canonicalRef: "anthropic/claude-sonnet-5-5",
      routerCapabilities: {
        checkedAt: 1,
        wires: {},
        promptCache: "unverified",
        nativeAnthropicWire: "unverified",
        thinking: "dropped",
        sessionAffinity: "unverified",
        notices: [],
      },
    });
    try {
      const models = await readHarnessEndpointModels({
        harness: "claude",
        listServed: rows(
          ["cliproxy/claude-sonnet-5-5", "anthropic-messages"],
          ["dropped-router/claude-sonnet-5-5", "anthropic-messages"],
        ),
        readCandidates: () => ({
          profile: "claude-code",
          models: [
            { provider: "cliproxy", id: "claude-sonnet-5-5" },
            { provider: "dropped-router", id: "claude-sonnet-5-5" },
          ],
          providers: ["cliproxy", "dropped-router"],
        }),
        ready: () => true,
      });
      const servedCli = models.served.find((m) => m.provider === "cliproxy");
      const servedDropped = models.served.find((m) => m.provider === "dropped-router");
      expect(servedCli?.effort).toEqual({
        levels: ["low", "medium", "high", "xhigh", "max", "adaptive"],
        default: "high",
      });
      expect(servedDropped?.effort).toBeUndefined();
    } finally {
      clearDiscoveredModelMetadata("cliproxy");
      clearDiscoveredModelMetadata("dropped-router");
    }
  });

  it("carries profilePins for @<viaProfileId>-pinned harness candidates so dispatch fences to that payer", async () => {
    const models = await readHarnessEndpointModels({
      harness: "opencode",
      listServed: listed("anthropic/claude-opus-5-5"),
      readCandidates: () => ({
        profile: "opencode",
        pinned: { provider: "anthropic", id: "claude-opus-5-5", profileId: "anthropic:via:cliproxy:a1" },
        models: [{ provider: "anthropic", id: "claude-opus-5-5", profileId: "anthropic:via:cliproxy:a1" }],
        providers: ["anthropic"],
      }),
      ready: () => true,
    });
    expect(models.profilePins).toEqual({
      anthropic: ["anthropic:via:cliproxy:a1"],
    });
  });
});
