/**
 * voice_setup gives an agent a choice between its own voice and the Voice
 * Models lists: `follow_lists` clears its own provider, voice and model pins,
 * and `get_config` says which holds, so an agent can tell the operator why a
 * call spoke with the voice it did.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { getAgentVoiceConfig, setAgentVoiceConfig } = vi.hoisted(() => ({
  getAgentVoiceConfig: vi.fn(),
  setAgentVoiceConfig: vi.fn(() => ({ ttsSpeed: 1.2 })),
}));

vi.mock("./connection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./connection.js")>()),
  voiceConnectionStatus: vi.fn(),
  voiceConnectionStatuses: vi.fn(() => []),
  resolveVoiceConnection: vi.fn(),
}));
vi.mock("./provider-voices.js", () => ({ listProviderVoices: vi.fn() }));
vi.mock("./elevenlabs-api.js", () => ({ readElevenLabsAccount: vi.fn(), readElevenLabsVoice: vi.fn() }));
vi.mock("./config.js", () => ({ getAgentVoiceConfig, setAgentVoiceConfig }));

const { createVoiceSetupTool } = await import("./setup-tool.js");
const { AGENT_OWN_VOICE_FIELDS } = await import("./own-voice.js");

async function run(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = (await createVoiceSetupTool().execute("follow-lists-test", params)) as {
    content: Array<{ text: string }>;
  };
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

beforeEach(() => {
  getAgentVoiceConfig.mockReset().mockReturnValue(null);
  setAgentVoiceConfig.mockClear();
});

describe("voice_setup and the voice lists", () => {
  it("follow_lists removes the agent's own provider, voice and model pins and writes nothing else", async () => {
    const result = await run({ action: "follow_lists", agentId: "main" });
    expect(setAgentVoiceConfig).toHaveBeenCalledWith("main", {}, undefined, { remove: AGENT_OWN_VOICE_FIELDS });
    expect(result).toMatchObject({ agentId: "main", ownVoice: false, config: { ttsSpeed: 1.2 } });
    expect(String(result.voiceSource)).toContain("follows the voice lists");
  });

  it("follow_lists needs the agent named, and writes nothing without it", async () => {
    const result = await run({ action: "follow_lists" });
    expect(result).toMatchObject({ error: "missing_params" });
    expect(setAgentVoiceConfig).not.toHaveBeenCalled();
  });

  it("get_config says whether the agent has a voice of its own or follows the lists", async () => {
    getAgentVoiceConfig.mockReturnValue({ ttsProvider: "elevenlabs", ttsVoiceId: "h8eW5xfRUGVJrZhAFxqK" });
    const own = await run({ action: "get_config", agentId: "main" });
    expect(own).toMatchObject({ ownVoice: true });
    expect(String(own.voiceSource)).toContain("whatever the lists on Admin > Voice > Services say");

    getAgentVoiceConfig.mockReturnValue({ ttsSpeed: 1.1 });
    expect(await run({ action: "get_config", agentId: "main" })).toMatchObject({ ownVoice: false });
  });
});
