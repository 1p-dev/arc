import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";

// Routing profiles are views of the one routing table (lane W, 22 Nov 2026): a harness's built-in profile is its
// `harness:<name>` rule, or Arc's own models for its family while it has none; a custom profile is a routing list. The
// router and the catalogue are doubled; what is pinned is how the table reads as profiles.

const world = vi.hoisted(() => ({
  table: {} as ModelRoutingConfig,
  catalogue: {} as Record<string, string[]>,
}));

vi.mock("./router.js", () => ({ resolveRoute: () => ({ source: "default" }) }));
vi.mock("./store.js", () => ({ readRoutingTable: () => world.table }));
vi.mock("../harness-model.js", () => ({ harnessCatalogueModels: (harness: string) => world.catalogue[harness] ?? [] }));

const { readRoutingProfile, readRoutingProfiles, sessionRoutingProfileId, harnessOfBuiltInProfile } =
  await import("./profiles.js");
const { isRoutingProfileId } = await import("./profile-id.js");

beforeEach(() => {
  world.table = {};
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
    expect(ids.slice(0, 6)).toEqual(["claude-code", "codex", "kimi-code", "opencode", "gemini-cli", "copilot-cli"]);
    expect(ids.slice(6)).toEqual(["mine"]);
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
