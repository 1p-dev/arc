import { describe, expect, it } from "vitest";
import { discoverProviderEnvironmentCandidates, migrationCandidateReport } from "./provider-env.js";

describe("provider environment migration discovery", () => {
  it("discovers declared and custom legacy credentials without exposing values", () => {
    const firstSecret = "process-openai-secret"; // secret-scan-ok
    const secondSecret = "config-openai-secret"; // secret-scan-ok
    const discovered = discoverProviderEnvironmentCandidates({
      env: {
        OPENAI_API_KEY: firstSecret, // secret-scan-ok
        OPENROUTER_API_KEY: "shared-router-secret", // secret-scan-ok
        UNKNOWN_SERVICE_TOKEN: "unknown-secret", // secret-scan-ok
        GROQ_API_KEY: "managed-infrastructure-secret", // secret-scan-ok
        GOOGLE_API_KEY: "platform-embedding-secret", // secret-scan-ok
        PLAYER_ONE_GATEWAY_TOKEN: "must-never-be-imported", // secret-scan-ok
        PLAYER_ONE_VAULT_KEY: "must-never-be-imported", // secret-scan-ok
      },
      config: {
        env: { vars: { OPENAI_API_KEY: secondSecret } }, // secret-scan-ok
      },
    });

    expect(discovered.candidates).toHaveLength(4);
    expect(discovered.candidates.filter((candidate) => candidate.sourceName === "OPENAI_API_KEY")).toEqual([
      expect.objectContaining({ conflictGroupId: expect.stringMatching(/^provider-conflict:/) }),
      expect.objectContaining({ conflictGroupId: expect.stringMatching(/^provider-conflict:/) }),
    ]);
    // An OpenRouter key is OpenRouter's alone: Perplexity's search can run on it, but a candidate that named
    // Perplexity would be stored as a Perplexity profile and sent to api.perplexity.ai as its key.
    expect(discovered.candidates.find((candidate) => candidate.sourceName === "OPENROUTER_API_KEY")?.providers).toEqual(
      ["openrouter"],
    );
    expect(discovered.candidates).toContainEqual(
      expect.objectContaining({
        sourceName: "UNKNOWN_SERVICE_TOKEN",
        kind: "api-key",
        consumers: [],
      }),
    );
    expect(discovered.unknown).toEqual([]);

    const serialized = JSON.stringify({
      candidates: discovered.candidates,
      reports: discovered.candidates.map(migrationCandidateReport),
      unknown: discovered.unknown,
    });
    expect(serialized).not.toContain(firstSecret);
    expect(serialized).not.toContain(secondSecret);
    expect(serialized).not.toContain("shared-router-secret");
    expect(serialized).not.toContain("unknown-secret");
    expect(serialized).not.toContain("managed-infrastructure-secret");
    expect(serialized).not.toContain("GROQ_API_KEY");
    expect(serialized).not.toContain("platform-embedding-secret");
    expect(serialized).not.toContain("GOOGLE_API_KEY");
    expect(serialized).not.toContain("must-never-be-imported");
    expect(serialized).not.toContain("PLAYER_ONE_VAULT_KEY");
    expect(serialized).not.toContain("PLAYER_ONE_GATEWAY_TOKEN");
  });

  it("marks identical values as duplicates without merging candidates", () => {
    const discovered = discoverProviderEnvironmentCandidates({
      env: {
        HUGGINGFACE_HUB_TOKEN: "same-huggingface-value", // secret-scan-ok
        HF_TOKEN: "same-huggingface-value", // secret-scan-ok
      },
    });
    expect(discovered.candidates).toHaveLength(2);
    expect(discovered.candidates[1]?.duplicateSourceId).toBe(discovered.candidates[0]?.sourceId);
  });

  it("binds ElevenLabs' environment keys to no provider: voice runs on the provider's connection", () => {
    // One provider connection, phase 6: ElevenLabs is connected on its card, and
    // ELEVENLABS_API_KEY or XI_API_KEY is no provider's key. A host's copy is kept
    // as a legacy Vault item the operator can paste into the card, never a profile.
    const discovered = discoverProviderEnvironmentCandidates({
      env: {
        ELEVENLABS_API_KEY: "primary-elevenlabs-value", // secret-scan-ok
        XI_API_KEY: "legacy-elevenlabs-value", // secret-scan-ok
      },
    });

    expect(discovered.candidates.flatMap((candidate) => candidate.providers)).not.toContain("elevenlabs");
    expect(discovered.candidates.flatMap((candidate) => candidate.authProfileProviders)).toEqual([]);
  });

  it("keeps configured provider routing and mirrors other custom credential names", () => {
    const env = {
      PRIVATE_IMAGE_API_KEY: "configured-custom-value", // secret-scan-ok
      DORMANT_IMAGE_API_KEY: "unconfigured-custom-value", // secret-scan-ok
    };
    const discovered = discoverProviderEnvironmentCandidates({
      env,
      config: {
        models: {
          providers: {
            "private-image": {
              baseUrl: "https://images.example.test/v1",
              models: [],
            },
          },
        },
      },
    });

    expect(discovered.candidates).toEqual([
      expect.objectContaining({
        sourceName: "DORMANT_IMAGE_API_KEY",
        providers: ["legacy-env:dormant_image_api_key"],
      }),
      expect.objectContaining({
        sourceName: "PRIVATE_IMAGE_API_KEY",
        providers: ["private-image"],
      }),
    ]);
    expect(discovered.unknown).toEqual([]);
  });

  it("mirrors keyring passwords under their exact legacy environment alias", () => {
    const discovered = discoverProviderEnvironmentCandidates({
      env: { GOG_KEYRING_PASSWORD: "legacy-keyring-password" }, // secret-scan-ok
    });

    expect(discovered.candidates).toEqual([
      expect.objectContaining({
        sourceId: "process-env:GOG_KEYRING_PASSWORD",
        sourceName: "GOG_KEYRING_PASSWORD",
        kind: "password",
        consumers: [],
      }),
    ]);
    expect(JSON.stringify(discovered)).not.toContain("legacy-keyring-password");
  });

  it("expands active key rotation variables without merging collisions", () => {
    const first = "openai-rotation-one";
    const second = "openai-rotation-two";
    const third = "openai-rotation-three";
    const discovered = discoverProviderEnvironmentCandidates({
      env: {
        OPENAI_API_KEYS: `${first}, ${second}`,
        OPENAI_API_KEY_3: third,
      },
    });

    expect(discovered.candidates).toEqual([
      expect.objectContaining({ sourceName: "OPENAI_API_KEYS[1]", providers: ["openai"] }),
      expect.objectContaining({ sourceName: "OPENAI_API_KEYS[2]", providers: ["openai"] }),
      expect.objectContaining({ sourceName: "OPENAI_API_KEY_3", providers: ["openai"] }),
    ]);
    expect(discovered.candidates.every((candidate) => candidate.conflictGroupId)).toBe(true);
    expect(JSON.stringify(discovered)).not.toContain(first);
    expect(JSON.stringify(discovered)).not.toContain(second);
    expect(JSON.stringify(discovered)).not.toContain(third);
  });

  // Re-review of lane O, B: GH_TOKEN and GITHUB_TOKEN are git tokens and COPILOT_GITHUB_TOKEN is a GitHub token too, so
  // none is labelled GitHub Copilot by an import: each imports with no provider, and only a key entered for GitHub
  // Copilot on Accounts becomes its account.
  it("names no GitHub Copilot for a GitHub token in the environment or the config", () => {
    const discovered = discoverProviderEnvironmentCandidates({
      env: {
        GH_TOKEN: "fixture-gh", // secret-scan-ok
        GITHUB_TOKEN: "fixture-github", // secret-scan-ok
        COPILOT_GITHUB_TOKEN: "fixture-copilot", // secret-scan-ok
      },
      config: { env: { vars: { GITHUB_TOKEN: "fixture-config-github" } } }, // secret-scan-ok
    });
    const github = discovered.candidates.filter((candidate) => /GH_TOKEN|GITHUB_TOKEN/u.test(candidate.sourceName));
    expect(github.length).toBeGreaterThan(0);
    for (const candidate of github) {
      expect(candidate.providers, candidate.sourceName).not.toContain("github-copilot");
      expect(candidate.consumers, candidate.sourceName).not.toContain("provider:github-copilot");
    }
  });
});
