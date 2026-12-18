import { describe, expect, it, vi } from "vitest";

// A pool on this install is `g1`; the generator asks core which pool a line pays from (`resolvePhoneLinePool`).
vi.mock("player-one/plugin-sdk/speech-runtime", () => ({
  resolvePhoneLinePool: vi.fn((params: { poolId?: string }) => (params.poolId === "g1" ? "g1" : undefined)),
}));
import { fixtureModel } from "../../../test/helpers/models.js";
import { VoiceCallConfigSchema } from "./config.js";
import type { CoreAgentDeps, CoreConfig } from "./core-bridge.js";
import { generateVoiceResponse } from "./response-generator.js";

type RunEmbeddedPiAgentParams = Parameters<CoreAgentDeps["runEmbeddedPiAgent"]>[0];

function createAgentRuntime(payloads: Array<Record<string, unknown>>) {
  const runEmbeddedPiAgent = vi.fn(async (_params: RunEmbeddedPiAgentParams) => ({
    payloads,
    meta: { durationMs: 12, aborted: false },
  }));

  const runtime = {
    // The instance default, read when asked: a fixture model, no real id.
    resolveDefaultModelRef: () => {
      const model = fixtureModel("api-flagship");
      return { provider: model.provider, model: model.id };
    },
    resolveAgentDir: () => "/tmp/player-one/agents/main",
    resolveAgentWorkspaceDir: () => "/tmp/player-one/workspace/main",
    resolveAgentIdentity: () => ({}),
    resolveAgentName: () => "tester",
    resolveThinkingDefault: () => "off",
    resolveAgentTimeoutMs: () => 30_000,
    ensureAgentWorkspace: async () => {},
    runEmbeddedPiAgent,
    session: {
      resolveStorePath: () => "/tmp/player-one/sessions.json",
      loadSessionStore: () => ({}),
      saveSessionStore: async () => {},
      getSessionEntry: () => undefined,
      upsertSessionStoreEntry: async ({ entry }: { entry: unknown }) => entry,
      resolveSessionFilePath: () => "/tmp/player-one/sessions/session.jsonl",
    },
  } as unknown as CoreAgentDeps;

  return { runtime, runEmbeddedPiAgent };
}

function requireEmbeddedAgentArgs(runEmbeddedPiAgent: ReturnType<typeof createAgentRuntime>["runEmbeddedPiAgent"]) {
  const firstCall = runEmbeddedPiAgent.mock.calls[0];
  if (!firstCall) {
    throw new Error("voice response generator did not invoke the embedded agent");
  }
  const args = firstCall[0];
  if (!args.extraSystemPrompt) {
    throw new Error("voice response generator did not pass the spoken-output contract prompt");
  }
  return args;
}

async function runGenerateVoiceResponse(
  payloads: Array<Record<string, unknown>>,
  overrides?: {
    runtime?: CoreAgentDeps;
    transcript?: Array<{ speaker: "user" | "bot"; text: string }>;
    responseModel?: string;
    responsePoolId?: string;
  },
) {
  const voiceConfig = VoiceCallConfigSchema.parse({
    responseTimeoutMs: 5000,
    ...(overrides?.responseModel ? { responseModel: overrides.responseModel } : {}),
    ...(overrides?.responsePoolId ? { responsePoolId: overrides.responsePoolId } : {}),
  });
  const coreConfig = {} as CoreConfig;
  const runtime = overrides?.runtime ?? createAgentRuntime(payloads).runtime;

  const result = await generateVoiceResponse({
    voiceConfig,
    coreConfig,
    agentRuntime: runtime,
    callId: "call-123",
    from: "+15550001111",
    transcript: overrides?.transcript ?? [{ speaker: "user", text: "hello there" }],
    userMessage: "hello there",
  });

  return { result };
}

describe("generateVoiceResponse", () => {
  it("answers with the instance's default model when no response model is configured", async () => {
    // The config names no model of its own: unset, it is the default read when a response is made.
    expect(VoiceCallConfigSchema.parse({}).responseModel).toBeUndefined();
    const { runtime, runEmbeddedPiAgent } = createAgentRuntime([{ text: "Hello." }]);
    await runGenerateVoiceResponse([], { runtime });

    const model = fixtureModel("api-flagship");
    expect(runEmbeddedPiAgent).toHaveBeenCalledWith(
      expect.objectContaining({ provider: model.provider, model: model.id }),
    );
  });

  it("answers with the configured response model", async () => {
    const { runtime, runEmbeddedPiAgent } = createAgentRuntime([{ text: "Hello." }]);
    const model = fixtureModel("api-mini");
    await runGenerateVoiceResponse([], { runtime, responseModel: `${model.provider}/${model.id}` });

    expect(runEmbeddedPiAgent).toHaveBeenCalledWith(
      expect.objectContaining({ provider: model.provider, model: model.id }),
    );
  });

  it("pays from the line's pool when it exists, and from Default when it is unset or unknown", async () => {
    const withPool = createAgentRuntime([{ text: "Hello." }]);
    await runGenerateVoiceResponse([], { runtime: withPool.runtime, responsePoolId: "g1" });
    expect(withPool.runEmbeddedPiAgent).toHaveBeenCalledWith(expect.objectContaining({ poolId: "g1" }));

    const noPool = createAgentRuntime([{ text: "Hello." }]);
    await runGenerateVoiceResponse([], { runtime: noPool.runtime });
    expect(noPool.runEmbeddedPiAgent.mock.calls[0]?.[0]).not.toHaveProperty("poolId");

    // A pool that is not on this install: the call is still answered, on Default.
    const unknown = createAgentRuntime([{ text: "Hello." }]);
    const { result } = await runGenerateVoiceResponse([], { runtime: unknown.runtime, responsePoolId: "gone" });
    expect(result.text).toBe("Hello.");
    expect(unknown.runEmbeddedPiAgent.mock.calls[0]?.[0]).not.toHaveProperty("poolId");
  });

  it("never speaks a progress note to the caller", async () => {
    const { runtime } = createAgentRuntime([{ text: "[*] Checking your calendar\nYou are free at three." }]);
    const { result } = await runGenerateVoiceResponse([], { runtime });

    expect(result.text).toBe("You are free at three.");
  });

  it("suppresses reasoning payloads and reads structured spoken output", async () => {
    const { runtime, runEmbeddedPiAgent } = createAgentRuntime([
      { text: "Reasoning: hidden", isReasoning: true },
      { text: '{"spoken":"Hello from JSON."}' },
    ]);
    const { result } = await runGenerateVoiceResponse([], { runtime });

    expect(result.text).toBe("Hello from JSON.");
    expect(runEmbeddedPiAgent).toHaveBeenCalledTimes(1);
    const args = requireEmbeddedAgentArgs(runEmbeddedPiAgent);
    expect(args.extraSystemPrompt).toContain('{"spoken":"..."}');
  });

  it("extracts spoken text from fenced JSON", async () => {
    const { result } = await runGenerateVoiceResponse([{ text: '```json\n{"spoken":"Fenced JSON works."}\n```' }]);

    expect(result.text).toBe("Fenced JSON works.");
  });

  it("returns silence for an explicit empty spoken contract response", async () => {
    const { result } = await runGenerateVoiceResponse([{ text: '{"spoken":""}' }]);

    expect(result.text).toBeNull();
  });

  it("strips leading planning text when model returns plain text", async () => {
    const { result } = await runGenerateVoiceResponse([
      {
        text:
          "The user responded with short text. I should keep the response concise.\n\n" +
          "Sounds good. I can help with the next step whenever you are ready.",
      },
    ]);

    expect(result.text).toBe("Sounds good. I can help with the next step whenever you are ready.");
  });

  it("keeps plain conversational output when no JSON contract is followed", async () => {
    const { result } = await runGenerateVoiceResponse([{ text: "Absolutely. Tell me what you want to do next." }]);

    expect(result.text).toBe("Absolutely. Tell me what you want to do next.");
  });
});
