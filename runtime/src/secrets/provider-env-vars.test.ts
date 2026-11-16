import { describe, expect, it } from "vitest";
import {
  getProviderEnvVars,
  listKnownProviderAuthEnvVarNames,
  listKnownSecretEnvVarNames,
  omitEnvKeysCaseInsensitive,
} from "./provider-env-vars.js";

describe("provider env vars", () => {
  it("keeps the auth scrub list broader than the global secret env list", () => {
    expect(listKnownProviderAuthEnvVarNames()).toEqual(
      expect.arrayContaining([
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "ANTHROPIC_OAUTH_TOKEN",
        "BRAVE_API_KEY",
        "FIRECRAWL_API_KEY",
        "PERPLEXITY_API_KEY",
        "OPENROUTER_API_KEY",
        "TAVILY_API_KEY",
        "ELEVENLABS_API_KEY",
        "XI_API_KEY",
      ]),
    );
    expect(listKnownSecretEnvVarNames()).toEqual(
      expect.arrayContaining([
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "ANTHROPIC_OAUTH_TOKEN",
        "BRAVE_API_KEY",
        "FIRECRAWL_API_KEY",
        "PERPLEXITY_API_KEY",
        "OPENROUTER_API_KEY",
        "TAVILY_API_KEY",
        "ELEVENLABS_API_KEY",
        "XI_API_KEY",
      ]),
    );
    expect(listKnownProviderAuthEnvVarNames()).toEqual(expect.arrayContaining(["MINIMAX_CODE_PLAN_KEY"]));
    expect(listKnownSecretEnvVarNames()).not.toContain("PLAYER_ONE_API_KEY");
  });

  it("omits env keys case-insensitively", () => {
    const env = omitEnvKeysCaseInsensitive(
      {
        OpenAI_Api_Key: "openai-secret",
        Github_Token: "gh-secret",
        PLAYER_ONE_API_KEY: "keep-me",
      },
      ["OPENAI_API_KEY", "GITHUB_TOKEN"],
    );

    expect(env.OpenAI_Api_Key).toBeUndefined();
    expect(env.Github_Token).toBeUndefined();
    expect(env.PLAYER_ONE_API_KEY).toBe("keep-me");
  });

  it("ignores prototype-chain keys when resolving provider env vars", () => {
    expect(getProviderEnvVars("__proto__")).toEqual([]);
    expect(getProviderEnvVars("constructor")).toEqual([]);
    expect(getProviderEnvVars("openai")).toEqual(["OPENAI_API_KEY"]);
  });

  it("includes active list and numbered rotation variables in scrub lists", () => {
    const env = {
      OPENAI_API_KEYS: "one,two",
      OPENAI_API_KEY_3: "three",
      UNRELATED_API_KEY_3: "keep",
    };

    expect(listKnownProviderAuthEnvVarNames(env)).toEqual(
      expect.arrayContaining(["OPENAI_API_KEYS", "OPENAI_API_KEY_3"]),
    );
    expect(listKnownProviderAuthEnvVarNames(env)).not.toContain("UNRELATED_API_KEY_3");
    expect(listKnownSecretEnvVarNames(env)).toEqual(expect.arrayContaining(["OPENAI_API_KEYS", "OPENAI_API_KEY_3"]));
  });

  it("keeps the search providers' old environment keys on the scrub lists, and never as a provider's key", () => {
    // A search runs on its provider's connection (one-provider-connection, phase 4),
    // but a host may still carry the old key: a child process must not inherit it.
    for (const name of ["BRAVE_API_KEY", "EXA_API_KEY", "TAVILY_API_KEY", "FIRECRAWL_API_KEY"]) {
      expect(listKnownSecretEnvVarNames()).toContain(name);
      expect(listKnownProviderAuthEnvVarNames()).toContain(name);
    }
    for (const provider of ["brave", "exa", "tavily", "firecrawl"]) {
      expect(getProviderEnvVars(provider)).toEqual([]);
    }
  });

  it("keeps the transcription providers' environment keys on the scrub lists, and never as a provider's key", () => {
    // Deepgram and Groq transcribe on their provider's connection (one-provider-connection,
    // phase 5); GROQ_API_KEY is the platform's key for Player One Provider. A host may
    // carry either, and a child process must not inherit it.
    for (const name of ["DEEPGRAM_API_KEY", "GROQ_API_KEY"]) {
      expect(listKnownSecretEnvVarNames()).toContain(name);
      expect(listKnownProviderAuthEnvVarNames()).toContain(name);
    }
    for (const provider of ["deepgram", "groq"]) {
      expect(getProviderEnvVars(provider)).toEqual([]);
    }
    // Their rotation names stay scrubbed as they were while the providers were candidates.
    const env = { GROQ_API_KEYS: "a,b", GROQ_API_KEY_2: "c", DEEPGRAM_API_KEY_1: "d", BRAVE_API_KEYS: "e" };
    for (const name of ["GROQ_API_KEYS", "GROQ_API_KEY_2", "DEEPGRAM_API_KEY_1", "BRAVE_API_KEYS"]) {
      expect(listKnownSecretEnvVarNames(env)).toContain(name);
      expect(listKnownProviderAuthEnvVarNames(env)).toContain(name);
    }
    expect(listKnownSecretEnvVarNames()).toEqual(expect.arrayContaining(["PLAYER_ONE_LIVE_GROQ_KEY"]));
  });

  it("keeps ElevenLabs' environment keys on the scrub lists, and never as a provider's key", () => {
    // ElevenLabs speaks, listens and transcribes on its provider's connection
    // (one-provider-connection, phase 6). A host may carry either spelling, and a
    // child process must not inherit it.
    for (const name of ["ELEVENLABS_API_KEY", "XI_API_KEY"]) {
      expect(listKnownSecretEnvVarNames()).toContain(name);
      expect(listKnownProviderAuthEnvVarNames()).toContain(name);
    }
    expect(getProviderEnvVars("elevenlabs")).toEqual([]);
    // Its rotation names stay scrubbed as they were while ElevenLabs was a candidate.
    const env = { ELEVENLABS_API_KEYS: "a,b", ELEVENLABS_API_KEY_2: "c" };
    for (const name of ["ELEVENLABS_API_KEYS", "ELEVENLABS_API_KEY_2"]) {
      expect(listKnownSecretEnvVarNames(env)).toContain(name);
      expect(listKnownProviderAuthEnvVarNames(env)).toContain(name);
    }
    expect(listKnownSecretEnvVarNames()).toEqual(expect.arrayContaining(["PLAYER_ONE_LIVE_ELEVENLABS_KEY"]));
  });
});
