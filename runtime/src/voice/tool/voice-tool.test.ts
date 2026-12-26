/**
 * The `voice` tool (voice-routing plan, section 04; Frank, 2026-11-16): one
 * tool for voice. `explain` is the voice resolver's answer with the call that
 * changes each level; `order` and `set` are the `models` tool's own actions,
 * so its rules hold; an agent changes its own voice and the main agent any
 * agent's.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  modelsExecute: vi.fn(async (_id: string, params: Record<string, unknown>) => ({ status: "ok", params })),
  setAgentVoiceConfig: vi.fn((_agentId: string, _patch: unknown, _dir: unknown, options?: { remove?: string[] }) => ({
    removed: options?.remove ?? [],
  })),
  setupAction: vi.fn(async (action: string, params: Record<string, unknown>, sessionKey?: string) => ({
    content: [{ type: "text", text: JSON.stringify({ action, params, sessionKey }) }],
  })),
}));

vi.mock("../../agents/tools/models.js", () => ({ createModelsTool: () => ({ execute: state.modelsExecute }) }));
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  setAgentVoiceConfig: state.setAgentVoiceConfig,
}));
vi.mock("../setup-tool.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../setup-tool.js")>()),
  runVoiceSetupAction: state.setupAction,
}));
vi.mock("../resolver/explain.js", () => ({
  explainAgentVoice: (agentId: string) => ({
    agentId,
    ownVoice: true,
    answers: {
      "spoken-reply": {
        fn: "spoken-reply",
        steps: [
          { step: "speaking", provider: "elevenlabs", decidedBy: "agent", fixed: true, candidates: [], passedBy: [] },
        ],
      },
      call: {
        fn: "call",
        mode: "chained",
        steps: [
          {
            step: "speaking",
            provider: "openai",
            decidedBy: "list",
            fixed: true,
            candidates: [{ provider: "openai", access: "automatic" }],
            passedBy: [{ key: "elevenlabs", why: "not connected" }],
          },
        ],
      },
    },
  }),
}));

const { createVoiceTool } = await import("./voice-tool.js");

async function run(params: Record<string, unknown>, sessionKey = "agent:main:main", agentId?: string) {
  const result = (await createVoiceTool({ sessionKey, ...(agentId ? { agentId } : {}) }).execute(
    "voice-test",
    params,
  )) as {
    content?: Array<{ text: string }>;
  };
  return result.content ? (JSON.parse(result.content[0].text) as Record<string, unknown>) : result;
}

beforeEach(() => {
  state.modelsExecute.mockClear();
  state.setAgentVoiceConfig.mockClear();
  state.setupAction.mockClear();
});

describe("explain", () => {
  it("answers for the caller by default, each step with the level that decided it and the call that changes it", async () => {
    const result = (await run({ action: "explain" }, "agent:nova:main")) as {
      agentId: string;
      functions: Record<string, { steps: Array<Record<string, unknown>> }>;
    };
    expect(result.agentId).toBe("nova");
    const reply = result.functions["spoken-reply"].steps[0];
    expect(reply).toMatchObject({ provider: "elevenlabs", decidedBy: "agent", fixed: true });
    expect(String(reply.change)).toContain("voice(action=clear_voice, agent=nova)");
    const call = result.functions.call.steps[0];
    expect(call).toMatchObject({ decidedBy: "list", passedBy: [{ key: "elevenlabs", why: "not connected" }] });
    // A chained call's speaking reads Speech now (voice routing phase 3).
    expect(call).toMatchObject({ step: "speaking" });
    expect(String(call.change)).toContain("voice(action=order, list=speech");
  });

  it("points a list-decided transcription at its page, since order moves only Speech and Live calls", async () => {
    const { explainView } = await import("./explain-view.js");
    const explanation = {
      agentId: "nova",
      ownVoice: false,
      answers: {
        transcription: {
          fn: "transcription",
          steps: [
            { step: "listening", provider: "openai", decidedBy: "list", fixed: false, candidates: [], passedBy: [] },
          ],
        },
      },
    } as unknown as Parameters<typeof explainView>[0];
    const view = explainView(explanation) as { functions: Record<string, { steps: Array<{ change: string }> }> };
    expect(view.functions.transcription.steps[0].change).toContain("Admin > Voice > Services, Voice notes");
    expect(view.functions.transcription.steps[0].change).not.toContain("action=order");
  });

  // Dev host roll 99: a realtime call showed a chained call's listening and speaking beside its realtime model.
  it("shows a realtime call as its one speech-to-speech model, decided by the call mode", async () => {
    const { explainView } = await import("./explain-view.js");
    const step = (name: string, model: string) => ({
      step: name,
      provider: "openai",
      model,
      decidedBy: "call-mode",
      fixed: true,
      candidates: [],
      passedBy: [],
    });
    const explanation = {
      agentId: "mai",
      ownVoice: true,
      answers: {
        call: {
          fn: "call",
          mode: "realtime",
          steps: [step("conversing", "gpt-realtime"), step("listening", "gpt-transcribe"), step("speaking", "gpt-tts")],
        },
      },
    } as unknown as Parameters<typeof explainView>[0];
    const view = explainView(explanation) as {
      functions: Record<string, { mode: string; steps: Array<{ step: string; model?: string; decidedBy: string }> }>;
    };
    expect(view.functions.call.steps).toHaveLength(1);
    expect(view.functions.call.steps[0]).toMatchObject({
      step: "conversing",
      model: "gpt-realtime",
      decidedBy: "call-mode",
    });
  });

  // 2026-11-17: an agent's Realtime with names its realtime calls' provider, and explain says how to change it.
  it("points a realtime call its Realtime with decided at Realtime with, and one it could not serve at what passed it by", async () => {
    const { explainView } = await import("./explain-view.js");
    const conversing = (decidedBy: string, passedBy: Array<{ key: string; why: string }>) => ({
      agentId: "mai",
      ownVoice: false,
      answers: {
        call: {
          fn: "call",
          mode: "realtime",
          steps: [{ step: "conversing", provider: "xai", decidedBy, fixed: true, candidates: [], passedBy }],
        },
      },
    });
    type View = { functions: Record<string, { steps: Array<{ change: string; passedBy?: unknown[] }> }> };
    const named = explainView(conversing("agent", []) as unknown as Parameters<typeof explainView>[0]) as View;
    expect(named.functions.call.steps[0].change).toContain("Voice on fast calls on Admin > Voice");
    expect(named.functions.call.steps[0].change).toContain("setting=realtime-with");
    const passed = explainView(
      conversing("call-mode", [{ key: "xai", why: "its connection cannot serve voice now" }]) as unknown as Parameters<
        typeof explainView
      >[0],
    ) as View;
    expect(passed.functions.call.steps[0].passedBy).toEqual([
      { key: "xai", why: "its connection cannot serve voice now" },
    ]);
    expect(passed.functions.call.steps[0].change).toContain("its Realtime with names xai, which cannot serve now");
    expect(passed.functions.call.steps[0].change).toContain("realtimeProvider");
  });

  it("answers one function when asked, and refuses one it does not know", async () => {
    const one = (await run({ action: "explain", function: "call" })) as { functions: Record<string, unknown> };
    expect(Object.keys(one.functions)).toEqual(["call"]);
    expect(await run({ action: "explain", function: "singing" })).toMatchObject({ error: "invalid_function" });
  });
});

describe("the lists go through the models tool's own rules", () => {
  it("orders Speech and Live calls with reorder, and moves one row below the line with block", async () => {
    await run({ action: "order", list: "speech", order: ["openai"] });
    expect(state.modelsExecute).toHaveBeenLastCalledWith("voice-test", {
      action: "reorder",
      kind: "spoken-replies",
      order: ["openai"],
    });
    await run({ action: "order", list: "live-calls", below: "xai" });
    expect(state.modelsExecute).toHaveBeenLastCalledWith("voice-test", {
      action: "block",
      kind: "live-voice",
      model: "xai",
    });
    // Its order decides no call now, so it is not reordered; its switches still hold for calls.
    expect(await run({ action: "order", list: "live-calls", order: ["openai"] })).toMatchObject({
      error: "list_retired",
    });
    expect(await run({ action: "order", list: "transcription", order: ["a"] })).toMatchObject({
      error: "invalid_list",
    });
  });

  it("names a bare model on the provider given", async () => {
    await run({ action: "set", job: "speech", provider: "elevenlabs", model: "eleven_flash_v2_5" });
    expect(state.modelsExecute).toHaveBeenLastCalledWith("voice-test", {
      action: "set",
      setting: "speech",
      model: "elevenlabs/eleven_flash_v2_5",
    });
  });

  it("takes the old job name fast-voice as realtime, the Realtime list's pick, and offers it in the schema", async () => {
    await run({ action: "set", job: "fast-voice", model: "openai/gpt-realtime" });
    expect(state.modelsExecute).toHaveBeenLastCalledWith("voice-test", {
      action: "set",
      setting: "realtime-voice",
      model: "openai/gpt-realtime",
    });
    const schema = createVoiceTool({ sessionKey: "agent:main:main" }).parameters as unknown as {
      properties: { job: { enum: string[] } };
    };
    expect(schema.properties.job.enum).toEqual(expect.arrayContaining(["realtime", "fast-voice"]));
  });

  it("sets a provider's model for a job with the models setting for it", async () => {
    await run({ action: "set", job: "calls-listening", model: "openai/gpt-transcribe", reason: "faster" });
    expect(state.modelsExecute).toHaveBeenLastCalledWith("voice-test", {
      action: "set",
      setting: "realtime-transcription",
      model: "openai/gpt-transcribe",
      reason: "faster",
    });
  });
});

describe("an agent's own voice", () => {
  it("runs voice_setup's code for set_voice and clear_voice, with the caller's session", async () => {
    await run(
      { action: "set_voice", agent: "nova", provider: "openai", voiceId: "cedar", speed: 1.1 },
      "agent:nova:main",
    );
    expect(state.setupAction).toHaveBeenLastCalledWith(
      "set_voice",
      expect.objectContaining({ agentId: "nova", provider: "openai", ttsVoiceId: "cedar", ttsSpeed: 1.1 }),
      { sessionKey: "agent:nova:main" },
    );
    await run({ action: "clear_voice", agent: "nova" }, "agent:nova:main");
    expect(state.setupAction).toHaveBeenLastCalledWith(
      "follow_lists",
      { agentId: "nova" },
      { sessionKey: "agent:nova:main" },
    );
  });

  it("clears one setting of the agent's own, and refuses another agent's for an agent that is not main", async () => {
    expect(await run({ action: "clear_voice", agent: "nova", setting: "speed" }, "agent:nova:main")).toMatchObject({
      status: "ok",
      cleared: "speed",
    });
    expect(state.setAgentVoiceConfig).toHaveBeenLastCalledWith("nova", {}, undefined, { remove: ["ttsSpeed"] });

    state.setAgentVoiceConfig.mockClear();
    expect(await run({ action: "clear_voice", agent: "main", setting: "speed" }, "agent:nova:main")).toMatchObject({
      error: "not_your_voice",
    });
    expect(state.setAgentVoiceConfig).not.toHaveBeenCalled();
    // A session with no key is the agent the tool was registered for; one that names neither changes nothing.
    expect(await run({ action: "clear_voice", agent: "scout", setting: "speed" }, "", "scout")).toMatchObject({
      status: "ok",
    });
    expect(await run({ action: "clear_voice", agent: "main", setting: "speed" }, "", "scout")).toMatchObject({
      error: "not_your_voice",
    });
    expect(await run({ action: "clear_voice", agent: "main", setting: "speed" }, "")).toMatchObject({
      error: "not_your_voice",
    });
    // The main agent may clear any agent's.
    expect(await run({ action: "clear_voice", agent: "nova", setting: "listens-with" })).toMatchObject({
      status: "ok",
    });
    expect(state.setAgentVoiceConfig).toHaveBeenLastCalledWith("nova", {}, undefined, {
      remove: ["sttProvider", "sttModel"],
    });
  });

  it("sets Realtime with through set_voice, and clear_voice with realtime-with returns it to Default", async () => {
    await run({ action: "set_voice", agent: "nova", realtimeProvider: "xai", realtimeVoice: "rex" }, "agent:nova:main");
    expect(state.setupAction).toHaveBeenLastCalledWith(
      "set_voice",
      expect.objectContaining({ agentId: "nova", realtimeProvider: "xai", realtimeVoice: "rex" }),
      { sessionKey: "agent:nova:main" },
    );
    const schema = createVoiceTool({ sessionKey: "agent:main:main" }).parameters as unknown as {
      properties: Record<string, { enum?: string[] }>;
    };
    expect(schema.properties.realtimeProvider.enum).toEqual(["openai", "xai"]);
    expect(await run({ action: "clear_voice", agent: "nova", setting: "realtime-with" })).toMatchObject({
      status: "ok",
      cleared: "realtime-with",
    });
    expect(state.setAgentVoiceConfig).toHaveBeenLastCalledWith("nova", {}, undefined, {
      remove: ["realtimeProvider", "realtimeVoice"],
    });
  });
});
