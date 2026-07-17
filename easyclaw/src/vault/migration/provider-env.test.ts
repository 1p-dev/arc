import { describe, expect, it } from "vitest";
import { discoverProviderEnvironmentCandidates, migrationCandidateReport } from "./provider-env.js";

describe("provider environment migration discovery", () => {
  it("discovers declared credentials, conflicts and unknown secret-like names without values", () => {
    const firstSecret = "process-openai-secret"; // secret-scan-ok
    const secondSecret = "config-openai-secret"; // secret-scan-ok
    const discovered = discoverProviderEnvironmentCandidates({
      env: {
        OPENAI_API_KEY: firstSecret, // secret-scan-ok
        OPENROUTER_API_KEY: "shared-router-secret", // secret-scan-ok
        UNKNOWN_SERVICE_TOKEN: "unknown-secret", // secret-scan-ok
        OPENCLAW_VAULT_KEY: "must-never-be-imported",
      },
      config: {
        env: { vars: { OPENAI_API_KEY: secondSecret } }, // secret-scan-ok
      },
    });

    expect(discovered.candidates).toHaveLength(3);
    expect(
      discovered.candidates.filter((candidate) => candidate.sourceName === "OPENAI_API_KEY"),
    ).toEqual([
      expect.objectContaining({ conflictGroupId: expect.stringMatching(/^provider-conflict:/) }),
      expect.objectContaining({ conflictGroupId: expect.stringMatching(/^provider-conflict:/) }),
    ]);
    expect(
      discovered.candidates.find((candidate) => candidate.sourceName === "OPENROUTER_API_KEY")
        ?.providers,
    ).toEqual(expect.arrayContaining(["openrouter", "perplexity"]));
    expect(discovered.unknown).toEqual([
      expect.objectContaining({ sourceName: "UNKNOWN_SERVICE_TOKEN" }),
    ]);

    const serialized = JSON.stringify({
      candidates: discovered.candidates,
      reports: discovered.candidates.map(migrationCandidateReport),
      unknown: discovered.unknown,
    });
    expect(serialized).not.toContain(firstSecret);
    expect(serialized).not.toContain(secondSecret);
    expect(serialized).not.toContain("shared-router-secret");
    expect(serialized).not.toContain("unknown-secret");
    expect(serialized).not.toContain("must-never-be-imported");
    expect(serialized).not.toContain("OPENCLAW_VAULT_KEY");
  });

  it("marks identical values as duplicates without merging candidates", () => {
    const discovered = discoverProviderEnvironmentCandidates({
      env: {
        GEMINI_API_KEY: "same-google-value", // secret-scan-ok
        GOOGLE_API_KEY: "same-google-value", // secret-scan-ok
      },
    });
    expect(discovered.candidates).toHaveLength(2);
    expect(discovered.candidates[1]?.duplicateSourceId).toBe(discovered.candidates[0]?.sourceId);
  });

  it("discovers the active ElevenLabs TTS aliases", () => {
    const discovered = discoverProviderEnvironmentCandidates({
      env: {
        ELEVENLABS_API_KEY: "primary-elevenlabs-value", // secret-scan-ok
        XI_API_KEY: "legacy-elevenlabs-value", // secret-scan-ok
      },
    });

    expect(discovered.candidates).toEqual([
      expect.objectContaining({ sourceName: "ELEVENLABS_API_KEY", providers: ["elevenlabs"] }),
      expect.objectContaining({ sourceName: "XI_API_KEY", providers: ["elevenlabs"] }),
    ]);
    expect(discovered.candidates.every((candidate) => candidate.conflictGroupId)).toBe(true);
  });

  it("derives an environment alias only for configured custom providers", () => {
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
        sourceName: "PRIVATE_IMAGE_API_KEY",
        providers: ["private-image"],
      }),
    ]);
    expect(discovered.unknown).toEqual([
      expect.objectContaining({ sourceName: "DORMANT_IMAGE_API_KEY" }),
    ]);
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
});
