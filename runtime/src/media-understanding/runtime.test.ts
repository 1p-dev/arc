import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setSystemUsageSink, type SystemUsageReport } from "../agents/usage-sink.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import type { MediaAttachmentCache } from "./attachments.js";
import { runProviderEntry } from "./runner.entries.js";
import { describeImageFile, runMediaUnderstandingFile, transcribeAudioFileWithProvider } from "./runtime.js";
import type { ImageDescriptionCall, MediaUnderstandingProvider } from "./types.js";

// Every provider connected: a transcription or video call takes its key from the
// provider's connection, through the provider access seam (one-provider-connection, phase 5).
const access = vi.hoisted(() => ({
  state: new Map<string, "ok" | "not-connected">(),
  fallback: "ok" as "ok" | "not-connected",
  calls: [] as Array<{ provider: string }>,
}));
vi.mock("../agents/providers/provider-access.js", async (importOriginal) =>
  (await import("../test-utils/provider-access-fake.js")).fakeProviderAccessModule(await importOriginal(), access),
);

describe("media-understanding runtime helpers", () => {
  afterEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it("counts a picture that came with a message in the usage of that message's chat", async () => {
    const reports: SystemUsageReport[] = [];
    setSystemUsageSink((report) => reports.push(report));
    const provider: MediaUnderstandingProvider = {
      id: "vision-plugin",
      capabilities: ["image"],
      describeImage: async (req) => {
        req.onFinishedCall?.({
          model: { provider: "vision-plugin", id: "vision-v1" },
          message: { stopReason: "stop", usage: { input: 1_000, output: 50, cacheRead: 0, cacheWrite: 0 } }, // secret-scan-ok: token count
        } as unknown as ImageDescriptionCall);
        return { text: "image ok", model: "vision-v1" };
      },
    };
    try {
      await runProviderEntry({
        capability: "image",
        entry: { provider: "vision-plugin", model: "vision-v1" },
        cfg: {},
        ctx: { SessionKey: "agent:main:aa:chat" },
        attachmentIndex: 0,
        cache: {
          getBuffer: async () => ({ buffer: Buffer.from("image-bytes"), fileName: "sample.jpg", mime: "image/jpeg" }),
        } as unknown as MediaAttachmentCache,
        agentDir: "/tmp/agent",
        providerRegistry: new Map([["vision-plugin", provider]]),
      });
    } finally {
      setSystemUsageSink(null);
    }

    expect(reports).toMatchObject([
      { purpose: "describing images", model: "vision-v1", inputTokens: 1_000, sessionKey: "agent:main:aa:chat" },
    ]);
  });

  it("describes images through the active media-understanding registry", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-media-runtime-"));
    const imagePath = path.join(tempDir, "sample.jpg");
    await fs.writeFile(imagePath, Buffer.from("image-bytes"));

    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.mediaUnderstandingProviders.push({
      pluginId: "vision-plugin",
      pluginName: "Vision Plugin",
      source: "test",
      provider: {
        id: "vision-plugin",
        capabilities: ["image"],
        describeImage: async () => ({ text: "image ok", model: "vision-v1" }),
      },
    });
    setActivePluginRegistry(pluginRegistry);

    const cfg = {
      tools: {
        media: {
          image: {
            models: [{ provider: "vision-plugin", model: "vision-v1", timeoutSeconds: 30 }],
          },
        },
      },
    } as PlayerOneConfig;

    const result = await describeImageFile({
      filePath: imagePath,
      mime: "image/jpeg",
      cfg,
      agentDir: "/tmp/agent",
    });

    expect(result).toEqual({
      text: "image ok",
      provider: "vision-plugin",
      model: "vision-v1",
      output: {
        kind: "image.description",
        attachmentIndex: 0,
        text: "image ok",
        provider: "vision-plugin",
        model: "vision-v1",
      },
    });
  });

  it("returns undefined when no media output is produced", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-media-runtime-"));
    const imagePath = path.join(tempDir, "sample.jpg");
    await fs.writeFile(imagePath, Buffer.from("image-bytes"));

    const result = await runMediaUnderstandingFile({
      capability: "image",
      filePath: imagePath,
      mime: "image/jpeg",
      cfg: {
        tools: {
          media: {
            image: {
              enabled: false,
            },
          },
        },
      } as PlayerOneConfig,
      agentDir: "/tmp/agent",
    });

    expect(result).toEqual({
      text: undefined,
      provider: undefined,
      model: undefined,
      output: undefined,
    });
  });

  it("transcribes through exactly the requested provider", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-media-runtime-"));
    const audioPath = path.join(tempDir, "sample.webm");
    await fs.writeFile(audioPath, Buffer.alloc(2048, 1));

    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.mediaUnderstandingProviders.push({
      pluginId: "strict-stt",
      pluginName: "Strict STT",
      source: "test",
      provider: {
        id: "strict-stt",
        capabilities: ["audio"],
        transcribeAudio: async (request) => ({
          text: "strict transcript",
          model: request.model,
        }),
      },
    });
    setActivePluginRegistry(pluginRegistry);

    const cfg = {
      models: {
        providers: {
          "strict-stt": {
            apiKey: "test-key",
            models: [],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    const result = await transcribeAudioFileWithProvider({
      filePath: audioPath,
      mime: "audio/webm",
      cfg,
      agentDir: tempDir,
      provider: "strict-stt",
      model: "stt-v1",
    });

    expect(result.text).toBe("strict transcript");
    expect(result.provider).toBe("strict-stt");
    expect(result.model).toBe("stt-v1");
  });

  it("hands the provider the language hint it was given, else the configured one, else none", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-media-runtime-"));
    const audioPath = path.join(tempDir, "sample.webm");
    await fs.writeFile(audioPath, Buffer.alloc(2048, 1));
    const seen: Array<string | undefined> = [];
    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.mediaUnderstandingProviders.push({
      pluginId: "strict-stt",
      pluginName: "Strict STT",
      source: "test",
      provider: {
        id: "strict-stt",
        capabilities: ["audio"],
        transcribeAudio: async (request) => {
          seen.push(request.language);
          return { text: "words", model: request.model };
        },
      },
    });
    setActivePluginRegistry(pluginRegistry);
    const providers = { "strict-stt": { apiKey: "test-key", models: [] } };
    const plain = { models: { providers } } as unknown as PlayerOneConfig;
    const configured = {
      models: { providers },
      tools: { media: { audio: { language: "de" } } },
    } as unknown as PlayerOneConfig;
    const transcribe = (cfg: PlayerOneConfig, language?: string) =>
      transcribeAudioFileWithProvider({
        filePath: audioPath,
        mime: "audio/webm",
        cfg,
        agentDir: tempDir,
        provider: "strict-stt",
        model: "stt-v1",
        ...(language ? { language } : {}),
      });

    await transcribe(plain, "mt");
    await transcribe(configured, "mt");
    await transcribe(configured);
    await transcribe(plain);

    expect(seen).toEqual(["mt", "mt", "de", undefined]);
  });

  it("does not auto-detect a fallback when the requested provider fails", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-media-runtime-"));
    const audioPath = path.join(tempDir, "sample.webm");
    await fs.writeFile(audioPath, Buffer.alloc(2048, 1));

    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.mediaUnderstandingProviders.push({
      pluginId: "strict-stt",
      pluginName: "Strict STT",
      source: "test",
      provider: {
        id: "strict-stt",
        capabilities: ["audio"],
        transcribeAudio: async () => {
          throw new Error("strict provider failed");
        },
      },
    });
    setActivePluginRegistry(pluginRegistry);

    const cfg = {
      models: {
        providers: {
          "strict-stt": {
            apiKey: "test-key",
            models: [],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    await expect(
      transcribeAudioFileWithProvider({
        filePath: audioPath,
        mime: "audio/webm",
        cfg,
        agentDir: tempDir,
        provider: "strict-stt",
        model: "stt-v1",
      }),
    ).rejects.toThrow("strict provider failed");
  });
});
