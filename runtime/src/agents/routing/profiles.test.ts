import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";

// Routing profiles are views of the one routing table (lane W, 22 Nov 2026): a harness's built-in profile is its
// `harness:<name>` rule, or Arc's own models for its family while it has none; a custom profile is a routing list. The
// router and the catalogue are doubled; what is pinned is how the table reads as profiles.

const world = vi.hoisted(() => ({
  table: {} as ModelRoutingConfig,
  catalogue: {} as Record<string, string[]>,
  /** The rule the router answers with; none: it passes every rule over. */
  routed: undefined as string | undefined,
}));

vi.mock("./router.js", () => ({
  resolveRoute: () => (world.routed ? { source: "rule", matchedRuleId: world.routed } : { source: "default" }),
}));
vi.mock("./store.js", () => ({ readRoutingTable: () => world.table }));
vi.mock("../harness-model.js", () => ({ harnessCatalogueModels: (harness: string) => world.catalogue[harness] ?? [] }));

const { readRoutingProfile, readRoutingProfiles, sessionRoutingProfileId, harnessOfBuiltInProfile } =
  await import("./profiles.js");
const { isRoutingProfileId } = await import("./profile-id.js");

beforeEach(() => {
  world.table = {};
  world.routed = undefined;
  world.catalogue = { claude: ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5"] };
});

describe("a harness's built-in routing profile", () => {
  it("is Arc's own models for its family while it has no rule, and follows the catalogue", () => {
    expect(readRoutingProfile("claude-code")).toEqual({
      id: "claude-code",
      label: "Claude Code",
      harness: "claude",
      models: ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5"],
      onLimit: "fallover",
      followsCatalogue: true,
    });
  });

  it("is its harness's rule once it has one: the rule's chain and its option at a limit", () => {
    world.table = {
      rules: [
        {
          id: "harness-claude",
          when: [{ provider: "scope", value: "harness:claude" }],
          use: { models: ["openai-codex/gpt-6.2-sol[high]"] },
          onLimit: "wait",
        },
      ],
    };
    expect(readRoutingProfile("claude-code")).toMatchObject({
      models: ["openai-codex/gpt-6.2-sol[high]"],
      onLimit: "wait",
    });
    expect(readRoutingProfile("claude-code")?.followsCatalogue).toBeUndefined();
  });

  it("reads the entries of the named list its rule uses, in order, and still names the list", () => {
    const models = ["anthropic/claude-opus-5-5@anthropic:work", "anthropic/claude-sonnet-5-5@anthropic:other"];
    world.table = {
      lists: { main: { label: "Main", models } },
      rules: [{ id: "r", when: [{ provider: "scope", value: "harness:claude" }], use: { list: "main" } }],
    };
    expect(readRoutingProfile("claude-code")).toMatchObject({ models, ruleUse: { list: "main" } });
  });

  it.each([
    { label: "of its own", use: { models: ["anthropic/claude-opus-5-5@anthropic:work"] } },
    { label: "in the list it uses", use: { list: "main" } },
  ])("stays the first rule with an entry naming an account $label when the router answers with the next", ({ use }) => {
    const when = [{ provider: "scope", value: "harness:claude" }];
    const next = { id: "next", when, use: { models: ["anthropic/claude-opus-5-5"] } };
    world.routed = "next";
    world.table = {
      lists: { main: { models: ["anthropic/claude-opus-5-5@anthropic:work"] } },
      rules: [{ id: "first", when, use }, next],
    };
    expect(readRoutingProfile("claude-code")?.models).toEqual(["anthropic/claude-opus-5-5@anthropic:work"]);
    // One that names none is passed over as the router does, and so is one that is off or speaks for something else.
    world.table = {
      rules: [
        { id: "first", when, use: { models: ["anthropic/claude-sonnet-5-5"] } },
        { id: "off", enabled: false, when, use },
        { id: "other", when: [...when, { provider: "agent", value: "robin" }], use },
        next,
      ],
    };
    expect(readRoutingProfile("claude-code")?.models).toEqual(["anthropic/claude-opus-5-5"]);
  });

  it("is no rule for one agent alone while another speaks for every chat, when the router passes both over", () => {
    const scope = { provider: "scope", value: "harness:claude" };
    const robins = {
      id: "robin",
      when: [scope, { provider: "agent", value: "robin" }],
      use: { models: ["anthropic/claude-opus-5-5@anthropic:other"] },
    };
    const everyones = { id: "all", when: [scope], use: { models: ["anthropic/claude-opus-5-5@anthropic:work"] } };
    world.table = { rules: [robins, everyones] };
    expect(readRoutingProfile("claude-code")?.models).toEqual(everyones.use.models);
  });

  it("names how its rule picks when the rule names no chain, which the router answers", () => {
    world.table = {
      rules: [{ id: "r", when: [{ provider: "scope", value: "harness:claude" }], use: { role: "coding" } }],
    };
    expect(readRoutingProfile("claude-code")).toMatchObject({ models: [], ruleUse: { role: "coding" } });
  });

  it("is the one a harness agent with none of its own reads", () => {
    expect(sessionRoutingProfileId("claude", null)).toBe("claude-code");
    expect(sessionRoutingProfileId("codex", undefined)).toBe("codex");
    expect(sessionRoutingProfileId("claude", "gpt-coding")).toBe("gpt-coding");
    expect(harnessOfBuiltInProfile("kimi-code")).toBe("kimi");
    expect(harnessOfBuiltInProfile("gpt-coding")).toBeUndefined();
  });
});

describe("a custom routing profile", () => {
  it("is a routing list, with its own option at a limit", () => {
    world.table = {
      lists: { "gpt-coding": { label: "GPT for code", models: ["openai-codex/gpt-6.2-sol"], onLimit: "wait" } },
    };
    expect(readRoutingProfile("gpt-coding")).toEqual({
      id: "gpt-coding",
      label: "GPT for code",
      models: ["openai-codex/gpt-6.2-sol"],
      onLimit: "wait",
    });
  });

  it("comes after every built-in one, and a list in a built-in one's name is no profile of its own", () => {
    world.table = {
      lists: { codex: { models: ["anthropic/claude-opus-5-5"] }, mine: { models: ["openrouter/z-ai/glm-5"] } },
    };
    const ids = readRoutingProfiles().map((profile) => profile.id);
    expect(ids.slice(0, 5)).toEqual(["claude-code", "codex", "kimi-code", "opencode", "copilot-cli"]);
    expect(ids.slice(5)).toEqual(["mine"]);
    expect(readRoutingProfile("codex")?.harness).toBe("codex");
  });
});

// The id is spelled in an endpoint address (`/p/<id>`), so it holds nothing a path could read another way.
describe("a routing profile's id", () => {
  it("is a lowercase slug and nothing else", () => {
    for (const good of ["claude-code", "gpt", "a1", "x".repeat(48)]) {
      expect(isRoutingProfileId(good)).toBe(true);
    }
    for (const bad of [
      "",
      "-lead",
      "Codex",
      "..",
      "a/b",
      "a%2fb",
      "a.b",
      "a\\b",
      "a b",
      "ä",
      "x".repeat(49),
      "a\u0000",
    ]) {
      expect(isRoutingProfileId(bad)).toBe(false);
    }
    expect(readRoutingProfile("../codex")).toBeUndefined();
  });
});
