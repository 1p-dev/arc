import { describe, expect, it } from "vitest";
import { chainEntryCandidate, readHarnessSessionCandidates, type SessionProfileReads } from "./session-profile.js";

// The models a harness session may start on (lane W): its pin alone, else its routing profile's chain, else what its
// harness's rule resolves to; the route decision and the served models read these same candidates.

function reads(profiles: Record<string, string[]>, rule?: string, pool: string[] = []): SessionProfileReads {
  return {
    profileModels: (id) => profiles[id],
    ruleModel: () => rule,
    poolProviders: () => pool,
  };
}

describe("a harness session's candidate models", () => {
  it("are its agent's profile's chain, accounts off and entry levels kept, in order, with their providers", () => {
    const out = readHarnessSessionCandidates(
      { harness: "claude", profile: "gpt-coding" },
      reads({
        "gpt-coding": [
          "openai-codex/gpt-6.2-sol[high]",
          "openrouter/z-ai/glm-5@work[low]",
          "anthropic/claude-opus-5-5[default]",
        ],
      }),
    );
    expect(out).toEqual({
      profile: "gpt-coding",
      models: [
        { provider: "openai-codex", id: "gpt-6.2-sol", thinking: "high" },
        { provider: "openrouter", id: "z-ai/glm-5", thinking: "low" },
        { provider: "anthropic", id: "claude-opus-5-5" },
      ],
      providers: ["openai-codex", "openrouter", "anthropic"],
    });
  });

  it("are its harness's built-in profile's when its agent names none", () => {
    const out = readHarnessSessionCandidates({ harness: "codex" }, reads({ codex: ["openai-codex/gpt-6.2-sol"] }));
    expect(out).toMatchObject({ profile: "codex", providers: ["openai-codex"] });
  });

  it("are the pin alone when the session has one, its provider first and its profile's after for what it is served", () => {
    const out = readHarnessSessionCandidates(
      { harness: "claude", profile: "gpt-coding", pinned: "anthropic/claude-sonnet-5-5" },
      reads({ "gpt-coding": ["openai-codex/gpt-6.2-sol"] }),
    );
    expect(out).toMatchObject({
      pinned: { provider: "anthropic", id: "claude-sonnet-5-5" },
      models: [{ provider: "anthropic", id: "claude-sonnet-5-5" }],
      providers: ["anthropic", "openai-codex"],
    });
  });

  it("are what the harness's rule resolves to when its profile names no chain, else none with its pool's providers", () => {
    expect(readHarnessSessionCandidates({ harness: "claude" }, reads({}, "anthropic/claude-opus-5-5")).models).toEqual([
      { provider: "anthropic", id: "claude-opus-5-5" },
    ]);
    expect(readHarnessSessionCandidates({ harness: "opencode" }, reads({}, undefined, []))).toEqual({
      profile: "opencode",
      builtIn: true,
      models: [],
      providers: [],
    });
    expect(
      readHarnessSessionCandidates({ harness: "claude", profile: "ghost" }, reads({}, undefined, ["anthropic"]))
        .providers,
    ).toEqual(["anthropic"]);
  });

  // Lane W's live check: a harness's own built-in profile, and only it, falls past its models to one the endpoint
  // serves (`served-models.ts`); naming the built-in one by its id is the same profile.
  it("mark the harness's own built-in profile, by name or by none, and no profile someone named", () => {
    expect(readHarnessSessionCandidates({ harness: "claude" }, reads({}, "anthropic/claude-opus-5-5")).builtIn).toBe(
      true,
    );
    expect(
      readHarnessSessionCandidates(
        { harness: "claude", profile: "claude-code" },
        reads({}, "anthropic/claude-opus-5-5"),
      ).builtIn,
    ).toBe(true);
    expect(
      readHarnessSessionCandidates(
        { harness: "claude", profile: "gpt-coding" },
        reads({ "gpt-coding": ["openai/gpt-6"] }),
      ).builtIn,
    ).toBeUndefined();
  });

  it("read a chain entry with no provider as no candidate", () => {
    expect(chainEntryCandidate("gpt-6")).toBeUndefined();
    expect(chainEntryCandidate("openai/")).toBeUndefined();
    expect(chainEntryCandidate("/gpt-6")).toBeUndefined();
  });
});
