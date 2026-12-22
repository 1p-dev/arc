/**
 * The voice test tool's call check in a chat whose account pool holds none of the call's provider: the chat's own pool
 * by its name (the seam's `poolName` field), never the seam's sentence, whose account can be another pool's; the reason
 * only for an outsider, whose turn the seam gives no pool name.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ callError: undefined as unknown }));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getAgentVoiceConfig: () => ({ sttProvider: "elevenlabs", ttsProvider: "elevenlabs" }),
  hasVoiceBotUrl: () => true,
}));
vi.mock("../connection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../connection.js")>()),
  connectedVoiceProviders: () => ["openai"],
  resolveVoiceCallConnections: async () => {
    throw state.callError;
  },
}));
vi.mock("../resolver/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../resolver/call.js")>()),
  resolveNewChatCall: () => ({
    answer: { fn: "call", mode: "chained", steps: [] },
    chosen: { stt: { provider: "elevenlabs" }, tts: { provider: "elevenlabs" } },
  }),
}));
vi.mock("../tunnel-runtime.js", () => ({ getVoiceTunnelClient: () => ({ isConnected: () => true }) }));

const { VoiceConnectionError } = await import("../connection.js");
const { testCall } = await import("./voice-test.js");

describe("the voice test tool's call check in a pool without the provider", () => {
  beforeEach(() => {
    state.callError = undefined;
  });

  it("names only the chat's own pool for its own person", async () => {
    state.callError = new VoiceConnectionError(
      "elevenlabs",
      "not-in-pool",
      "ElevenLabs (API key) isn't in this chat's account pool, G1.",
      "elevenlabs:default",
      "G1",
    );
    const result = await testCall("main");
    expect(result).toMatchObject({
      status: "error",
      error: "provider_not_in_pool",
      message: "This chat's pool G1 has no speech account. Switch the chat's pool, or add a speech account to G1.",
    });
    expect(JSON.stringify(result)).not.toMatch(/\(API key\)|elevenlabs:default/);
  });

  it("gives an outsider the reason only, with no pool name", async () => {
    state.callError = new VoiceConnectionError("elevenlabs", "not-in-pool", "This isn't in this chat's account pool.");
    const result = await testCall("main");
    expect(result).toMatchObject({
      error: "provider_not_in_pool",
      message: "This chat's account pool has no speech account.",
    });
    expect(JSON.stringify(result)).not.toMatch(/G1|elevenlabs:default/);
  });

  it("keeps not connected for any other connection reason", async () => {
    state.callError = new VoiceConnectionError("elevenlabs", "not-connected");
    expect(await testCall("main")).toMatchObject({ error: "provider_not_connected" });
  });
});
