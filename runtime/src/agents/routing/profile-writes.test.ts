import { describe, expect, it, vi } from "vitest";
import type { ModelRoutingConfig, RoutingRule } from "../../config/types.model-routing.js";

// The one writer of routing profiles (lane W): a built-in profile is written into its harness's rule, kept whole (one
// writer once dropped a rule's option at a limit by rebuilding it), a custom one into its list, and one in use is not
// removed. The router is doubled, so its harness's rule is found in the table given.

vi.mock("./router.js", () => ({ resolveRoute: () => ({ source: "default" }) }));
vi.mock("./store.js", () => ({ readRoutingTable: () => ({}) }));
vi.mock("../harness-model.js", () => ({ harnessCatalogueModels: () => [] }));

const { routingProfileUses, withRoutingProfile, withoutRoutingProfile } = await import("./profile-writes.js");

const claudeRule: RoutingRule = {
  id: "harness-claude",
  enabled: true,
  role: "coding",
  when: [{ provider: "scope", value: "harness:claude" }],
  use: { models: ["anthropic/claude-opus-5-5"] },
  onLimit: "wait",
};

function written(result: ReturnType<typeof withRoutingProfile>): ModelRoutingConfig {
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.table;
}

describe("writing a built-in routing profile", () => {
  it("changes its harness's rule's chain and keeps everything else on the rule, its option at a limit included", () => {
    const table = written(
      withRoutingProfile({ rules: [claudeRule] }, { id: "claude-code", models: ["openai-codex/gpt-6.2-sol"] }),
    );
    expect(table.rules).toEqual([{ ...claudeRule, use: { models: ["openai-codex/gpt-6.2-sol"] } }]);
  });

  it("makes the harness's rule when it has none, under an id no rule has", () => {
    const taken: RoutingRule = {
      id: "harness-codex",
      enabled: false,
      when: [{ provider: "agent", value: "x" }],
      use: { models: [] },
    };
    const table = written(
      withRoutingProfile({ rules: [taken] }, { id: "codex", models: ["anthropic/claude-opus-5-5"], onLimit: "wait" }),
    );
    expect(table.rules?.[1]).toEqual({
      id: "harness-codex-2",
      enabled: true,
      when: [{ provider: "scope", value: "harness:codex" }],
      use: { models: ["anthropic/claude-opus-5-5"] },
      onLimit: "wait",
    });
  });

  it("is refused a name of its own, and a rule that picks its models another way is left alone", () => {
    expect(
      withRoutingProfile({}, { id: "claude-code", label: "Mine", models: ["anthropic/claude-opus-5-5"] }),
    ).toMatchObject({
      ok: false,
      error: "invalid_profile",
    });
    const byRole: RoutingRule = { ...claudeRule, use: { role: "coding" } };
    expect(
      withRoutingProfile({ rules: [byRole] }, { id: "claude-code", models: ["anthropic/claude-opus-5-5"] }),
    ).toMatchObject({
      ok: false,
      error: "profile_picks_otherwise",
    });
  });

  it("is reset by removing its harness's rule, so the harness is back on Arc's own models", () => {
    const result = withoutRoutingProfile({ rules: [claudeRule] }, "claude-code", []);
    expect(result).toEqual({ ok: true, table: { rules: [] } });
  });
});

describe("writing a custom routing profile", () => {
  it("is a list with its name and option at a limit, which a later write without them keeps", () => {
    const first = written(
      withRoutingProfile(
        {},
        { id: "gpt-coding", label: "GPT for code", models: ["openai-codex/gpt-6.2-sol"], onLimit: "wait" },
      ),
    );
    const second = written(
      withRoutingProfile(first, { id: "gpt-coding", models: ["openrouter/z-ai/glm-5", "openai-codex/gpt-6.2-sol"] }),
    );
    expect(second.lists?.["gpt-coding"]).toEqual({
      label: "GPT for code",
      models: ["openrouter/z-ai/glm-5", "openai-codex/gpt-6.2-sol"],
      onLimit: "wait",
    });
  });

  it("is refused for an id an address could read another way, no models, or models that name no provider", () => {
    for (const id of ["../codex", "GPT", "a/b", "a%2fb", "a.b", "", "x".repeat(49)]) {
      expect(withRoutingProfile({}, { id, models: ["openai/gpt-6"] })).toMatchObject({
        ok: false,
        error: "invalid_profile",
      });
    }
    expect(withRoutingProfile({}, { id: "x", models: [] })).toMatchObject({ ok: false });
    expect(withRoutingProfile({}, { id: "x", models: ["gpt-6"] })).toMatchObject({ ok: false });
    expect(
      withRoutingProfile({}, { id: "x", models: Array.from({ length: 33 }, (_, n) => `openai/m${n}`) }),
    ).toMatchObject({
      ok: false,
    });
  });

  it("is not removed while a harness agent, an agent's route, a rule or the default uses it, and says who", () => {
    const table: ModelRoutingConfig = {
      lists: { mine: { models: ["openai/gpt-6"] } },
      rules: [
        { id: "agent-scout", when: [{ provider: "agent", value: "scout" }], use: { list: "mine" } },
        { id: "voice", when: [{ provider: "surface", value: "voice" }], use: { list: "mine" } },
      ],
      default: { list: "mine" },
    };
    const rows = [
      { agentId: "robin", harness: "claude", routingProfile: "mine" },
      { agentId: "kim", harness: "kimi", routingProfile: null },
    ];
    expect(routingProfileUses(table, "mine", rows)).toEqual({
      harnessAgents: ["robin"],
      agents: ["scout"],
      rules: ["voice"],
      default: true,
    });
    const refused = withoutRoutingProfile(table, "mine", rows);
    expect(refused).toMatchObject({ ok: false, error: "profile_in_use" });
    expect(!refused.ok && refused.message).toContain("robin");
    // A harness agent with no profile of its own uses its harness's built-in one.
    expect(routingProfileUses(table, "kimi-code", rows).harnessAgents).toEqual(["kim"]);
  });

  it("is removed when no one uses it, and an unknown one is refused", () => {
    expect(withoutRoutingProfile({ lists: { mine: { models: ["openai/gpt-6"] } } }, "mine", [])).toEqual({
      ok: true,
      table: { lists: {} },
    });
    expect(withoutRoutingProfile({}, "ghost", [])).toMatchObject({ ok: false, error: "unknown_profile" });
  });
});

describe("a routing profile's option at a limit alone", () => {
  it("is kept on its harness's rule whatever that rule picks, and waits for the rule's models when there is none", () => {
    const byRole: RoutingRule = { ...claudeRule, use: { role: "coding" }, onLimit: "fallover" };
    expect(written(withRoutingProfile({ rules: [byRole] }, { id: "claude-code", onLimit: "wait" })).rules).toEqual([
      { ...byRole, onLimit: "wait" },
    ]);
    expect(withRoutingProfile({}, { id: "claude-code", onLimit: "wait" })).toMatchObject({ ok: false });
  });

  it("is kept on a custom profile's list with its models, and a new one needs its models", () => {
    const table: ModelRoutingConfig = { lists: { mine: { label: "Mine", models: ["openai/gpt-6"] } } };
    expect(written(withRoutingProfile(table, { id: "mine", onLimit: "wait" })).lists?.mine).toEqual({
      label: "Mine",
      models: ["openai/gpt-6"],
      onLimit: "wait",
    });
    expect(withRoutingProfile({}, { id: "new-one", onLimit: "wait" })).toMatchObject({ ok: false });
  });

  it("adds a new rule under a free id when the harness's usual one is switched off, and leaves that one as it is", () => {
    const off: RoutingRule = { ...claudeRule, enabled: false };
    const table = written(
      withRoutingProfile({ rules: [off] }, { id: "claude-code", models: ["anthropic/claude-opus-5-5"] }),
    );
    expect(table.rules?.[0]).toEqual(off);
    expect(table.rules?.[1]).toMatchObject({ id: "harness-claude-2", enabled: true });
  });

  it("canonicalizes harness preferences, keeps repeated models on two harnesses, and refuses bad harnesses", () => {
    const table = written(
      withRoutingProfile(
        {},
        {
          id: "dual-harness",
          models: [
            "anthropic/claude-opus-5-5[HARNESS=CLAUDE, high]",
            "anthropic/claude-opus-5-5[high,harness=claude]",
            "anthropic/claude-opus-5-5[high,harness=arc]",
          ],
        },
      ),
    );
    expect(table.lists?.["dual-harness"]?.models).toEqual([
      "anthropic/claude-opus-5-5[high,harness=claude]",
      "anthropic/claude-opus-5-5[high,harness=arc]",
    ]);

    const bad = withRoutingProfile({}, { id: "dual-harness", models: ["anthropic/claude-opus-5-5[harness=bogus]"] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error).toBe("invalid_profile");
      expect(bad.message).toContain("bogus");
    }
  });
});
