import { describe, expect, it, vi } from "vitest";
import { setProviderExtensionInstalledStateResolver } from "../../canon/provider-extension-installed.js";

// The models a routed harness may name (`served-models.ts`): what the endpoint serves from the provider the harness's
// model comes from, by the ids it serves them by, with each row's names in the harnesses' vocabularies, and the
// harness's own model only when the endpoint serves it. Roll 120: a harness started on a model the endpoint does not
// serve could not answer one turn.

const route = vi.hoisted(() => ({ model: "anthropic/claude-opus-5-5" as string | undefined }));
// The refs the one rule keeps out of chat.
const rules = vi.hoisted(() => ({ keptOut: new Set<string>() }));
vi.mock("../../agents/harness-model.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/harness-model.js")>()),
  resolveHarnessRoute: () => (route.model ? { model: route.model, source: "rule" } : undefined),
  routableHarnessRef: () => (ref: string) => !rules.keptOut.has(ref),
}));
const removed = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock("../../agents/routing/removed-account-refusal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/routing/removed-account-refusal.js")>()),
  removedAccountRecordIfSingleStore: (id: string) => (removed.ids.includes(id) ? { profileId: id } : undefined),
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
    route.model = "anthropic/claude-opus-5-6";
    const models = await readHarnessEndpointModels({
      harness: "claude",
      listServed: listed("anthropic/claude-opus-5-6", "anthropic/claude-sonnet-5-6", "openai/gpt-6-luna"),
    });

    expect(models.main).toBe("claude-opus-5-6");
    expect(models.provider).toBe("anthropic");
    expect(models.served.map((model) => model.id)).toEqual(["claude-opus-5-6", "claude-sonnet-5-6"]);
    expect(models.served[0]?.names).toMatchObject({ "claude-cli": "opus" });
    expect(models.served[1]?.names).toMatchObject({ "claude-cli": "sonnet" });
  });

  it("take the session's own pin over the harness's rule, a catalogue ref or a harness name alike", async () => {
    route.model = "anthropic/claude-opus-5-5";
    const list = listed("anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-6");

    expect(
      (await readHarnessEndpointModels({ harness: "claude", listServed: list, pinned: "anthropic/claude-sonnet-5-6" }))
        .main,
    ).toBe("claude-sonnet-5-6");
    expect((await readHarnessEndpointModels({ harness: "claude", listServed: list, pinned: "sonnet" })).main).toBe(
      "claude-sonnet-5-6",
    );
  });

  // Lane W's live check on instance.example.com, 23 Nov 2026: a GitHub Copilot Free account is served GPT-4.1 alone, which its
  // harness's built-in profile (its family's coding rows) does not name, so an agent with no model of its own was refused. A harness's own built-in
  // profile falls to the first model the endpoint serves it; what the endpoint lists is only what each account may use.
  it("fall, on a harness's own built-in profile, to the first model the endpoint serves it when it serves none of the profile's", async () => {
    route.model = "anthropic/claude-opus-5-5";
    const models = await readHarnessEndpointModels({
      harness: "claude",
      listServed: listed("anthropic/claude-sonnet-5-6", "anthropic/claude-haiku-5-5"),
      ready: () => true,
    });

    expect(models.main).toBe("claude-sonnet-5-6");
    expect(models.chain).toBeUndefined();
    expect(models.served.map((model) => model.id)).toEqual(["claude-sonnet-5-6", "claude-haiku-5-5"]);
  });

  it("fall so for a built-in profile with no model at all, read in its pool's provider", async () => {
    route.model = undefined;
    const models = await readHarnessEndpointModels({
      harness: "claude",
      listServed: listed("anthropic/claude-opus-5-6"),
      ready: () => true,
    });

    expect(models.main).toBe("claude-opus-5-6");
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

  it("never fall for a harness with no provider of its own (OpenCode), while falling for one with a provider when routable", async () => {
    const copilot = curatedRowsForProvider("github-copilot")[0]?.id ?? "";
    const target = (harness: string) => ({
      harness,
      listServed: async () => [{ model: { provider: "github-copilot", id: copilot, api: "openai-completions" } }],
      readCandidates: () => ({
        profile: harness,
        builtIn: true as const,
        models: [],
        providers: ["github-copilot"],
      }),
      ready: () => true,
    });
    expect((await readHarnessEndpointModels(target("opencode"))).main).toBeUndefined();
    expect((await readHarnessEndpointModels(target("copilot"))).main).toBe(copilot);
    rules.keptOut = new Set([`github-copilot/${copilot}`]);
    try {
      expect((await readHarnessEndpointModels(target("copilot"))).main).toBeUndefined();
    } finally {
      rules.keptOut = new Set();
    }
  });

  it("carry each model's context and output sizes as the endpoint serves it, for a harness that must be told them", async () => {
    // Kimi Code refuses a model with no context size; OpenCode counts what is left of the context from it.
    route.model = "anthropic/claude-opus-5-5";
    const models = await readHarnessEndpointModels({
      harness: "opencode",
      listServed: async () => [
        { model: { provider: "anthropic", id: "claude-opus-5-5", contextWindow: 1_000_000, maxTokens: 128_000 } },
        { model: { provider: "anthropic", id: "claude-opus-5-5", contextWindow: 200_000, maxTokens: 64_000 } },
        { model: { provider: "anthropic", id: "claude-sonnet-5-6", contextWindow: 0, maxTokens: Number.NaN } },
      ],
    });

    expect(models.served).toEqual([
      expect.objectContaining({ id: "claude-opus-5-5", contextWindow: 1_000_000, maxTokens: 128_000 }),
      { id: "claude-sonnet-5-6", names: expect.any(Object), effort: expect.any(Object) },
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
    const manual = curatedRowsForProvider("openai-codex").find((row) => row.manualOnly === true);
    const other = curatedRowsForProvider("openai-codex").find((row) => row.manualOnly !== true);
    expect(manual, "openai-codex ships a manualOnly row").toBeDefined();
    const manualOnlyServed = async () => [{ model: { provider: "openai-codex", id: manual!.id, api: manual!.api } }];
    const builtInFallback = await readHarnessEndpointModels({
      harness: "codex",
      listServed: manualOnlyServed,
      readCandidates: () => ({
        profile: "codex",
        builtIn: true as const,
        providers: ["openai-codex"],
        models: [{ provider: "openai-codex", id: other!.id }],
      }),
      ready: () => true,
    });
    expect(builtInFallback.main).toBeUndefined();

    const explicitPin = await readHarnessEndpointModels({
      harness: "codex",
      pinned: `openai-codex/${manual!.id}`,
      listServed: manualOnlyServed,
      readCandidates: () => ({
        pinned: { provider: "openai-codex", id: manual!.id },
        providers: ["openai-codex"],
        models: [{ provider: "openai-codex", id: manual!.id }],
      }),
      ready: () => true,
    });
    expect(explicitPin.main).toBe(manual!.id);
  });

  it("carries the winning fallback entry's thinking level onto HarnessEndpointModels and resolves effort for configured anthropic-messages providers", async () => {
    const configuredCfg = {
      models: {
        providers: {
          "1p-provider": {
            api: "anthropic-messages",
            models: [{ id: "claude-sonnet-5-6" }, { id: "claude-opus-5-5" }],
          },
        },
      },
    };
    const models = await readHarnessEndpointModels({
      harness: "claude",
      cfg: configuredCfg as never,
      listServed: rows(
        ["anthropic/claude-opus-5-5", "anthropic-messages"],
        ["1p-provider/claude-sonnet-5-6", "anthropic-messages"],
      ),
      readCandidates: () => ({
        profile: "claude-code",
        builtIn: true as const,
        models: [
          { provider: "anthropic", id: "claude-opus-5-5", thinking: "low" as const },
          { provider: "1p-provider", id: "claude-sonnet-5-6", thinking: "high" as const },
        ],
        providers: ["anthropic", "1p-provider"],
      }),
      ready: (provider) => provider === "1p-provider",
    });

    expect(models.main).toBe("claude-sonnet-5-6");
    expect(models.provider).toBe("1p-provider");
    expect(models.thinking).toBe("high");
    const servedSonnet = models.served.find((m) => m.provider === "1p-provider" && m.id === "claude-sonnet-5-6");
    expect(servedSonnet?.effort).toEqual({
      levels: ["low", "medium", "high", "xhigh", "max", "adaptive"],
      default: "medium",
    });

    const withoutLevel = await readHarnessEndpointModels({
      harness: "claude",
      cfg: configuredCfg as never,
      listServed: rows(
        ["anthropic/claude-opus-5-5", "anthropic-messages"],
        ["1p-provider/claude-sonnet-5-6", "anthropic-messages"],
      ),
      readCandidates: () => ({
        profile: "claude-code",
        builtIn: true as const,
        models: [
          { provider: "anthropic", id: "claude-opus-5-5", thinking: "low" as const },
          { provider: "1p-provider", id: "claude-sonnet-5-6" },
        ],
        providers: ["anthropic", "1p-provider"],
      }),
      ready: (provider) => provider === "1p-provider",
    });
    expect(withoutLevel.main).toBe("claude-sonnet-5-6");
    expect(withoutLevel.thinking).toBeUndefined();
  });

  it("carries curated effort for canonical Anthropic and curated player-one-provider rows without router feature-carry", async () => {
    const models = await readHarnessEndpointModels({
      harness: "claude",
      listServed: rows(
        ["anthropic/claude-sonnet-5-6", "anthropic-messages"],
        ["player-one-provider/claude-sonnet-5-5", "anthropic-messages"],
      ),
      readCandidates: () => ({
        profile: "claude-code",
        models: [
          { provider: "anthropic", id: "claude-sonnet-5-6" },
          { provider: "player-one-provider", id: "claude-sonnet-5-5" },
        ],
        providers: ["anthropic", "player-one-provider"],
      }),
      ready: () => true,
    });
    const servedAnthropic = models.served.find((m) => m.provider === "anthropic");
    const servedP1 = models.served.find((m) => m.provider === "player-one-provider");
    expect(servedAnthropic?.effort).toEqual({
      levels: ["low", "medium", "high", "xhigh", "max", "adaptive"],
      default: "medium",
    });
    expect(servedP1?.effort).toEqual({
      levels: ["low", "medium", "high", "xhigh", "max", "adaptive"],
      default: "high",
    });
  });

  describe("whose entries name accounts", () => {
    const OPUS = { provider: "anthropic", id: "claude-opus-5-5" };
    const GLM = { provider: "openrouter", id: "z-ai/glm-5" };
    const HOUR = 60 * 60 * 1000;
    const key = (provider: string) => ({ type: "api_key", provider, key: "k" }); // secret-scan-ok: a test fixture
    const profiles = {
      "anthropic:work": key("anthropic"),
      "anthropic:other": key("anthropic"),
      "openrouter:work": key("openrouter"),
      "openrouter:other": key("openrouter"),
    };
    const limited = (...ids: string[]) =>
      Object.fromEntries(
        ids.map((id) => [id, { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" }]),
      );
    type Entry = { provider: string; id: string; profileId?: string };
    const startOn = (
      entries: Entry[],
      over: {
        without?: string[];
        usageStats?: Record<string, unknown>;
        operatorDisabled?: Record<string, unknown>;
        /** More accounts, beside the direct ones. */
        more?: Record<string, { provider: string }>;
      } = {},
    ) => {
      const kept = Object.entries({ ...profiles, ...over.more }).filter(([id]) => !over.without?.includes(id));
      return readHarnessEndpointModels({
        harness: "opencode",
        listServed: served,
        readCandidates: () => ({
          profile: "mixed",
          models: entries,
          providers: [...new Set(entries.map((entry) => entry.provider))],
        }),
        store: {
          version: 1,
          profiles: Object.fromEntries(kept),
          usageStats: over.usageStats ?? {},
          operatorDisabled: over.operatorDisabled ?? {},
        } as never,
        readList: () =>
          kept.map(([profileId, { provider }]) => ({
            profileId,
            provider,
            phrase: "pay_per_use" as const,
            canBill: true,
            family: false,
          })),
        familyHarnessesOf: () => [],
      });
    };

    it("starts on the first entry, keeping each entry's own account when a later one names none", async () => {
      const models = await startOn([{ ...OPUS, profileId: "anthropic:work" }, GLM]);
      expect(models).toMatchObject({ main: OPUS.id, provider: "anthropic" });
      expect(models.entryAccounts).toEqual([
        { model: "anthropic/claude-opus-5-5", profileId: "anthropic:work" },
        { model: "openrouter/z-ai/glm-5" },
      ]);
      expect(models.profilePins).toBeUndefined();
      expect(models.leftAtLimit).toBeUndefined();
    });

    it.each([
      { label: "is gone", over: { without: ["anthropic:work"] } },
      { label: "is switched off", over: { operatorDisabled: { "anthropic:work": { setAt: 1 } } } },
    ])("stops at an entry whose account $label, though the pool and a later entry could serve", async ({ over }) => {
      const models = await startOn([{ ...OPUS, profileId: "anthropic:work" }, GLM], over);
      expect(models.main).toBeUndefined();
      expect(models.stoppedAtEntry).toBe("anthropic/claude-opus-5-5");
    });

    it("starts on an entry whose router account is switched off only while another of that router's can serve", async () => {
      const routed = (prefix: string) => ({
        ...key("anthropic"),
        accountKind: "subscription",
        servedModels: [OPUS.id],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix,
          ref: prefix,
          label: "CLIProxyAPI",
        },
      });
      const [first, second] = ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"];
      const start = (...atLimit: string[]) =>
        startOn([{ ...OPUS, profileId: first }, GLM], {
          more: { [first]: routed("a1"), [second]: routed("a2") },
          operatorDisabled: { [first]: { setAt: 1 } },
          usageStats: limited(first, ...atLimit),
        });
      setProviderExtensionInstalledStateResolver(() => "installed");
      try {
        expect(await start()).toMatchObject({ main: OPUS.id, provider: "anthropic" });
        const stopped = await start(second);
        expect(stopped.main).toBeUndefined();
        expect(stopped.stoppedAtEntry).toBe("anthropic/claude-opus-5-5");
      } finally {
        setProviderExtensionInstalledStateResolver(undefined);
      }
    });

    it("stops at an entry whose model the endpoint does not serve, when it names an account", async () => {
      const models = await startOn([{ provider: "anthropic", id: "not-served", profileId: "anthropic:work" }, GLM]);
      expect(models.main).toBeUndefined();
      expect(models.stoppedAtEntry).toBe("anthropic/not-served");
      // A chat already on that entry still reads which account it names.
      expect(models.entryAccounts?.[0]).toEqual({ model: "anthropic/not-served", profileId: "anthropic:work" });
    });

    it("stays on an entry whose account is at its limit while the pool has another account for it", async () => {
      const models = await startOn([{ ...OPUS, profileId: "anthropic:work" }, GLM], {
        usageStats: limited("anthropic:work"),
      });
      expect(models).toMatchObject({ main: OPUS.id, provider: "anthropic" });
      expect(models.leftAtLimit).toBeUndefined();
    });

    it("goes on past an entry at its account's limit when no other account serves it, and says which it left", async () => {
      const models = await startOn([{ ...OPUS, profileId: "anthropic:work" }, GLM], {
        usageStats: limited("anthropic:work", "anthropic:other"),
      });
      expect(models).toMatchObject({ main: GLM.id, provider: "openrouter" });
      expect(models.leftAtLimit).toEqual({ model: "anthropic/claude-opus-5-5", profileId: "anthropic:work" });
    });

    it("goes on past an entry whose only account is at a limit on that model alone", async () => {
      const onModel = {
        "anthropic:work": { modelCooldowns: { [OPUS.id]: { until: Date.now() + HOUR, reason: "weekly-limit" } } },
      };
      const entries = [{ ...OPUS, profileId: "anthropic:work" }, GLM];
      const alone = await startOn(entries, { usageStats: onModel, without: ["anthropic:other"] });
      expect(alone).toMatchObject({ main: GLM.id, leftAtLimit: { profileId: "anthropic:work" } });
      // Another account that can serve it keeps the start on the entry.
      expect(await startOn(entries, { usageStats: onModel })).toMatchObject({ main: OPUS.id });
    });

    it("stops at a later entry whose account can't be used, after one at its limit", async () => {
      const models = await startOn(
        [{ ...OPUS, profileId: "anthropic:work" }, { ...GLM, profileId: "openrouter:work" }, GLM],
        { usageStats: limited("anthropic:work", "anthropic:other"), without: ["openrouter:work"] },
      );
      expect(models.main).toBeUndefined();
      expect(models.stoppedAtEntry).toBe("openrouter/z-ai/glm-5");
    });

    it("keeps a removed account's later entry marked, for a chat that had it, and starts on none after it", async () => {
      removed.ids = ["anthropic:gone"];
      try {
        const models = await startOn([GLM, { ...OPUS, profileId: "anthropic:gone" }]);
        expect(models).toMatchObject({ main: GLM.id });
        expect(models.entryAccounts?.[1]).toEqual({
          model: "anthropic/claude-opus-5-5",
          profileId: "anthropic:gone",
          removed: true,
        });
      } finally {
        removed.ids = [];
      }
    });

    it("stops at a first entry whose account was removed, says so, and starts on no later one", async () => {
      removed.ids = ["anthropic:work"];
      try {
        const models = await startOn([{ ...OPUS, profileId: "anthropic:work" }, GLM], { without: ["anthropic:work"] });
        expect(models.main).toBeUndefined();
        expect(models.stoppedAtEntry).toBe("anthropic/claude-opus-5-5");
        expect(models.stoppedBecause).toBe("was removed");
      } finally {
        removed.ids = [];
      }
    });

    it("says why the account of the entry it stopped at can't be used", async () => {
      const models = await startOn([{ ...OPUS, profileId: "anthropic:work" }], {
        operatorDisabled: { "anthropic:work": { setAt: 1 } },
      });
      expect(models.stoppedBecause).toBe("is switched off");
    });

    it("goes on past entries that name no account, as before", async () => {
      const models = await startOn([OPUS, GLM], { without: ["anthropic:work", "anthropic:other"] });
      expect(models).toMatchObject({ main: GLM.id, provider: "openrouter" });
      expect(models.entryAccounts).toEqual([
        { model: "anthropic/claude-opus-5-5" },
        { model: "openrouter/z-ai/glm-5" },
      ]);
      expect(models.leftAtLimit).toBeUndefined();
    });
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
    expect(models.personNamedAccounts).toEqual(["anthropic:via:cliproxy:a1"]);
  });

  it("holds the session to an account an agent named, without counting it as a person's pick", async () => {
    const model = {
      provider: "anthropic",
      id: "claude-opus-5-5",
      profileId: "anthropic:via:cliproxy:a1",
      notByPerson: true as const,
    };
    const models = await readHarnessEndpointModels({
      harness: "opencode",
      listServed: listed("anthropic/claude-opus-5-5"),
      readCandidates: () => ({
        profile: "opencode",
        pinned: model,
        models: [model],
        providers: ["anthropic"],
      }),
      ready: () => true,
    });
    expect(models.profilePins).toEqual({ anthropic: ["anthropic:via:cliproxy:a1"] });
    expect(models.personNamedAccounts).toBeUndefined();
  });
});
