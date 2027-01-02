import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
} from "../infra/device-identity.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { getActivePluginRegistry, setActivePluginRegistry } from "../plugins/runtime.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withFetchPreconnect } from "../test-utils/fetch-mock.js";
import { buildDeviceAuthPayload } from "./device-auth.js";
import { validateTalkConfigResult } from "./protocol/index.js";
import { connectOk, installGatewayTestHooks, readConnectChallengeNonce, rpcReq } from "./test-helpers.js";
import { withServer } from "./test-with-server.js";

installGatewayTestHooks({ scope: "suite" });

// Talk speaks on the provider's connection, through the provider access seam,
// and keeps no key of its own (one-provider-connection, phase 6).
const access = vi.hoisted(() => ({
  state: new Map<string, string>(),
  fallback: "ok" as const,
  calls: [] as Array<{ provider: string; preferredProfile?: string }>,
}));
vi.mock("../agents/providers/provider-access.js", async (importOriginal) =>
  (await import("../test-utils/provider-access-fake.js")).fakeProviderAccessModule(
    await importOriginal(),
    access as unknown as import("../test-utils/provider-access-fake.js").FakeProviderAccess,
  ),
);

type GatewaySocket = Parameters<Parameters<typeof withServer>[0]>[0];
type TalkConfigPayload = {
  config?: {
    talk?: {
      provider?: string;
      providers?: {
        elevenlabs?: { voiceId?: string; apiKey?: unknown };
      };
      resolved?: {
        provider?: string;
        config?: { voiceId?: string; apiKey?: unknown };
      };
      apiKey?: unknown;
      voiceId?: string;
      silenceTimeoutMs?: number;
    };
    session?: { mainKey?: string };
    ui?: { seamColor?: string };
  };
};
type TalkConfig = NonNullable<NonNullable<TalkConfigPayload["config"]>["talk"]>;
type TalkSpeakPayload = {
  audioBase64?: string;
  provider?: string;
  outputFormat?: string;
  mimeType?: string;
  fileExtension?: string;
};
const TALK_CONFIG_DEVICE_PATH = path.join(os.tmpdir(), `player-one-talk-config-device-${process.pid}.json`);
const TALK_CONFIG_DEVICE = loadOrCreateDeviceIdentity(TALK_CONFIG_DEVICE_PATH);

async function createFreshOperatorDevice(scopes: string[], nonce: string) {
  const signedAtMs = Date.now();
  const payload = buildDeviceAuthPayload({
    deviceId: TALK_CONFIG_DEVICE.deviceId,
    clientId: "test",
    clientMode: "test",
    role: "operator",
    scopes,
    signedAtMs,
    token: "secret",
    nonce,
  });

  return {
    id: TALK_CONFIG_DEVICE.deviceId,
    publicKey: publicKeyRawBase64UrlFromPem(TALK_CONFIG_DEVICE.publicKeyPem),
    signature: signDevicePayload(TALK_CONFIG_DEVICE.privateKeyPem, payload),
    signedAt: signedAtMs,
    nonce,
  };
}

async function connectOperator(ws: GatewaySocket, scopes: string[]) {
  const nonce = await readConnectChallengeNonce(ws);
  expect(nonce).toBeTruthy();
  await connectOk(ws, {
    token: "secret",
    scopes,
    device: await createFreshOperatorDevice(scopes, String(nonce)),
  });
}

async function writeTalkConfig(config: { voiceId?: string; silenceTimeoutMs?: number }) {
  const { writeConfigFile } = await import("../config/config.js");
  await writeConfigFile({ talk: config });
}

async function fetchTalkConfig(ws: GatewaySocket, params?: { includeSecrets?: boolean } | Record<string, unknown>) {
  return rpcReq<TalkConfigPayload>(ws, "talk.config", params ?? {});
}

async function fetchTalkSpeak(ws: GatewaySocket, params: Record<string, unknown>) {
  return rpcReq<TalkSpeakPayload>(ws, "talk.speak", params);
}

function expectElevenLabsTalkConfig(
  talk: TalkConfig | undefined,
  expected: {
    voiceId?: string;
    silenceTimeoutMs?: number;
  },
) {
  expect(talk?.provider).toBe("elevenlabs");
  expect(talk?.providers?.elevenlabs?.voiceId).toBe(expected.voiceId);
  expect(talk?.resolved?.provider).toBe("elevenlabs");
  expect(talk?.resolved?.config?.voiceId).toBe(expected.voiceId);
  expect(talk?.voiceId).toBe(expected.voiceId);

  // Talk keeps no key: the provider's connection holds it.
  expect(talk?.providers?.elevenlabs).not.toHaveProperty("apiKey");
  expect(talk?.resolved?.config).not.toHaveProperty("apiKey");
  expect(talk).not.toHaveProperty("apiKey");
  if ("silenceTimeoutMs" in expected) {
    expect(talk?.silenceTimeoutMs).toBe(expected.silenceTimeoutMs);
  }
}

describe("gateway talk.config", () => {
  it("returns redacted talk config for read scope", async () => {
    const { writeConfigFile } = await import("../config/config.js");
    await writeConfigFile({
      talk: {
        voiceId: "voice-123",
        silenceTimeoutMs: 1500,
      },
      session: {
        mainKey: "main-test",
      },
      ui: {
        seamColor: "#112233",
      },
    });

    await withServer(async (ws) => {
      await connectOperator(ws, ["operator.read"]);
      const res = await fetchTalkConfig(ws);
      expect(res.ok).toBe(true);
      expectElevenLabsTalkConfig(res.payload?.config?.talk, {
        voiceId: "voice-123",
        silenceTimeoutMs: 1500,
      });
      expect(res.payload?.config?.session?.mainKey).toBe("main-test");
      expect(res.payload?.config?.ui?.seamColor).toBe("#112233");
    });
  });

  it("rejects invalid talk.config params", async () => {
    await writeTalkConfig({ voiceId: "voice-123" });

    await withServer(async (ws) => {
      await connectOperator(ws, ["operator.read"]);
      const res = await fetchTalkConfig(ws, { includeSecrets: "yes" });
      expect(res.ok).toBe(false);
      expect(res.error?.message).toContain("invalid talk.config params");
    });
  });

  it("requires operator.talk.secrets for includeSecrets", async () => {
    await writeTalkConfig({ voiceId: "voice-123" });

    await withServer(async (ws) => {
      await connectOperator(ws, ["operator.read"]);
      const res = await fetchTalkConfig(ws, { includeSecrets: true });
      expect(res.ok).toBe(false);
      expect(res.error?.message).toContain("missing scope: operator.talk.secrets");
    });
  });

  it.each([
    ["operator.talk.secrets", ["operator.read", "operator.write", "operator.talk.secrets"]],
    ["operator.admin", ["operator.read", "operator.admin"]],
  ] as const)(
    "answers includeSecrets for %s scope with no key: Talk speaks on the provider's connection",
    async (_label, scopes) => {
      await writeTalkConfig({ voiceId: "voice-123" });

      await withServer(async (ws) => {
        await connectOperator(ws, [...scopes]);
        const res = await fetchTalkConfig(ws, { includeSecrets: true });
        expect(res.ok).toBe(true);
        expectElevenLabsTalkConfig(res.payload?.config?.talk, { voiceId: "voice-123" });
      });
    },
  );

  it("returns Talk payloads that satisfy the protocol schema, and never an environment key", async () => {
    await writeTalkConfig({ voiceId: "voice-123" });

    await withEnvAsync({ ELEVENLABS_API_KEY: "env-elevenlabs-key" }, async () => {
      await withServer(async (ws) => {
        await connectOperator(ws, ["operator.read", "operator.write", "operator.talk.secrets"]);
        const res = await fetchTalkConfig(ws, { includeSecrets: true });
        expect(res.ok).toBe(true);
        expect(validateTalkConfigResult(res.payload)).toBe(true);
        expectElevenLabsTalkConfig(res.payload?.config?.talk, { voiceId: "voice-123" });
        expect(JSON.stringify(res.payload)).not.toContain("env-elevenlabs-key");
      });
    });
  });

  it("prefers normalized provider payload over conflicting legacy talk keys", async () => {
    const { writeConfigFile } = await import("../config/config.js");
    await writeConfigFile({
      talk: {
        provider: "elevenlabs",
        providers: {
          elevenlabs: {
            voiceId: "voice-normalized",
          },
        },
        voiceId: "voice-legacy",
      },
    });

    await withServer(async (ws) => {
      await connectOperator(ws, ["operator.read"]);
      const res = await fetchTalkConfig(ws);
      expect(res.ok).toBe(true);
      expectElevenLabsTalkConfig(res.payload?.config?.talk, {
        voiceId: "voice-normalized",
      });
    });
  });

  it("synthesizes talk audio via the active talk provider", async () => {
    const { writeConfigFile } = await import("../config/config.js");
    await writeConfigFile({
      talk: {
        provider: "openai",
        providers: {
          openai: {
            voiceId: "alloy",
            modelId: "gpt-4o-mini-tts",
          },
        },
      },
    });

    const { setOpenAIRealtimeTtsTransportForTest } = await import("../tts/openai-realtime-tts.js");
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([9, 9, 9]), { status: 200 }));
    globalThis.fetch = withFetchPreconnect(fetchMock);
    const realtimeSpy = vi.fn(async () => Buffer.from([1, 2, 3]));
    setOpenAIRealtimeTtsTransportForTest({ synthesize: realtimeSpy });

    try {
      await withServer(async (ws) => {
        await connectOperator(ws, ["operator.read", "operator.write"]);
        const res = await fetchTalkSpeak(ws, {
          text: "Hello from talk mode.",
          voiceId: "nova",
          modelId: "tts-1",
          speed: 1.25,
        });
        expect(res.ok).toBe(true);
        expect(res.payload?.provider).toBe("openai");
        expect(res.payload?.outputFormat).toBe("mp3");
        expect(res.payload?.mimeType).toBe("audio/mpeg");
        expect(res.payload?.fileExtension).toBe(".mp3");
        expect(res.payload?.audioBase64).toBe(Buffer.from([1, 2, 3]).toString("base64"));
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(realtimeSpy).toHaveBeenCalledTimes(1);
      // The OpenAI connection's key, never one of Talk's own.
      expect(realtimeSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          apiKey: "openai-connection-key", // secret-scan-ok: inert test fixture
          text: "Hello from talk mode.",
          model: "tts-1",
          voice: "nova",
          speed: 1.25,
          responseFormat: "mp3",
        }),
      );
    } finally {
      setOpenAIRealtimeTtsTransportForTest(undefined);
      globalThis.fetch = originalFetch;
    }
  });

  it("resolves talk voice aliases case-insensitively and forwards output format", async () => {
    const { writeConfigFile } = await import("../config/config.js");
    await writeConfigFile({
      talk: {
        provider: "elevenlabs",
        providers: {
          elevenlabs: {
            voiceId: "voice-default",
            voiceAliases: {
              Clawd: "EXAVITQu4vr4xnSDxMaL",
            },
          },
        },
      },
    });

    const originalFetch = globalThis.fetch;
    let fetchUrl: string | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      fetchUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new Response(new Uint8Array([4, 5, 6]), { status: 200 });
    });
    globalThis.fetch = withFetchPreconnect(fetchMock);

    try {
      await withServer(async (ws) => {
        await connectOperator(ws, ["operator.read", "operator.write"]);
        const res = await fetchTalkSpeak(ws, {
          text: "Hello from talk mode.",
          voiceId: "clawd",
          outputFormat: "pcm_44100",
        });
        expect(res.ok).toBe(true);
        expect(res.payload?.provider).toBe("elevenlabs");
        expect(res.payload?.outputFormat).toBe("pcm_44100");
        expect(res.payload?.audioBase64).toBe(Buffer.from([4, 5, 6]).toString("base64"));
      });

      expect(fetchMock).toHaveBeenCalled();
      expect(fetchUrl).toContain("/v1/text-to-speech/EXAVITQu4vr4xnSDxMaL");
      expect(fetchUrl).toContain("output_format=pcm_44100");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("allows extension speech providers through talk.speak", async () => {
    const { writeConfigFile } = await import("../config/config.js");
    await writeConfigFile({
      talk: {
        provider: "acme",
        providers: {
          acme: {
            voiceId: "plugin-voice",
          },
        },
      },
    });

    const previousRegistry = getActivePluginRegistry() ?? createEmptyPluginRegistry();
    setActivePluginRegistry({
      ...createEmptyPluginRegistry(),
      speechProviders: [
        {
          pluginId: "acme-plugin",
          source: "test",
          provider: {
            id: "acme",
            label: "Acme Speech",
            isConfigured: () => true,
            synthesize: async () => ({
              audioBuffer: Buffer.from([7, 8, 9]),
              outputFormat: "mp3",
              fileExtension: ".mp3",
              voiceCompatible: false,
            }),
          },
        },
      ],
    });

    try {
      await withServer(async (ws) => {
        await connectOperator(ws, ["operator.read", "operator.write"]);
        const res = await fetchTalkSpeak(ws, {
          text: "Hello from plugin talk mode.",
        });
        expect(res.ok).toBe(true);
        expect(res.payload?.provider).toBe("acme");
        expect(res.payload?.audioBase64).toBe(Buffer.from([7, 8, 9]).toString("base64"));
      });
    } finally {
      setActivePluginRegistry(previousRegistry);
    }
  });
});
