import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { setModelSwitch } from "../agents/routing/store.js";
import { bundledCatalogue } from "../catalog/catalogue-holder.js";
import type { PlayerOneConfig } from "../config/config.js";
import { withEnvAsync } from "../test-utils/env.js";
import { buildProviderRegistry, runCapability as runCapabilityRaw } from "./runner.js";
import { withAudioFixture, withPlacedRows } from "./runner.test-utils.js";

const runCapability = withPlacedRows(runCapabilityRaw);

// The provider access seam, as each case connects it: a transcription call takes
// its key from the provider's connection only (one-provider-connection, phase 5).
const access = vi.hoisted(() => ({
  state: new Map<string, "ok" | "not-connected">(),
  fallback: "not-connected" as const,
  calls: [] as Array<{ provider: string }>,
}));
vi.mock("../agents/providers/provider-access.js", async (importOriginal) =>
  (await import("../test-utils/provider-access-fake.js")).fakeProviderAccessModule(await importOriginal(), access),
);

beforeEach(() => {
  access.state.clear();
  access.calls.length = 0;
  access.state.set("openai", "ok");
});

// The models come from the real catalogue by purpose: each provider's
// transcription default, and the ids OpenAI's transcription block supersedes.
const transcriptionDefault = (provider: string) =>
  realCatalogue.kindDefault("transcription", provider, "transcription").id;
const supersededOpenAiTranscriptionModels = () =>
  Object.entries(
    bundledCatalogue().providers.find((entry) => entry.id === "openai")?.kinds?.transcription?.superseded ?? {},
  );

function createOpenAiAudioProvider(
  transcribeAudio: (req: { model?: string }) => Promise<{ text: string; model: string }>,
) {
  return buildProviderRegistry({
    openai: {
      id: "openai",
      capabilities: ["audio"],
      transcribeAudio,
    },
  });
}

function createOpenAiAudioCfg(extra?: Partial<PlayerOneConfig>): PlayerOneConfig {
  return { ...extra } as unknown as PlayerOneConfig;
}

async function runAutoAudioCase(params: {
  transcribeAudio: (req: { model?: string }) => Promise<{ text: string; model: string }>;
  cfgExtra?: Partial<PlayerOneConfig>;
}) {
  let runResult: Awaited<ReturnType<typeof runCapability>> | undefined;
  await withAudioFixture("player-one-auto-audio", async ({ ctx, media, cache }) => {
    const providerRegistry = createOpenAiAudioProvider(params.transcribeAudio);
    const cfg = createOpenAiAudioCfg(params.cfgExtra);
    runResult = await runCapability({
      capability: "audio",
      cfg,
      ctx,
      attachments: cache,
      media,
      providerRegistry,
    });
  });
  if (!runResult) {
    throw new Error("Expected auto audio case result");
  }
  return runResult;
}

describe("runCapability auto audio entries", () => {
  it("auto-enables audio transcription on a connected provider", async () => {
    let seenModel: string | undefined;
    const result = await runAutoAudioCase({
      transcribeAudio: async (req) => {
        seenModel = req.model;
        return { text: "ok", model: req.model ?? "unknown" };
      },
    });
    expect(result.outputs[0]?.text).toBe("ok");
    expect(seenModel).toBe(transcriptionDefault("openai"));
    expect(result.decision.outcome).toBe("success");
  });

  it("skips auto audio when disabled", async () => {
    const result = await runAutoAudioCase({
      transcribeAudio: async () => ({
        text: "ok",
        model: transcriptionDefault("openai"),
      }),
      cfgExtra: {
        tools: {
          media: {
            audio: {
              enabled: false,
            },
          },
        },
      },
    });
    expect(result.outputs).toHaveLength(0);
    expect(result.decision.outcome).toBe("disabled");
  });

  it("prefers explicitly configured audio model entries", async () => {
    // A model the catalogue does not know goes as written, so the entry is
    // seen to win over the catalogue's default.
    const configured = "a-transcription-model-the-catalogue-does-not-know";
    let seenModel: string | undefined;
    const result = await runAutoAudioCase({
      transcribeAudio: async (req) => {
        seenModel = req.model;
        return { text: "ok", model: req.model ?? "unknown" };
      },
      cfgExtra: {
        tools: {
          media: {
            audio: {
              models: [{ provider: "openai", model: configured }],
            },
          },
        },
      },
    });

    expect(result.outputs[0]?.text).toBe("ok");
    expect(seenModel).toBe(configured);
  });

  // The review of Turn off, 2026-11-15: an entry with settings of its own runs first and on purpose, and is skipped,
  // saying so, when the model it is sent as is turned off for transcription, a superseded id included.
  it("skips a configured entry whose model, as it is sent, is turned off for transcription", async () => {
    const [[dropped, successor]] = supersededOpenAiTranscriptionModels();
    const cfg = createOpenAiAudioCfg({
      tools: { media: { audio: { models: [{ provider: "openai", model: dropped, language: "en" }] } } },
    } as Partial<PlayerOneConfig>);
    // An entry with settings of its own is no pick, so nothing is placed from it: the lists are as the case left them.
    setModelSwitch("transcription", `openai/${successor}`, "off");
    const seen: Array<string | undefined> = [];
    let result: Awaited<ReturnType<typeof runCapability>> | undefined;
    await withAudioFixture("player-one-audio-turned-off", async ({ ctx, media, cache }) => {
      result = await runCapabilityRaw({
        capability: "audio",
        cfg,
        ctx,
        attachments: cache,
        media,
        providerRegistry: createOpenAiAudioProvider(async (req) => {
          seen.push(req.model);
          return { text: "ok", model: req.model ?? "unknown" };
        }),
      });
    });
    expect(seen).not.toContain(successor);
    const [skipped] = result?.decision.attachments[0]?.attempts ?? [];
    expect(skipped).toMatchObject({ provider: "openai", model: dropped, outcome: "skipped" });
    expect(skipped?.reason).toContain(`openai/${successor} is turned off for transcription`);
  });

  it("sends a configured model OpenAI has deprecated, or a dated snapshot of it, as the catalogue's successor", async () => {
    // A saved choice of a model the catalogue has superseded never reaches
    // OpenAI under its old id, which stops working on the shutdown date (#819).
    expect(supersededOpenAiTranscriptionModels().length).toBeGreaterThan(0);
    for (const [dropped, successor] of supersededOpenAiTranscriptionModels()) {
      for (const configured of [dropped, `${dropped}-2025-03-20`]) {
        let seenModel: string | undefined;
        await runAutoAudioCase({
          transcribeAudio: async (req) => {
            seenModel = req.model;
            return { text: "ok", model: req.model ?? "unknown" };
          },
          cfgExtra: {
            tools: {
              media: {
                audio: {
                  models: [{ provider: "openai", model: configured }],
                },
              },
            },
          },
        });
        expect(seenModel, configured).toBe(successor);
      }
    }
  });

  it("uses mistral when only mistral is connected, and never an environment or inline key", async () => {
    access.state.clear();
    access.state.set("mistral", "ok");
    const isolatedAgentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-audio-agent-"));
    let runResult: Awaited<ReturnType<typeof runCapability>> | undefined;
    try {
      await withEnvAsync(
        {
          // A key in the environment for another provider is never used (phase 5).
          OPENAI_API_KEY: "openai-env-key", // secret-scan-ok: inert fixture
          GROQ_API_KEY: undefined,
          DEEPGRAM_API_KEY: "deepgram-env-key", // secret-scan-ok: inert fixture
          GEMINI_API_KEY: undefined,
          GOOGLE_API_KEY: undefined,
          MISTRAL_API_KEY: undefined,
          PLAYER_ONE_AGENT_DIR: isolatedAgentDir,
          PI_CODING_AGENT_DIR: isolatedAgentDir,
        },
        async () => {
          await withAudioFixture("player-one-auto-audio-mistral", async ({ ctx, media, cache }) => {
            const providerRegistry = buildProviderRegistry({
              openai: {
                id: "openai",
                capabilities: ["audio"],
                transcribeAudio: async () => ({
                  text: "openai",
                  model: transcriptionDefault("openai"),
                }),
              },
              mistral: {
                id: "mistral",
                capabilities: ["audio"],
                transcribeAudio: async (req) => ({
                  text: "mistral",
                  model: req.model ?? "unknown",
                }),
              },
            });
            const cfg = {
              models: {
                providers: {
                  // An inline key is never used either: openai is not connected.
                  openai: { baseUrl: "https://api.openai.com/v1", apiKey: "openai-inline-key", models: [] }, // secret-scan-ok: inert fixture
                },
              },
              tools: {
                media: {
                  audio: {
                    enabled: true,
                  },
                },
              },
            } as unknown as PlayerOneConfig;

            runResult = await runCapability({
              capability: "audio",
              cfg,
              ctx,
              attachments: cache,
              media,
              providerRegistry,
            });
          });
        },
      );
    } finally {
      await fs.rm(isolatedAgentDir, { recursive: true, force: true });
    }
    if (!runResult) {
      throw new Error("Expected auto audio mistral result");
    }
    expect(runResult.decision.outcome).toBe("success");
    expect(runResult.outputs[0]?.provider).toBe("mistral");
    expect(runResult.outputs[0]?.model).toBe(transcriptionDefault("mistral"));
    expect(runResult.outputs[0]?.text).toBe("mistral");
    expect(access.calls.map((call) => call.provider)).toEqual(["mistral"]);
  });
});
